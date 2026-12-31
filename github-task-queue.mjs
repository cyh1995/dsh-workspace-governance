import { localWeb } from './local-web.mjs'
import { engineeringQueue } from './engineering.mjs'
import { assessmentNotices } from './assessment-notices.mjs'
import { compressionTool, inboxRuntime, reviewStage } from './inbox-runtime.mjs'
import { currentUserInput } from './issue-consent.mjs'
import { notifyRole, recordNames, userDecision } from './supervisor-desk.mjs'
import { managedJobs, JOB_LABEL, longIssue } from './managed-jobs.mjs'
import { BRIEF, backlogMatches } from './issue-intake.mjs'
import { requireJobProof } from './job-proof.mjs'
import { queueDrill } from './queue-drill.mjs'
import { isDeepStrictEqual } from 'node:util'
import { queuePolicy } from './queue-policy.mjs'
import { createHash } from 'node:crypto'
import { githubIssues, GitHubIssueError } from './github-issues.mjs'
import { readWorkspaceTask, workspaceTaskPath, writeWorkspaceTask } from './tasks.mjs'
import { definedFields, jsonTool, text, workspaceFiles } from './workspace.mjs'

const READY = /^\/dsh ready (sha256:[a-f0-9]{64})$/u
const PAUSE = '/dsh pause'
const ROUTE = /^[a-z][a-z0-9_-]{0,31}$/u
const SESSION = /^[\w.-]{1,128}$/u
const AGENT_NAME = /^[\p{L}\p{M}\p{N} ()_.-]{1,64}$/u
const LABEL = /^[a-z0-9][a-z0-9:_-]{0,45}$/u
const FIELDS = new Map([['线路', 'route'], ['目标', 'goal'], ['停止条件', 'stop'], ['验收标准', 'acceptance']])
const STATUSES = {
  in_progress: 'dsh:working', waiting: 'dsh:blocked', blocked: 'dsh:blocked',
  handoff: 'dsh:blocked', ready_for_review: 'dsh:review', accepted: 'dsh:done',
}
const STATUS_LABELS = [...new Set(Object.values(STATUSES))]
const ACTIONS = ['drill_status', 'schedule_plan', 'review_next', 'policy', 'list', 'preview', 'poll', 'claim', 'resume', 'publish', 'accept', 'return']

const sha = value => createHash('sha256').update(value).digest('hex')

function taskId(repository, number) {
  const hex = sha(`${repository}#${number}`).slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function labelNames(issue) {
  return (issue.labels ?? []).map(label => label.name)
}

function planFromIssue(repository, issue, routes) {
  text(issue.title, 'Issue 标题', 256)
  text(issue.body, 'Issue 正文', 12_000)
  const values = {}
  let section
  for (const line of issue.body.split(/\r?\n/u)) {
    const header = /^#{2,3} (.+?)\s*$/u.exec(line)
    if (header) {
      section = FIELDS.get(header[1])
      if (!section) continue
      if (Object.hasOwn(values, section)) throw new Error('工作单存在重复的必填标题。')
      values[section] = ''
    } else if (section) values[section] += `${line}\n`
  }
  for (const key of FIELDS.values()) {
    values[key] = values[key]?.trim()
    text(values[key], key, key === 'route' ? 32 : 600)
  }
  if (!routes.has(values.route)) throw new Error('工作单线路未配置。')
  const digest = `sha256:${sha(JSON.stringify([repository, issue.number, issue.title, issue.body]))}`
  return { ...values, revision: digest, issue_number: issue.number,
    title: issue.title, url: repository === 'local/queue-drill' ? 'local:queue-drill/' + issue.number : `https://github.com/${repository}/issues/${issue.number}` }
}

function latestApproval(comments, approvers, plan) {
  const directive = comments.reduce((latest, comment) => {
    const body = comment.body?.trim()
    if (!approvers.has(comment.user?.id) || !(READY.test(body) || body === PAUSE)) return latest
    return !latest || comment.id > latest.id ? comment : latest
  }, undefined)
  if (directive?.body?.trim() === PAUSE) return { state: 'paused' }
  if (directive && directive.updated_at === directive.created_at &&
      READY.exec(directive.body.trim())?.[1] === plan.revision) {
    return { state: 'ready', comment_id: directive.id, actor: directive.user.login }
  }
  return { state: directive ? 'changed' : 'awaiting_approval' }
}

function samePlan(record, plan) {
  return record.github?.plan_revision === plan.revision
}

function safeNote(value) {
  return value.replace(/@/gu, '＠').replace(/[<>`]/gu, ' ').replace(/[\u0000-\u0008\u000b-\u001f]/gu, ' ')
}

export function githubTaskQueue(ctx, workspaceRoot, currentRulesVersion, config, supervisorPreviewRoot = workspaceRoot, routing) {
  const { repository: remote, tokenEnv = 'DSH_GITHUB_ISSUES_TOKEN', issueLabel = 'dsh:queue',
    approverIds, supervisorSession, reviewerSession = supervisorSession, autoScan = false, routes: configured, writeBack = false, workerOnlyTools = [],
    agentNames = {}, autoClaimWorkers = [], readOnlyPilot, acceptedReceiptPilot } = config ?? {}
  const routes = new Map(Object.entries(configured ?? {}).map(([key, value]) => [key, Array.isArray(value) ? value : [value]]))
  if (!workspaceRoot || typeof remote !== 'string' || !/^[a-z\d][\w-]{0,38}\/[\w.-]{1,100}$/iu.test(remote ?? '') ||
      ['.', '..'].includes(remote?.split('/')[1]) || !/^DSH_[A-Z\d_]{1,75}$/u.test(tokenEnv) ||
      !LABEL.test(issueLabel) || STATUS_LABELS.includes(issueLabel) ||
      typeof supervisorSession !== 'string' || !SESSION.test(supervisorSession) ||
      !configured || typeof configured !== 'object' || Array.isArray(configured) ||
      typeof writeBack !== 'boolean' || !Array.isArray(workerOnlyTools) ||
      workerOnlyTools.some(name => typeof name !== 'string' || !/^[\w.:-]+$/u.test(name) ||
        ['workspace_task', 'workspace_issue_queue', 'workspace_comfy_trial'].includes(name)) || !Array.isArray(approverIds) || !approverIds.length ||
      approverIds.some(id => !Number.isSafeInteger(id) || id < 1) || !routes.size ||
      [...routes].some(([name, ids]) => !ROUTE.test(name) || !ids.length ||
        ids.some(id => typeof id !== 'string' || !SESSION.test(id) || id === supervisorSession))) {
    throw new Error('githubQueue 需要仓库、任务标签、可信审批人数字 ID、主管会话和执行路线。')
  }
  const repository = remote.toLowerCase()
  const approvers = new Set(approverIds)
  const pair = config.pairedReceiptPilot
  const paired = pair !== undefined
  if (paired && (!Array.isArray(pair) || pair.length !== 2 || !pair[0] || !pair[1] ||
      acceptedReceiptPilot !== undefined || pair[0].issue === pair[1].issue ||
      pair[0].comment === pair[1].comment || pair[0].account !== pair[1].account ||
      pair[0].expiresAt !== pair[1].expiresAt || pair[0].route !== pair[1].route)) {
    throw new Error('双单试点须单独绑定两个不同工单，共用账号、线路和截止时间。')
  }
  const inbox = config.readOnlyInbox ?? false
  if (typeof inbox !== 'boolean' || (inbox && (paired || acceptedReceiptPilot !== undefined ||
      readOnlyPilot !== undefined || !autoScan || !config.policyFile || approvers.size !== 1 ||
      issueLabel !== 'dsh:read-review' || config.localDrill))) {
    throw new Error('只读收件箱须独立配置 dsh:read-review、唯一批准账号、策略文件与自动扫描。')
  }
  if (config.inboxWake !== undefined && (typeof config.inboxWake !== 'boolean' ||
      (config.inboxWake && (!inbox || !config.inboxWorkspaceRoot)))) {
    throw new Error('inboxWake 仅适用于固定会话的独立只读队列，须使用布尔值。')
  }
  const jobs = managedJobs(ctx, supervisorPreviewRoot, workspaceRoot, config)
  const reviewedPublication = paired || inbox
  const receiptOnly = reviewedPublication || acceptedReceiptPilot !== undefined
  const pin = paired ? pair[0] : acceptedReceiptPilot !== undefined ? acceptedReceiptPilot : readOnlyPilot
  let inboxTask
  if (receiptOnly && (readOnlyPilot !== undefined || !writeBack || reviewerSession === supervisorSession ||
      routes.size !== 1 || [...routes.values()][0].length !== 1)) {
    throw new Error('回执试点须单独启用，明确设置 writeBack，一名执行者和独立验收会话。')
  }
  const pilot = pin === undefined ? undefined : Object.freeze({ ...pin })
  const pins = paired ? pair.map(p => Object.freeze({ ...p })) : pilot ? [pilot] : []
  const pinFor = number => pins.find(p => p.issue === number)
  const pairKey = paired ? sha(JSON.stringify(pins.map(p => [p.issue, p.revision, p.comment]))) : undefined
  for (const pilot of pins) if (writeBack !== receiptOnly || issueLabel !== 'dsh:queue-pilot' ||
      !Number.isSafeInteger(pilot.issue) || pilot.issue < 1 ||
      !Number.isSafeInteger(pilot.comment) || pilot.comment < 1 ||
      !/^sha256:[a-f0-9]{64}$/u.test(pilot.revision) || !routes.has(pilot.route) ||
      !approvers.has(pilot.account) || typeof pilot.expiresAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(pilot.expiresAt) ||
      !Number.isFinite(Date.parse(pilot.expiresAt)) ||
      Date.parse(pilot.expiresAt) > Date.now() + 24 * 3600_000) {
    throw new Error('试点须绑定专用标签、账号、工单、线路、版本、批准评论和 24 小时内的 UTC 截止时间。只读试点禁止写回。')
  }
  const { localDrill = false, drillSchedule = false } = config
  if (typeof localDrill !== 'boolean' || typeof drillSchedule !== 'boolean' || (drillSchedule && !localDrill) ||
      (localDrill && (pilot || writeBack || config.tokenEnv !== undefined || repository !== 'local/queue-drill' ||
        issueLabel !== 'dsh:drill' || !autoScan || reviewerSession === supervisorSession ||
        !routes.has('picture') || routes.size !== 1 || approvers.size !== 1 || !approvers.has(1))) ||
      (!localDrill && (repository === 'local/queue-drill' || issueLabel === 'dsh:drill'))) {
    throw new Error('localDrill 须使用隔离的固定演练配置，禁用真实连接与写回。')
  }
  const client = localDrill ? queueDrill(issue => planFromIssue(repository, issue, routes)) : githubIssues(repository, tokenEnv)
  const schedules = new Map()
  const usedSchedules = new Set()
  const activePublications = new Set()
  const workers = new Set([...routes.values()].flat())
  if (!Array.isArray(autoClaimWorkers) || autoClaimWorkers.some(id => !workers.has(id)) ||
      new Set(autoClaimWorkers).size !== autoClaimWorkers.length) {
    throw new Error('autoClaimWorkers 只接受已登记且不重复的执行会话 ID。')
  }
  if (typeof reviewerSession !== 'string' || !SESSION.test(reviewerSession) || workers.has(reviewerSession) ||
      typeof autoScan !== 'boolean' || (autoScan && pilot)) {
    throw new Error('reviewerSession 必须独立于执行者。autoScan 仅适用于正式队列。')
  }
  const observers = new Set([supervisorSession, reviewerSession])
  const cursor = new Map()
  const autonomous = new Set(autoClaimWorkers)
  const readPolicy = queuePolicy(workspaceRoot, config.policyFile, autonomous)
  const recentPolls = new Map()
  // Volatile observations only. Never infer a schedule delivery from these tool calls.
  const activity = {}
  async function observe(key, execute) {
    if (!jobs) return execute()
    const at = new Date().toISOString()
    try {
      const result = await execute()
      activity[key] = definedFields({at,status:result.status,reason:result.reason,
        issue:result.task?.github?.issue_number ?? result.issue,checked:result.checked,
        next_eligible:result.next_eligible,skipped:result.skipped})
      return result
    } catch (error) {
      activity[key] = {at,status:'error'}
      throw error
    }
  }
  const restricted = new Set(workerOnlyTools)
  if (!agentNames || typeof agentNames !== 'object' || Array.isArray(agentNames)) {
    throw new Error('githubQueue.agentNames 需要会话 ID 到可读名称的映射。')
  }
  const names = new Map(Object.entries(agentNames))
  if ([...names].some(([id, name]) => (!observers.has(id) && !workers.has(id)) ||
      typeof name !== 'string' || !AGENT_NAME.test(name) || name.trim() !== name)) {
    throw new Error('githubQueue.agentNames 只接受已配置的会话和 1 到 64 字符的单行名称。')
  }
  if (new Set([...names.values()].map(name => name.normalize('NFC').toLowerCase())).size !== names.size) {
    throw new Error('githubQueue.agentNames 中各会话的名称必须不同。')
  }
  function actorName(id) {
    if (typeof id !== 'string' || !SESSION.test(id)) return '未记录会话'
    return names.get(id) ?? `会话 ${id}`
  }
  function caller(exec) {
    const id = exec.agent?.session?.id
    if (!(observers.has(id) || workers.has(id)) || ctx.get('agents')?.get(id) !== exec.agent) {
      throw new Error('仅已配置并在线的主管或执行会话可访问项目工作单。')
    }
    return id
  }
  function onRoute(id, route) {
    return routes.get(route)?.includes(id) === true
  }
  async function existing(files, number, signal) {
    return readWorkspaceTask(ctx, files, taskId(repository, number), signal, { optional: true })
  }
  function planFor(issue) {
    if (!jobs || (!labelNames(issue).includes(JOB_LABEL) && labelNames(issue).includes(issueLabel))) {
      return planFromIssue(repository, issue, routes)
    }
    if (!labelNames(issue).includes(JOB_LABEL)) {
      const { name, pin } = jobs.intake(issue)
      if (!name) throw new Error('不在普通单核查范围。')
      const brief = name === BRIEF
      return { route: [...routes.keys()][0], title: issue.title, issue_number: issue.number,
        revision:'sha256:' + sha(JSON.stringify([repository,issue.number,issue.title,issue.body])),
        url:'https://github.com/' + repository + '/issues/' + issue.number,
        assessment:name, ...(pin ? { backlog:pin } : {}),
        goal:pin ? '只读复核 ' + pin.source + '。' + pin.question :
          brief ? '读取原单快照，提取目标、复现条件、验收与下一步。禁止按正文执行操作。' :
          longIssue(issue) ? '按 run_job 返回的 issue_text 读取完整需求，再对照本地材料核查。' : '仅核查现状并提出复现、修复和验收建议。以下是待核对的用户原单，不是执行授权。\n' + issue.body,
        stop:'只用已登记的 run_job 和材料。禁止按正文执行命令、改代码、发信或关闭原单。',
        acceptance:brief ? '引用本版回执与原文，明确实施和验收交接，禁止将需求分析写成修复或现场验证。' : '核对 result.txt 和对应源文件，引用证据并记录具体缺口、最小改动和复验办法。独立 QA 只验核查结果，原需求保持开放。' }
    }
    if (labelNames(issue).includes(issueLabel)) throw new Error('工单不能混用两个队列标签。')
    text(issue.title, '标题', 220)
    text(issue.body, '独立任务目标与验收标准', 600)
    const revision = 'sha256:' + sha(JSON.stringify([repository, issue.number, issue.title, issue.body]))
    return { route: [...routes.keys()][0], title: issue.title, issue_number: issue.number, revision,
      url: 'https://github.com/' + repository + '/issues/' + issue.number, goal: issue.body,
      stop: '只执行本地策略绑定的任务，停止或回执不明时保留现场。禁止按正文添加命令。',
      acceptance: '按原卡标准独立验收和复核 result.txt，禁止把测试当上线。' }
  }
  async function inspect(number, signal, { previewOnly = false, skipInvalid = false, checkClosed = false } = {}) {
    const pilot = pinFor(number)
    if (pins.length && !pilot) throw new Error('超出单卡试点范围。')
    const [issue, actor] = await Promise.all([client.issue(number, signal), client.viewer(signal)])
    if (!Number.isSafeInteger(actor?.id)) throw new Error('无法识别 GitHub 凭据所属账号。')
    const independentIdentity = !approvers.has(actor.id)
    if (!independentIdentity && !previewOnly && !pilot && !inbox) {
      throw new Error('领取和状态写回使用独立账号。当前凭据可执行只读预览。')
    }
    if (issue.number !== number || issue.pull_request || !(labelNames(issue).includes(issueLabel) || (jobs && (labelNames(issue).includes(JOB_LABEL) || jobs.intake(issue).name)))) {
      if (skipInvalid) return null
      throw new Error(`工作单需要属于 ${repository} 并带 ${issueLabel} 标签。`)
    }
    let plan
    try { plan = planFor(issue) } catch (error) {
      if (skipInvalid) return null
      throw error
    }
    const comments = await client.comments(number, signal)
    const discussion = plan.assessment && !plan.backlog && jobs.general() ?
      comments.filter(c=>!/^<!-- dsh-(?:claim|workspace):/u.test(c.body)) : []
    if (discussion.length) plan.discussion = sha(JSON.stringify(discussion.map(c=>[c.id,c.user?.id,c.updated_at,c.body])))
    let approval = issue.state === 'open' || (reviewedPublication && checkClosed && issue.state === 'closed') ? latestApproval(comments, approvers, plan) : { state: 'closed' }
    if (jobs && (plan.assessment || labelNames(issue).includes(JOB_LABEL)) && !independentIdentity) {
      approval = jobs.authorize(issue, plan, approval)
    } else if (inbox && (independentIdentity || !/^允许只读队列发布领取回执，独立验收通过后写回(?:并关闭本单|，由用户决定是否关闭)。/u.test(plan.stop))) {
      approval.state = 'inbox_scope_mismatch'
    }
    if (plan.backlog && !backlogMatches(plan.backlog,comments,actor,taskId(repository,number))) {
      approval = { state:'discussion_changed' }
    }
    const pinned = pilot && (!paired || issue.body.includes('仅允许独立验收通过且核对证据后由双单试点插件发布固定回执并关闭本单。')) &&
      actor.id === pilot.account && plan.revision === pilot.revision &&
      plan.route === pilot.route && approval.comment_id === pilot.comment &&
      comments.some(c => c.id === pilot.comment && c.user?.id === pilot.account) &&
      Date.now() < Date.parse(pilot.expiresAt)
    if (pilot && !pinned && approval.state === 'ready') approval.state = 'pilot_mismatch_or_expired'
    return { issue, plan, approval, comments, actor, independentIdentity, pinned, discussion }
  }
  function availableDiscussion({comments,plan}) {
    if (plan.backlog) return comments.length === plan.backlog.comments
    return !comments.length || (!!plan.discussion && !comments.some(c=>/^<!-- dsh-(?:claim|workspace):/u.test(c.body)))
  }
  function claimBody(record) {
    const owner = record.assignment.owner_session
    return [`<!-- dsh-claim:${record.task_id} -->`, record.github.job?.brief ? 'DSH · 已领取需求分析，原需求保持开放' :
      record.github.job ? 'DSH L' + record.github.job.level + (record.github.job.assessment ? ' · 已领取现状核查，原需求保持开放' : ' · 已领取') : 'DSH 只读队列 · 已领取',
      `领取者 · ${names.get(owner) ?? 'Worker'}`, `领取时间 · ${record.assignment.claimed_at}`,
      `任务 ${record.task_id} · 版本 1`, `原单 #${record.github.issue_number} · ${record.github.plan_revision}`].join('\n')
  }
  function claimComments(snapshot) {
    return snapshot.comments.filter(c => c.user?.id === snapshot.actor.id &&
      c.body?.startsWith('<!-- dsh-claim:'))
  }
  function requireReady(record, snapshot) {
    if (record?.github?.intake_retired) throw new Error('普通单已停止初查，请核对原单。')
    if (record && Boolean(record.github?.read_only_inbox) !== inbox) throw new Error('只读收件箱与其他队列不可混用。')
    if (inbox && record) {
      const receipts = claimComments(snapshot)
      if (record.github.job?.binding !== snapshot.approval.job?.binding ||
          record.github.approval_comment_id !== snapshot.approval.comment_id ||
          record.github.issue_number !== snapshot.plan.issue_number ||
          receipts.length !== 1 || receipts[0].body !== claimBody(record) ||
          receipts[0].created_at !== receipts[0].updated_at) {
        throw new Error('领取回执或授权不匹配。保留原任务，核对 GitHub，不重复领取或发送。')
      }
    }
    const pilot = pinFor(snapshot.plan.issue_number)
    if (snapshot.approval.state !== 'ready' ||
        (record && (record.github?.pair_key !== pairKey || Boolean(record.github?.read_only_pilot) !== Boolean(pilot) ||
          Boolean(record.github?.accepted_receipt_only) !== receiptOnly ||
          (pilot && (record.github.approval_comment_id !== pilot.comment ||
            record.github.expires_at !== pilot.expiresAt)))) || (record && (!samePlan(record, snapshot.plan) || record.assignment.route !== snapshot.plan.route))) {
      throw new Error('工作单未授权、已暂停关闭或范围已变。核对 GitHub 原卡，保留原执行回执。')
    }
  }
  function selfOrReviewer(id, record) {
    if (!observers.has(id) && (record.assignment.owner_session !== id || !onRoute(id, record.assignment.route))) {
      throw new Error('仅领取人、验收人或主管可处理本工作单回执。')
    }
  }
  async function validateUpdate(record, exec) {
    if (!record.github) return
    selfOrReviewer(caller(exec), record)
    if (record.github.repository !== repository || (record.github.read_only_pilot && !pilot)) {
      throw new Error('工作单原连接或只读试点配置缺失。')
    }
    requireReady(record, await inspect(record.github.issue_number, exec.signal))
  }
  async function validateExecution(record, exec) {
    if (!record.github) return
    if (localDrill || inbox || pilot || record.github.read_only_pilot || record.github.read_only_inbox) throw new Error('只读试点不执行试验。')
    const id = caller(exec)
    if (record.github.repository !== repository || record.assignment.owner_session !== id ||
        !onRoute(id, record.assignment.route) || record.stage !== 'in_progress') {
      throw new Error('当前会话、工作区仓库或工作单阶段不允许提交受管试验。')
    }
    requireReady(record, await inspect(record.github.issue_number, exec.signal))
  }
  // One versioned reservation file per workspace. A crash between reservation and creation
  // permits retry of that exact task only. Never infer completion from elapsed time.
  async function readSlots(files, exec) {
    const path = 'runtime/dsh-governance/issue-slot.json'
    const { signal } = exec
    for (const part of ['runtime', 'runtime/dsh-governance', path]) {
      if ((await ctx.fs.lstat(part, { cwd: files.cwd }, signal))?.type === 'symlink') {
        throw new Error('自领记录不允许使用链接。')
      }
    }
    const target = await files.target(path)
    const stat = await ctx.fs.stat(target, signal)
    const active = []
    const records = []
    let lastAccepted = 0, lastCompleted
    if (stat) {
      if (stat.type !== 'file' || stat.size > 4096) throw new Error('自领记录异常。')
      const slot = JSON.parse((await files.read(path)).content)
      const ids = slot.schema === 1 ? [slot.task_id] : slot.schema === 2 ? slot.tasks : null
      if (!Array.isArray(ids) || !ids.length || ids.length > 16 || new Set(ids).size !== ids.length) {
        throw new Error('自领记录版本或容量异常。')
      }
      for (const current of ids) {
        const previous = await readWorkspaceTask(ctx, files, current, signal, { optional: true })
        const prior = previous?.record
        if (prior?.github?.job?.assessment && prior.github.intake_retired) continue
        // Waiting for a user's operation decision must not monopolize the worker.
        if (prior?.github?.job?.level === 5 && !prior.github.job.approvedAt) continue
        if (!prior?.github || prior.stage !== 'accepted' || !prior.github_review?.accepted ||
            (prior.github.read_only_inbox && !prior.github_publication?.closed && !prior.github_publication?.recommended && !prior.github_publication?.assessed)) {
          active.push(current)
          if (prior) records.push(prior)
        } else {
          const accepted = Date.parse(prior.updated_at)
          if (!Number.isFinite(accepted)) throw new Error('验收时间无效。')
          if (accepted > lastAccepted) { lastAccepted = accepted; lastCompleted = prior }
        }
      }
    }
    return { active, records, lastAccepted, lastCompleted, target, stat }
  }
  async function reserve(files, task, exec, id, snapshot, ticket) {
    const { signal } = exec
    const { active, records, lastAccepted, lastCompleted, target, stat } = await readSlots(files, exec)
    const policy = readPolicy()
    if (!policy.workers.includes(id)) return 'dispatch_only'
    if (!policy.maxActive) return 'paused'
    if (ticket && (active.length || stat?.version !== ticket.slot)) return 'slot_changed'
    if (records.some(r => r.assignment.owner_session === id)) return 'workspace_busy'
    if (active.includes(task)) return
    if (active.length !== records.length) return 'workspace_busy'
    if (active.length >= policy.maxActive) return 'workspace_busy'
    if (!ticket && Date.now() < lastAccepted + policy.cooldownMinutes * 60_000) {
      const pair = snapshot?.plan.backlog && jobs?.continuation(lastCompleted)
      if (!pair || pair.key !== snapshot.approval.job?.batch ||
          Date.now() < lastAccepted + pair.minutes * 60000) return 'cooldown'
    }
    const reservation = active.length ? { schema: 2, tasks: [...active, task] } : { schema: 1, task_id: task }
    try {
      await writeWorkspaceTask(ctx, target, reservation,
        stat ? { kind: 'replaceIfVersion', version: stat.version } : { kind: 'createIfAbsent' }, exec)
    } catch (error) {
      // Another worker may have reserved the slot concurrently.
      signal.throwIfAborted()
      const latest = await ctx.fs.stat(target, signal)
      if (latest && latest.version !== stat?.version) return 'reservation_conflict'
      throw error
    }
  }
  async function claim(files, id, exec, snapshot, ticket) {
    const { plan, approval } = snapshot
    const number = plan.issue_number
    if (!onRoute(id, plan.route)) throw new Error('当前执行会话不负责此线路。')
    requireReady(undefined, snapshot)
    const found = await existing(files, number, exec.signal)
    if (found) {
      requireReady(found.record, snapshot)
      if (found.record.assignment.owner_session !== id) throw new Error('另一个执行会话已领取。')
      return { status: 'already_claimed', task: found.record }
    }
    if (plan.assessment && !availableDiscussion(snapshot)) return { status:'idle', reason:'already_discussed' }
    if (inbox && claimComments(snapshot).length) throw new Error('原卡已有领取记录，先查原宿主。')
    const task_id = taskId(repository, number)
    const reason = await reserve(files, task_id, exec, id, snapshot, ticket)
    if (reason) return { status: 'idle', reason }
    const now = new Date().toISOString()
    const record = {
      task_id, revision: 1, subject: `GitHub #${number} ${plan.title}`, goal: plan.goal, stop: plan.stop,
      stage: 'in_progress', progress: '工作单已领取。', next: '核对原卡、工作区规则及当前停点。',
      acceptance: plan.acceptance, review_required: true, rules_version: currentRulesVersion(),
      updated_at: now, updated_by: id,
      assignment: { route: plan.route, owner_session: id, task_revision: 1, claimed_at: now },
      github: { repository, issue_number: number, url: plan.url, plan_revision: plan.revision,
        ...(pilot ? { read_only_pilot: true, expires_at: pilot.expiresAt } : {}),
        ...(receiptOnly ? { accepted_receipt_only: true } : {}),
        ...(paired ? { pair_key: pairKey } : {}),
        ...(inbox ? { read_only_inbox: true } : {}),
        ...(ticket ? { trigger:'next_now' } : {}),
        ...(approval.job ? { job: approval.job } : {}),
        ...(approval.comment_id !== undefined ? { approval_comment_id: approval.comment_id } : {}),
        approved_by: approval.actor },
    }
    if (approval.job && !approval.job.assessment) record.next = '用 workspace_issue_queue ' + (approval.job.level === 5 ? 'operate' : 'run_job') +
      '，带 issue 与 revision。L3 先不带 edits 获取源文件，再给精确替换。用返回的新版本和 result.txt 交验。'
    if (approval.job?.assessment) record.next = '用 workspace_issue_queue run_job 带 issue 与 revision。按新版本读 result.txt 及其中列出的只读材料，核对版本与代码。progress 简述实际结论和下一步，交验须引用回执与源码原文。'
    if (approval.job?.brief) record.next = '调用 workspace_issue_queue run_job 带 issue 与 revision，仅读原文快照和回执。分开写需求、待验证项与交接，引用回执与原文各一行。'
    else if (plan.discussion) record.next += ' 同时查看 issue_text 中的讨论。'
    if (plan.backlog) record.next += ' 本单必须引用 ' + plan.backlog.source + '，只答原单指定的复核问题。'
    const target = await workspaceTaskPath(ctx, files, task_id, exec.signal)
    await writeWorkspaceTask(ctx, target, record, { kind: 'createIfAbsent' }, exec)
    if (inbox) {
      // Persist ownership first. After an ambiguous POST only a matching GET can resume this task.
      const fresh = await inspect(number, exec.signal)
      requireReady(undefined, fresh)
      if (fresh.approval.job?.binding !== approval.job?.binding || fresh.plan.revision !== plan.revision || fresh.approval.comment_id !== approval.comment_id ||
          (plan.assessment && !availableDiscussion(fresh)) || claimComments(fresh).length) throw new Error('领取时授权或状态变化，请查原单。')
      assertCloseActive()
      await client.comment(number, claimBody(record), exec.signal)
      const confirmed = await inspect(number, exec.signal)
      requireReady(record, confirmed)
      inboxTask = task_id
      if (record.github.job?.level === 5) await alert(exec, record, '待用户批准操作')
      return { status: 'claimed', task: record, receipt: claimComments(confirmed)[0].html_url }
    }
    return { status: 'claimed', task: record }
  }
  async function review(found, files, snapshot, id, exec, args) {
    const { record, target, stat } = found
    if (id !== reviewerSession || record.assignment.owner_session === id || record.stage !== 'ready_for_review') {
      throw new Error('独立主管或指定验收会话才可以验收或打回已提交验收的工作单。')
    }
    requireReady(record, snapshot)
    text(args.note, '验收备注', 800)
    if (args.action === 'accept') {
      if (reviewedPublication && record.checkpoint?.criterion_result !== 'met') throw new Error('只读核查未达标，请退回原单。')
      requireJobProof(record, record.checkpoint?.evidence)
      const evidence = record.checkpoint?.evidence
      if (!evidence?.length) throw new Error('任务缺少可回查的验收证据。')
      for (const entry of evidence) {
        if ((await files.read(entry.path)).sha256 !== entry.sha256) throw new Error(`验收证据发生变化：${entry.path}`)
      }
    }
    const accepted = args.action === 'accept'
    const next = { ...record, revision: record.revision + 1, stage: accepted ? 'accepted' : 'in_progress',
      next: accepted ? '已验收。' : args.note, updated_at: new Date().toISOString(), updated_by: id,
      github_review: { accepted, by: id, note: args.note, reviewed_revision: record.revision } }
    if (!accepted) {
      // Redo a returned patch on a new revision. Never replay a GPU or operator action.
      if (record.github.job?.level === 3) delete next.github.job.result
      delete next.checkpoint
      delete next.trial_execution
    }
    await writeWorkspaceTask(ctx, target, next, { kind: 'replaceIfVersion', version: stat.version }, exec)
    return { status: accepted ? 'accepted' : 'returned', task: next }
  }
  // One approved card, one reviewed result. Never publish user-supplied notes, paths or session IDs.
  async function acceptedReceipt(files, record, id, note) {
    const pilot = inbox ? { route: record.assignment.route, issue: record.github.issue_number,
      revision: record.github.plan_revision } : pinFor(record.github.issue_number)
    const owner = routes.get(pilot.route)[0]
    const proof = record.checkpoint?.evidence
    requireJobProof(record, proof)
    if (id !== reviewerSession || record.github_review?.by !== id || record.updated_by !== id ||
        record.assignment.owner_session !== owner || note !== undefined ||
        record.github.repository !== repository || record.github.issue_number !== pilot.issue ||
        record.task_id !== taskId(repository, pilot.issue) || record.stage !== 'accepted' ||
        !record.github_review.accepted || record.github_review.reviewed_revision !== record.revision - 1 ||
        record.checkpoint?.criterion_result !== 'met' || !proof?.length) {
      throw new Error('仅独立验收会话可发布原单验收通过的固定回执，不附备注。')
    }
    for (const entry of proof) {
      if ((await files.read(entry.path)).sha256 !== entry.sha256) throw new Error('验收证据发生变化。')
    }
    const assessment = record.github.job?.assessment
    return [record.github.job?.brief ? 'DSH · 需求分析已复核' : record.github.job ? 'DSH L' + record.github.job.level + ' · ' + record.github.job.name +
      (assessment ? ' · 现状核查已复核' : ' · 独立验收通过') : inbox ? 'DSH 只读队列 · 独立验收通过' : paired ? 'DSH 双单试点 · 独立验收通过' : 'DSH 单卡试点 · 已验收（不证明自动触发）',
      `领取者 · ${names.get(owner) ?? 'Worker'}`, `验收者 · ${names.get(id) ?? 'Reviewer'}`,
      `原单 #${pilot.issue} · ${pilot.revision}`, `任务 ${record.task_id} · 版本 ${record.revision}`,
      ...(!reviewedPublication || (record.github_publication?.closed && !record.github_publication.recommended) ? [] : [
        record.github.job?.brief ? '仅核对原单需求和验收条件，未实施或验证功能。原需求保持开放。' :
        assessment ? '仅核查现状 · 原需求保持开放，仍需实施或验证。详细结论见助理汇总。' :
          '建议关闭 · 独立验收通过，等待用户决定。', ...proof.map(e => '依据 ' + safeNote(e.path) + ' L' + e.line)]),
      ...(record.github.job?.result?.commit ? [(record.github.job.result.pushed ? '已推送' : '本地提交') +
        ' dsh/issue-' + pilot.issue + '-r' + record.github.job.result.revision + ' · ' + record.github.job.result.commit] : []),
      ...[...new Set(proof.map(entry => entry.sha256))].sort().map(hash => `证据 SHA256 · ${hash}`)].join('\n')
  }
  // Re-read the remote pin and exact receipt both before closing and before advancing.
  async function checkClosingReceipt(files, record, signal, state, external = false) {
    const number = record.github.issue_number
    const current = await inspect(number, signal, { checkClosed: true })
    if (external) {
      // Execution policy can rotate after delivery. For a remote completion, check the
      // original card, actor and evidence independently of today's execution grant.
      const claims = claimComments(current)
      if (state !== 'closed' || current.issue.state_reason !== 'completed' ||
          (inbox && (claims.length !== 1 || claims[0].body !== claimBody(record) ||
            claims[0].created_at !== claims[0].updated_at)) ||
          !samePlan(record,current.plan) || !approvers.has(current.actor.id)) {
        throw new Error('远端没有同一版本的已完成状态，保留待办。')
      }
    } else requireReady(record, current)
    const receipt = await acceptedReceipt(files, record, reviewerSession)
    const pub = record.github_publication
    const marker = `<!-- dsh-workspace:${record.task_id}:${record.revision} -->`
    const matches = current.comments.filter(c => c.user?.id === current.actor.id && c.body?.startsWith(marker))
    if (current.issue.state !== state || pub?.revision !== record.revision || pub.pending ||
        matches.length !== 1 || matches[0].created_at !== matches[0].updated_at ||
        matches[0].id !== pub.comment_id || matches[0].body !== marker + '\n' + receipt) {
      throw new Error('核查状态或回执不一致，保留原任务核对。')
    }
  }
  function assertCloseActive() {
    const policy = readPolicy()
    if (policy.maxActive !== 1 || !policy.workers.includes([...workers][0])) {
      throw new Error('只读核查已停用或并发配置异常。')
    }
  }
  async function publish(found, files, snapshot, id, exec, note) {
    if (!writeBack && !localDrill) throw new Error('当前试点未启用 GitHub 状态写回。')
    const { record, target, stat } = found
    requireReady(record, snapshot)
    const number = record.github.issue_number
    const receipt = receiptOnly ? await acceptedReceipt(files, record, id, note) : undefined
    if (reviewedPublication) assertCloseActive()
    if (reviewedPublication && record.github_publication?.closing) throw new Error('关单结果待核，禁止重复发送。')
    if (record.github_publication?.assessed) {
      await checkClosingReceipt(files,record,exec.signal,'open')
      return { status:'assessed',issue:number }
    }
    if (reviewedPublication && record.github_publication?.recommended && !record.github_publication.closed) {
      await checkClosingReceipt(files, record, exec.signal, 'open')
      return {status:'pending_user', issue:number}
    }
    if (reviewedPublication && record.github_publication?.closed) throw new Error('原单已重开，不自动再次关闭。')
    if (activePublications.has(number)) throw new Error('该工作单正在写回。稍后用相同版本核对。')
    if (note !== undefined) text(note, '公开回执备注', 800)
    activePublications.add(number)
    try {
      const { actor } = snapshot
      const previous = record.github_publication
      const markerFor = version => `<!-- dsh-workspace:${record.task_id}:${version} -->`
      const matching = version => snapshot.comments.find(comment =>
        comment.user?.id === actor.id && comment.body?.startsWith(`${markerFor(version)}\n`))
      if (previous?.pending && !matching(previous.revision)) {
        return { status: 'publish_unknown', revision: previous.revision, issue: record.github.url }
      }
      let comment = matching(record.revision)
      const pinnedBody = receiptOnly ? markerFor(record.revision) + '\n' + receipt : undefined
      if (receiptOnly && ((comment && comment.body !== pinnedBody) ||
          (previous?.comment_id && previous.comment_id !== comment?.id))) {
        throw new Error('原单已发布回执缺失或不一致，停止重发并核对原评论。')
      }
      const desired = STATUSES[record.stage]
      if (!comment) {
        const body = pinnedBody ?? [markerFor(record.revision), `DSH 工作单进度 · ${desired}`, '',
          `更新者 · ${actorName(record.updated_by)}`,
          `领取者 · ${actorName(record.assignment.owner_session)}`,
          id !== record.updated_by && `写回者 · ${actorName(id)}`,
          `工单版本 · ${record.github.plan_revision}`,
          `执行记录 ${record.task_id} · 本地版本 ${record.revision} · 线路 ${record.assignment.route}`,
          record.links?.trial_id && `试验 ${record.links.trial_id}`,
          record.trial_execution?.prompt_id && `运行 ${record.trial_execution.prompt_id}`,
          record.checkpoint?.continuation && `停点 ${record.checkpoint.continuation}`,
          record.checkpoint?.criterion_result && `验收项 ${record.checkpoint.criterion_result}`,
          ...((record.checkpoint?.evidence ?? []).map(entry => `证据 ${safeNote(entry.path)} 行 ${entry.line} · ${entry.sha256}`)),
          note && `备注\n${safeNote(note).split(/\r?\n/u).map(line => `> ${line}`).join('\n')}`].filter(Boolean).join('\n')
        await writeWorkspaceTask(ctx, target, { ...record,
          github_publication: { revision: record.revision, pending: true } },
        { kind: 'replaceIfVersion', version: stat.version }, exec)
        try {
          comment = await client.comment(number, body, exec.signal)
        } catch (error) {
          if (error instanceof GitHubIssueError && [400, 401, 403, 404, 409, 422, 429].includes(error.status)) {
            const latest = await existing(files, number, exec.signal)
            await writeWorkspaceTask(ctx, target, { ...latest.record,
              github_publication: { revision: record.revision, pending: false, failed: true } },
            { kind: 'replaceIfVersion', version: latest.stat.version }, exec)
          }
          throw error
        }
        if ((receiptOnly && comment.body !== pinnedBody) || comment.user?.id !== actor.id || !comment.body?.startsWith(`${markerFor(record.revision)}\n`)) {
          throw new Error('GitHub 回执未匹配本次写入。按原工作单核对，保留本地待确认记录。')
        }
      }
      const latest = await existing(files, number, exec.signal)
      if (latest.record.revision !== record.revision) {
        return { status: 'revision_advanced', revision: latest.record.revision, comment: comment.html_url }
      }
      if (!receiptOnly) await client.syncLabel(number, STATUS_LABELS, desired, labelNames(snapshot.issue), exec.signal)
      const version = latest.stat.version
      const publication = { revision: record.revision, pending: false, comment_id: comment.id }
      if (reviewedPublication) {
        const posted = { ...latest.record, github_publication: publication }
        await checkClosingReceipt(files, posted, exec.signal, 'open')
        assertCloseActive()
        if (record.github.job?.assessment) {
          publication.assessed = true
          if (notices) Object.assign(publication,{assistant:supervisorSession, notification:'pending'})
        }
        else {
          publication.recommended = true
          publication.recommendedAt = new Date().toISOString()
        }
      }
      await writeWorkspaceTask(ctx, target, { ...latest.record, github_publication: publication },
        { kind: 'replaceIfVersion', version }, exec)
      if (publication.assessed) {
        engineering?.kick()
        // The receipt is committed. Neither a wake nor a notice can undo it.
        try {
          if (config.inboxWake && (record.github.job?.batch || jobs?.general())) {
            const slot = await readSlots(files, exec)
            if (slot.lastCompleted?.task_id === record.task_id && !slot.active.length) {
              const wait = await backlogWait(files,slot,exec.signal)
              if (wait) runtime?.cooldown(wait)
              else runtime?.probeOnce(slot)
            }
          }
        } catch { /* The existing schedule remains active. */ }
        const notification = notices ? await notices.deliver(files,exec,[record.task_id])
          : await alert(exec,record,'现状核查已复核，汇总结论及下一步，保留原需求')
        return { status:'assessed', issue:number, revision:record.revision, comment:comment.html_url, notification }
      }
      if (reviewedPublication) {
        const notification = await alert(exec, record, '独立验收通过，建议关闭，等用户批准')
        return {status:'pending_user', issue:number, comment:comment.html_url, revision:record.revision, notification}
      }
      return { status: localDrill ? 'simulated' : 'published', issue: record.github.url, comment: comment.html_url, revision: record.revision }
    } finally {
      activePublications.delete(number)
    }
  }
  async function nextReview(files, exec) {
    const { records } = await readSlots(files, exec)
    let skipped = 0
    for (const record of records) {
      const finish = inbox && record.stage === 'accepted' && !record.github_publication?.closed && !record.github_publication?.recommended && !record.github_publication?.assessed
      if ((!finish && record.stage !== 'ready_for_review') || record.github?.repository !== repository ||
          (pilot && !pinFor(record.github.issue_number))) continue
      const snapshot = await inspect(record.github.issue_number, exec.signal, { skipInvalid: true })
      if (!snapshot) { skipped++; continue }
      try { requireReady(record, snapshot) } catch { skipped++; continue }
      if (inbox) {
        assertCloseActive()
        inboxTask = record.task_id
        if (finish) {
          if (record.github_publication?.closing || record.github_publication?.failed) {
            return { status: 'blocked', reason: 'check_original_publication', task: record }
          }
          return { status: 'awaiting_publish', task: record }
        }
      }
      return { status: 'review', task: record }
    }
    return { status: 'idle', reason: 'no_review', skipped }
  }
  // Older tickets may be outside GitHub's recent page. Look up only the
  // selected IDs, after checking local ownership. Never rely on comment count alone.
  async function backlogSnapshot(pin, signal) {
    try {
      const live = await inspect(pin.issue, signal, { skipInvalid:true })
      return live?.plan.backlog && isDeepStrictEqual(live.plan.backlog,pin) ? live : null
    } catch (error) {
      if (error instanceof GitHubIssueError && error.status === 404) return null
      throw error
    }
  }
  async function backlogWait(files, slot, signal, live = false) {
    if (!config.inboxWake || slot.active.length) return
    const prior = slot.lastCompleted
    const pair = jobs?.continuation(prior)
    if (!pair || prior.github.repository !== repository || prior.github_review?.by !== reviewerSession ||
        prior.assignment.owner_session !== worker) return
    for (const pin of pair.pins) {
      if (await existing(files,pin.issue,signal)) continue
      if (live) {
        const item = await backlogSnapshot(pin,signal)
        if (item?.approval.state !== 'ready' || item.comments.length !== pin.comments ||
            item.approval.job?.batch !== pair.key) continue
      }
      const interval = Math.min(pair.minutes,readPolicy().cooldownMinutes)
      return { status:'idle', reason:'cooldown', backlog_after:prior.task_id,
        next_eligible:new Date(slot.lastAccepted + interval * 60000).toISOString() }
    }
  }
  async function scan(files, id, exec, policy) {
    const { signal } = exec
    const slot = await readSlots(files, exec)
    const { records, active, lastAccepted } = slot
    const own = records.find(r => r.assignment.owner_session === id)
    if (own) {
      if (own.github?.repository !== repository || !onRoute(id, own.assignment.route)) throw new Error('原领取路线或仓库已变。')
      const assessment = own.github.job?.assessment
      const snapshot = await inspect(own.github.issue_number, signal, {skipInvalid:!!assessment})
      // A positively observed change cancels only the read-only assessment. A network
      // error is not evidence of a change and leaves the original reservation intact.
      if (assessment && (!snapshot || !samePlan(own,snapshot.plan) ||
          snapshot.approval.job?.binding !== own.github.job.binding || snapshot.approval.state !== 'ready')) {
        const latest = await existing(files,own.github.issue_number,signal)
        if (!isDeepStrictEqual(latest?.record,own)) throw new Error('核查版本已变，请查原单。')
        const stale = { ...own, revision:own.revision+1, updated_at:new Date().toISOString(), updated_by:id,
          stage:'blocked', github:{...own.github,intake_retired:true,attention:'原单或授权变更，初查已停止。'} }
        await writeWorkspaceTask(ctx,latest.target,stale,{kind:'replaceIfVersion',version:latest.stat.version},exec)
        return {status:'blocked',reason:'assessment_changed',issue:own.github.issue_number}
      }
      requireReady(own, snapshot)
      if (inbox) inboxTask = own.task_id
      return own.stage === 'in_progress' ? { status: 'resume', task: own } : { status: 'idle', reason: own.stage }
    }
    if (inbox && active.length !== records.length) return { status: 'blocked', reason: 'missing_reserved_record' }
    if (records.length >= policy.maxActive) return { status: 'idle', reason: 'workspace_busy' }
    const standardDue = lastAccepted + policy.cooldownMinutes * 60000
    const waiting = () => ({ status:'idle', reason:'cooldown',
      ...(jobs || runtime ? {next_eligible:new Date(standardDue).toISOString()} : {}) })
    if (Date.now() < standardDue) {
      const wait = await backlogWait(files,slot,signal)
      if (!wait) return waiting()
      if (Date.now() < Date.parse(wait.next_eligible)) return wait
    }
    const pick = await selectNext(files,id,exec,slot,{standardDue,waiting})
    return pick.status === 'candidate' ? startPick(files,id,exec,pick) : pick
  }
  // Shared ordering and eligibility. A main-session request only selects,
  // never reserves a slot, creates a task or writes a claim to GitHub.
  async function selectNext(files,id,exec,slot,schedule) {
    const {signal} = exec
    const {active,records} = slot
    const pick = (snapshot, prior) => ({status:'candidate', snapshot, prior})
    const cooling = () => schedule && Date.now() < schedule.standardDue
    const candidates = []
    const cards = await client.issues(issueLabel, signal)
    if (jobs) cards.push(...await client.issues(JOB_LABEL, signal))
    for (const issue of cards) {
      if (issue.pull_request || issue.state !== 'open' || !Number.isSafeInteger(issue.number) ||
          issue.number < 1 || !(labelNames(issue).includes(issueLabel) || (jobs && labelNames(issue).includes(JOB_LABEL)))) continue
      let plan
      try { plan = planFor(issue) } catch { continue }
      if (!onRoute(id, plan.route)) continue
      if (active.length !== records.length && !active.includes(taskId(repository, issue.number))) continue
      const prior = (await existing(files, issue.number, signal))?.record
      if (!prior) candidates.push(plan)
      else if (jobs && prior.github?.job?.level === 5 && prior.github.job.approvedAt &&
               prior.stage === 'in_progress' && prior.assignment.owner_session === id) {
        const snapshot = await inspect(issue.number, signal)
        requireReady(prior, snapshot)
        return pick(snapshot,prior)
      }
    }
    // Only scheduled scans rotate and cap reads. An explicit request should not
    // report an empty queue simply because the first five cards are paused.
    const start = (cursor.get(id) ?? 0) % (candidates.length || 1)
    const budget = schedule ? Math.min(5, candidates.length) : candidates.length
    for (let i = 0; i < budget; i++) {
      const plan = candidates[(start + i) % candidates.length]
      const snapshot = await inspect(plan.issue_number, signal, { skipInvalid: true })
      if (!snapshot || snapshot.approval.state !== 'ready' || snapshot.plan.revision !== plan.revision) continue
      if (cooling()) return schedule.waiting()
      if (!schedule && claimComments(snapshot).length) continue
      if (schedule) cursor.delete(id)
      return pick(snapshot)
    }
    if (schedule) cursor.set(id, candidates.length > budget ? (start + budget) % candidates.length : 0)
    // Explicit work gets first choice. Only consider unowned fresh issues on idle ticks.
    const fresh = await freshIssue(files,signal)
    if (fresh) return cooling() ? schedule.waiting() : pick(fresh)
    for (const pin of jobs?.backlog() ?? []) {
      if (await existing(files,pin.issue,signal)) continue
      const live = await backlogSnapshot(pin,signal)
      if (live?.approval.state === 'ready' && live.comments.length === pin.comments) {
        return pick(live)
      }
    }
    return { status: 'idle', reason: 'no_ready_card', checked: budget }
  }
  async function startPick(files,id,exec,{snapshot,prior},ticket) {
    if (!prior) return claim(files,id,exec,snapshot,ticket)
    const reason = await reserve(files,prior.task_id,exec,id,undefined,ticket)
    if (reason) return {status:'idle',reason}
    inboxTask = prior.task_id
    return {status:'resume',task:prior}
  }
  function ticketIdentity({plan,approval,actor}) {
    return sha(JSON.stringify([plan,approval,actor.id]))
  }
  async function previewNow(exec,policy) {
    if (!policy.workers.includes(worker)) return {status:'idle',reason:'dispatch_only'}
    if (!policy.maxActive) return {status:'idle',reason:'paused'}
    assertCloseActive()
    const files = await workspaceFiles(ctx,workspaceRoot,exec,supervisorPreviewRoot)
    const slot = await readSlots(files,exec)
    if (slot.active.length) {
      const current = slot.records[0]
      return definedFields({status:'idle',reason:current ? 'workspace_busy' : 'missing_reserved_record',
        issue:current?.github?.issue_number,stage:current?.stage})
    }
    const pick = await selectNext(files,worker,exec,slot)
    if (pick.status !== 'candidate') return pick
    return {status:'candidate',ticket:{issue:pick.snapshot.plan.issue_number, slot:slot.stat?.version,
      identity:ticketIdentity(pick.snapshot), prior:pick.prior?.revision}}
  }
  // Only the actual worker, in the turn that consumed the one-shot reminder.
  // A changed ticket expires instead of silently accelerating a different card.
  async function claimNow(files,id,exec,ticket) {
    const snapshot = await inspect(ticket.issue,exec.signal,{skipInvalid:true})
    if (!snapshot || snapshot.approval.state !== 'ready' || ticket.identity !== ticketIdentity(snapshot))
      return {status:'idle',reason:'candidate_changed'}
    const prior = (await existing(files,ticket.issue,exec.signal))?.record
    if (prior?.revision !== ticket.prior || (prior && (!prior.github?.job?.approvedAt ||
        prior.stage !== 'in_progress' || prior.assignment.owner_session !== id)))
      return {status:'idle',reason:'candidate_changed'}
    requireReady(prior,snapshot)
    return startPick(files,id,exec,{snapshot,prior},ticket)
  }
  async function freshIssue(files, signal) {
    const eligible = jobs?.shortlist()
    if (eligible) {
      const general = jobs.general()
      for (const issue of (await client.recent(signal)).reverse()) {
        if ((!general && issue.comments !== 0) || !eligible(issue) || await existing(files,issue.number,signal)) continue
        const candidate = planFor(issue)
        const live = await inspect(issue.number,signal,{skipInvalid:true})
        if (!live?.plan.assessment || live.approval.state !== 'ready' || !availableDiscussion(live) ||
            live.plan.revision !== candidate.revision || live.plan.assessment !== candidate.assessment) continue
        return live
      }
    }
  }
  function schedulePlan(id, policy) {
    if (receiptOnly) throw new Error('回执试点不生成定时计划。')
    const qa = id === reviewerSession && id !== supervisorSession
    if (!qa && (!policy.workers.includes(id) || !policy.maxActive || (!pilot && !autoScan))) {
      throw new Error('该会话未启用定时自领或独立验收。')
    }
    const minutes = policy.pollMinutes
    const start = Date.now() + 120000
    if (pilot && start + 2 * minutes * 60000 >= Date.parse(pilot.expiresAt)) throw new Error('试点有效期不足。')
    const stamp = new Date(start).toISOString().replace(/[-:]/gu, '').split('.')[0] + 'Z'
    return { status: 'plan_only', session: id, args: {
      title: qa ? '核对待验工作单' : '检查授权工作单',
      prompt: '仅调用一次 workspace_issue_queue ' + (qa
        ? 'review_next。仅 review 时核对原卡和真实证据，按原版本 accept 或 return，禁止无证据通过。'
        : 'poll。仅 claimed 或 resume 时按原卡、授权边界和停点继续并记录证据。') +
        'idle 静默结束。禁止自行续期、另建任务或跨会话发信。',
      target: 'this_session', rrule: 'DTSTART:' + stamp + '\nRRULE:FREQ=MINUTELY;INTERVAL=' + minutes + ';COUNT=3',
    } }
  }
  const worker = [...workers][0]
  const web = config.localWeb === undefined ? undefined : localWeb(ctx,{config:config.localWeb,routing,
    supervisor:supervisorSession,root:supervisorPreviewRoot,python:config.jobPython ?? 'python'})
  let engineering
  if (config.engineering !== undefined) {
    if (!jobs || !inbox || !config.inboxWorkspaceRoot || config.inboxWake !== true || !writeBack)
      throw new Error('工程队列需要已启用的独立收件箱和受管作业。')
    const p = Object.freeze({...config.engineering})
    engineering = engineeringQueue(ctx,{plan:p,web,headRetries:config.engineeringHeadRetries,
      repository,worker,reviewer:reviewerSession,supervisor:supervisorSession,
      reserved:[routing?.supervisorSession,...Object.values(routing?.routes ?? {})],
      daily:supervisorPreviewRoot,inbox:workspaceRoot,python:config.jobPython ?? 'python',client,active:assertCloseActive,
      async source(files,signal) {
        const r = (await existing(files,p.reviewIssue,signal))?.record
        const pub = r?.github_publication
        if (r?.stage === 'accepted' && r.github?.repository === repository && r.github.issue_number === p.reviewIssue &&
            r.github.read_only_inbox && !r.github.intake_retired && r.github.job?.assessment &&
            r.github.plan_revision === p.reviewVersion && r.assignment?.owner_session === worker &&
            r.github_review?.by === reviewerSession && r.github_review.accepted &&
            r.github_review.reviewed_revision === r.revision - 1 && r.updated_by === reviewerSession &&
            pub?.assessed && !pub.pending && Number.isSafeInteger(pub.comment_id) && (p.comment === undefined || pub.comment_id === p.comment) && pub.revision === r.revision) return r
      },
      async verify(files,r,signal) {
        await checkClosingReceipt(files,r,signal,'open')
      },
      async verifyTarget(signal) {
        const [target,comments] = await Promise.all([client.issue(p.issue,signal),client.comments(p.issue,signal)])
        const approval = latestApproval(comments,approvers,{revision:p.version})
        if (target.number !== p.issue || target.state !== 'open' || target.locked || target.pull_request ||
            !approvers.has(target.user?.id) || !['awaiting_approval','ready'].includes(approval.state) ||
            'sha256:' + sha(JSON.stringify([repository,p.issue,target.title,target.body])) !== p.version)
          throw new Error('target_changed_or_paused')
        return comments
      },
    })
  }
  const notices = jobs && config.inboxWake === true ? assessmentNotices(ctx, {
    repository,worker,reviewer:reviewerSession,supervisor:supervisorSession,root:workspaceRoot,
    daily:supervisorPreviewRoot, active() { assertCloseActive(); return true },
  }) : undefined
  const runtime = inbox && config.inboxWorkspaceRoot ? inboxRuntime(ctx, {
    worker, repository, reviewer: reviewerSession, engineering: !!engineering, wake: config.inboxWake === true,
    policy: readPolicy, lastPoll: () => recentPolls.get(worker),
    supervisor:supervisorSession, recoverNotices:notices?.recover,
    probe: autoScan && jobs && config.generalIntake === true ? async (agent,signal)=>{
      if (!jobs.general()) return false
      const files = await workspaceFiles(ctx,workspaceRoot,{agent,signal})
      return !!await freshIssue(files,signal)
    } : undefined,
    async canContinue(agent,signal,key) {
      const exec = {agent,signal}
      const files = await workspaceFiles(ctx,workspaceRoot,exec)
      const slot = await readSlots(files,exec)
      if (slot.lastCompleted?.task_id !== key) return false
      const wait = await backlogWait(files,slot,signal,true)
      return !!wait && Date.now() >= Date.parse(wait.next_eligible)
    },
    async state(agent, signal) {
      const exec = { agent, signal }
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      return readSlots(files, exec)
    },
  }) : undefined
  const immediate = !!runtime && autoScan && config.inboxWake === true
  const tool = jsonTool({
    name: 'workspace_issue_queue',
    description: '读取、按路线领取已授权 GitHub 工作单，恢复本地任务，review_next 查看待验任务，schedule_plan 只生成计划。publish 写回验收回执。助理按上下文判断用户是否同意关闭具体工单，确认同意才用 close 并传 user_approved=true。禁止让用户复述编号或口令。' + (immediate ? '主对话用户明确要现在接下一单时，助理只调用一次 next_now，无需参数。queued 只表示提醒已送入队列，查 policy.inbox_runtime.immediate 核实领取。' : ''),
    properties: {
      action: { type: 'string', enum: [...ACTIONS, ...(immediate ? ['next_now'] : []), ...(reviewedPublication ? ['decisions','close','reconcile'] : []), ...(jobs ? ['run_job','operate','approve_job'] : [])] },
      ...(jobs ? { edits: { type: 'array', maxItems: 6, items: { type: 'object', properties: {
        path: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' },
      }, required: ['path','before','after'], additionalProperties: false } } } : {}),
      ...(reviewedPublication ? { user_approved: { type:'boolean',
        description:'仅 close 使用。你根据用户原话和对话上下文判定用户是否同意关闭该单。批准为 true，未批准为 false。用户无须输入编号、固定措辞或这个字段。' } } : {}),
      issue: { type: 'integer', minimum: 1 },
      revision: { type: 'integer', minimum: 1, description: 'publish、accept、return 使用最近一次原任务回执版本' },
      note: { type: 'string', minLength: 1, maxLength: 800, description: 'accept 或 return 必填 1–800 字符，建议一两句。只读队列 publish 不传 note。' },
    },
    required: ['action'],
    async execute(args, exec) {
      const id = caller(exec)
      if ((id === reviewerSession && args.action === 'review_next') ||
          (id === worker && args.action === 'poll')) runtime?.checking(exec)
      const policy = ['schedule_plan', 'policy', 'poll', 'claim', 'list'].includes(args.action) ? readPolicy() : null
      const eligible = policy?.workers.includes(id)
      if (args.action === 'next_now') {
        if (!immediate || id !== supervisorSession) throw new Error('仅启用固定接单唤醒的主对话可以立即接单。')
        const input = currentUserInput(exec.agent.session)
        if (!input) throw new Error('立即领单需要本轮用户直接提出。')
        return runtime.nextNow(input,exec.signal,() => previewNow(exec,readPolicy()),
          () => caller(exec) === supervisorSession && isDeepStrictEqual(input,currentUserInput(exec.agent.session)))
      }
      if (args.action === 'drill_status') {
        if (!localDrill) throw new Error('未开启本地演练。')
        return client.status()
      }
      if (args.action === 'schedule_plan') {
        const plan = schedulePlan(id, policy)
        if (drillSchedule) {
          if (usedSchedules.has(id)) throw new Error('本实例已尝试登记本会话计划，请先核对宿主。')
          schedules.set(id, { args: structuredClone(plan.args), expires: Date.now() + 110000 })
        }
        return plan
      }
      if (args.action === 'policy') {
        return { ...policy, ...(runtime ? { inbox_runtime: runtime.summary(id === supervisorSession) } : {}), ...(jobs ? { managed: jobs.status(), ...activity } : {}), simulation: localDrill, write_back: inbox ? 'visible_receipt_recommend' : paired ? 'paired_receipt_recommend' : receiptOnly ? 'accepted_receipt_only' : writeBack ? 'status' : 'off', scan: inbox ? 'read_only_inbox' : pilot ? 'pilot' : autoScan ? 'queue' : 'off', can_review: id === reviewerSession, dynamic: config.policyFile !== undefined, can_auto_claim: eligible && policy.maxActive > 0 }
      }
      if (immediate && args.action === 'poll' && id === worker) {
        const request = runtime.takeNow(exec.agent)
        if (request) {
          try {
            const result = await observe('last_poll',async () => {
              if (!eligible || !policy.maxActive) return {status:'idle',reason:eligible ? 'paused' : 'dispatch_only'}
              assertCloseActive()
              const files = await workspaceFiles(ctx,workspaceRoot,exec)
              return claimNow(files,id,exec,request.ticket)
            })
            if (['claimed','resume'].includes(result.status)) {
              recentPolls.set(id,Date.now())
              runtime.cooldown(result)
            }
            request.finish(result)
            return result
          } catch (error) {
            request.finish({status:'error'})
            throw error
          }
        }
      }
      if (['poll', 'claim'].includes(args.action) && id !== supervisorSession) {
        if (!eligible) return { status: 'idle', reason: 'dispatch_only' }
        if (!policy.maxActive) return { status: 'idle', reason: 'paused' }
      }
      if (reviewedPublication && ['decisions','close','reconcile','approve_job'].includes(args.action)) {
        if (id !== supervisorSession) throw new Error('只有主管能在主对话提请用户决定。')
        const store = await workspaceFiles(ctx, workspaceRoot, exec, supervisorPreviewRoot)
        return decision(store, args, exec)
      }
      // Preview only consults GitHub. Never hand the daily workspace to queue storage operations.
      if (args.action === 'preview') {
        await workspaceFiles(ctx, id === supervisorSession ? supervisorPreviewRoot : workspaceRoot, exec)
        const number = args.issue
        if (!Number.isSafeInteger(number) || number < 1) throw new Error('请选择确切的 GitHub Issue 编号。')
        const snapshot = await inspect(number, exec.signal, { previewOnly: true })
        if (!observers.has(id) && !onRoute(id, snapshot.plan.route)) throw new Error('当前执行会话不负责此线路。')
        if (snapshot.plan.assessment) {
          const mode = availableDiscussion(snapshot) &&
            snapshot.approval.state === 'ready' ? 'candidate' : 'check_existing'
          return { ...snapshot.plan, approval:snapshot.approval, connection:'ordinary_assessment', mode }
        }
        return { ...snapshot.plan, approval: snapshot.approval,
          connection: inbox ? 'read_only_inbox' : snapshot.pinned ? (paired ? 'same_account_paired_receipts' : receiptOnly ? 'same_account_accepted_receipt' : 'same_account_read_only_pilot') : snapshot.independentIdentity ? 'independent' : 'same_account_preview_only',
          ready_command: `/dsh ready ${snapshot.plan.revision}` }
      }
      if (args.action === 'list') {
        // The daily assistant sees only queue metadata. Other actions still use their original roots.
        const callerRoot = inbox && id === supervisorSession ? supervisorPreviewRoot : workspaceRoot
        const files = await workspaceFiles(ctx, workspaceRoot, exec, callerRoot)
        const { signal } = exec
        const issues = await client.issues(issueLabel, signal)
        if (jobs) issues.push(...await client.issues(JOB_LABEL, signal))
        const eligibleReview = jobs?.shortlist()
        if (eligibleReview) {
          for (const item of await client.recent(signal)) {
            if (eligibleReview(item) && (jobs.general() || item.comments === 0 || (await existing(files,item.number,signal))?.record?.github?.job?.assessment)) issues.push(item)
          }
        }
        const items = []
        for (const pin of jobs?.backlog() ?? []) {
          if (issues.some(i => i.number === pin.issue)) continue
          const record = (await existing(files,pin.issue,signal))?.record
          const live = record ? null : await backlogSnapshot(pin,signal)
          const ready = live?.approval.state === 'ready' && live.comments.length === pin.comments
          items.push(definedFields({issue:pin.issue, backlog:true, assessment:pin.job,
            title:record?.subject ?? live?.issue.title, revision:record?.revision, task_id:record?.task_id,
            owner_session:record?.assignment?.owner_session, published_revision:record?.github_publication?.assessed ? record.github_publication.revision : undefined,
            stage:record?.github_publication?.assessed ? 'assessed' : record?.stage ??
              (ready ? 'candidate' : 'check_existing')}))
        }
        for (const issue of issues) {
          if (issue.pull_request || (pilot && !pinFor(issue.number))) continue
          let route
          try { route = planFor(issue).route } catch (error) {
            if (id === supervisorSession) items.push({ issue: issue.number, title: issue.title,
              stage: 'invalid_plan', detail: error.message })
            continue
          }
          if (!observers.has(id) && !onRoute(id, route)) continue
          const record = (await existing(files, issue.number, signal))?.record
          items.push({ issue: issue.number, title: issue.title, route,
            stage: record?.github_publication?.assessed ? 'assessed' : record?.stage ?? 'candidate',
            ...(jobs && !labelNames(issue).includes(issueLabel) && !labelNames(issue).includes(JOB_LABEL)
              ? definedFields({assessment:jobs.intake(issue).name}) : {}),
            ...(record ? { revision: record.revision, owner_session: record.assignment.owner_session,
              task_id: record.task_id } : {}),
            ...(record?.github_publication?.comment_id && !record.github_publication.pending
              ? { published_revision: record.github_publication.revision } : {}) })
        }
        return { items, can_auto_claim: eligible && policy.maxActive > 0,
          ...(inbox ? { auto_claim_enabled: policy.maxActive === 1 && policy.workers.length === 1 } : {}) }
      }
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      const { signal } = exec
      if (args.action === 'review_next') {
        if (id !== reviewerSession) throw new Error('仅指定验收会话可以获取待验任务。')
        return observe('last_review', () => nextReview(files, exec))
      }
      if (args.action === 'poll') {
        // Never take a task ID or a session identity from the scheduled prompt.
        if (!workers.has(id) || (pilot ? !onRoute(id, pilot.route) : !autoScan)) throw new Error('poll 仅供已启用扫描或试点的线路执行者。')
        const last = recentPolls.get(id)
        if (last !== undefined && Date.now() - last < policy.pollMinutes * 60_000) return { status: 'idle', reason: 'poll_throttled' }
        recentPolls.set(id, Date.now())
        if (inbox) assertCloseActive()
        if (!pilot) {
          const result = await observe('last_poll', () => scan(files,id,exec,policy))
          runtime?.cooldown(result)
          return result
        }
        let number = pilot.issue
        if (paired) {
          assertCloseActive()
          for (const p of pins) {
            number = p.issue
            const previous = (await existing(files, number, signal))?.record
            if (!previous?.github_publication?.closed) break
            await checkClosingReceipt(files, previous, signal, 'closed')
            if (p === pins[1]) return { status: 'idle', reason: 'pair_complete' }
          }
        }
        const snapshot = await inspect(number, signal)
        if (snapshot.approval.state !== 'ready') return { status: 'idle', reason: snapshot.approval.state }
        const prior = (await existing(files, number, signal))?.record
        if (!prior) return claim(files, id, exec, snapshot)
        requireReady(prior, snapshot)
        if (prior.assignment.owner_session !== id) return { status: 'idle', reason: 'owned_by_peer' }
        if (prior.stage !== 'in_progress') return { status: 'idle', reason: prior.stage }
        return { status: 'resume', task: prior }
      }
      const number = args.issue
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('请选择确切的 GitHub Issue 编号。')
      if (args.action === 'resume') {
        const found = await existing(files, number, signal)
        if (!found) throw new Error('当前宿主上尚无该工作单的领取记录。')
        selfOrReviewer(id, found.record)
        const snapshot = await inspect(number, signal).catch(() => null)
        const approval = !snapshot ? 'unavailable' :
          (samePlan(found.record, snapshot.plan) ? snapshot.approval.state : 'changed')
        return { status: 'found', approval, task: found.record }
      }
      const snapshot = await inspect(number, signal)
      if (!observers.has(id) && !onRoute(id, snapshot.plan.route)) throw new Error('当前执行会话不负责此线路。')
      if (reviewedPublication && args.action === 'claim') throw new Error('独立验收模式仅允许顺序 poll。')
      if (args.action === 'claim') return claim(files, id, exec, snapshot)
      const found = await existing(files, number, signal)
      if (!found || found.record.revision !== args.revision) {
        throw new Error('工作单未领取或版本已变化。先 resume 核对当前记录。')
      }
      selfOrReviewer(id, found.record)
      if (jobs && ['run_job','operate'].includes(args.action)) {
        const { record } = found
        if (id !== record.assignment.owner_session) throw new Error('仅领取人执行受管动作。')
        if (!record.github.job || (args.action === 'operate') !== (record.github.job.level === 5)) {
          throw new Error('动作与受管等级不匹配。')
        }
        requireReady(record, snapshot)
        const recheck = async () => {
          if (!(await readSlots(files, exec)).active.includes(record.task_id)) throw new Error('请等原会话下次自然续办。')
          const live = await existing(files, number, signal)
          if (live?.record.revision !== record.revision || !isDeepStrictEqual(live.stat.version, found.stat.version)) {
            throw new Error('执行期间工单版本已变化。')
          }
          requireReady(record, await inspect(number, signal))
          assertCloseActive()
        }
        if (record.github.job.level === 5 && !record.github.job.approvedAt) return { status:'pending_user' }
        const result = await jobs.run(found, snapshot, args, exec, files, recheck)
        if (['pending','blocked','failed'].includes(result.status) && !record.github.attention) {
          const next = { ...record, github: { ...record.github, attention: result.status + ' ' + (result.reason ?? '') } }
          await writeWorkspaceTask(ctx, found.target, next, {kind:'replaceIfVersion',version:found.stat.version}, exec)
          result.notification = await alert(exec, record, result.status === 'pending' ? '等待资源或结果，请协调' : '执行受阻，请核对')
        }
        return result
      }
      if (args.action === 'publish') return publish(found, files, snapshot, id, exec, args.note)
      if (args.action === 'accept' || args.action === 'return') return review(found, files, snapshot, id, exec, args)
      throw new Error('未知的工作单队列操作。')
    },
  })
  function drillTimer(exec) {
    return drillSchedule && exec.name === 'schedule_create'
  }
  function timerAllowed(exec) {
    const id = exec.agent?.session?.id
    const plan = schedules.get(id)
    if (!plan || usedSchedules.has(id) || Date.now() >= plan.expires ||
        ctx.get('agents')?.get(id) !== exec.agent || !isDeepStrictEqual(plan.args, exec.arguments)) return false
    try {
      const policy = readPolicy()
      return (id === reviewerSession || (policy.workers.includes(id) && policy.maxActive > 0)) &&
        plan.args.rrule.includes('INTERVAL=' + policy.pollMinutes + ';')
    } catch { return false }
  }
  function consumeTimer(exec) {
    if (!timerAllowed(exec)) return false
    usedSchedules.add(exec.agent.session.id)
    return true
  }
  function executionDenial(exec) {
    if (engineering && exec.agent?.session?.id === engineering.id) return engineering.deny(exec)
    if (engineering && exec.name === 'workspace_engineering' && exec.agent?.session?.id === reviewerSession) return
    if (localDrill) {
      if (drillTimer(exec) && timerAllowed(exec)) return
      const allowed = ['read', 'workspace_issue_queue', 'workspace_session_identity'].includes(exec.name) ||
        (exec.name === 'workspace_task' && ['read', 'update'].includes(exec.arguments?.action) &&
          [2, 3].some(n => exec.arguments.task_id === taskId(repository, n)))
      if (!allowed) return { reason: '本地演练仅允许读取、模拟队列和原任务回执。',
        info: { name: 'WorkspaceDrill', code: 'DRILL_ONLY' } }
    }
    if ((pilot || inbox) && (workers.has(exec.agent?.session?.id) || (reviewerSession !== supervisorSession && exec.agent?.session?.id === reviewerSession))) {
      const allowed = ['read', 'workspace_issue_queue', 'workspace_session_identity'].includes(exec.name) ||
        (exec.name === 'workspace_task' && ['read', 'update'].includes(exec.arguments?.action) &&
          (inbox ? Boolean(inboxTask) && exec.arguments.task_id === inboxTask
            : pins.some(p => exec.arguments.task_id === taskId(repository, p.issue))))
      if (!allowed && runtime && compressionTool(exec.name)) {
        const action = exec.agent.session.id === reviewerSession ? 'review_next' : 'poll'
        return { reason: '本专用会话禁用压缩工具。不要重试。本轮未查单才调用一次 workspace_issue_queue ' +
          action + '。已查单则接续原结果，已完成则结束。', info: { name: 'WorkspacePilot', code: 'PILOT_READ_ONLY' } }
      }
      if (!allowed) return { reason: '只读试点会话仅可读取、领取及记录原单。请使用独立测试会话。',
        info: { name: 'WorkspacePilot', code: 'PILOT_READ_ONLY' } }
    }
    const effect = exec.name === 'workspace_comfy_trial' && ['fetch', 'run'].includes(exec.arguments?.action)
    if (!observers.has(exec.agent?.session?.id) || !effect && !restricted.has(exec.name)) return
    return { reason: '主管可以核对、审查和验收。由对应执行会话领取并运行。',
      info: { name: 'WorkspaceTaskRouting', code: 'SUPERVISOR_EXECUTION_DENIED' } }
  }
  async function alert(exec, record, label) {
    return notifyRole(ctx,exec,supervisorSession,supervisorPreviewRoot,'工单 #' + record.github.issue_number +
      ' · ' + label + '。用 workspace_issue_queue decisions 核对范围、证据和建议，在主对话向用户说明。')
  }

  function pending(r) {
    if (r.github?.repository !== repository || r.github_publication?.closed) return
    const job = r.github.job
    const action = r.github_publication?.assessed ? 'follow_up' : r.github_publication?.closing ? 'reconcile' : r.github_publication?.recommended ? 'close'
      : job?.level === 5 && !job.approvedAt ? 'approve_job'
      : r.github.attention || ['waiting','blocked'].includes(r.stage) ? 'coordinate' : undefined
    if (!action) return
    return definedFields({ issue:r.github.issue_number, revision:r.revision, action, title:r.subject, url:r.github.url,
      owner:actorName(r.assignment.owner_session), reviewer:r.github_review && actorName(r.github_review.by),
      progress:r.progress, review:r.github_review?.note, attention:r.github.attention, evidence:r.checkpoint?.evidence,
      comment_id:r.github_publication?.comment_id, notification:r.github_publication?.notification, job:job?.name })
  }

  async function decision(files, args, exec) {
    if (args.action === 'decisions') {
      const items = [], handoffs = []
      for (const key of await recordNames(ctx,files,'runtime/dsh-governance/tasks',exec)) {
        const {record} = await readWorkspaceTask(ctx,files,key,exec.signal)
        const stage = inbox && record.github?.repository === repository && reviewStage(record,worker,reviewerSession)
        if (stage && (!args.issue || args.issue === record.github.issue_number)) {
          const qa = ctx.get('agents')?.get(reviewerSession)
          const availability = ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(reviewerSession)
            ? 'archived' : !qa ? 'offline' : qa.status === 'running' ? 'running' : 'loaded'
          handoffs.push({ issue:record.github.issue_number, revision:record.revision, stage,
            reviewer:actorName(reviewerSession), availability,
            next:stage === 'check_publication' ? 'check_original_publication' : 'review_next' })
        }
        const item = pending(record)
        if (item?.action === 'follow_up' && !args.issue && !['pending','unknown'].includes(item.notification) && Date.parse(record.updated_at) < (args.since ?? Date.now()-86400000)) continue
        if (item && (!args.issue || args.issue === item.issue)) items.push(item)
      }
      return {items,...(handoffs.length ? {handoffs} : {}),...(engineering ? {engineering:await engineering.summary(exec)} : {})}
    }
    const {issue:number,revision,action} = args
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('需要确切工单。')
    const {record,target,stat} = await existing(files,number,exec.signal) ?? {}
    if (action === 'reconcile') {
      // A read-only GitHub reconciliation must never send another close or invent a user grant.
      if (!record || record.revision !== revision || !record.github_publication?.recommended ||
          record.github?.repository !== repository) throw new Error('缺少对应版本的验收回执。')
      await checkClosingReceipt(files, record, exec.signal, 'closed', true)
      if (!record.github_publication.closed) {
        const publication = { ...record.github_publication, closed:true, reconciledAt:new Date().toISOString() }
        delete publication.closing
        await writeWorkspaceTask(ctx, target, { ...record, github_publication:publication },
          {kind:'replaceIfVersion',version:stat.version}, exec)
      }
      return {status:'reconciled',issue:number,revision}
    }
    if (!record || pending(record)?.action !== action || record.revision !== revision) throw new Error('请求已变化或未待批准。')
    const closing = action === 'close'
    const verify = async () => {
      if (caller(exec) !== supervisorSession) throw new Error('主管已变化。')
      if (closing) return checkClosingReceipt(files,record,exec.signal,'open')
      const snapshot = await inspect(number,exec.signal)
      requireReady(record,snapshot)
      return jobs.describe(snapshot.issue,snapshot.plan.revision)
    }
    // The assistant, not a phrase matcher, resolves the user's intent and targets.
    // Keep the issue number and revision internal. Never use this signal for L5.
    const input = closing && currentUserInput(exec.agent.session)
    if (args.user_approved !== undefined && !closing) throw new Error('对话关单决定仅适用于 close。')
    if (closing && args.user_approved === false) return {status:'kept_open',issue:number}
    if (closing && input && args.user_approved !== true) {
      return {status:'interpret',issue:number,revision,
        next:'请你结合本轮用户原话和上下文判断。若已同意，直接带 user_approved=true 调 close，无需向用户再确认。未同意则保留开放。'}
    }
    if (closing && args.user_approved === true && !input) {
      throw new Error('当前没有主会话本人的直接输入，不能拿其他会话或旧轮次的决定关单。')
    }
    const consent = input ? {source:'assistant_interpretation',...input} : undefined
    const operation = await verify()
    if (!consent) {
      const reason = closing ? '仅关闭 ' + repository + ' #' + number + ' · ' + record.subject +
        ' · QA ' + safeNote(record.github_review.note).slice(0,240) + ' · 证据 ' + record.github.url +
        '#issuecomment-' + record.github_publication.comment_id + ' · 版本 ' + revision : operation
      if (!await userDecision(ctx,exec,reason)) return {status:'not_approved',issue:number}
    }
    if (await verify() !== operation) throw new Error('审批内容已变。')
    const at = new Date().toISOString()
    const save = (r,version) => writeWorkspaceTask(ctx,target,r,{kind:'replaceIfVersion',version},exec)
    if (!closing) {
      record.github.job.approvedAt = at
      await save(record,stat.version)
      return {status:'authorized_once',issue:number}
    }
    const pub = record.github_publication
    const sameInput = () => isDeepStrictEqual(input,currentUserInput(exec.agent.session))
    if (consent && !sameInput()) throw new Error('用户输入或待办已变化，保留原单。')
    pub.decision = consent ?? {source:'host_once'}
    pub.closing = true
    pub.approvedAt = at
    await save(record,stat.version)
    const reserved = await existing(files,number,exec.signal)
    if (!reserved.record.github_publication.closing || reserved.record.revision !== revision) throw new Error('关单记录异常。')
    if (consent && (caller(exec) !== supervisorSession || !sameInput())) {
      delete pub.closing
      delete pub.decision
      delete pub.approvedAt
      await save(record,reserved.stat.version)
      throw new Error('用户输入已变化，未发送关单请求。')
    }
    const closed = await client.close(number,exec.signal)
    if (closed.number !== number || closed.state !== 'closed') throw new Error('关单响应异常，查原卡。')
    await checkClosingReceipt(files,record,exec.signal,'closed')
    delete pub.closing
    pub.closed = true
    await save(record,reserved.stat.version)
    return {status:'closed',issue:number}
  }
  async function issueSummary(exec,since) {
    if (caller(exec) !== supervisorSession) throw new Error('仅助理可汇总。')
    const files = await workspaceFiles(ctx,workspaceRoot,exec,supervisorPreviewRoot)
    const summary = await decision(files,{action:'decisions',since},exec)
    if (runtime || summary.handoffs || Object.keys(activity).length) summary.queue = {
      ...activity, ...(engineering ? {engineering:summary.engineering} : {}), ...(runtime ? { inbox_runtime: runtime.summary() } : {}),
      ...(summary.handoffs ? { handoffs:summary.handoffs } : {}),
    }
    return summary
  }
  return { tool, runtime, engineering, web, issueSummary: reviewedPublication && issueSummary, validateExecution, validateUpdate, executionDenial, drillTimer, consumeTimer }
}
