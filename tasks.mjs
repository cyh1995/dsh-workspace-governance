import { requireJobProof } from './job-proof.mjs'
import { randomUUID } from 'node:crypto'
import { checkCitations, CITATION, jsonTool, text, workspaceFiles } from './workspace.mjs'
import { foldTaskReads, MAX_REQUIRED_READS, readCheckOwner, readProgress, requiredReadPaths, sameRequiredReads, sessionEvents } from './task-reads.mjs'

const TASK_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u
const STAGES = ['in_progress', 'waiting', 'blocked', 'handoff', 'ready_for_review']
const CHECKPOINT_STAGES = new Set(['waiting', 'blocked', 'ready_for_review'])
const WAIT_REASONS = ['needs_approval', 'needs_input', 'stop_reached']
const CONTINUATIONS = ['can_continue', ...WAIT_REASONS, 'criterion_checked']
const CRITERION_RESULTS = ['met', 'not_met']
const RECORD_LIMIT = 16 * 1024
const TASK_DIRECTORY = 'runtime/dsh-governance/tasks'
export const TRIAL_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u

export async function workspaceTaskPath(ctx, files, id, signal) {
  if (typeof id !== 'string' || !TASK_ID.test(id)) throw new Error('请提供用户指定或交接的任务 ID。')
  const path = `${TASK_DIRECTORY}/${id}.json`
  const entries = await Promise.all(['runtime', 'runtime/dsh-governance', TASK_DIRECTORY, path]
    .map(name => ctx.fs.lstat(name, { cwd: files.cwd }, signal)))
  if (entries.some(entry => entry?.type === 'symlink')) throw new Error('任务记录需使用真实路径。')
  return files.target(path)
}

export async function readWorkspaceTask(ctx, files, id, signal, { optional = false } = {}) {
  const target = await workspaceTaskPath(ctx, files, id, signal)
  const stat = await ctx.fs.stat(target, signal)
  if (!stat && optional) return undefined
  if (stat?.type !== 'file' || stat.size > RECORD_LIMIT) throw new Error('任务记录不存在或大小异常。')
  const bytes = await ctx.fs.readBytes(target, signal, RECORD_LIMIT)
  const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (record?.task_id !== id || !Number.isSafeInteger(record.revision) || record.revision < 1) {
    throw new Error('任务记录的 ID 或版本无效。')
  }
  return { target, stat, record }
}

export async function writeWorkspaceTask(ctx, target, record, intent, exec) {
  const policy = ctx.get('sandboxPolicy')?.resolve({ session: exec.agent?.session })
  if (!policy || !['workspace-write', 'danger-full-access'].includes(policy.mode)) {
    throw new Error('当前会话没有写入任务记录的权限。')
  }
  const content = JSON.stringify(record, null, 2) + '\n'
  if (Buffer.byteLength(content) > RECORD_LIMIT) throw new Error('任务记录超出大小上限，请精简回执。')
  exec.signal.throwIfAborted()
  await ctx.fs.writeText(target, content, intent, exec.signal, policy)
}

export function taskRecoveryService(ctx, workspaceRoot, controlledTools) {
  return {
    async inspect({ agent, turn, events, signal }) {
      const start = events.findLastIndex(event => event.type === 'turn/start' && event.data?.turn === turn)
      if (start < 0 || !events.slice(start + 1).some(event => event.type === 'tool/call' &&
        event.data?.turn === turn && event.data.name === 'workspace_task')) return undefined

      const state = foldTaskReads(events)
      if (state.turn !== turn || !state.binding) return undefined
      const { task_id, revision, required_reads } = state.binding
      const files = await workspaceFiles(ctx, workspaceRoot, { agent, signal })
      const { record } = await readWorkspaceTask(ctx, files, task_id, signal)
      const id = { task_id, revision: record.revision }
      if (record.revision !== revision || !sameRequiredReads(record.required_reads, required_reads) ||
        !readCheckOwner(record, agent.session.id)) return { ...id, status: 'stale' }
      if (record.stage !== 'in_progress' || (record.checkpoint?.stage === record.stage &&
        WAIT_REASONS.includes(record.checkpoint.continuation))) {
        return { ...id, status: 'waiting' }
      }
      const progress = await readProgress(ctx, files, record, state.receipts.get(task_id))
      if (!progress.remaining.length) return { ...id, ...progress, status: 'covered' }
      if (controlledTools.includes('read')) return { ...id, ...progress, status: 'waiting' }
      if (ctx.tools.get && !ctx.tools.get('read', agent)) return { ...id, ...progress, status: 'read_unavailable' }
      const jobs = ctx.get('jobs')?.list?.(agent.session.id) ?? []
      if (jobs.some(job => job.owner === agent.session.id && ['running', 'stopping'].includes(job.status))) {
        return { ...id, ...progress, status: 'background_running' }
      }
      return { ...id, ...progress, status: 'ready' }
    },
  }
}

function taskLinks(previous, incoming) {
  const links = { ...previous }
  for (const [field, pattern] of [['candidate_id', /^[0-9a-f]{12}$/u], ['trial_id', TRIAL_ID]]) {
    const value = incoming?.[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`无效的 ${field}`)
    if (links[field] !== undefined && value !== links[field]) throw new Error(`${field} 已绑定，另一次试验请创建新任务。`)
    links[field] = value
  }
  return Object.keys(links).length ? { links } : {}
}

async function checkTaskCheckpoint(files, subject, stage, checkpoint) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    throw new Error('请填写 checkpoint，说明核对范围、实际观察和下一步。')
  }
  const { scope, observation, continuation, criterion_result } = checkpoint
  const evidence = checkpoint.evidence ?? []
  text(scope, 'checkpoint.scope', 600)
  text(observation, 'checkpoint.observation', 900)
  if (!CONTINUATIONS.includes(continuation) || !Array.isArray(evidence) || evidence.length > 4) {
    throw new Error('checkpoint 需要有效的继续条件，引用最多四条。')
  }
  if (CHECKPOINT_STAGES.has(stage) && continuation === 'can_continue') {
    throw new Error('当前授权内仍有可执行的检查。保持 in_progress，先做该项检查。')
  }
  if (stage === 'ready_for_review') {
    if (scope.trim() !== subject.trim()) {
      throw new Error('验收范围必须与已记录的任务 subject 一致。单条路径的结果可保存在进度或卡点。')
    }
    if (continuation !== 'criterion_checked' || !CRITERION_RESULTS.includes(criterion_result)) {
      throw new Error('提交验收需要记录已检查的验收结果。待验证项先留在进度或卡点。')
    }
  } else if (CHECKPOINT_STAGES.has(stage) && !WAIT_REASONS.includes(continuation)) {
    throw new Error('等待或卡点须说明当前所缺的许可、输入或已到的停点。')
  }
  if (stage === 'ready_for_review' || stage === 'blocked') {
    if (evidence.length === 0) throw new Error('请附一条原始证据的工作区路径、行号和原文。')
  }
  const citations = await checkCitations(files, evidence)
  return { stage, scope, observation, continuation, evidence: citations,
    ...(stage === 'ready_for_review' ? { criterion_result } : {}) }
}

// Recheck the worker's evidence when the supervisor reads the handoff.
// Never persist the observation or promote the task to accepted.
export async function readReceipt(files, record, signal) {
  if (!record.assignment?.claimed_at || record.stage !== 'ready_for_review') return record
  const refs = record.checkpoint?.evidence
  let evidence = 'missing'
  if (record.review_required && record.checkpoint?.stage === record.stage &&
      Array.isArray(refs) && refs.length > 0 && refs.length <= 4) {
    evidence = 'matched'
    try {
      for (const ref of refs) {
        if ((await files.read(ref.path)).sha256 !== ref.sha256) {
          evidence = 'changed'
          break
        }
      }
    } catch {
      signal.throwIfAborted()
      evidence = 'unreadable'
    }
  }
  return { ...record, receipt_check: { revision: record.revision, evidence } }
}

export function taskTool(ctx, workspaceRoot, currentRulesVersion, reviewLinkedTrial, routing, validateUpdate) {
  return jsonTool({
    name: 'workspace_task',
    // Limit only the model-facing view. Keep the persisted record and receipt checks intact.
    present(args, value) {
      if (args?.action !== 'read' || args.brief !== true || !value?.task_id || !value.stage) return value
      const { task_id, revision, stage, stop, progress, next, updated_at, assignment, pending_route,
        subject, review_required, receipt_check } = value
      return { brief: true, task_id, revision, subject, stage, stop, progress, next, updated_at,
        pending_route, route: assignment?.route, claimed_at: assignment?.claimed_at,
        review_required, receipt_check }
    },
    description: '按任务 ID 保存或恢复进度。重要任务可启用 review_required。用 required_reads 登记已授权的必读文件，普通 read 的实际结果用于核对。续接时用 bind 绑定当前回合。',
    properties: {
      brief: { type: 'boolean', description: '仅查进度用 read + brief=true。领取、续做、验收读完整原单。' },
      action: { type: 'string', enum: ['start', 'read', 'update', 'bind', ...(routing ? ['assign', 'claim'] : []), ...(routing?.notify ? ['notify'] : []), ...(routing?.capacity ? ['capacity'] : [])] },
      ...(routing ? { route: { type: 'string', enum: routing.keys, description: 'start 或 assign 时选择已配置的执行角色' } } : {}),
      task_id: { type: 'string' },
      revision: { type: 'integer', minimum: 1, description: 'claim、assign、update、bind、notify 均须传原单 read 返回的最新 revision，不是消息里的指令版本' },
      subject: { type: 'string', description: '新任务的确切对象' },
      goal: { type: 'string', description: '新任务目标' },
      stop: { type: 'string', description: '新任务从用户指令中核对的停点' },
      stage: { type: 'string', enum: STAGES },
      progress: { type: 'string', description: '当前进度和可查的证据出处' },
      next: { type: 'string', description: '下一项检查或等待条件' },
      review_required: { type: 'boolean', description: '为重要任务启用卡点和验收回执，也可在旧任务上启用' },
      acceptance: { type: 'string', description: '启用时记录原任务的验收标准' },
      required_reads: {
        type: 'array', minItems: 1, maxItems: MAX_REQUIRED_READS,
        items: { type: 'string' },
        description: '仅在明确需要读取这些文件时登记。填写工作区相对路径；可在 start 或原执行会话首次 update 时设置。',
      },
      links: {
        type: 'object', additionalProperties: false,
        properties: { candidate_id: { type: 'string' }, trial_id: { type: 'string' } },
        description: '首次绑定简报候选和本地试验；同一个项目任务的绑定保持固定。',
      },
      checkpoint: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', description: '实际验证的范围。请求整项验收时使用本任务的 subject' },
          observation: { type: 'string', description: '按证据说明实际观察或当前等待原因' },
          continuation: { type: 'string', enum: CONTINUATIONS },
          criterion_result: { type: 'string', enum: CRITERION_RESULTS, description: '按记录的验收标准检查后的结果' },
          evidence: { type: 'array', items: CITATION },
        },
        required: ['scope', 'observation', 'continuation'],
      },
    },
    required: ['action'],
    async execute(args, exec) {
      const session = exec.agent?.session
      const { signal } = exec
      if (args.required_reads !== undefined && !['start', 'update'].includes(args.action)) {
        throw new Error('required_reads 随 start 或首次 update 登记。')
      }
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      if (args.action === 'capacity' && routing?.capacity) return routing.capacity(files, exec)
      const limited = routing?.receiptOnly(exec.agent)
      if (limited) routing.checkReceipt(exec.agent, args)
      const creating = args.action === 'start'
      const id = creating ? randomUUID() : args.task_id
      let target
      let prior
      let intent = { kind: 'createIfAbsent' }
      if (creating) {
        target = await workspaceTaskPath(ctx, files, id, signal)
        for (const key of ['subject', 'goal', 'stop']) text(args[key], key, 600)
        prior = { task_id: id, revision: 0, subject: args.subject, goal: args.goal, stop: args.stop }
      } else {
        const existing = await readWorkspaceTask(ctx, files, id, signal)
        target = existing.target
        prior = existing.record
        if (limited) routing.checkReceipt(exec.agent, args, prior)
        if (args.action === 'read') return readReceipt(files, prior, signal)
        if (args.revision === undefined) throw new Error('请先用 workspace_task read 读取原单，再传最新 revision。')
        if (prior.revision !== args.revision) throw new Error('任务已更新，请先读取新版本。')
        intent = { kind: 'replaceIfVersion', version: existing.stat.version }
      }
      if (args.action === 'notify') {
        if (prior.github) throw new Error('工作单不走固定派单通知。')
        if (!routing?.notify || Object.keys(args).some(key => !['action', 'task_id', 'revision'].includes(key))) {
          throw new Error('任务通知未启用或参数不符。仅传原任务 ID 和当前版本。')
        }
        return routing.notify(files, prior, exec)
      }
      if (args.action === 'assign' || args.action === 'claim') {
        if (prior.github) throw new Error('GitHub 工作单使用 workspace_issue_queue 领取。')
        if (!routing) throw new Error('当前 profile 未配置固定派单。')
        if (args.action === 'assign') return routing.place(args, prior, files, exec,
          record => writeWorkspaceTask(ctx, target, record, intent, exec))
        const record = routing.claim(prior, exec)
        if (record !== prior) await writeWorkspaceTask(ctx, target, record, intent, exec)
        return routing.assignmentReceipt(args.action, record)
      }
      if (args.action === 'bind') {
        if (!prior.required_reads || !readCheckOwner(prior, session.id)) {
          throw new Error('仅已登记必读文件任务的执行会话可以绑定。')
        }
        return prior
      }
      if (args.action !== 'start' && args.action !== 'update') throw new Error('未知的工作区任务操作。')
      if (prior.stage === 'accepted') throw new Error('此工作单已验收。后续工作请独立登记。')
      if (prior.assignment && (prior.assignment.owner_session !== session.id || !prior.assignment.claimed_at)) {
        throw new Error('已派单任务由指定执行会话领取后更新。')
      }
      if (prior.required_reads && !readCheckOwner(prior, session.id)) {
        throw new Error('由任务的执行会话更新已登记必读文件的任务。')
      }
      if (prior.github) {
        if (!validateUpdate) throw new Error('工作单队列未启用。')
        await validateUpdate(prior, exec)
      }
      text(args.progress, 'progress', 2000)
      text(args.next, 'next', 800)
      const stage = args.stage ?? (creating ? 'in_progress' : prior.stage)
      if (!STAGES.includes(stage)) throw new Error('任务阶段无效。')
      let readChecks = {}
      if (prior.required_reads) {
        if (args.required_reads !== undefined) throw new Error('必读文件已登记。请为不同的文件清单创建新任务。')
        readChecks = { required_reads: prior.required_reads, read_check_owner: prior.read_check_owner }
      } else if (args.required_reads !== undefined) {
        if (!creating && !prior.assignment && prior.updated_by !== session.id) {
          throw new Error('请由原执行会话为已有任务登记必读文件。')
        }
        await requiredReadPaths(ctx, files, args.required_reads)
        readChecks = { required_reads: args.required_reads, read_check_owner: session.id }
      }
      if (stage === 'ready_for_review' && readChecks.required_reads) {
        const receipts = foldTaskReads(sessionEvents(session)).receipts.get(id)
        const progress = await readProgress(ctx, files, readChecks, receipts)
        if (progress.remaining.length > 0) throw new Error('还有必读文件缺少成功读取的工具回执。')
      }
      const links = taskLinks(prior.links, args.links)
      const linkedTrial = reviewLinkedTrial && links.links?.trial_id
      const needsReview = linkedTrial || prior.review_required === true || args.review_required === true
      let review = {}
      if (needsReview) {
        const acceptance = prior.acceptance ?? args.acceptance
        text(acceptance, 'acceptance', 600)
        const checkpoint = args.checkpoint || CHECKPOINT_STAGES.has(stage)
          ? await checkTaskCheckpoint(files, prior.subject, stage, args.checkpoint) : prior.checkpoint
        review = { review_required: true, acceptance, ...(checkpoint ? { checkpoint } : {}) }
      }
      if (prior.github?.job && stage === 'ready_for_review') requireJobProof(prior, review.checkpoint?.evidence)
      if (linkedTrial && stage === 'ready_for_review' && review.checkpoint?.criterion_result === 'met') {
        if (!prior.links?.trial_id) throw new Error('先绑定试验，再收集同一次运行的产物回执。')
        review.trial_execution = await reviewLinkedTrial(prior, exec)
      }
      const record = {
        ...(prior.pending_route ? { pending_route: prior.pending_route } : {}),
        ...(prior.assignment ? { assignment: prior.assignment } : {}),
        ...(prior.github ? { github: prior.github } : {}),
        ...(prior.github && prior.github_review ? { github_review: prior.github_review } : {}),
        ...(prior.github && prior.github_publication ? { github_publication: prior.github_publication } : {}),
        task_id: id, revision: prior.revision + 1, subject: prior.subject, goal: prior.goal, stop: prior.stop,
        stage, progress: args.progress, next: args.next, updated_by: session.id,
        ...links,
        updated_at: new Date().toISOString(), rules_version: currentRulesVersion(),
        ...review,
        ...readChecks,
      }
      if (creating && args.route !== undefined) {
        if (!routing) throw new Error('当前 profile 未配置固定派单。')
        return routing.place(args, record, files, exec,
          assigned => writeWorkspaceTask(ctx, target, assigned, intent, exec))
      }
      const persist = () => writeWorkspaceTask(ctx, target, record, intent, exec)
      if (routing?.resume && !prior.github && prior.assignment && prior.stage !== 'in_progress' && stage === 'in_progress') {
        await routing.resume(prior.assignment.owner_session, files, exec, persist)
      } else await persist()
      if (!record.github && routing?.notify && record.assignment?.claimed_at && CHECKPOINT_STAGES.has(stage)) {
        try { return await routing.notify(files, record, exec) }
        catch {
          signal.throwIfAborted()
          return { ...record, notification_error: '任务已写入。通知状态待核实，先 read 原单，不重复 update。' }
        }
      }
      return record
    },
  })
}
