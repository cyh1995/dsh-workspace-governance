// These are model-facing delivery entry points, including the workspace's reply alias.
const SEND_TOOLS = new Set(['session_send', 'session_ask', 'session_reply'])
const APPROVAL_MS = 120_000

function deny(reason) {
  return { kind: 'deny', reason, info: { name: 'WorkspaceApproval', code: 'CROSS_SESSION_DENIED' } }
}

export function installSessionApproval(ctx) {
  const grants = new WeakMap()
  const liveAgent = id => ctx.get('agents')?.get(id)

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!SEND_TOOLS.has(exec.name)) return next()
    const decision = await next()
    if (!['allow', 'ask'].includes(decision.kind)) return decision
    const { session: id, message, mode, force_insert: force } = exec.arguments ?? {}
    const caller = exec.agent
    if (!caller?.session || !exec.definition || typeof id !== 'string' || id !== id.trim() ||
        !id || id === caller.session.id || typeof message !== 'string' || !message.trim()) {
      return deny('发送需要指定另一会话的确切 ID 和消息正文。先用 session_list 核对。')
    }
    const target = liveAgent(id)
    if (!target || target.id !== id) {
      return deny('目标会话需已打开。请核对 session_list 中的确切 ID 后再发送。')
    }
    const approval = ctx.get('approval')
    if (!approval || exec.signal.aborted) return deny('当前没有可用的交互审批。')
    const delivery = force === true ? 'force_insert' : (mode ?? 'queue')
    const detail = `${exec.name} → ${id} (${delivery})`
    const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(APPROVAL_MS)])
    const outcome = await approval.request({
      agent: caller,
      toolName: exec.name,
      callId: exec.callId,
      reason: [detail, decision.reason].filter(Boolean).join(' · '),
      displayReason: {
        en: `Approve once: ${detail}. Review the message in this tool call.`,
        'zh-CN': `批准一次：${detail}。请核对本次工具调用里的完整消息。`,
      },
      signal,
    })
    if (outcome !== 'allowed-once' || signal.aborted) {
      return deny(`跨会话投递未获批准 (${outcome})。等待用户下一次明确指令。`)
    }
    grants.set(exec, { target, id, args: exec.arguments, signal })
    return { kind: 'allow' }
  })

  function validGrant(exec) {
    const grant = grants.get(exec)
    return grant && !grant.signal.aborted && !exec.signal.aborted &&
      grant.args === exec.arguments && liveAgent(grant.id) === grant.target
  }

  ctx.tools.guard(exec => {
    if (SEND_TOOLS.has(exec.name) && !validGrant(exec)) {
      const { reason, info } = deny('本次跨会话调用没有有效批准，或目标会话已变更。')
      return { reason, info }
    }
  })

  ctx.on('tools/execute', (exec, next) => {
    if (!SEND_TOOLS.has(exec.name)) return next()
    if (!validGrant(exec)) {
      const { reason, info } = deny('本次跨会话批准已失效或已使用。')
      return { isError: true, error: { message: reason, info }, content: [{ type: 'text', text: reason }] }
    }
    grants.delete(exec)
    return next()
  })
}
