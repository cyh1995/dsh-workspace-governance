import { randomUUID } from 'node:crypto'
import { checkCitations, CITATION, jsonTool, text, workspaceFiles } from './workspace.mjs'

const TASK_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u
const STAGES = ['in_progress', 'waiting', 'blocked', 'handoff', 'ready_for_review']
const CHECKPOINT_STAGES = new Set(['waiting', 'blocked', 'ready_for_review'])
const WAIT_REASONS = ['needs_approval', 'needs_input', 'stop_reached']
const CONTINUATIONS = ['can_continue', ...WAIT_REASONS, 'criterion_checked']
const CRITERION_RESULTS = ['met', 'not_met']
const RECORD_LIMIT = 16 * 1024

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

export function taskTool(ctx, workspaceRoot, currentRulesVersion) {
  return jsonTool({
    name: 'workspace_task',
    description: '按任务 ID 保存或恢复进度。重要迁移和排查可启用 review_required，记录验收标准、卡点与可核对的回执。',
    properties: {
      action: { type: 'string', enum: ['start', 'read', 'update'] },
      task_id: { type: 'string' },
      revision: { type: 'integer', minimum: 1, description: '更新时提供上次读到的版本' },
      subject: { type: 'string', description: '新任务的确切对象' },
      goal: { type: 'string', description: '新任务目标' },
      stop: { type: 'string', description: '新任务从用户指令中核对的停点' },
      stage: { type: 'string', enum: STAGES },
      progress: { type: 'string', description: '当前进度和可查的证据出处' },
      next: { type: 'string', description: '下一项检查或等待条件' },
      review_required: { type: 'boolean', description: '为重要任务启用卡点和验收回执，也可在旧任务上启用' },
      acceptance: { type: 'string', description: '启用时记录原任务的验收标准' },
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
      const { fs } = ctx
      const session = exec.agent?.session
      const { signal } = exec
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      const creating = args.action === 'start'
      const id = creating ? randomUUID() : args.task_id
      if (typeof id !== 'string' || !TASK_ID.test(id)) throw new Error('请提供交接或用户指定的任务 ID。')
      const parents = ['runtime', 'runtime/dsh-governance', 'runtime/dsh-governance/tasks']
      const path = `${parents.at(-1)}/${id}.json`
      const entries = await Promise.all([...parents, path].map(
        name => fs.lstat(name, { cwd: files.cwd }, signal),
      ))
      if (entries.some(entry => entry?.type === 'symlink')) throw new Error('任务记录目录和文件需使用真实路径。')
      const target = await files.target(path)
      let prior
      let intent = { kind: 'createIfAbsent' }
      if (creating) {
        for (const key of ['subject', 'goal', 'stop']) text(args[key], key, 600)
        prior = { task_id: id, revision: 0, subject: args.subject, goal: args.goal, stop: args.stop }
      } else {
        const stat = await fs.stat(target, signal)
        if (stat?.type !== 'file' || stat.size > RECORD_LIMIT) throw new Error('任务记录不存在或大小异常。')
        const bytes = await fs.readBytes(target, signal, RECORD_LIMIT)
        prior = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
        if (prior?.task_id !== id || !Number.isSafeInteger(prior.revision) || prior.revision < 1) {
          throw new Error('任务记录的 ID 或版本无效。')
        }
        if (args.action === 'read') return prior
        if (prior.revision !== args.revision) throw new Error('任务已更新，请先读取新版本。')
        intent = { kind: 'replaceIfVersion', version: stat.version }
      }
      const policy = ctx.get('sandboxPolicy')?.resolve({ session })
      if (!policy || !['workspace-write', 'danger-full-access'].includes(policy.mode)) {
        throw new Error('当前会话没有写入任务记录的权限。')
      }
      text(args.progress, 'progress', 2000)
      text(args.next, 'next', 800)
      const stage = args.stage ?? (creating ? 'in_progress' : prior.stage)
      if (!STAGES.includes(stage)) throw new Error('任务阶段无效。')
      const needsReview = prior.review_required === true || args.review_required === true
      let review = {}
      if (needsReview) {
        const acceptance = prior.acceptance ?? args.acceptance
        text(acceptance, 'acceptance', 600)
        const checkpoint = args.checkpoint || CHECKPOINT_STAGES.has(stage)
          ? await checkTaskCheckpoint(files, prior.subject, stage, args.checkpoint) : prior.checkpoint
        review = { review_required: true, acceptance, ...(checkpoint ? { checkpoint } : {}) }
      }
      const record = {
        task_id: id, revision: prior.revision + 1, subject: prior.subject, goal: prior.goal, stop: prior.stop,
        stage, progress: args.progress, next: args.next, updated_by: session.id,
        updated_at: new Date().toISOString(), rules_version: currentRulesVersion(),
        ...review,
      }
      const content = JSON.stringify(record, null, 2) + '\n'
      if (Buffer.byteLength(content) > RECORD_LIMIT) throw new Error('任务记录超出大小上限，请精简回执。')
      signal.throwIfAborted()
      await fs.writeText(target, content, intent, signal, policy)
      return record
    },
  })
}
