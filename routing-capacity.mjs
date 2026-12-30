import { readWorkspaceTask } from './tasks.mjs'
import { workspaceFiles } from './workspace.mjs'

// A pool selects an existing concrete route. It never grants a session a new role.
export function routingCapacity(ctx, root, targets, pools) {
  if (pools !== undefined && (!pools || typeof pools !== 'object' || Array.isArray(pools) || !Object.keys(pools).length)) {
    throw new Error('taskRouting.pools 需要至少一组候选角色。')
  }
  const groups = new Map()
  const managed = new Map()
  for (const [name, routes] of Object.entries(pools ?? {})) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(name) || targets.has(name) ||
        !Array.isArray(routes) || !routes.length || routes.some(key => !targets.has(key)) ||
        new Set(routes.map(key => targets.get(key))).size !== routes.length) {
      throw new Error('每个池需使用独立名称，并指定已登记且会话互异的固定角色。')
    }
    groups.set(name, [...routes])
    for (const key of routes) managed.set(targets.get(key), [])
  }
  // A roster query covers the full profile. Placement and resume still use
  // only configured pools, even if a fixed route has no active work.
  const registered = new Map()
  for (const [key, id] of targets) {
    managed.get(id)?.push(key)
    if (!registered.has(id)) registered.set(id, [])
    registered.get(id).push(key)
  }

  // Only placement is serialized. Task execution and independent hosts are not locked.
  let tail = Promise.resolve()
  function serial(fn) {
    const result = tail.then(fn)
    tail = result.then(() => {}, () => {})
    return result
  }

  // Only skip inactive records when the host confirms an unchanged file version.
  const inactive = new Map()
  async function snapshot(files, exec, { allRoutes = false, receiptOnly } = {}) {
    const { signal } = exec
    const members = allRoutes ? registered : managed
    const slots = new Map([...members].map(([id, routes]) => [id, {
      routes, active: [], pooled: managed.has(id), receipt_only: receiptOnly?.has(id) ?? false,
    }]))
    const pending = []
    const directory = 'runtime/dsh-governance/tasks'
    for (const path of ['runtime', 'runtime/dsh-governance', directory]) {
      const info = await ctx.fs.lstat(path, { cwd: files.cwd }, signal)
      if (info && info.type !== 'directory') throw new Error('任务目录异常，请核对真实路径。')
    }
    const dir = await files.target(directory)
    const entries = await ctx.fs.stat(dir, signal) ? await ctx.fs.listDir(dir, signal) : []
    const ids = entries.filter(e => /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.json$/u.test(e.name))
      .filter(e => e.type !== 'file' || e.version === undefined || inactive.get(e.name) !== e.version)
      .map(e => e.name.slice(0, -5))
    // Read from the same versioned task files used for claim and update, including after restart.
    for (let i = 0; i < ids.length; i += 8) {
      const batch = await Promise.all(ids.slice(i, i + 8).map(id => readWorkspaceTask(ctx, files, id, signal)))
      for (const { record: r, stat } of batch) {
        if (r.stage !== 'in_progress') {
          if (!['accepted', 'ready_for_review', 'waiting', 'blocked', 'handoff'].includes(r.stage)) {
            throw new Error('任务阶段不明，请核对 ' + r.task_id)
          }
          inactive.set(r.task_id + '.json', stat.version)
          continue
        }
        const info = { task_id: r.task_id, revision: r.revision }
        if (!r.assignment && r.pending_route) pending.push({ ...info, route: r.pending_route })
        const slot = slots.get(r.assignment?.owner_session)
        if (slot) slot.active.push({ ...info, state: r.assignment.claimed_at ? 'claimed' :
          r.assignment.dispatch_call_id ? 'sent_or_attempted' : 'reserved' })
      }
    }
    for (const [id, slot] of slots) {
      const agent = ctx.get('agents')?.get(id)
      if (ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id)) slot.state = 'archived'
      else if (slot.active.length) slot.state = 'occupied'
      else if (!agent || agent.session?.id !== id) slot.state = 'offline'
      else {
        try { await workspaceFiles(ctx, root, { ...exec, agent }) }
        catch { signal.throwIfAborted(); slot.state = 'wrong_workspace'; continue }
        slot.state = agent.status === 'running' || agent.inbox?.nextTurn?.length ||
          agent.inbox?.nextStep?.length ? 'busy' : agent.status === 'idle' ? 'idle' : 'unknown'
      }
    }
    return { scope: 'taskRouting', workers: [...slots.values()], pools: Object.fromEntries(groups), pending }
  }

  function candidates(route) {
    if (groups.has(route)) return groups.get(route)
    if (managed.has(targets.get(route))) return [route]
  }

  return {
    names: [...groups.keys()], serial, snapshot, candidates,
    resume(owner, files, exec, persist) {
      if (!managed.has(owner)) return persist()
      return serial(async () => {
        const { workers } = await snapshot(files, exec)
        if (workers.find(w => w.routes.includes(managed.get(owner)[0])).active.length) {
          throw new Error('原执行会话已接其他工作，先核对占用再恢复。')
        }
        return persist()
      })
    },
    async choose(route, files, exec) {
      const keys = candidates(route)
      if (!keys) return route
      const { workers } = await snapshot(files, exec)
      return keys.find(key => workers.some(w => w.state === 'idle' && w.routes.includes(key)))
    },
  }
}
