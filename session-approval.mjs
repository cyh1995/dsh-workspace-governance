import { isDeepStrictEqual } from 'node:util'

// These are model-facing delivery entry points, including the workspace's reply alias.
const SEND_TOOLS = new Set(['session_send', 'session_ask', 'session_reply'])
const APPROVAL_MS = 120_000

function deny(exec, reason) {
  const code = SEND_TOOLS.has(exec.name) ? 'CROSS_SESSION_DENIED' : 'WORKSPACE_ACTION_DENIED'
  return { kind: 'deny', reason, info: { name: 'WorkspaceApproval', code } }
}

export function installActionApproval(ctx, crossSessionApproval, controlledTools) {
  const controlled = new Set(crossSessionApproval ? [...SEND_TOOLS, ...controlledTools] : controlledTools)
  const grants = new WeakMap()
  const requested = new WeakSet()
  const liveAgent = id => ctx.get('agents')?.get(id)

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!controlled.has(exec.name)) return next()
    const decision = await next()
    if (!['allow', 'ask'].includes(decision.kind)) return decision
    const caller = exec.agent
    const { name, callId } = exec
    const approval = ctx.get('approval')
    if (!approval || !caller?.session || !exec.definition || !callId || exec.signal.aborted) {
      return deny(exec, '当前调用没有可用的交互审批。')
    }
    let args
    try {
      args = structuredClone(exec.arguments)
    } catch {
      return deny(exec, '无法核对本次调用的参数。请检查参数后再提交。')
    }
    let detail = name
    let target
    if (SEND_TOOLS.has(name)) {
      const { session: id, message, mode, force_insert: force } = args ?? {}
      if (typeof id !== 'string' || id !== id.trim() || !id || id === caller.session.id ||
          typeof message !== 'string' || !message.trim()) {
        return deny(exec, '发送需要指定另一会话的确切 ID 和消息正文。先用 session_list 核对。')
      }
      target = liveAgent(id)
      if (!target || target.id !== id) {
        return deny(exec, '目标会话需已打开。请核对 session_list 中的确切 ID 后再发送。')
      }
      const delivery = force === true ? 'force_insert' : (mode ?? 'queue')
      detail = `${name} → ${id} (${delivery})`
    }
    const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(APPROVAL_MS)])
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
    const grant = { name, callId, caller, target, args, signal }
    if (!matchesGrant(exec, grant)) return deny(exec, '审批期间调用参数或目标发生变化。请重新确认。')
    grants.set(exec, grant)
    return { kind: 'allow' }
  })

  function matchesGrant(exec, grant) {
    return grant && !grant.signal.aborted && !exec.signal.aborted &&
      grant.name === exec.name && grant.callId === exec.callId && grant.caller === exec.agent &&
      isDeepStrictEqual(grant.args, exec.arguments) &&
      (!grant.target || liveAgent(grant.args.session) === grant.target)
  }

  ctx.tools.guard(exec => {
    if (controlled.has(exec.name) && !matchesGrant(exec, grants.get(exec))) {
      const { reason, info } = deny(exec, '本次调用没有有效批准，或调用参数和目标已变更。')
      return { reason, info }
    }
  })

  ctx.on('tools/execute', (exec, next) => {
    if (!controlled.has(exec.name)) return next()
    const grant = grants.get(exec)
    grants.delete(exec)
    if (!matchesGrant(exec, grant)) {
      const { reason, info } = deny(exec, '本次批准已失效或已使用。')
      return { isError: true, error: { message: reason, info }, content: [{ type: 'text', text: reason }] }
    }
    return next()
  })
}
