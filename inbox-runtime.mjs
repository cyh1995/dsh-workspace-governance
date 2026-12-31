import { restoreRecipient } from './session-approval.mjs'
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

// Only the assigned inbox reviewer can finish either stage. An uncertain
// publication requires reconciliation, never another automatic reminder.
export function reviewStage(r, worker, reviewer) {
  if (!r.github?.read_only_inbox || r.github.intake_retired || r.assignment?.owner_session !== worker) return
  if (r.stage === 'ready_for_review') return 'ready_for_review'
  if (r.stage !== 'accepted' || !r.github_review?.accepted || r.github_review.by !== reviewer ||
      r.updated_by !== reviewer || r.github_review.reviewed_revision !== r.revision - 1) return
  const pub = r.github_publication
  if (pub?.assessed || pub?.recommended || pub?.closed) return
  return pub ? 'check_publication' : 'awaiting_publish'
}

export function inboxRuntime(ctx, { worker, reviewer, repository, wake, engineering, state, policy, lastPoll, canContinue, probe, supervisor, recoverNotices }) {
  const visible = id => engineering && id === reviewer ? [...VISIBLE,'workspace_engineering'] : VISIBLE
  const roles = new Map([[worker, 'worker'], [reviewer, 'qa']])
  const attached = new Map()
  const turns = new WeakMap()
  const history = []
  const last = {}
  const lifetime = new AbortController()
  let timer
  let handoff
  let immediate, lastRequest, selecting = false
  const live = id => ctx.get('agents')?.get(id)
  const role = session => roles.get(session?.id)
  function attach(agent) {
    const id = agent?.session?.id
    if (lifetime.signal.aborted || !roles.has(id) || attached.has(agent)) return
    let release
    try {
      const tools = agent.ctx?.get?.('tools')
      if (tools?.restrict) {
        // Allow only the same four tools that can pass executionDenial. Older
        // roots may not yet know all four names during session construction.
        try { release = tools.restrict({ allow: [...visible(id)] }) }
        catch { release = tools.restrict({ deny: [...COMPRESSION] }) }
      }
    } catch { /* Unsupported hosts keep the execution guard. */ }
    attached.set(agent, release)
    // Finish host registration first. Never hold session creation on I/O.
    if (wake && id === worker && probe) setImmediate(async () => {
      try {
        if (available(agent) && !timer && lastPoll() === undefined) probeOnce(await check(agent,lifetime.signal))
      } catch { /* Normal schedules remain the fallback. */ }
    })
    if (wake && id === reviewer) setImmediate(() => { void recover(agent) })
  }
  function detach(agent) {
    const release = attached.get(agent)
    if (immediate?.agent === agent) finishNow(immediate, {status:'idle',reason:'worker_offline'})
    attached.delete(agent)
    try { release?.() } catch { /* Agent scope may have already disposed its layer. */ }
  }
  let reconnect
  function recoverAssistant() {
    if (!recoverNotices || lifetime.signal.aborted || reconnect) return
    reconnect = setImmediate(async () => {
      reconnect = undefined
      if (lifetime.signal.aborted) return
      try { await recoverNotices(AbortSignal.any([lifetime.signal,AbortSignal.timeout(10000)])) }
      catch { /* A failed reconnect leaves the published records in decisions. */ }
    })
  }
  ctx.on('agent/created', ({agent}) => {
    attach(agent)
    if ([supervisor,reviewer].includes(agent?.session?.id)) recoverAssistant()
  })
  ctx.on('agent/disposed', ({agent}) => { detach(agent) })
  function attachExisting() {
    for (const id of roles.keys()) attach(live(id))
    recoverAssistant()
  }
  ctx.effect?.(() => () => {
    lifetime.abort()
    clearImmediate(reconnect)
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
      return tools.some(t => !visible(id).includes(t.name)) ? 'compression_hidden' : 'hidden'
    } catch { return 'unconfirmed' }
  }
  function summary(details = false) {
    currentNow()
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
  function needsReview(record) {
    if (record.github?.repository !== repository) return false
    const stage = reviewStage(record, worker, reviewer)
    return stage === 'ready_for_review' || stage === 'awaiting_publish'
  }
  const keyOf = record => record.task_id + '/' + record.revision
  const available = qa => enabled(qa) && attached.has(qa) && qa.status !== 'running' && qa.followup

  // A human request can accelerate exactly the first poll of this plugin's
  // followup. Never grant a time window to independent scheduled polls.
  function finishNow(request, result) {
    if (request !== immediate) return
    last.immediate = { at:request.at, issue:request.ticket.issue, status:result.status,
      ...(result.reason ? { reason:result.reason } : {}), ...(result.receipt ? { receipt:result.receipt } : {}) }
    immediate = undefined
  }
  function currentNow() {
    if (immediate && !immediate.row && Date.now() >= immediate.expires)
      finishNow(immediate,{status:'idle',reason:'wake_expired'})
    return immediate
  }
  async function nextNow(input, signal, select, stillCurrent) {
    const key = JSON.stringify(input)
    if (lastRequest === key) return {status:'idle',reason:'already_requested'}
    if (currentNow() || selecting) return {status:'idle',reason:'wake_pending'}
    lastRequest = key
    selecting = true
    try {
      const pick = await select()
      if (pick.status !== 'candidate') return pick
      let agent = live(worker)
      if (!agent) {
        try { agent = await restoreRecipient(ctx,worker,signal) }
        catch {
          signal.throwIfAborted()
          return {status:'idle',reason:'worker_offline'}
        }
      }
      signal.throwIfAborted()
      if (!stillCurrent()) return {status:'idle',reason:'input_changed'}
      if (!available(agent)) return {status:'idle',reason:'worker_unavailable'}
      const hint = message('用户要求立即领取下一单。' + POLL)
      const request = {agent, ticket:pick.ticket, id:hint.id, at:new Date().toISOString(), expires:Date.now()+120000}
      immediate = request
      last.immediate = {at:request.at, issue:pick.ticket.issue, status:'queued'}
      try {
        await agent.followup(hint)
      } catch {
        if (!request.started) finishNow(request,{status:'unknown',reason:'delivery_uncertain'})
      }
      return {...last.immediate, worker}
    } finally {
      selecting = false
    }
  }
  function takeNow(agent) {
    const req = currentNow()
    const row = turns.get(agent.session)
    if (!req || req.agent !== agent || req.started || !row || req.row !== row || row.interrupted ||
        row.checks !== 1 || lifetime.signal.aborted) return
    req.started = true
    last.immediate.status = 'checking'
    return {ticket:req.ticket, finish:result => finishNow(req,result)}
  }

  // One local hint per attempted revision. A failed or ambiguous followup
  // is never retried. Being offline before delivery is not an attempt.
  async function wakeReview(qa, signal, submission) {
    if (!available(qa)) return
    const { records, active } = await check(qa, signal)
    if (active.length !== 1 || records.length !== 1 || !needsReview(records[0])) return
    const key = keyOf(records[0])
    if (handoff === key || !available(qa) || signal.aborted ||
        (submission && (submission.key !== key || submission.agent !== live(worker)))) return
    handoff = key
    last.review_wake = 'unknown'
    await qa.followup(message(QA))
    if (handoff === key) last.review_wake = 'queued'
  }
  async function recover(qa) {
    try { await wakeReview(qa, lifetime.signal) }
    catch { /* Existing schedules remain the fallback. */ }
  }
  async function submitted(record, exec) {
    if (!wake || record.stage !== 'ready_for_review' || !needsReview(record) || exec.agent !== live(worker)) return
    const key = keyOf(record)
    if (key === handoff) return
    last.review_wake = 'fallback'
    try { await wakeReview(live(reviewer), exec.signal, { key, agent:exec.agent }) }
    catch { /* A committed handoff must never become a failed tool call. */ }
  }

  // Check once after activation or a handoff. An empty inbox never starts a turn
  // and never schedules another scan here.
  function probeOnce(slot) {
    if (selecting || currentNow() || !probe || slot.active.length || !available(live(worker))) return
    const due = (slot.lastAccepted || 0) + policy().cooldownMinutes * 60000
    cooldown({reason:'cooldown',probe:true,next_eligible:new Date(Math.max(due,Date.now())).toISOString()})
  }

  // A cooldown result or a published review can arm one timer. A poll supersedes
  // this timer. Recheck the file policy, throttle, slots and real cooldown.
  function cooldown(result) {
    clearTimeout(timer)
    delete last.worker_due
    if (lifetime.signal.aborted || !wake || result.reason !== 'cooldown' || !result.next_eligible) return
    try {
      const poll = lastPoll()
      const due = Math.max(Date.parse(result.next_eligible), (poll ?? 0) + policy().pollMinutes * 60000)
      last.worker_due = new Date(due).toISOString()
      const scheduled = timer = setTimeout(async () => {
        if (timer !== scheduled || lifetime.signal.aborted) return
        delete last.worker_due
        last.worker_wake = 'fallback'
        try {
          const agent = live(worker)
          if (!enabled(agent) || !agent.followup || agent.status === 'running') return
          if (result.probe && !await probe(agent,AbortSignal.any([lifetime.signal,AbortSignal.timeout(15000)]))) {
            if (timer === scheduled) { timer = undefined; last.worker_wake = 'no_ready_card' }
            return
          }
          if (result.backlog_after && !await canContinue(agent,
              AbortSignal.any([lifetime.signal,AbortSignal.timeout(15000)]),result.backlog_after)) return
          const { active, lastAccepted } = await check(agent, lifetime.signal)
          const p = policy()
          if (timer !== scheduled || selecting || currentNow() || !enabled(agent) || agent.status === 'running' || active.length || lastPoll() !== poll ||
              Date.now() < (poll ?? 0) + p.pollMinutes * 60000 ||
              (!result.backlog_after && Date.now() < lastAccepted + p.cooldownMinutes * 60000)) return
          timer = undefined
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
    const request = currentNow()
    const matches = request?.agent === agent && !request.row && kind === SOURCE && input.id === request.id
    const source = scheduled ? 'schedule' : kind === SOURCE ? 'queue' : 'other'
    if (prior?.turn === turn) {
      if (source === 'other') prior.interrupted = true
      if (matches && !prior.interrupted && !prior.checks && prior.source !== 'other') request.row = prior
      return
    }
    const row = { turn, role: role(session), source, start: Date.now(), nudges: 0, compression_calls: 0, checks: 0 }
    if (matches) request.row = row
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
      if (immediate?.row === row && !immediate.started)
        finishNow(immediate,{status:'idle',reason:row.interrupted ? 'interrupted' : 'poll_missed'})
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
      if (!records.some(needsReview) || !safe() || row.retry) return
      row.retry = true
      agent.steer(message(QA))
    } catch { if (row) row.recovery_failed = true }
  })
  return { role, nextNow, takeNow, attachExisting, submitted, checking, cooldown, probeOnce, summary }
}
