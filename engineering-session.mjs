import { relative } from 'node:path'
import { restoreRecipient } from './session-approval.mjs'

function requireState(ok, reason) {
  if (!ok) throw new Error(reason)
}

// A profile opt-in allows exactly one named ordinary session in the registered
// workspace. Match the host scheduler's create/restore lifecycle. No RPC client,
// browser credentials, new listener, supervisor request or arbitrary preset.
export function engineeringSession(ctx, {daily, id, issue, active}) {
  const title = '#' + issue + ' · 工程'
  const name = row => row.projections?.values?.title || row.title
  const here = path => typeof path === 'string' && path.length > 0 && relative(daily,path) === ''
  const live = () => ctx.get('agents')?.get(id)
  let bound
  function matches(agent) {
    if (!agent || agent !== bound || live() !== agent || agent.session?.id !== id ||
        ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id)) return false
    const wd = ctx.get('workingDirectory')
    if (wd?.host?.(agent.session) || !here(wd?.get(agent.session))) return false
    const titles = ctx.get('sessionTitle')
    return !titles?.get || titles.get(agent.session)?.title === title
  }
  async function ensure(signal) {
    if (matches(live())) return bound
    bound = undefined
    const registry = ctx.get('workspaceRegistry')
    const controller = ctx.get('sessionController')
    requireState(controller?.create && controller.list && controller.rename,'session_controller_unavailable')
    requireState(registry?.resolveByPath,'workspace_registry_unavailable')
    const ws = await registry.resolveByPath(daily)
    requireState(ws?.id && here(ws.path),'daily_workspace_missing')
    function allowed() {
      signal.throwIfAborted()
      active()
      // Cordis returns a new tracing proxy on each service lookup.
      const current = ctx.get('workspaceRegistry')
      requireState(ctx.get('sessionController')?.create && current &&
        (!current.get || here(current.get(ws.id)?.path)), 'host_changed')
      requireState(!current.archivedSessionIds?.includes(id),'engineer_archived')
    }
    async function lookup() {
      allowed()
      const {items} = await controller.list({},signal)
      allowed()
      requireState(Array.isArray(items) && !items.some(r => r.sessionId !== id && name(r) === title && here(r.cwd)),
        'duplicate_engineer')
      const row = items.find(r => r.sessionId === id)
      if (row) requireState(here(row.cwd) && !row.parentSessionId && row.origin !== 'subagent' &&
        !row.archived && row.formatStatus !== 'migration-required' && ws.sessionIds.includes(id),'wrong_engineer')
      return row
    }
    let row = await lookup()
    if (!row) {
      // A hidden session or a delayed list update is not an invitation to
      // mint a second identity. A lost create reply is reconciled on next wake.
      requireState(!live() && !ws.sessionIds.includes(id),'check_engineer_membership')
      const stored = await ctx.get('sessionPersistence')?.stat?.(id,{signal})
      requireState(!stored,'check_engineer_membership')
      allowed()
      const created = await controller.create({workspaceId:ws.id,sessionId:id})
      requireState(created?.sessionId === id,'session_id_changed')
      row = await lookup()
      requireState(row,'check_engineer_creation')
    }
    if (name(row) !== title) {
      requireState(!name(row) && row.blank && !row.running,'occupied_engineer')
      allowed()
      const renamed = await controller.rename({sessionId:id,title})
      requireState(renamed?.title === title,'check_engineer_title')
    }
    allowed()
    const agent = live() ?? await restoreRecipient(ctx,id,signal)
    allowed()
    bound = agent
    requireState(matches(agent),'check_engineer_identity')
    return agent
  }
  return {ensure,matches,ready:()=>matches(live())}
}
