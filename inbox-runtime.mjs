import { randomUUID } from 'node:crypto'

// A tool guard runs after the model has spent a step requesting the tool.
// Restrict the two fixed sessions before ToolStep.capture, including on hot reload.
const VISIBLE = ['read', 'workspace_session_identity', 'workspace_issue_queue', 'workspace_task']
const COMPRESSION = ['compress', 'decompress', 'acp_status', 'search_context', 'mcp__bili__compress']
export const compressionTool = name => COMPRESSION.includes(name)
const SOURCE = 'plugin:comfy-workspace-governance'
const QA = '仅调用一次 workspace_issue_queue review_next。idle 静默结束。review 独立读证后 accept 或 return，备注限 1–800 字符。通过或 awaiting_publish 时按已验收版本 publish 一次，不带 note。结果不明不补发，禁止关单。'
const POLL = '仅调用一次 workspace_issue_queue poll。idle 静默结束。仅 claimed 或 resume 按原任务授权、证据要求和停令继续。'
function message(text) {
  return { id: randomUUID(), role: 'user', source: { kind: SOURCE }, content: [{ type: 'text', text }] }
}
function pending(agent) {
  return agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length
}

export function inboxRuntime(ctx, { worker, reviewer, wake, state, policy, lastPoll }) {
  const roles = new Map([[worker, 'worker'], [reviewer, 'qa']])
  const attached = new Map()
  const turns = new WeakMap()
  const history = []
  const last = {}
  const lifetime = new AbortController()
  let timer
  let handoff
  const live = id => ctx.get('agents')?.get(id)
  const role = session => roles.get(session?.id)
  function attach(agent) {
    const id = agent?.session?.id
    if (!roles.has(id) || attached.has(agent)) return
    let release
    try {
      const tools = agent.ctx?.get?.('tools')
      if (tools?.restrict) {
        // Allow only the same four tools that can pass executionDenial. Older
        // roots may not yet know all four names during session construction.
        try { release = tools.restrict({ allow: [...VISIBLE] }) }
        catch { release = tools.restrict({ deny: [...COMPRESSION] }) }
      }
    } catch { /* Unsupported hosts keep the execution guard. */ }
    attached.set(agent, release)
  }
  function detach(agent) {
    const release = attached.get(agent)
    attached.delete(agent)
    try { release?.() } catch { /* Agent scope may have already disposed its layer. */ }
  }
  ctx.on('agent/created', ({agent}) => { attach(agent) })
  ctx.on('agent/disposed', ({agent}) => { detach(agent) })
  function attachExisting() {
    for (const id of roles.keys()) attach(live(id))
  }
  ctx.effect?.(() => () => {
    lifetime.abort()
    clearTimeout(timer)
    for (const agent of attached.keys()) detach(agent)
  })

  // Remove only the named adapter's generated guidance from this presentation.
  // Do not edit history, user content, other system sections or global settings.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next()
    if (!role(context?.session)) return result
    return { ...result, sections: result.sections.filter(s => s.name !== 'billion-context-dsh') }
  }, { prepend: true })
  ctx.on('agent/pre-step', async ({agent}, next) => {
    const decision = await next()
    if (!role(agent.session) || decision.kind !== 'enter') return decision
    const messages = decision.messages.filter(m => m.source?.kind !== 'plugin:acp-nudge')
    const row = turns.get(agent.session)
    if (row) row.nudges += decision.messages.length - messages.length
    return { ...decision, messages }
  }, { prepend: true })

  function visibility(id) {
    const agent = live(id)
    if (!agent) return 'offline'
    if (!attached.get(agent)) return 'unsupported'
    try {
      const tools = ctx.tools.getAll(agent)
      if (tools.some(t => compressionTool(t.name))) return 'still_visible'
      if (tools.some(t => t.name === 'run_code' || t.name === 'code_run')) return 'program_surface'
      if (!tools.some(t => t.name === 'workspace_issue_queue')) return 'unconfirmed'
      return tools.some(t => !VISIBLE.includes(t.name)) ? 'compression_hidden' : 'hidden'
    } catch { return 'unconfirmed' }
  }
  function summary(details = false) {
    return { wake, worker: visibility(worker), qa: visibility(reviewer), ...last,
      ...(details ? { turns: history.map(t => ({ ...t })) } : {}) }
  }
  function enabled(agent) {
    if (!wake || lifetime.signal.aborted || !agent || live(agent.session.id) !== agent ||
        ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(agent.session.id) ||
        pending(agent)) return false
    const p = policy()
    return p.maxActive === 1 && p.workers.includes(worker)
  }
  async function check(agent, signal) {
    return state(agent, AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(3000)]))
  }
  const ready = r => r.github?.read_only_inbox && r.stage === 'ready_for_review' &&
    r.assignment?.owner_session === worker

  // This is a hint after a successful durable update, never an assignment or
  // permission. No model-supplied payload, repository content or recipient.
  async function submitted(record, exec) {
    if (!wake || !ready(record) || exec.agent !== live(worker)) return
    const key = record.task_id + '/' + record.revision
    if (key === handoff) return
    handoff = key
    last.review_wake = 'fallback'
    try {
      const qa = live(reviewer)
      if (!enabled(qa) || qa.status === 'running' || !qa.followup) return
      const { records } = await check(qa, exec.signal)
      if (handoff !== key || !records.some(r => ready(r) && r.task_id === record.task_id && r.revision === record.revision) ||
          !enabled(qa) || qa.status === 'running' || exec.signal.aborted || exec.agent !== live(worker)) return
      last.review_wake = 'unknown'
      await qa.followup(message(QA))
      last.review_wake = 'queued'
    } catch { /* A committed handoff must never become a failed tool call. */ }
  }

  // One timer only after an actual cooldown result. A new poll supersedes
  // this timer. Recheck the file policy, throttle, slots and real cooldown.
  function cooldown(result) {
    clearTimeout(timer)
    delete last.worker_due
    if (lifetime.signal.aborted || !wake || result.reason !== 'cooldown' || !result.next_eligible) return
    try {
      const poll = lastPoll()
      const due = Math.max(Date.parse(result.next_eligible), poll + policy().pollMinutes * 60000)
      last.worker_due = new Date(due).toISOString()
      timer = setTimeout(async () => {
        delete last.worker_due
        last.worker_wake = 'fallback'
        try {
          const agent = live(worker)
          if (!enabled(agent) || !agent.followup || agent.status === 'running') return
          const { active, lastAccepted } = await check(agent, lifetime.signal)
          const p = policy()
          if (!enabled(agent) || agent.status === 'running' || active.length || lastPoll() !== poll ||
              Date.now() < poll + p.pollMinutes * 60000 || Date.now() < lastAccepted + p.cooldownMinutes * 60000) return
          last.worker_wake = 'unknown'
          await agent.followup(message(POLL))
          last.worker_wake = 'queued'
        } catch { /* Keep the last known wake state. */ }
      }, Math.max(1, due - Date.now() + 1))
      timer.unref?.()
    } catch { last.worker_wake = 'fallback' }
  }

  ctx.on('agent/inbox/claimed', ({agent, message: input, turn}) => {
    const session = agent.session
    if (!role(session)) return
    const prior = turns.get(session)
    const kind = input.source?.kind
    const scheduled = kind === 'schedule' && input.content?.some(b =>
      b.type === 'text' && b.text.includes('workspace_issue_queue ' + (session.id === reviewer ? 'review_next' : 'poll')))
    const source = scheduled ? 'schedule' : kind === SOURCE ? 'queue' : 'other'
    if (prior?.turn === turn) {
      if (source === 'other') prior.interrupted = true
      return
    }
    const row = { turn, role: role(session), source, start: Date.now(), nudges: 0, compression_calls: 0, checks: 0 }
    turns.set(session, row)
    history.push(row)
    if (history.length > 6) history.shift()
  })
  ctx.on('session/event', (session, event) => {
    const row = turns.get(session)
    if (!row || event.data?.turn !== row.turn) return
    if (event.type === 'tool/call') {
      if (compressionTool(event.data.name)) row.compression_calls++
      else row.tool_used = true
    } else if (event.type === 'turn/end') {
      row.elapsed_ms = Date.now() - row.start
      if (row.source !== 'other' && !row.interrupted) {
        if (!row.checks) row.missed = true
        if (row.role === 'qa') last.qa_missed = !row.checks
      }
      turns.delete(session)
    }
  })
  function checking(exec) {
    const row = turns.get(exec.agent.session)
    if (!row) return
    row.checks++
    row.first_check_ms ??= Date.now() - row.start
  }
  // Only a queue-owned, otherwise empty QA turn may receive one correction.
  // Never retry an attempted action, or intervene in a mixed/user turn.
  ctx.on('agent/turn-stopping', async ({agent, turn, signal}) => {
    if (!wake || agent.session.id !== reviewer) return
    const row = turns.get(agent.session)
    const safe = () => row && turns.get(agent.session) === row && row.turn === turn &&
      row.source !== 'other' && !row.interrupted && !row.checks && !row.tool_used &&
      !signal.aborted && enabled(agent) && agent.steer
    try {
      if (row?.retry || !safe()) return
      const {records} = await check(agent, signal)
      if (!records.some(ready) || !safe() || row.retry) return
      row.retry = true
      agent.steer(message(QA))
    } catch { if (row) row.recovery_failed = true }
  })
  return { role, attachExisting, submitted, checking, cooldown, summary }
}
