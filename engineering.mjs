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

// Compare only the approved document fragments. The site may wrap them in its
// own navigation. Never follow redirects or expose HTTP bodies to the model.
async function inspectPage(p, main, signal) {
  const html = (await main.read(p.page)).content.replaceAll('\r\n','\n')
  check(sha(html) === p.artifact,'live_disk_changed')
  const url = 'http://127.0.0.1:' + p.port + '/' + p.page.split('/').at(-1)
  const response = await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),
    redirect:'error',headers:{'Cache-Control':'no-cache'}})
  check(response.status === 200,'live_http_failed')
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
export function engineeringQueue(ctx, {plan, repository, daily, inbox, worker, reviewer, supervisor,
  reserved, client, python, active, source, verify, verifyTarget}) {
  const p = Object.freeze({...plan})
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
    positive(p.tests) && positive(p.port) && p.port <= 65535 && ['python','python3'].includes(python) &&
    typeof p.expiresAt === 'string' && Number.isFinite(Date.parse(p.expiresAt)) &&
    typeof p.approvalRef === 'string' && p.approvalRef.trim(), '工程队列需要独立会话、限定交付物和本地授权。')
  const key = sha(JSON.stringify([repository,p.issue,p.commit]))
  const binding = sha(JSON.stringify([repository,worker,reviewer,python,Object.entries(p).sort()]))
  const file = dir + '/' + key + '.json'
  const runner = dir + '/' + p.runner + '.py'
  const lifetime = new AbortController()
  const signal = lifetime.signal
  const live = session => ctx.get('agents')?.get(session)
  const archived = session => ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(session)
  const local = agent => !!agent && live(agent.session?.id) === agent && !archived(agent.session.id) &&
    !ctx.get('workingDirectory')?.host?.(agent.session)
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
  async function slot(files, exec) {
    const target = await path(files,file,exec.signal)
    const stat = await ctx.fs.stat(target,exec.signal)
    if (stat) check(stat.type === 'file' && stat.size <= 16384,'invalid_record')
    const record = stat ? JSON.parse((await files.read(file)).content) : undefined
    if (stat) check(record?.binding === binding,'plan_changed')
    return {record, save: async data => {
      const row = {...data,binding,issue:p.issue,by:exec.agent.session.id,at:new Date().toISOString()}
      await writeWorkspaceTask(ctx,target,row,stat ? {kind:'replaceIfVersion',version:stat.version} :
        {kind:'createIfAbsent'},exec)
      return row
    }}
  }
  async function load(exec) {
    const root = exec.agent.session.id === reviewer ? inbox : daily
    const main = await workspaceFiles(ctx,daily,exec,root)
    const work = await workspaceFiles(ctx,inbox,exec,root)
    const task = await slot(main,exec)
    const vote = await slot(work,exec)
    const r = task.record
    const v = vote.record
    const proof = r?.proof
    const digest = proof && sha(JSON.stringify([binding,proof]))
    if (r) check(r.by === id && ['preparing','prepared','publishing',...terminal].includes(r.status),'invalid_task')
    if (v) check(v.by === reviewer && v.digest === digest && digest &&
      ['accept','return'].includes(v.action),'invalid_review')
    const step = !r ? 'prepare' : r.status === 'prepared' ? (v ? v.action === 'accept' ? 'publish' : 'return' : 'review') :
      r.status === 'published' && p.readback && !v?.live ? 'check_live' :
      terminal.includes(r.status) && (!r.report || r.report === 'pending') ? 'report' : null
    return {main,work,task,vote,r,v,step,digest}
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
    await verifyTarget(exec.signal)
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
  async function report(state,exec) {
    const {task,r} = state
    authorize(exec)
    if (r.status === 'published') {
      check(state.v?.action === 'accept','missing_qa')
      validate(r.result,validate(r.proof).base)
      if (p.readback) check(state.v.live && state.v.field === r.result.field,'missing_live_check')
    }
    await verifyTarget(exec.signal)
    const marker = '<!-- dsh-engineering:' + key + ' -->'
    const body = marker + '\n工程 Agent · 任务 ' + key + ' · 来源 #' + p.reviewIssue + ' · 候选 ' + p.commit +
      '\n' + describe(r,state.v) + '\n' + p.page + ' · SHA256 ' + p.artifact +
      '\n工程 ' + id.slice(-8) + ' · ' + (r.reportAt ?? r.at) + (state.v ? ' · QA ' + reviewer.slice(-8) + ' · ' + state.v.at : '')
    const matches = (await client.comments(p.issue,exec.signal)).filter(c=>c.body?.startsWith(marker))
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
    await current.task.save({...r,report:posted.id})
    await notifyRole(ctx,exec,supervisor,daily,'工程单 #' + p.issue + ' ' + describe(r,state.v))
  }

  let wakeResult = 'starting', lastError
  function view(s) {
    return {task_id:key,issue:p.issue,review_issue:p.reviewIssue,session:id,status:s.r?.status ?? 'waiting_assessment',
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
    if (!s.step || ['review','check_live'].includes(s.step)) return view(s)
    if (s.step === 'report') {
      await report(s,exec)
      return view(await load(exec))
    }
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
        update = result.status === 'prepared' ? {proof:result,status:'prepared'} : {...claimed,status:'published',result}
      } catch (error) {
        update = {...claimed,status:'blocked',reason:/^\w{1,64}$/u.test(error.message) ? error.message : 'unknown_result'}
      }
      await locked.task.save(update)
    }
    const after = await load(exec)
    if (after.step === 'report') await report(after,exec)
    else kick()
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
      active()
      check(Date.now() < Date.parse(p.expiresAt),'expired')
      const get = async uid => live(uid) ?? await restoreRecipient(ctx,uid,timeout)
      const agent = await get(id)
      const exec = {agent,signal:timeout}
      authorize(exec)
      attach(agent)
      const s = await load(exec)
      if (!s.step) return wakeResult = s.r?.report === 'pending' || !terminal.includes(s.r?.status) ? 'reconcile' : 'finished'
      if (!await source(s.work,timeout)) return wakeResult = 'waiting_assessment'
      if (lastStep !== s.step) hints = 0
      if (hints >= 3) return wakeResult = 'check_unanswered_step'
      if (lastStep === s.step && Date.now() < nextHint) return
      const qa = ['review','check_live'].includes(s.step)
      const target = qa ? await get(reviewer) : agent
      check(local(target) && target.followup,'recipient_offline')
      await workspaceFiles(ctx,qa ? inbox : daily,{agent:target,signal:timeout})
      if (target.status === 'running' || target.inbox?.nextStep?.length || target.inbox?.nextTurn?.length)
        return wakeResult = 'busy'
      authorize(exec)
      lastStep = s.step
      nextHint = Date.now()+300000
      hints++
      const hint = s.step === 'check_live' ? '仅调用一次 workspace_engineering check_live，独立核对已发布页面。' : qa ? '调用 workspace_engineering review。独立核对候选、现场旧版、测试与 HTTP 证据。带原 digest 调用 accept 或 return。' :
        '仅调用一次 workspace_engineering run。按回执结束，不另派、不手工发布。'
      await target.followup({id:randomUUID(),role:'user',source:{kind:'plugin:comfy-workspace-governance'},
        content:[{type:'text',text:'工程单 #' + p.issue + ' · ' + s.step + '。' + hint}]})
      wakeResult = 'queued_' + s.step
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
