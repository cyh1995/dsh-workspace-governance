import { engineeringSession } from './engineering-session.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { restoreRecipient } from './session-approval.mjs'
import { notifyRole } from './supervisor-desk.mjs'
import { writeWorkspaceTask } from './tasks.mjs'
import { jsonTool, workspaceFiles } from './workspace.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v)
const git = v => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v)
const positive = v => Number.isSafeInteger(v) && v > 0
const dir = 'runtime/dsh-governance/engineering'
const visible = ['workspace_engineering', 'workspace_session_identity']
const terminal = ['published','blocked','returned']
const check = (ok, reason) => { if (!ok) throw new Error(reason) }

// A service outage is recoverable before any mutation. A different page or
// a redirect is a mismatch, never permission to publish or to restart a server.
function offline(e) {
  return e.message === 'waiting_for_service' || e.name === 'TimeoutError' ||
    ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EPIPE','UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT'].includes(e.cause?.code)
}
async function pageResponse(p,signal) {
  const url = 'http://127.0.0.1:' + p.port + '/' + p.page.split('/').at(-1)
  const response = await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),
    redirect:'manual',headers:{'Cache-Control':'no-cache'}})
  if (response.status !== 200) {
    await response.body?.cancel()
    check(response.status < 500 && ![408,429].includes(response.status),'waiting_for_service')
    throw new Error('live_http_failed')
  }
  return response
}

// Compare only the approved document fragments. The site may wrap them in its
// own navigation. Never follow redirects or expose HTTP bodies to the model.
async function inspectPage(p, main, signal) {
  const html = (await main.read(p.page)).content.replaceAll('\r\n','\n')
  check(sha(html) === p.artifact,'live_disk_changed')
  const response = await pageResponse(p,signal)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    check(size <= 1024*1024,'page_too_large')
    chunks.push(chunk)
  }
  const served = Buffer.concat(chunks).toString('utf8').replaceAll('\r\n','\n')
  for (const [start,end] of p.readback) {
    const a = html.indexOf(start)
    const b = html.indexOf(end,a + start.length)
    check(a >= 0 && b >= 0 && served.includes(html.slice(a,b+end.length)),'live_fragment_mismatch')
  }
}

// One locally approved delivery. A GitHub assessment can enqueue a preflight,
// never authorize a release. QA owns a separate immutable vote in the inbox.
export function engineeringQueue(ctx, {plan, web, headRetries=0, repository, daily, inbox, worker, reviewer, supervisor,
  reserved, client, python, active, source, verify, verifyTarget}) {
  const p = Object.freeze({...plan})
  check(Number.isInteger(headRetries) && headRetries >= 0 && headRetries <= 2,'invalid_head_retries')
  const id = p.session
  check(typeof id === 'string' && /^[\w.-]{1,128}$/u.test(id) &&
    ![worker,reviewer,supervisor,...reserved].includes(id) && daily !== inbox &&
    positive(p.issue) && positive(p.reviewIssue) && p.issue !== p.reviewIssue && (p.comment === undefined || positive(p.comment)) &&
    [p.version,p.reviewVersion].every(v => typeof v === 'string' && /^sha256:[a-f0-9]{64}$/u.test(v)) &&
    git(p.commit) && hash(p.runner) && hash(p.artifact) && hash(p.previous) && p.previous !== p.artifact &&
    typeof p.page === 'string' && /^(?:[\w-]+\/)*[\w-]+\.html$/u.test(p.page) &&
    (p.readback === undefined || (Array.isArray(p.readback) && p.readback.length > 0 && p.readback.length <= 4 &&
      p.readback.every(pair=>Array.isArray(pair) && pair.length === 2 &&
        pair.every(text=>typeof text === 'string' && text.length > 0 && text.length <= 128)))) &&
    (p.hostSession === undefined || typeof p.hostSession === 'boolean') &&
    (p.waitForPage === undefined || (typeof p.waitForPage === 'boolean' && (!p.waitForPage || p.readback))) &&
    positive(p.tests) && positive(p.port) && p.port <= 65535 && ['python','python3'].includes(python) &&
    typeof p.expiresAt === 'string' && Number.isFinite(Date.parse(p.expiresAt)) &&
    typeof p.approvalRef === 'string' && p.approvalRef.trim(), '工程队列需要独立会话、限定交付物和本地授权。')
  const restoreWeb = p.serviceRunner !== undefined
  if (restoreWeb) check(p.waitForPage && hash(p.serviceRunner) && web?.runner === p.serviceRunner &&
    web.port === p.port && web.page === p.page.split('/').at(-1),'wrong_service_binding')
  const key = sha(JSON.stringify([repository,p.issue,p.commit]))
  const binding = sha(JSON.stringify([repository,worker,reviewer,python,Object.entries(p).sort()]))
  const runner = dir + '/' + p.runner + '.py'
  const lifetime = new AbortController()
  const signal = lifetime.signal
  const live = session => ctx.get('agents')?.get(session)
  const archived = session => ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(session)
  const local = agent => !!agent && live(agent.session?.id) === agent && !archived(agent.session.id) &&
    !ctx.get('workingDirectory')?.host?.(agent.session)
  function enabled() {
    signal.throwIfAborted()
    check(Date.now() < Date.parse(p.expiresAt),'expired')
    active()
  }
  const provision = p.hostSession && engineeringSession(ctx,{daily,id,issue:p.issue,active:enabled})
  const layers = new Map()
  function attach(agent) {
    if (!agent || agent.session?.id !== id || layers.has(agent) || signal.aborted) return
    const layer = agent.ctx?.get?.('tools')
    if (layer?.restrict) layers.set(agent, layer.restrict({allow:[...visible]}))
  }
  function detach(agent) {
    try { layers.get(agent)?.() } catch { /* disposed */ }
    layers.delete(agent)
  }
  function authorize(exec) {
    signal.throwIfAborted()
    exec.signal.throwIfAborted()
    check(local(exec.agent), 'inactive_session')
    check(Date.now() < Date.parse(p.expiresAt), 'expired')
    active()
  }
  async function path(files, name, signal) {
    for (const part of ['runtime','runtime/dsh-governance',dir,name]) {
      check((await ctx.fs.lstat(part,{cwd:files.cwd},signal))?.type !== 'symlink','redirected_path')
    }
    return files.target(name)
  }
  async function slot(files, exec, attemptKey, expected) {
    const file = dir + '/' + attemptKey + '.json'
    const target = await path(files,file,exec.signal)
    const stat = await ctx.fs.stat(target,exec.signal)
    if (stat) check(stat.type === 'file' && stat.size <= 16384,'invalid_record')
    const record = stat ? JSON.parse((await files.read(file)).content) : undefined
    if (stat) check(record?.binding === expected,'plan_changed')
    return {record, save: async data => {
      const row = {...data,binding:expected,issue:p.issue,by:exec.agent.session.id,at:new Date().toISOString()}
      await writeWorkspaceTask(ctx,target,row,stat ? {kind:'replaceIfVersion',version:stat.version} :
        {kind:'createIfAbsent'},exec)
      return row
    }}
  }
  async function load(exec) {
    const root = exec.agent.session.id === reviewer ? inbox : daily
    const main = await workspaceFiles(ctx,daily,exec,root)
    const work = await workspaceFiles(ctx,inbox,exec,root)
    // Keep the original file, digest and marker readable across upgrades. Each
    // subsequent pair of files is bound to the preceding immutable report.
    const prior = []
    let attemptKey = key, expected = binding
    for (;;) {
      const task = await slot(main,exec,attemptKey,expected)
      const vote = await slot(work,exec,attemptKey,expected)
      const r = task.record
      const v = vote.record
      const proof = r?.proof
      const digest = proof && sha(JSON.stringify([expected,proof]))
      if (r) check(r.issue === p.issue && r.by === id && ['preparing','prepared','publishing','waiting_service',...terminal].includes(r.status),'invalid_task')
      if (v) check(v.issue === p.issue && v.by === reviewer && v.digest === digest && digest &&
        ['accept','return'].includes(v.action),'invalid_review')
      if (r?.status === 'waiting_service') check(p.waitForPage && (r.phase === 'prepare' ? !v && !proof :
        r.phase === 'publish' && v?.action === 'accept' && !!proof),'invalid_wait')
      const step = !r ? 'prepare' : r.status === 'waiting_service' ? r.phase : r.status === 'prepared' ? (v ? v.action === 'accept' ? 'publish' : 'return' : 'review') :
        r.status === 'published' && p.readback && !v?.live ? 'check_live' :
        terminal.includes(r.status) && (!r.report || r.report === 'pending') ? 'report' : null
      const marker = '<!-- dsh-engineering:' + attemptKey + ' -->'
      if (prior.length >= headRetries || r?.status !== 'blocked' || r.reason !== 'head_changed_since_qa' ||
          !positive(r.report) || r.result || v?.action !== 'accept' || v.live)
        return {main,work,task,vote,r,v,step,digest,marker,prior}
      validate(proof)
      prior.push({marker,r,v,previous:prior.at(-1)?.r.report})
      attemptKey = sha(JSON.stringify([attemptKey,r.report]))
      expected = sha(JSON.stringify([expected,attemptKey]))
    }
  }
  function validate(x, base) {
    check(x && x.commit === p.commit && x.artifact === p.artifact && x.page === p.page && x.http === true &&
      x.port === p.port && x.tests === p.tests && x.previous === p.previous && git(x.base) &&
      (base ? x.status === 'published' && x.base === base && git(x.field) && x.field !== base && x.remote === true :
        x.status === 'prepared'), 'invalid_proof')
    return {commit:p.commit,artifact:p.artifact,page:p.page,http:true,port:p.port,tests:p.tests,
      previous:p.previous,base:x.base,status:x.status,...(base ? {field:x.field,remote:true} : {})}
  }
  async function preflight(state,exec) {
    authorize(exec)
    const receipt = await source(state.work,exec.signal)
    check(receipt,'missing_assessment')
    await verify(state.work,receipt,exec.signal)
    await verifyHistory(state,exec)
    if (state.r?.proof) validate(state.r.proof)
    authorize(exec)
  }
  async function run(state,exec) {
    const {main,step,r} = state
    const shell = ctx.get('shell')
    const sandboxPolicy = ctx.get('sandboxPolicy')?.resolve({session:exec.agent.session})
    check(shell?.resolve && shell.execute && ['workspace-write','danger-full-access'].includes(sandboxPolicy?.mode),
      'shell_unavailable')
    await path(main,runner,exec.signal)
    check((await main.read(runner)).sha256 === p.runner,'changed_runner')
    const base = step === 'publish' ? validate(r.proof).base : undefined
    authorize(exec)
    const spec = shell.resolve({command:python + ' -I -B -X utf8 ' + runner + ' ' + step + ' ' + p.port + ' ' + (base ?? '-'),
      workdir:main.cwd,sandboxPolicy,signal:exec.signal,stdoutMaxBytes:32768,timeoutMs:240000})
    const result = await (await shell.execute(spec)).result()
    check(!result.aborted && !result.timedOut && !result.stdout?.truncated && result.exitCode === 0,'unknown_result')
    const proof = JSON.parse(result.stdout.text)
    if (p.waitForPage && proof.status === 'waiting_service' && proof.phase === step && proof.mutated === false)
      return {status:'waiting_service',phase:step}
    if (proof.status === 'blocked' && step === 'publish' && proof.reason === 'head_changed_since_qa')
      return {status:'blocked',reason:proof.reason,proof:r.proof}
    if (proof.status === 'blocked') throw new Error(/^[a-zA-Z0-9_]{1,64}$/u.test(proof.reason) ? proof.reason : 'runner_blocked')
    return validate(proof,base)
  }
  function describe(r,v) {
    if (r.status === 'published' && p.readback && v.live !== 'verified')
      return '已推送 ' + r.result.field + '，独立 QA 现场回读异常。请保留现场核对，不重复发布或关单。'
    if (r.status === 'published') return '独立 QA 通过。现场提交 ' + r.result.field +
      '，远端和 HTTP 已回读。' + (v.live === 'verified' ? 'QA 已独立比对磁盘及服务页面。' : '') + '回归 ' + p.tests + ' 项通过。建议用户验收后决定是否关单。'
    if (r.status === 'returned') return 'QA 退回，未发布。'
    return '工程执行暂停，需核对现场。原因 ' + r.reason + '。禁止重复发布。'
  }
  function reportBody({marker,r,v},stamp,previous) {
    return marker + '\n工程 Agent · 任务 ' + key + ' · 来源 #' + p.reviewIssue + ' · 候选 ' + p.commit +
      '\n' + describe(r,v) + '\n' + p.page + ' · SHA256 ' + p.artifact +
      (r.web === 'started' ? '\n已按需启动本机网页并回读。' : '') +
      '\n工程 ' + id.slice(-8) + ' · ' + stamp + (v ? ' · QA ' + reviewer.slice(-8) + ' · ' + v.at : '') +
      (previous ? '\n接续回执 ' + previous + (r.proof ? ' · 复核基线 ' + r.proof.base : '') : '')
  }
  async function verifyHistory(state,exec) {
    const comments = await verifyTarget(exec.signal) ?? await client.comments(p.issue,exec.signal)
    if (!state.prior.length) return comments
    const actor = await client.viewer(exec.signal)
    for (const item of state.prior) {
      const matches = comments.filter(c=>c.body?.startsWith(item.marker))
      const c = matches[0]
      check(matches.length === 1 && c.id === item.r.report && positive(actor.id) && c.user?.id === actor.id &&
        c.created_at && c.created_at === c.updated_at,'check_previous_report')
      // Before 0.7.2 the final save replaced the local posting timestamp.
      const stamp = item.r.reportAt ?? c.body.split('\n').find(line=>line.startsWith('工程 ' + id.slice(-8) + ' · '))?.split(' · ')[1]
      check(Number.isFinite(Date.parse(stamp)) && new Date(stamp).toISOString() === stamp &&
        c.body === reportBody(item,stamp,item.previous),'check_previous_report')
    }
    return comments
  }
  async function report(state,exec) {
    const {task,r} = state
    authorize(exec)
    if (r.status === 'published') {
      check(state.v?.action === 'accept','missing_qa')
      validate(r.result,validate(r.proof).base)
      if (p.readback) check(state.v.live && state.v.field === r.result.field,'missing_live_check')
    }
    const comments = await verifyHistory(state,exec)
    const body = reportBody(state,r.reportAt ?? r.at,state.prior.at(-1)?.r.report)
    const matches = comments.filter(c=>c.body?.startsWith(state.marker))
    authorize(exec)
    let posted
    if (r.report === 'pending') {
      const actor = await client.viewer(exec.signal)
      check(matches.length === 1 && positive(actor.id) && matches[0].user?.id === actor.id &&
        matches[0].created_at === matches[0].updated_at,'check_previous_report')
      posted = matches[0]
    } else {
      check(!matches.length,'check_previous_report')
      await task.save({...r,reportAt:r.at,report:'pending'})
      posted = await client.comment(p.issue,body,exec.signal)
    }
    check(positive(posted?.id) && posted.body === body,'check_report')
    const current = await load(exec)
    check(current.r?.report === 'pending','report_changed')
    await current.task.save({...r,reportAt:r.reportAt ?? r.at,report:posted.id})
    const retry = r.reason === 'head_changed_since_qa' && state.prior.length < headRetries
    if (retry) kick()
    const notice = retry ? '发布前基线变动，本轮未写入。已安排重新预检和独立验收。' : describe(r,state.v)
    await notifyRole(ctx,exec,supervisor,daily,'工程单 #' + p.issue + ' ' + notice)
  }

  let wakeResult = 'starting', lastError, waiting, restoration, webRecovery
  function deferService(step) {
    if (waiting !== step) {
      hints = 0
      nextHint = 0
      wakeResult = 'waiting_for_service'
    }
    waiting = step
    return false
  }
  async function available(s,signal) {
    if (!p.waitForPage || !['prepare','publish','check_live'].includes(s.step)) return true
    try {
      const response = await pageResponse(p,signal)
      await response.body?.cancel()
      waiting = undefined
      restoration = undefined
      return true
    } catch (e) {
      signal.throwIfAborted()
      if (offline(e)) return deferService(s.step)
      waiting = undefined
      throw e
    }
  }
  function view(s) {
    const status = s.r?.status ?? (waiting === 'prepare' ? 'waiting_service' :
      provision && !provision.ready() ? 'waiting_session' : wakeResult === 'queued_prepare' ? 'queued' :
      s.prior.length ? 'retry_pending' : 'waiting_assessment')
    return {task_id:key,issue:p.issue,review_issue:p.reviewIssue,session:id,status,
      attempt:s.prior.length+1,head_retries:headRetries,
      ...(s.prior.length ? {previous_report:s.prior.at(-1).r.report} : {}),
      ...(s.r?.proof ? {base:s.r.proof.base} : {}),
      ...(restoration ? {service_restore:restoration} : {}),
      ...((s.r?.web ?? webRecovery) ? {web:s.r?.web ?? webRecovery} : {}),
      ...(provision ? {session_ready:provision.ready()} : {}),
      ...(waiting && waiting === s.step ? {waiting_for:'service',port:p.port} : {}),
      next:s.step,wake:wakeResult,...(lastError ? {last_error:lastError} : {}),review:s.v?.action ?? null,report:s.r?.report ?? null,
      ...(s.v?.live ? {live:s.v.live} : {}),...(s.r?.reason ? {reason:s.r.reason} : {}),...(s.r?.result ? {field:s.r.result.field} : {})}
  }
  async function execute(args, input) {
    const who = input.agent?.session?.id
    check([id,reviewer,supervisor].includes(who) && local(input.agent),'wrong_session')
    const exec = {agent:input.agent,signal:AbortSignal.any([signal,input.signal])}
    const s = await load(exec)
    if (args.action === 'status') return view(s)
    if (args.action === 'check_live') {
      check(who === reviewer && s.step === 'check_live' && s.v?.action === 'accept','qa_only')
      authorize(exec)
      validate(s.r.result,validate(s.r.proof).base)
      await verifyTarget(exec.signal)
      let live = 'verified'
      try { await inspectPage(p,s.main,exec.signal) }
      catch (e) {
        exec.signal.throwIfAborted()
        if (p.waitForPage && offline(e)) {
          deferService(s.step)
          return view(s)
        }
        live = /^live_\w+$/u.test(e.message) ? e.message : 'live_check_failed'
      }
      authorize(exec)
      await s.vote.save({...s.v,live,field:s.r.result.field})
      kick()
      return view(await load(exec))
    }
    if (args.action !== 'run') {
      check(who === reviewer && s.step === 'review' && ['review','accept','return'].includes(args.action),'qa_only')
      await preflight(s,exec)
      if (args.action === 'review') return {...view(s),proof:s.r.proof,digest:s.digest,
        candidate:'https://github.com/'+repository+'/blob/'+p.commit+'/'+p.page,approval:p.approvalRef,
        expected:{commit:p.commit,artifact:p.artifact,previous:p.previous,tests:p.tests,page:p.page,port:p.port}}
      check(args.digest === s.digest && hash(args.digest),'stale_review')
      await s.vote.save({action:args.action,digest:s.digest})
      kick()
      return view(await load(exec))
    }
    check(who === id,'engineer_only')
    if (!s.step || s.step === 'review') return view(s)
    if (s.step === 'check_live' && !restoreWeb) return view(s)
    if (s.step === 'report') {
      await report(s,exec)
      return view(await load(exec))
    }
    authorize(exec)
    if (!await available(s,exec.signal)) {
      if (!restoreWeb || restoration) return view(s)
      // The timer never starts a process. Only the bound agent may request
      // the one approved helper, after the same issue and receipt checks.
      await preflight(s,exec)
      if (restoration) return view(s)
      restoration = {status:'check_web_result'}
      restoration = await web.ensure(exec)
      if (!['started','ready'].includes(restoration.status)) return view(s)
      webRecovery = restoration.status
      if (!await available(s,exec.signal)) return view(s)
    }
    if (s.step === 'check_live') { kick(); return view(s) }
    await preflight(s,exec)
    if (s.step === 'return') {
      await s.task.save({...s.r,status:'returned'})
    } else {
      const stage = s.step === 'publish' ? 'publishing' : 'preparing'
      const claimed = await s.task.save({...s.r,status:stage})
      const locked = await load(exec)
      check(locked.r?.status === stage && locked.r.at === claimed.at,'claim_changed')
      let update
      try {
        const result = await run({...locked,step:s.step},exec)
        if (result.status === 'blocked') update = result
        else if (result.status === 'waiting_service') {
          deferService(s.step)
          update = {...result,...(s.r?.proof ? {proof:s.r.proof} : {})}
        } else update = result.status === 'prepared' ? {proof:result,status:'prepared'} :
          {proof:s.r.proof,status:'published',result}
      } catch (error) {
        update = {...claimed,status:'blocked',reason:error.message !== 'head_changed_since_qa' && /^\w{1,64}$/u.test(error.message) ? error.message : 'unknown_result'}
      }
      if (s.r?.web || webRecovery) update.web = s.r?.web ?? webRecovery
      await locked.task.save(update)
    }
    const after = await load(exec)
    if (after.step === 'report') await report(after,exec)
    else if (after.r.status !== 'waiting_service') kick()
    return view(await load(exec))
  }
  // Only wake the owner of the current durable step. No supervisor delivery,
  // scheduler or active chat window is needed to advance the queue.
  let running = false, scheduled, nextHint = 0, lastStep, hints = 0
  async function wake() {
    if (running || signal.aborted) return
    running = true
    try {
      const timeout = AbortSignal.any([signal,AbortSignal.timeout(15000)])
      enabled()
      const get = async uid => live(uid) ?? await restoreRecipient(ctx,uid,timeout)
      const agent = provision ? await provision.ensure(timeout) : await get(id)
      const exec = {agent,signal:timeout}
      authorize(exec)
      attach(agent)
      const s = await load(exec)
      if (!s.step) return wakeResult = s.r?.report === 'pending' || !terminal.includes(s.r?.status) ? 'reconcile' : 'finished'
      if (!await source(s.work,timeout)) {
        waiting = undefined
        return wakeResult = 'waiting_assessment'
      }
      const restore = !await available(s,timeout)
      if (restore && (!restoreWeb || restoration)) return
      const handoff = restore ? 'restore_web' : s.step
      const hintKey = s.marker + handoff
      if (lastStep !== hintKey) hints = 0
      if (hints >= 3) return wakeResult = 'check_unanswered_step'
      if (lastStep === hintKey && Date.now() < nextHint) return
      const qa = !restore && ['review','check_live'].includes(s.step)
      const target = qa ? await get(reviewer) : agent
      check(local(target) && target.followup,'recipient_offline')
      await workspaceFiles(ctx,qa ? inbox : daily,{agent:target,signal:timeout})
      if (target.status === 'running' || target.inbox?.nextStep?.length || target.inbox?.nextTurn?.length)
        return wakeResult = 'busy'
      authorize(exec)
      lastStep = hintKey
      nextHint = Date.now()+300000
      hints++
      const hint = restore ? '仅调用一次 workspace_engineering run，按已登记范围检查并恢复本机网页，禁止启动计算服务。' :
        s.step === 'check_live' ? '仅调用一次 workspace_engineering check_live，独立核对已发布页面。' : qa ? '调用 workspace_engineering review。独立核对候选、现场旧版、测试与 HTTP 证据。带原 digest 调用 accept 或 return。' :
        '仅调用一次 workspace_engineering run。按回执结束，不另派、不手工发布。'
      await target.followup({id:randomUUID(),role:'user',source:{kind:'plugin:comfy-workspace-governance'},
        content:[{type:'text',text:'工程单 #' + p.issue + ' · ' + handoff + '。' + hint}]})
      wakeResult = 'queued_' + handoff
    } catch (e) { wakeResult = /^\w{1,64}$/u.test(e.message) ? e.message : 'check_binding_or_host' }
    finally { running = false }
  }
  function kick() {
    if (signal.aborted || scheduled) return
    scheduled = setImmediate(()=>{scheduled = undefined; void wake()})
  }
  ctx.on('agent/created',({agent})=>{attach(agent); if ([id,reviewer].includes(agent.session?.id)) kick()})
  ctx.on('agent/disposed',({agent})=>detach(agent))
  ctx.effect?.(()=>{
    const timer = setInterval(kick,60000)
    timer.unref()
    return ()=>{
      lifetime.abort()
      clearInterval(timer)
      clearImmediate(scheduled)
      for (const a of layers.keys()) detach(a)
    }
  })
  return {
    id,kick,wake, start() {attach(live(id)); kick()},
    deny(exec) {
      if (exec.agent?.session?.id === id && (!local(exec.agent) || !visible.includes(exec.name)))
        return {reason:'工程会话仅运行已批准的固定交付。',info:{code:'ENGINEERING_SCOPE'}}
    },
    async summary(exec) {
      try { return view(await load(exec)) }
      catch { return {issue:p.issue,session:id,status:'check_binding_or_workspace'} }
    },
    tool:jsonTool({name:'workspace_engineering',description:'固定工程单。工程会话 run 自动按阶段执行。独立验收会话 review 后带 digest 验收或退回。助理仅 status。',
      properties:{action:{type:'string',enum:['status','run','review','accept','return','check_live']},digest:{type:'string'}},
      required:['action'],async execute(args,input) {
        try {
          const result = await execute(args,input)
          if (args.action !== 'status') lastError = undefined
          return result
        } catch (e) {
          if ([id,reviewer].includes(input.agent?.session?.id))
            lastError = /^\w{1,64}$/u.test(e.message) ? e.message : 'check_receipt_or_host'
          throw e
        }
      }})
  }
}
