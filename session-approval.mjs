import { isDeepStrictEqual } from 'node:util'

// These are model-facing delivery entry points, including the workspace's reply alias.
const NATIVE_SEND_TOOL = 'session_send_message'
const SEND_TOOLS = new Set(['session_send', 'session_ask', 'session_reply', NATIVE_SEND_TOOL])
const TEAM_TARGET_TOOLS = new Set(['send_message', 'interrupt_agent'])
const TEAM_TOOLS = ['subagent', 'subagent_fork', 'subagent_oar', ...TEAM_TARGET_TOOLS]
const APPROVAL_MS = 120_000

const archived = (ctx, id) => ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id)

// The controller owns restoration and shares concurrent requests. Never create a replacement session.
export async function restoreRecipient(ctx, id, signal) {
  signal.throwIfAborted()
  if (archived(ctx, id)) throw new Error('目标会话已归档。')
  const controller = ctx.get('sessionController')
  if (!controller?.resolveAgent) throw new Error('宿主没有会话恢复服务，请检查 profile。')
  const { promise, reject } = Promise.withResolvers()
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await Promise.race([controller.resolveAgent(id), promise])
    signal.throwIfAborted()
    const agent = result?.agent
    if (!result?.error && agent?.id === id && agent.session?.id === id &&
        ctx.get('agents')?.get(id) === agent && !archived(ctx, id)) return agent
  } catch {
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', abort)
  }
  throw new Error('宿主未能恢复目标会话，请核对准确 ID、归档状态与会话归属。')
}

function deny(exec, reason) {
  const code = SEND_TOOLS.has(exec.name) ? 'CROSS_SESSION_DENIED' : 'WORKSPACE_ACTION_DENIED'
  return { kind: 'deny', reason, info: { name: 'WorkspaceApproval', code } }
}

export function installActionApproval(ctx, { crossSessionApproval, teamApproval, controlledTools, trialApproval, taskRouting, queueDenial, drillTimer, consumeTimer }) {
  const controlled = new Set(controlledTools)
  if (crossSessionApproval) for (const name of SEND_TOOLS) controlled.add(name)
  if (teamApproval) for (const name of TEAM_TOOLS) controlled.add(name)
  const isTrialAction = exec => trialApproval && exec.name === 'workspace_comfy_trial'
    && ['fetch', 'run'].includes(exec.arguments?.action)
  const needsApproval = exec => controlled.has(exec.name) || isTrialAction(exec) || drillTimer?.(exec)
  const grants = new WeakMap()
  const requested = new WeakSet()
  const liveAgent = id => ctx.get('agents')?.get(id)

  async function currentTeamTarget(exec, args, signal) {
    const domain = ctx.get('subagents')
    if (!domain || typeof args?.agent !== 'string' || !args.agent || args.agent.trim() !== args.agent) {
      throw new Error('先用 list_agents 核对队友，再提交确切名字。')
    }
    const id = await domain.resolveName(exec.agent, args.agent, signal)
    if (!id || id === exec.agent.id) throw new Error('请选择另一名队友。')
    return id
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const roleDenial = taskRouting?.executionDenial(exec) ?? queueDenial?.(exec)
    if (roleDenial) return { kind: 'deny', ...roleDenial }
    if (!needsApproval(exec)) return next()
    const decision = await next()
    if (!['allow', 'ask'].includes(decision.kind)) return decision
    const caller = exec.agent
    const { name, callId } = exec
    const approval = ctx.get('approval')
    if (!caller?.session || !exec.definition || !callId || exec.signal.aborted) {
      return deny(exec, '当前调用没有可用的交互审批。')
    }
    let args
    try {
      args = structuredClone(exec.arguments)
    } catch {
      return deny(exec, '无法核对本次调用的参数。请检查参数后再提交。')
    }
    let detail = drillTimer?.(exec) ? name + " · 本地演练 · 本会话三次 · " + args.rrule : name
    let target
    let targetId
    if (SEND_TOOLS.has(name)) {
      const native = name === NATIVE_SEND_TOOL
      const reply = name === 'session_reply' && taskRouting?.sendField === 'session_id'
      if (reply && Object.keys(args ?? {}).some(key => key !== 'to' && key !== 'text')) {
        return deny(exec, 'lzlrt 回复只接受 to 和 text，不能混用投递参数。')
      }
      const { session, session_id: nativeSession, mode, force_insert: force } = args ?? {}
      const message = reply ? args?.text : args?.message
      if (args && Object.hasOwn(args, 'session') && Object.hasOwn(args, 'session_id')) {
        return deny(exec, '发送目标字段冲突，不可同时传 session 和 session_id。')
      }
      const useSessionId = name === 'session_send' && taskRouting?.sendField === 'session_id'
      if (name === 'session_send' && (useSessionId ? session !== undefined : nativeSession !== undefined)) {
        return deny(exec, '目标字段不符合 taskRouting.sendAdapter。请核对插件版本和原始 dispatch 参数。')
      }
      const id = reply ? args?.to : (native || useSessionId ? nativeSession : session)
      if (reply && typeof id === 'string' && id.startsWith('cs_')) {
        return deny(exec, '回复审批需要会话的真实 ID。任务交付请更新 workspace_task，无需回信。')
      }
      if (typeof id !== 'string' || id !== id.trim() || !id || id === caller.session.id ||
          typeof message !== 'string' || !message.trim()) {
        return deny(exec, '发送需要指定另一会话的确切 ID 和消息正文。先用 session_list 核对。')
      }
      target = liveAgent(id)
      if (archived(ctx, id) || (target && target.id !== id) ||
          (!native && !target && !ctx.get('sessionController')?.resolveAgent)) {
        return deny(exec, '目标会话已归档、ID 不匹配或宿主无法恢复，请核对 session_list。')
      }
      targetId = id
      const delivery = reply ? 'steer' : native ? 'native' : force === true ? 'force_insert' : (useSessionId ? (mode === 'followup' ? 'followup' : 'steer') : (mode ?? 'queue'))
      detail = `${name} → ${id} (${delivery})`
    }
    if (taskRouting?.isDispatch(name, args)) {
      try {
        if (!target) {
          await taskRouting.checkDispatch(exec, args, undefined, { beforeRestore: true })
          target = await restoreRecipient(ctx, targetId, AbortSignal.any([exec.signal, AbortSignal.timeout(APPROVAL_MS)]))
        }
        await taskRouting.checkDispatch(exec, args, target)
      } catch (error) {
        return deny(exec, error.message)
      }
      const grant = { name, callId, caller, target, targetId, args, signal: exec.signal, routed: true }
      if (!matchesGrant(exec, grant)) return deny(exec, '派单参数或目标已变化。')
      grants.set(exec, grant)
      return { kind: 'allow' }
    }
    if (!approval) return deny(exec, '当前调用没有可用的交互审批。')
    const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(APPROVAL_MS)])
    let teamTarget
    try {
      if (TEAM_TARGET_TOOLS.has(name)) {
        teamTarget = await currentTeamTarget(exec, args, signal)
        detail = `${name} → ${args.agent} (${teamTarget})`
      } else if (isTrialAction(exec)) {
        detail = await trialApproval(args, exec)
      }
    } catch (error) {
      return deny(exec, error.message)
    }
    if (requested.has(exec)) return deny(exec, '本次调用已申请过批准。')
    requested.add(exec)
    let outcome
    try {
      outcome = await approval.request({
        agent: caller,
        toolName: name,
        callId,
        reason: [detail, decision.reason].filter(Boolean).join(' · '),
        displayReason: {
          en: `Approve once: ${detail}. Review the arguments of this tool call.`,
          'zh-CN': `批准一次：${detail}。请核对本次工具调用的完整参数。`,
        },
        signal,
      })
    } catch {
      return deny(exec, '宿主未能确认并记录本次审批。')
    }
    if (outcome !== 'allowed-once' || signal.aborted) {
      return deny(exec, `本次动作未获批准 (${outcome})。等待用户下一次明确指令。`)
    }
    if (targetId && !target && name !== NATIVE_SEND_TOOL) {
      try { target = await restoreRecipient(ctx, targetId, signal) }
      catch (error) { return deny(exec, error.message) }
    }
    const grant = { name, callId, caller, target, targetId, teamTarget, args, signal }
    if (!matchesGrant(exec, grant)) return deny(exec, '审批期间调用参数或目标发生变化。请重新确认。')
    grants.set(exec, grant)
    return { kind: 'allow' }
  })

  function matchesGrant(exec, grant) {
    return grant && !grant.signal.aborted && !exec.signal.aborted &&
      grant.name === exec.name && grant.callId === exec.callId && grant.caller === exec.agent &&
      isDeepStrictEqual(grant.args, exec.arguments) &&
      (!grant.targetId || !archived(ctx, grant.targetId)) &&
      (!grant.target || liveAgent(grant.targetId) === grant.target)
  }

  ctx.tools.guard(exec => {
    const roleDenial = taskRouting?.executionDenial(exec) ?? queueDenial?.(exec)
    if (roleDenial) return roleDenial
    if (needsApproval(exec) && !matchesGrant(exec, grants.get(exec))) {
      const { reason, info } = deny(exec, '本次调用没有有效批准，或调用参数和目标已变更。')
      return { reason, info }
    }
  })

  ctx.on('tools/execute', async (exec, next) => {
    const roleDenial = taskRouting?.executionDenial(exec) ?? queueDenial?.(exec)
    if (roleDenial) {
      const { reason, info } = roleDenial
      return { isError: true, error: { message: reason, info }, content: [{ type: 'text', text: reason }] }
    }
    if (!needsApproval(exec)) return next()
    const grant = grants.get(exec)
    grants.delete(exec)
    let targetUnchanged = true
    if (grant?.teamTarget) {
      try {
        targetUnchanged = await currentTeamTarget(exec, grant.args, grant.signal) === grant.teamTarget
      } catch {
        targetUnchanged = false
      }
    }
    if (!targetUnchanged || !matchesGrant(exec, grant)) {
      const { reason, info } = deny(exec, '本次批准已失效或已使用。')
      return { isError: true, error: { message: reason, info }, content: [{ type: 'text', text: reason }] }
    }
    if (drillTimer?.(exec) && !consumeTimer(exec)) {
      const { reason, info } = deny(exec, '计划已失效或已尝试登记。')
      return { isError: true, error: { message: reason, info }, content: [{ type: 'text', text: reason }] }
    }
    if (grant.routed) {
      try {
        await taskRouting.checkDispatch(exec, grant.args, grant.target, { recordAttempt: true })
        if (!matchesGrant(exec, grant)) throw new Error('派单参数或目标已变化。请核对原任务回执。')
      } catch (error) {
        const { reason, info } = deny(exec, error.message)
        return { isError: true, error: { message: reason, info }, content: [{ type: 'text', text: reason }] }
      }
    }
    return next()
  })
}
