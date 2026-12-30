import { restoreRecipient } from './session-approval.mjs'
import { routingCapacity } from './routing-capacity.mjs'
import { randomUUID } from 'node:crypto'
import { readWorkspaceTask, writeWorkspaceTask } from './tasks.mjs'
import { workspaceFiles } from './workspace.mjs'

const MESSAGE_PREFIX = '接收工作区任务 '
const MESSAGE = /^接收工作区任务 ([\da-f-]{36})，指令版本 ([1-9][0-9]*)$/u
const SEND_ADAPTERS = new Map([
  ['classic', { field: 'session', mode: 'queue' }],
  ['lzlrt', { field: 'session_id', mode: 'followup' }],
])
const ROUTING_TOOLS = new Set(['workspace_task', 'session_send'])

function sessionId(value) {
  return typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value)
}

function revised(record, assignment, caller) {
  return { ...record, assignment, revision: record.revision + 1, updated_by: caller,
    updated_at: new Date().toISOString() }
}

export function taskRouting(ctx, workspaceRoot, config) {
  const { supervisorSession, routes, workerOnlyTools = [] } = config ?? {}
  if (config?.notifySupervisor !== undefined && typeof config.notifySupervisor !== 'boolean') {
    throw new Error('taskRouting.notifySupervisor 必须是布尔值。')
  }
  const adapter = SEND_ADAPTERS.get(config?.sendAdapter === undefined ? 'classic' : config.sendAdapter)
  if (!adapter) throw new Error('taskRouting.sendAdapter 只能为 classic 或 lzlrt。')
  const sendKeys = new Set([adapter.field, 'message', 'mode'])
  if (adapter.field === 'session') sendKeys.add('force_insert')
  const entries = routes && typeof routes === 'object' && !Array.isArray(routes) ? Object.entries(routes) : []
  if (!workspaceRoot || !sessionId(supervisorSession) || !entries.length ||
    entries.some(([key, id]) => !/^[a-z][a-z0-9_-]{0,31}$/u.test(key) || !sessionId(id) || id === supervisorSession)) {
    throw new Error('taskRouting 需要 workspaceRoot、主管会话 ID 和指向其他会话 ID 的 routes。')
  }
  if (!Array.isArray(workerOnlyTools) || workerOnlyTools.some(name =>
    typeof name !== 'string' || !/^[\w.:-]+$/u.test(name) || ROUTING_TOOLS.has(name))) {
    throw new Error('workerOnlyTools 必须是工具确切名称，并保留任务登记和固定派单。')
  }
  const targets = new Map(entries)
  const roster = routingCapacity(ctx, workspaceRoot, targets, config.pools)
  const capacity = config.pools === undefined ? undefined : roster
  const { receiptOnlyRoutes = [] } = config
  if (!Array.isArray(receiptOnlyRoutes) || receiptOnlyRoutes.some(key => !targets.has(key)) ||
      new Set(receiptOnlyRoutes).size !== receiptOnlyRoutes.length) {
    throw new Error('receiptOnlyRoutes 只接受不重复的固定角色名。')
  }
  // A second alias must never restore write tools to the same session.
  const restricted = new Set(receiptOnlyRoutes.map(key => targets.get(key)))
  const workerTools = new Set(workerOnlyTools)
  const live = id => ctx.get('agents')?.get(id)
  const verifiedSession = (agent, id) => Boolean(id && agent?.session?.id === id && live(id) === agent)

  // A worker can only report a persisted checkpoint to its original dispatcher.
  // No message text, recipient, or status is supplied by the notify caller.
  async function notify(files, record, exec) {
    const a = record.assignment
    const worker = exec.agent
    if (!config.notifySupervisor || !a?.claimed_at || !a.dispatch_call_id ||
        a.assigned_by !== supervisorSession || targets.get(a.route) !== a.owner_session ||
        !verifiedSession(worker, a.owner_session) || record.updated_by !== a.owner_session ||
        !['ready_for_review','blocked','waiting'].includes(record.stage)) {
      throw new Error('仅原接单会话能向原主管回报已领取任务的验收、阻塞或等待状态。')
    }
    const current = await readWorkspaceTask(ctx, files, record.task_id, exec.signal)
    if (current.record.revision !== record.revision) throw new Error('任务已更新，请读取新版本。')
    if (current.record.notification && current.record.notification.status !== 'pending') return current.record
    let supervisor = live(supervisorSession)
    if (!supervisor) {
      try {
        supervisor = await restoreRecipient(ctx, supervisorSession, AbortSignal.any([exec.signal, AbortSignal.timeout(15000)]))
      } catch { exec.signal.throwIfAborted() } // Keep a pending notification if restoration is unavailable.
    }
    function available() {
      return verifiedSession(supervisor, supervisorSession) && typeof supervisor.followup === 'function' &&
        verifiedSession(worker, a.owner_session) &&
        !ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(supervisorSession)
    }
    let ready = available()
    if (ready) {
      try { await workspaceFiles(ctx, workspaceRoot, { ...exec, agent: supervisor }) }
      catch { exec.signal.throwIfAborted(); ready = false }
    }
    const id = randomUUID()
    const notice = { revision: record.revision, status: ready ? 'attempted' : 'pending',
      message_id: id, at: new Date().toISOString() }
    const reserved = { ...current.record, notification: notice }
    await writeWorkspaceTask(ctx, current.target, reserved,
      { kind: 'replaceIfVersion', version: current.stat.version }, exec)
    if (!ready) return reserved
    const saved = await readWorkspaceTask(ctx, files, record.task_id, exec.signal)
    if (saved.record.notification?.message_id !== id) throw new Error('回执已变化，请读取原任务。')
    const result = record.checkpoint?.stage === record.stage ? record.checkpoint.criterion_result : undefined
    const label = record.stage === 'blocked' ? '受阻' : record.stage === 'waiting' ? '等待条件' :
      result === 'met' ? '已提交验收，执行人自检通过' : result === 'not_met' ? '已提交验收，执行人自检未通过' : '待验收'
    const text = '工作区任务回执 ' + record.task_id + '，版本 ' + record.revision +
      '，执行角色 ' + a.route + '，' + label + '。请用 workspace_task read 核对原单、证据和下一步。'
    const message = Object.freeze({ id, role: 'user',
      source: Object.freeze({ kind: 'agent-message', form: 'relay', senderSessionId: a.owner_session }),
      content: Object.freeze([Object.freeze({ type: 'text', text })]) })
    let status = 'pending'
    if (available() && !exec.signal.aborted) {
      // An exception may follow inbox insertion. Never resend an uncertain attempt.
      try { await supervisor.followup(message); status = 'queued' }
      catch { status = 'unknown' }
    }
    const complete = { ...reserved, notification: { ...notice, status } }
    await writeWorkspaceTask(ctx, current.target, complete,
      { kind: 'replaceIfVersion', version: saved.stat.version }, exec)
    return complete
  }

  function checkSupervisor(agent) {
    if (!verifiedSession(agent, supervisorSession)) throw new Error('固定派单由配置的 Supervisor 会话发起。')
  }

  function assignment(route, owner, revision) {
    return { route, owner_session: owner, assigned_by: supervisorSession,
      task_revision: revision, assigned_at: new Date().toISOString() }
  }

  function receiptOnly(agent) {
    return restricted.has(agent?.session?.id) || restricted.has(agent?.id)
  }

  function checkReceipt(agent, args, record) {
    const id = agent?.session?.id
    if (!verifiedSession(agent, id) || !restricted.has(id) ||
        !['read', 'claim', 'bind', 'update', 'notify'].includes(args.action) || args.links !== undefined) {
      throw new Error('核查会话只能读取、领取和回执自己的固定任务。')
    }
    if (record && (record.github || record.assignment?.owner_session !== id ||
        record.assignment.assigned_by !== supervisorSession || targets.get(record.assignment.route) !== id ||
        !record.assignment.dispatch_call_id || record.links?.trial_id)) {
      throw new Error('仅可操作本会话已派发的普通固定任务。')
    }
  }

  return {
    receiptOnly, checkReceipt,
    keys: [...targets.keys(), ...(capacity?.names ?? [])],
    poolNames: capacity?.names,
    resume: capacity?.resume,
    capacity(files, exec) {
      checkSupervisor(exec.agent)
      return roster.serial(() => roster.snapshot(files, exec, { allRoutes: true, receiptOnly: restricted }))
    },
    async place(args, prior, files, exec, persist) {
      const { route } = args
      checkSupervisor(exec.agent)
      if (!targets.has(route) && !capacity?.candidates(route)) throw new Error('该角色没有配置固定路由。查 capacity 核对实际会话和权限，保留待办，继续独立步骤。')
      if (prior.stage !== 'in_progress' && !prior.assignment) throw new Error('待分配任务需处在 in_progress。')
      if (prior.pending_route && prior.pending_route !== route) throw new Error('待派任务须沿用原路线。')
      if (prior.assignment) {
        const a = prior.assignment
        if ((route !== a.route && route !== a.requested_route) || targets.get(a.route) !== a.owner_session) {
          throw new Error('任务已分配，改派按现行交棒规则。')
        }
        return this.assignmentReceipt('assign', prior)
      }
      const select = async () => {
        const selected = capacity ? await capacity.choose(route, files, exec) : route
        const created = args.action === 'start'
        if (!selected && capacity?.candidates(route)) {
          const pending = prior.pending_route ? prior : { ...prior, pending_route: route,
            revision: prior.revision + (created ? 0 : 1), updated_by: supervisorSession, updated_at: new Date().toISOString() }
          if (pending !== prior) await persist(pending)
          return { ...pending, dispatch_status: 'deferred' }
        }
        const owner = targets.get(selected)
        const revision = prior.revision + (created ? 0 : 1)
        const a = assignment(selected, owner, revision)
        if (selected !== route) a.requested_route = route
        const { pending_route, ...base } = prior
        const assigned = created ? { ...base, assignment: a } : revised(base, a, supervisorSession)
        await persist(assigned)
        return this.assignmentReceipt('assign', assigned)
      }
      return capacity?.candidates(route) ? capacity.serial(select) : select()
    },
    notify: config.notifySupervisor ? notify : undefined,
    sendField: adapter.field,
    executionDenial(exec) {
      if (receiptOnly(exec.agent)) {
        const id = exec.agent?.session?.id
        if (restricted.has(id) && verifiedSession(exec.agent, id)) {
          if (['read', 'workspace_session_identity','workspace_request'].includes(exec.name)) return
          if (exec.name === 'workspace_task') {
            try { checkReceipt(exec.agent, exec.arguments); return } catch { /* Deny below. */ }
          }
        }
        return { reason: '核查会话仅允许读取、查询身份和处理已派给本人的固定任务。',
          info: { name: 'WorkspaceTaskRouting', code: 'RECEIPT_ONLY' } }
      }
      const trialExecution = exec.name === 'workspace_comfy_trial'
        && ['fetch', 'run'].includes(exec.arguments?.action)
      if (exec.agent?.session?.id !== supervisorSession || (!trialExecution && !workerTools.has(exec.name))) return
      return {
        reason: `此操作由执行角色完成。主管请用 workspace_task start 指定 route，或读取并派发现有任务。候选角色：${[...targets.keys()].join('、')}。`,
        info: { name: 'WorkspaceTaskRouting', code: 'SUPERVISOR_EXECUTION_DENIED' },
      }
    },
    claim(record, exec) {
      const prior = record.assignment
      const owner = prior?.owner_session
      if (!verifiedSession(exec.agent, owner) || targets.get(prior?.route) !== owner || !prior?.dispatch_call_id) {
        throw new Error('请由已派发任务的指定执行会话领取。')
      }
      if (prior.claimed_at) return record
      if (record.stage !== 'in_progress') throw new Error('请先核对任务的当前状态和停点。')
      return revised(record, { ...prior, claimed_at: new Date().toISOString() }, owner)
    },
    assignmentReceipt(action, record) {
      const assignment = record.assignment
      if (action !== 'assign' || assignment.dispatch_call_id || record.stage !== 'in_progress') return record
      return { ...record, dispatch: {
        [adapter.field]: assignment.owner_session,
        message: `${MESSAGE_PREFIX}${record.task_id}，指令版本 ${assignment.task_revision}`,
        mode: adapter.mode,
      } }
    },
    isDispatch(name, args) {
      return name === 'session_send' && typeof args?.message === 'string' && args.message.startsWith(MESSAGE_PREFIX)
    },
    async checkDispatch(exec, args, target, { recordAttempt = false, beforeRestore = false } = {}) {
      const message = MESSAGE.exec(args.message)
      const recipient = args[adapter.field]
      if (!message || args.mode !== adapter.mode || (args.force_insert !== undefined && args.force_insert !== false) ||
        Object.keys(args).some(name => !sendKeys.has(name)) || !verifiedSession(exec.agent, supervisorSession) ||
        (!beforeRestore && !verifiedSession(target, recipient)) || (beforeRestore && recordAttempt)) {
        throw new Error('固定派单仅接受配置会话的原始排队参数。')
      }
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      if (!beforeRestore) await workspaceFiles(ctx, workspaceRoot, { ...exec, agent: target })
      const existing = await readWorkspaceTask(ctx, files, message[1], exec.signal)
      const assignment = existing.record.assignment
      if (existing.record.stage !== 'in_progress' || assignment?.assigned_by !== supervisorSession ||
        assignment.owner_session !== recipient || targets.get(assignment.route) !== recipient ||
        String(assignment.task_revision) !== message[2]) {
        throw new Error('派单目标、状态或指令版本已变化。读取原任务后核对。')
      }
      if (assignment.dispatch_call_id) throw new Error('已记录派单尝试。请查原投递或领取回执。')
      if (existing.record.revision !== assignment.task_revision) throw new Error('任务版本已变化。读取原任务后核对。')
      if (recordAttempt) {
        const record = revised(existing.record, {
          ...assignment, dispatch_call_id: exec.callId, dispatch_attempted_at: new Date().toISOString(),
        }, supervisorSession)
        await writeWorkspaceTask(ctx, existing.target, record, { kind: 'replaceIfVersion', version: existing.stat.version }, exec)
      }
    },
  }
}
