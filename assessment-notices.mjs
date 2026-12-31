// Keep the notification outcome with the published assessment. The receiver
// reads actual findings from decisions, never from untrusted relay text.
import { readWorkspaceTask, writeWorkspaceTask } from './tasks.mjs'
import { notifyRole, recordNames } from './supervisor-desk.mjs'
import { workspaceFiles } from './workspace.mjs'

export function assessmentNotices(ctx, {repository, worker, reviewer, supervisor, root, daily, active}) {
  const agent = id => ctx.get('agents')?.get(id)
  const available = id => agent(id)?.session?.id === id && !ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id)
  const connected = () => available(supervisor) && available(reviewer) && agent(supervisor).followup
  function valid(r) {
    const pub = r?.github_publication
    return pub?.assessed && !pub.pending && pub.revision === r.revision && pub.comment_id &&
      pub.assistant === supervisor && r.github?.repository === repository && r.github?.job?.assessment &&
      r.github.read_only_inbox && r.assignment?.owner_session === worker && r.stage === 'accepted' &&
      r.github_review?.by === reviewer && r.github_review.accepted && Number.isSafeInteger(r.github.issue_number)
  }
  async function change(files, exec, key, from, to) {
    const {record,target,stat} = await readWorkspaceTask(ctx,files,key,exec.signal)
    if (!valid(record) || record.github_publication.notification !== from) return
    const publication = {...record.github_publication, notification:to}
    await writeWorkspaceTask(ctx,target,{...record,github_publication:publication},
      {kind:'replaceIfVersion',version:stat.version},exec)
    return record.github.issue_number
  }
  async function deliver(files,exec,keys) {
    if (!connected() || agent(reviewer) !== exec.agent) return 'pending'
    const reserved = new Map()
    // Persist uncertainty before the only side effect. Concurrent/reloaded
    // instances cannot auto-retry an attempted or ambiguous delivery.
    for (const key of keys) {
      try {
        const n = await change(files,exec,key,'pending','unknown')
        if (n) reserved.set(key,n)
      } catch { /* Keep the last persisted state for the next digest. */ }
    }
    if (!reserved.size) return 'unknown'
    let status = 'pending'
    if (!exec.signal.aborted && connected() && agent(reviewer) === exec.agent) {
      const ids = [...reserved.values()].map(n=>'#'+n).join('、')
      status = await notifyRole(ctx,exec,supervisor,daily,'工单 '+ids+' 已完成独立复核。请用 workspace_issue_queue decisions 查看实际进展、QA 结论和证据，在主对话简短汇总发现和下一步。不代领，不关闭原需求。')
    }
    if (status !== 'unknown') for (const key of reserved.keys()) {
      try { await change(files,exec,key,'unknown',status) } catch { /* No resend after uncertain storage. */ }
    }
    return status
  }
  async function recover(signal) {
    if (!connected() || signal.aborted) return
    const exec = {agent:agent(reviewer),signal}
    const files = await workspaceFiles(ctx,root,exec)
    const pending = []
    for (const key of await recordNames(ctx,files,'runtime/dsh-governance/tasks',exec)) {
      try {
        const {record} = await readWorkspaceTask(ctx,files,key,signal)
        if (valid(record) && record.github_publication.notification === 'pending') pending.push(key)
      } catch { signal.throwIfAborted() }
    }
    if (pending.length && active()) await deliver(files,exec,pending)
  }
  return {deliver,recover}
}
