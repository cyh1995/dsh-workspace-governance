import { randomUUID } from 'node:crypto'
import { jsonTool, text, workspaceFiles } from './workspace.mjs'

const TASK_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u
const STAGES = ['in_progress', 'waiting', 'blocked', 'handoff', 'ready_for_review']
const RECORD_LIMIT = 16 * 1024

export function taskTool(ctx, workspaceRoot, currentRulesVersion) {
  return jsonTool({
    name: 'workspace_task',
    description: '在本工作区按任务 ID 保存和恢复任务进度。用已读取版本更新，供本工作区内跨会话交接。',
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
      const record = {
        task_id: id, revision: prior.revision + 1, subject: prior.subject, goal: prior.goal, stop: prior.stop,
        stage, progress: args.progress, next: args.next, updated_by: session.id,
        updated_at: new Date().toISOString(), rules_version: currentRulesVersion(),
      }
      signal.throwIfAborted()
      await fs.writeText(target, JSON.stringify(record, null, 2) + '\n', intent, signal, policy)
      return record
    },
  })
}
