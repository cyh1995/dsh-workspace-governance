import { isDeepStrictEqual } from 'node:util'
import { BRIEF, generalEnabled, assessmentSources, backlogItems, intakeJob, intakeRules } from './issue-intake.mjs'
// Opt-in jobs reuse the inbox's ownership, optimistic versions, QA and publication.
// Neither a label nor prose supplies a command, a path or a grant.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { writeWorkspaceTask } from './tasks.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const levels = { review: 1, cpu: 2, patch: 3, trial: 4, operation: 5 }
const outside = (root, path) => {
  const s = relative(realpathSync(root), path)
  return isAbsolute(s) || s.startsWith('..' + sep)
}
const namePattern = /^[a-z][a-z0-9_-]{0,31}$/u
export const JOB_LABEL = 'dsh:job'

// Body size affects presentation only. Store issue data outside the bounded
// task record. Never use text from GitHub as a path or a shell argument.
export const longIssue = issue => JSON.stringify(issue.body).length > 900
async function captureIssue(ctx,files,exec,snapshot,record,brief) {
  const {issue,discussion=[]} = snapshot
  const policy = ctx.get('sandboxPolicy')?.resolve({session:exec.agent.session})
  if (!['workspace-write','danger-full-access'].includes(policy?.mode)) throw new Error('没有写入核查记录的权限。')
  const prefix = 'checks/issue-' + record.task_id + '-' + record.revision
  async function keep(name,body) {
    const path = prefix + name
    for (const part of ['checks',path]) {
      if ((await ctx.fs.lstat(part,{cwd:files.cwd},exec.signal))?.type === 'symlink') throw new Error('核查记录路径重定向。')
    }
    const file = await files.target(path)
    const stat = await ctx.fs.stat(file,exec.signal)
    if (!stat) await ctx.fs.writeText(file,body,{kind:'createIfAbsent'},exec.signal,policy)
    else if (stat.type !== 'file') throw new Error('核查记录路径冲突。')
    const saved = await files.read(path)
    if (saved.sha256 !== sha(body)) throw new Error('原单快照与当前版本不符。')
    return {path,sha256:saved.sha256}
  }
  const source = await keep('.txt',[issue.title,issue.body ?? '',
    ...discussion.map(c=>'GitHub comment '+c.id+'\n'+c.body)].join('\n\n'))
  if (!brief) return source
  const receipt = await keep('-result.txt','Issue #'+issue.number+' '+record.github.plan_revision+'\n'+
    source.path+' '+source.sha256+'\n')
  return {...receipt,revision:record.revision,materials:{[source.path]:source.sha256}}
}

export function managedJobs(ctx, root, inboxRoot, config) {
  const file = config.jobPolicyFile
  if (file === undefined) return
  if (!config.readOnlyInbox || !config.inboxWorkspaceRoot || !isAbsolute(file) ||
      !['python', 'python3'].includes(config.jobPython ?? 'python')) {
    throw new Error('受管任务需要双目录队列、外部策略文件和受支持的 Python。')
  }
  const running = new Set()
  function policy() {
    const stat = lstatSync(file)
    const real = realpathSync(file)
    if (!stat.isFile() || stat.size > 65536 || !outside(root, real) || !outside(inboxRoot, real)) {
      throw new Error('受管策略必须位于两个工作区之外。')
    }
    const raw = readFileSync(real)
    const p = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/u, ''))
    if (p.schema !== 1 || p.repository !== config.repository || p.worker !== config.autoClaimWorkers[0] ||
        !/^[0-9a-f]{64}$/u.test(p.runner) || !p.jobs || typeof p.jobs !== 'object' || Array.isArray(p.jobs) ||
        realpathSync(p.inbox) !== realpathSync(inboxRoot) || realpathSync(p.root) !== realpathSync(root)) {
      throw new Error('任务策略的仓库、会话或目录不匹配。')
    }
    return { p, hash: sha(raw) }
  }
  function intake(issue) {
    const {p} = policy()
    return { name:intakeJob(p, issue, config.approverIds, config), pin:backlogItems(p).find(r => r.issue === issue.number) }
  }
  function shortlist() {
    const {p} = policy()
    if (!intakeRules(p).length && !generalEnabled(p,config)) return
    return issue => issue.number >= p.intake.fromIssue && intakeJob(p, issue, config.approverIds, config)
  }
  function backlog() {
    return backlogItems(policy().p)
  }
  // Only a verified pair in the very same opt-in review batch gets the shorter interval.
  function batch(p) {
    const minutes = p.backlog?.continueMinutes
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return
    const pins = backlogItems(p)
    if (pins.length < 2) return
    return { minutes, pins, key:sha(JSON.stringify([p.runner,p.worker,p.intake,pins])) }
  }
  function continuation(prior) {
    const job = prior?.github?.job
    if (!job?.batch || !prior.github_publication?.assessed || job.level !== 1 || !job.assessment) return
    const current = batch(policy().p)
    if (current?.key === job.batch) return current
  }
  function resolve(issue, revision, discussion) {
    const ordinary = !issue.labels.some(l => l.name === JOB_LABEL)
    const { p, hash } = policy()
    const name = ordinary ? intakeJob(p, issue, config.approverIds, config) : /^\[job:([a-z][a-z0-9_-]{0,31})\] /u.exec(issue.title)?.[1]
    if (!name || !config.approverIds.includes(issue.user?.id)) return
    if (ordinary && name === BRIEF) {
      const binding = sha(JSON.stringify([name,p.repository,p.worker,p.root,p.inbox,revision,discussion]))
      return {name,level:1,ordinary,binding,hash,brief:true}
    }
    if (p.enabled !== true || !Object.hasOwn(p.jobs, name)) return
    const recipe = p.jobs[name]
    const level = Object.hasOwn(levels, recipe?.kind) && levels[recipe.kind]
    if (ordinary && level > 2) return
    if (!level || recipe.enabled !== true || (recipe.issue != null && recipe.issue !== issue.number) ||
        (recipe.version != null && recipe.version !== revision)) return
    if (level >= 4 && (recipe.issue !== issue.number || recipe.version !== revision ||
        !(Date.parse(recipe.expires) > Date.now()))) return
    const pin = ordinary && backlogItems(p).find(r => r.issue === issue.number)
    const binding = sha(JSON.stringify([p.runner, p.worker, p.root, p.inbox, name, recipe,
      ...(ordinary ? [p.intake] : []), ...(pin ? [pin] : []),...(discussion ? [discussion] : [])]))
    return { name, level, binding, hash, runner: p.runner, ordinary, pin, batchKey:pin && batch(p)?.key }
  }
  function authorize(issue, plan, approval) {
    const job = resolve(issue, plan.revision,plan.discussion)
    // An explicit pause, edited approval or stale version takes precedence over class grants.
    if (!job || (job.ordinary && (job.name !== plan.assessment || !isDeepStrictEqual(job.pin,plan.backlog))) ||
        !['awaiting_approval','ready'].includes(approval.state)) return { state: 'job_not_authorized' }
    const { name, level, binding } = job
    const grant = { name, level, binding, ...(job.ordinary ? { assessment:true } : {}),
      ...(job.brief ? { brief:true } : {}), ...(job.pin ? { source:job.pin.source } : {}), ...(job.batchKey ? { batch:job.batchKey } : {}) }
    return { ...approval, state:'ready', actor:'policy:' + name, job:grant }
  }
  function status() {
    const { p } = policy()
    const enabledBatch = batch(p)
    return { enabled: p.enabled === true, general_intake:generalEnabled(p,config), backlog:backlogItems(p).map(r=>r.issue),
      ...(enabledBatch ? {backlog_continue_minutes:enabledBatch.minutes} : {}),
      intake: intakeRules(p).map(r => r.job), jobs: Object.keys(p.jobs).filter(k =>
      namePattern.test(k) && p.jobs[k]?.enabled === true && Object.hasOwn(levels, p.jobs[k].kind)) }
  }
  async function run(found, snapshot, args, exec, files, recheck) {
    const { record, target, stat } = found
    const job = record.github.job
    const current = resolve(snapshot.issue, record.github.plan_revision,snapshot.plan.discussion)
    if (!job || job.binding !== current?.binding || record.stage !== 'in_progress' ||
        exec.agent.session.id !== record.assignment.owner_session || record.github.issue_number !== args.issue ||
        config.autoClaimWorkers[0] !== exec.agent.session.id) throw new Error('仅本人已领取的当前受管任务可以执行。')
    if (job.result) return { status: 'completed', result: job.result, revision: record.revision }
    const edits = args.edits
    if (edits !== undefined && (job.level !== 3 || !Array.isArray(edits) || !edits.length || edits.length > 6 ||
        edits.some(e => !e || typeof e.path !== 'string' || typeof e.before !== 'string' || !e.before ||
          typeof e.after !== 'string' || Object.keys(e).length !== 3))) throw new Error('仅 L3 接受非空精确替换列表。')
    if (current.brief) {
      if (!job.brief || !job.assessment || job.level !== 1) throw new Error('只读核查绑定不匹配。')
      await recheck()
      const result = await captureIssue(ctx,files,exec,snapshot,record,true)
      await recheck()
      const updated = {...record,revision:record.revision+1,updated_at:new Date().toISOString(),
        github:{...record.github,job:{...job,result}}}
      await writeWorkspaceTask(ctx,target,updated,{kind:'replaceIfVersion',version:stat.version},exec)
      return {status:'completed',revision:updated.revision,result,
        next:'只完成原单取证。读回执及原文，各引用一行。列出可复现步骤、验收条件、实施人和待验证项，不声称已修复。'}
    }
    const request = { name: job.name, issue: args.issue, task: record.task_id, revision: record.revision,
      version: record.github.plan_revision, policy: current.hash, file, edits }
    const payload = Buffer.from(JSON.stringify(request)).toString('base64url')
    if (payload.length > 6800) throw new Error('单次修改过大，请缩小变更。')
    const shell = ctx.get('shell')
    const sandboxPolicy = ctx.get('sandboxPolicy')?.resolve({ session: exec.agent.session })
    const cwd = ctx.fs.processPathFromHostPath(root)
    if (!cwd || !shell?.resolve || !shell?.execute || ctx.get('workingDirectory')?.host?.(exec.agent.session) ||
        !['workspace-write','danger-full-access'].includes(sandboxPolicy?.mode)) throw new Error('缺本地受管执行环境。')
    if (running.has(record.task_id)) throw new Error('执行中，请查原任务。')
    running.add(record.task_id)
    try {
      await recheck()
      if (policy().hash !== current.hash || sha(readFileSync(join(root, 'tools', 'issue_job.py'))) !== current.runner) {
        throw new Error('执行器或策略已变更。')
      }
      exec.signal.throwIfAborted()
      const issueText = job.assessment && !current.pin && (longIssue(snapshot.issue) || snapshot.discussion?.length) ?
        await captureIssue(ctx,files,exec,snapshot,record,false) : undefined
      const spec = shell.resolve({ command: (config.jobPython ?? 'python') + ' -I -B -X utf8 tools/issue_job.py run ' + payload,
        workdir: cwd, sandboxPolicy, signal: exec.signal, stdoutMaxBytes: 32768, timeoutMs: 240000 })
      const r = await (await shell.execute(spec)).result()
      if (r.aborted || r.timedOut || r.stdout?.truncated || r.exitCode !== 0) {
        throw new Error('执行结果不明，核对原任务的本地回执，禁止手动重放。')
      }
      const result = JSON.parse(r.stdout.text)
      if (result.task !== record.task_id || result.revision !== record.revision ||
          !['passed','pending','blocked','source','failed'].includes(result.status)) throw new Error('执行回执不匹配。')
      if (result.status !== 'passed') return result
      const path = 'checks/job-' + record.task_id + '-' + record.revision + '/result.txt'
      const proof = await files.read(path)
      if (proof.sha256 !== result.sha256 || !proof.content.startsWith('PASS ' + current.name + ' ' + record.task_id + ' ' + record.revision + '\n')) {
        throw new Error('实际执行证据不匹配。')
      }
      await recheck()
      const receipt = { path, sha256: proof.sha256, revision: record.revision }
      if (issueText) receipt.issue_text = issueText
      if (job.assessment) receipt.materials = await assessmentSources(job, files, path, proof.content)
      if (job.level === 3) {
        if (!/^[a-f0-9]{40}$/u.test(result.commit)) throw new Error('缺少分支提交。')
        receipt.commit = result.commit
        receipt.pushed = result.pushed === true
      }
      const updated = { ...record, revision: record.revision + 1, updated_at: new Date().toISOString(),
        github: { ...record.github, attention:undefined, job: { ...job, result: receipt } } }
      await writeWorkspaceTask(ctx, target, updated, { kind: 'replaceIfVersion', version: stat.version }, exec)
      return { status: 'completed', revision: updated.revision, result: receipt, next: 'read 回执及材料，按新 revision 提交，证据必须包含 result.txt。' }
    } finally { running.delete(record.task_id) }
  }
  function describe(issue, revision) {
    const job = resolve(issue, revision)
    const { p, hash } = policy()
    if (job?.level !== 5 || hash !== job.hash) throw new Error('操作授权已变。')
    const recipe = p.jobs[job.name]
    return 'L5 #' + issue.number + ' · ' + job.name + ' · ' + recipe.operation + ' · ' + recipe.target +
      ' · ' + recipe.summary + ' · SHA256 ' + recipe.sha256 + ' · ' + revision
  }
  return { general:()=>generalEnabled(policy().p,config), authorize, status, run, describe, intake, shortlist, backlog, continuation }
}
