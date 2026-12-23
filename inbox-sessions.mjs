import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

function contains(root, path) {
  const diff = relative(root, path)
  return !isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep)
}

// Only explicitly designated, ordinary sessions in the daily host can opt in.
// The task store, slot, input material and policy stay outside the daily workspace.
export function inboxSessions(ctx, daily, config, routing) {
  if (config?.inboxWorkspaceRoot === undefined) return
  const root = config.inboxWorkspaceRoot
  if (!daily || config.readOnlyInbox !== true || typeof root !== 'string' || !isAbsolute(root) ||
      !statSync(root).isDirectory()) throw new Error('固定会话需要独立的只读队列工作目录。')
  const dir = realpathSync(root)
  const main = realpathSync(daily)
  if (contains(dir, main) || contains(main, dir)) throw new Error('队列工作区与日常工作区不能重叠。')
  const workers = Object.values(config.routes ?? {}).flat()
  const reviewer = config.reviewerSession
  const roles = new Map([[workers[0], '接单'], [reviewer, '验收']])
  const reserved = [config.supervisorSession, routing?.supervisorSession, ...Object.values(routing?.routes ?? {})]
  if (workers.length !== 1 || roles.size !== 2 || !reviewer || reserved.some(id => roles.has(id))) {
    throw new Error('固定接单和验收会话必须独立，不可兼任主管或日常路由。')
  }

  function dedicated(agent) {
    return roles.has(agent?.session?.id)
  }
  function deny(exec) {
    if (!dedicated(exec.agent)) return
    const session = exec.agent.session
    if (ctx.get('agents')?.get(session.id) === exec.agent) {
      if (exec.name !== 'read') return
      // The built-in read tool is not scoped by workspaceFiles. Check its actual local target.
      try {
        const wd = ctx.get('workingDirectory')
        const file = exec.arguments?.file_path
        if (!wd.host?.(session) && typeof file === 'string' && file &&
            realpathSync(wd.get(session)) === dir &&
            contains(dir, realpathSync(resolve(dir, file)))) return
      } catch { /* missing or unresolvable path */ }
    }
    return { reason: '固定队列会话仅可读取独立目录内的材料。', info: { code: 'INBOX_SCOPE' } }
  }

  // A title is a display hint, never the source of a claim or a reason to repeat a write.
  function display(exec, number, state) {
    const session = exec.agent?.session
    const role = roles.get(session?.id)
    if (!role || !Number.isSafeInteger(number) || number < 1 || !state) return
    try {
      if (ctx.get('agents')?.get(session.id) !== exec.agent) return
      const titles = ctx.get('sessionTitle')
      if (!titles?.get || !titles.rename) return
      const previous = titles.get(session)?.title
      const title = '#' + number + ' · ' + role + ' · ' + state
      if (previous === title) return
      // Renaming the session by hand opts it out until the operator restores its base name.
      if (previous !== 'Issue · ' + role &&
          !new RegExp('^#[1-9][0-9]* · ' + role + ' · (已领取|续办|已提交|等待|受阻|复核中|已退回|待发布|待用户批准|已核查|已关闭)$', 'u').test(previous)) return
      titles.rename(session, title)
    } catch {
      ctx.logger.warn?.('Issue 会话标题未更新，原任务结果仍有效。')
    }
  }
  function decorate(tool, runtime) {
    return { ...tool, async execute(args, exec) {
      const value = await tool.execute(args, exec)
      if (!dedicated(exec.agent)) return value
      if (tool.name === 'workspace_task') {
        if (args.action === 'update' && value.github?.read_only_inbox) {
          if (value.stage === 'ready_for_review') await runtime?.submitted(value, exec)
          display(exec, value.github.issue_number, { ready_for_review: '已提交', waiting: '等待', blocked: '受阻' }[value.stage])
        }
      } else if (value.status === 'assessed' && args.action === 'publish') {
        display(exec, args.issue, '已核查')
      } else if (value.status === 'pending_user' && args.action === 'publish') {
        // QA can recommend closure, but the final decision belongs to the user.
        display(exec, args.issue, '待用户批准')
      } else if (value.task?.github?.read_only_inbox) {
        display(exec, value.task.github.issue_number, {
          claimed: '已领取', resume: '续办', review: '复核中', returned: '已退回',
          accepted: '待发布', awaiting_publish: '待发布', blocked: '受阻',
        }[value.status])
      }
      return value
    } }
  }
  function split(normal, isolated) {
    return { ...normal, execute: (args, exec) =>
      (dedicated(exec.agent) ? isolated : normal).execute(args, exec) }
  }
  return { root, deny, decorate, split, dedicated }
}
