import { readWorkspaceTask } from './tasks.mjs'
import { jsonTool, text, workspaceFiles } from './workspace.mjs'

const STEP_KEY = /^[a-z][a-z0-9-]{0,31}$/u

function stepPlan(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 8) {
    throw new Error('请按依赖顺序提供 1–8 个子任务。')
  }
  const known = new Set()
  return raw.map(step => {
    if (typeof step?.key !== 'string' || !STEP_KEY.test(step.key) || known.has(step.key)) {
      throw new Error('子任务 key 必须唯一，由英文字母、数字或连字符组成。')
    }
    text(step.subject, '子任务标题', 120)
    text(step.description, '子任务说明与验收', 1200)
    const after = step.after ?? []
    if (!Array.isArray(after) || new Set(after).size !== after.length || after.some(key => !known.has(key))) {
      throw new Error('依赖必须引用同一计划中已列出的子任务。')
    }
    known.add(step.key)
    return { ...step, after }
  })
}

function taskView(task) {
  return { id: task.id, subject: task.subject, status: task.status, revision: task.revision,
    owner: task.ownerName ?? task.ownerId ?? null, blocked_by: task.blockedBy, ready: task.ready }
}

export function teamTool(ctx, workspaceRoot) {
  const planning = new Set()
  return jsonTool({
    name: 'workspace_team',
    description: '把现有项目任务拆成原生 Team 看板的子任务，或读该任务当前分工。创建看板只记录计划；需要派单时走宿主审批。',
    properties: {
      action: { type: 'string', enum: ['status', 'prepare'] },
      task_id: { type: 'string' },
      steps: {
        type: 'array', minItems: 1, maxItems: 8,
        items: {
          type: 'object', additionalProperties: false, required: ['key', 'subject', 'description'],
          properties: {
            key: { type: 'string' }, subject: { type: 'string' }, description: { type: 'string' },
            after: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    required: ['action', 'task_id'],
    async execute(args, exec) {
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      const { record } = await readWorkspaceTask(ctx, files, args.task_id, exec.signal)
      const caller = exec.agent
      const teams = ctx.get('agentTeams')
      const subagents = ctx.get('subagents')
      const unavailable = hint => ({ task_id: record.task_id, status: 'team_unavailable', hint })
      if (!teams?.isEnabled || !teams.listTasks || !subagents?.rootOf) {
        return unavailable('当前 profile 未加载原生 Agent Team 服务。')
      }
      let root
      try {
        root = subagents.rootOf(caller)
        if (!teams.isEnabled(caller)) return unavailable('在根会话打开 Use Agent Teams。')
      } catch (error) {
        if (error?.code !== 'UNAUTHORIZED') throw error
        return unavailable('当前会话没有可访问的 Team 根会话。')
      }
      const prefix = `workspace_task=${record.task_id} step=`
      const related = () => teams.listTasks(caller).filter(task => task.description.startsWith(prefix))
      if (args.action === 'status') {
        return { task_id: record.task_id, status: 'team_ready', tasks: related().map(taskView) }
      }
      if (args.action !== 'prepare' || caller !== root) throw new Error('请由 Team 根会话创建项目分工。')
      const mode = ctx.get('sandboxPolicy')?.resolve({ session: caller.session })?.mode
      if (!['workspace-write', 'danger-full-access'].includes(mode)) throw new Error('当前会话没有创建看板计划的权限。')
      if (!teams.createTask) return unavailable('当前 Team 服务不支持创建任务。')

      const steps = stepPlan(args.steps)
      const key = `${root.id}/${record.task_id}`
      if (planning.has(key)) throw new Error('同一任务正在编制分工，先查询已有看板。')
      planning.add(key)
      try {
        const saved = new Map()
        for (const task of related()) {
          const step = task.description.split('\n', 1)[0].slice(prefix.length)
          if (saved.has(step)) throw new Error('看板中有重复的项目子任务，请人工核对。')
          saved.set(step, task)
        }
        const intended = new Set(steps.map(step => step.key))
        if ([...saved.keys()].some(step => !intended.has(step))) {
          throw new Error('已有分工包含其他步骤，请读取原计划和状态。')
        }
        for (const step of steps) {
          const present = saved.get(step.key)
          if (!present) continue
          const description = `${prefix}${step.key}\n${step.description}`
          const blockedBy = step.after.map(dep => saved.get(dep)?.id)
          if (blockedBy.includes(undefined) || present.subject !== step.subject || present.description !== description ||
              [...present.blockedBy].sort().join(',') !== blockedBy.sort().join(',')) {
            throw new Error(`步骤 ${step.key} 已存在且内容不同，先读取并核对现有分工。`)
          }
        }
        for (const step of steps) {
          exec.signal.throwIfAborted()
          if (saved.has(step.key)) continue
          saved.set(step.key, await teams.createTask(caller, {
            subject: step.subject, description: `${prefix}${step.key}\n${step.description}`,
            blockedBy: step.after.map(dep => saved.get(dep).id), writeScopes: [],
          }, exec.signal))
        }
        return { task_id: record.task_id, status: 'team_ready', tasks: steps.map(step => taskView(saved.get(step.key))) }
      } finally {
        planning.delete(key)
      }
    },
  })
}
