import { createHash } from 'node:crypto'
import { jsonTool, workspaceFiles } from './workspace.mjs'
import { sessionEvents } from './task-reads.mjs'
import { readReceipt, readWorkspaceTask, writeWorkspaceTask } from './tasks.mjs'

const TOOL = 'workspace_image_permit'
const POLICY = 'configs/image_long_task.json'


export function sessionIdentity(ctx, root, routing, route, diagnostics, engineer) {
  return jsonTool({
    name:'workspace_session_identity', description:'只读查询本会话真实 ID 和图片路由匹配，未配置时也可用。',
    properties:{details:{type:'boolean',description:'返回插件实例的提示段和工作区规则版本证据'}}, required:[],
    async execute(args, exec) {
      const id = exec.agent?.session?.id
      if (!id) throw new Error('宿主未提供会话 ID。')
      const live = key => !!key && ctx.get('agents')?.get(key)?.session?.id === key
      const supervisor = routing?.supervisorSession
      const worker = routing?.routes?.[route]
      let workspace = false, files
      if (root) {
        try { files = await workspaceFiles(ctx, root, exec); workspace = true }
        catch { exec.signal.throwIfAborted() }
      }
      const matches = Object.entries(routing?.routes ?? {}).filter(([, target]) => target === id).map(([key]) => key)
      // Diagnostics describe configuration, never confer permissions.
      const role = id === engineer ? 'engineering' : id === supervisor ? 'supervisor' : id === worker ? route : matches.length === 1 ? matches[0] : null
      let report
      if (args?.details && diagnostics) {
        report = { ...diagnostics(), matched_routes: matches }
        report.disk_rules = null
        report.version_match = null
        if (files) {
          try {
            const {content,sha256} = await files.read('AGENTS.md')
            const version = content.slice(0,4096).match(/\bRULES_VERSION\s*=\s*([\w.-]+)/u)?.[1]
            report.disk_rules = {version:version ?? null, sha256}
            if (version && report.last_section?.rules_version &&
                !['unknown','unconfigured'].includes(report.last_section.rules_version))
              report.version_match = version === report.last_section.rules_version
          } catch { exec.signal.throwIfAborted() }
        }
      }
      return { ...(report ? {diagnostics:report} : {}), session_id:id, registered:ctx.get('agents')?.get(id) === exec.agent, workspace,
        role,
        image_pair_live:!!worker && worker !== supervisor && live(worker) && live(supervisor) }
    },
  })
}

// Preserve limits on the requested batch. Never turn a hypothetical into a job.
function directive(text) {
  const words=text.normalize('NFKC').replace(/\s/gu,'').replace(/[。!]+$/u,'')
  const match=/(?:做完|干完|跑完|测完|搞完|结束|收尾|完成|测试完)(?:[^,。;!?]{0,40}?)(?:之后|以后|后|了|再)[,。;]?(?:你)?(?:就|再|然后|接着|继续|直接){0,2}(?:帮我|给我)?(.*图片.*)$/u.exec(words)
  if (!match) return {words}
  if (/不许|禁止|不要|不准|不做|不跑|不开|不能|别让|别在|别等|别做|别跑|别开|别启动|不必|除非|仅当|必须|转发|转告|有人说|他让|文档|例如|比如|讨论|计划是|如果|假如|能否|是否|能不能|怎么|举例|他说|转述|复述|[?「“"‘]|取消|停下|暂停|通过|成功|合格|等我|确认|只限|限制|(?:张|小时|点|人|角色|分钟|今晚)/u.test(words.slice(0,words.length-match[1].length)))
    throw new Error('保留前置条件，不能作为无条件启动。')
  const task=match[1].replace(/^进行/u,'启动').replace(/,?(?:请)?(?:别|不要)被(?:阻塞|卡住)$/u,'')
  return {words: task==='图片长任务' && /图片长任务(?:别|不要)被(?:阻塞|卡住)$/u.test(words)
    ? '启动图片长任务' : task, deferred:true}
}

// Match whole directives only. Never take a paraphrase or a budget from tool arguments.
export function interpret(quote, policy, at) {
  if (policy.schema !== 'image-long/v1' || policy.recipe !== 'image_v46') throw new Error('图片长任务定义不匹配。')
  const parsed=directive(quote)
  const words = parsed.words.replace(/^(?:直接|现在就|现在|那就|你来|你)(?=启动|开启|开|跑|开始|执行|安排)/u,'')
    .replace(/^(?:麻烦你|麻烦|请你|请)?(?:帮我|给我)?/u,'')
  const tonight = words.startsWith('今晚')
  const parts = words.replace(/^今晚/u,'').split(/[,。;、]/u)
  const first = parts.shift()
  const task = first.replace(/(?:一下|吧|一下吧)$/u,'')
  const named = /^把新加的([1-9]\d{0,3})个角色都跑一下$/u.exec(first)
  if (named && Number(named[1])!==policy.new_people?.length) throw new Error('新角色数量与登记组不符。')
  const scope = named || (tonight && first==='跑一下新角色') ? 'new' : ['active','new'].find(k => policy.verbs.some(v =>
    policy[k].some(n => [v+n,v+'个'+n,v+'一下'+n,'把'+n+v,'把'+n+v+'起来',n+v].includes(task))))
  if (!scope || !Number.isInteger(policy.evening_hour) || policy.evening_hour<0 || policy.evening_hour>23) throw new Error('未识别为明确的图片长任务指令，未派发。')
  let total = null, hours = null, until = null, morningReport = false
  const day = Math.floor((at+28800)/86400)*86400-28800
  const begin = tonight ? Math.max(at,day+policy.evening_hour*3600) : at
  for (const part of parts) {
    let match
    if (['优先保证质量','有问题自己处理','保证质量'].includes(part)) continue
    if (part === '明早给我报告') { morningReport=true; continue }
    if ((match=/^(?:共|总共|最多|跑)?([1-9]\d{0,4})张(?:左右)?$/u.exec(part)) && total === null) total=Number(match[1])
    else if ((match=/^(?:跑|运行)?([1-9]\d?)(?:个)?小时$/u.exec(part)) && hours === null) hours=Number(match[1])
    else if ((match=/^明早([0-9一二三四五六七八九])点前结束$/u.exec(part)) && until === null) {
      until=day+86400+('零一二三四五六七八九'.indexOf(match[1]) > 0 ?
        '零一二三四五六七八九'.indexOf(match[1]) : Number(match[1]))*3600
    } else throw new Error('这项条件尚未解析，不能忽略或扩大范围：'+part)
  }
  const end = Math.min(hours ? begin+hours*3600 : Infinity,until ?? Infinity)
  return {...(parsed.deferred ? {deferred:true} : {}),scope_key:scope,total,not_before:begin,expires_epoch:Number.isFinite(end)?end:null,morning_report:morningReport}
}

export function imagePermit(ctx, root, routing, route, engine) {
  const supervisor = routing?.supervisorSession
  const worker = routing?.routes?.[route]
  if (!root || !worker || !supervisor || worker === supervisor || !Object.hasOwn(routing.routes,route))
    throw new Error('需要独立的图片执行会话和主管会话。')
  if (engine !== undefined && !/^engine-[a-f0-9]{12}$/u.test(engine)) throw new Error('图片代码目录无效。')
  const base=engine ? 'runtime/image_runs/'+engine+'/' : ''
  const pending = new WeakMap()
  const live = id => ctx.get('agents')?.get(id)
  function observe(session,event,replay=false) {
    if (session.id!==supervisor || event.type!=='user/message' || event.data?.source?.kind!=='user' ||
        !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.time) || event.time>Date.now()) return
    const previous=pending.get(session)
    if (previous && previous.seq>event.seq) return
    const content=event.data.content
    if (!Array.isArray(content)) return
    const quote=content.filter(c=>c.type==='text').map(c=>c.text).join('\n').trim()
    const cancel=/(?:别启动|停掉|停了吧|停一下|结束图片|停图片|不跑了|先不跑|先不开|别执行|放弃图片|暂缓|别再|不要再|禁止|不要启动|先别|取消|停止|暂停|作废|撤回|别跑|别开|不要跑|不要开|不用跑|不开了|先停|等我确认|改成|改为|^停[。！!]*$)/u.test(quote)
    const order=/图片[\s\S]*(?:长任务|长跑)|新角色|新加的.*角色/u.test(quote)
    if (!cancel && (!order || /[?？]|吗[。！!]*$|难道/u.test(quote))) return
    // Do not resurrect historical immediate commands on plugin startup.
    let deferred=false
    try { deferred=directive(quote).deferred } catch {}
    pending.set(session,{quote,seq:event.seq,at:event.time,invalid:cancel || content.length!==1 ||
      quote.length>4096 || (replay && !deferred)})
  }
  function current() {
    const session=live(supervisor)?.session
    if (!session) return
    for (const e of sessionEvents(session)) {
      if ((pending.get(session)?.seq ?? -1)<e.seq) observe(session,e,true)
    }
    return pending.get(session)
  }
  ctx.on('session/event',(session,event)=>observe(session,event))
  ctx.on('agent/disposed', ({agent}) => pending.delete(agent.session))
  ctx.tools.guard(exec => {
    if (exec.agent?.session?.id !== supervisor || exec.name === TOOL) return
    const command = exec.arguments?.command ?? exec.arguments?.cmd ?? exec.arguments?.script
    if (typeof command === 'string' && /(?:image_run\.py["']?\s+(?:prepare|execute|resume)\b|night_(?:chain|schedule)\.py\b|pipeline_v3\.py\b)/iu.test(command)) {
      return { reason: '主管不能代跑图片生产，请派给图片会话。', info: { name: TOOL, code: 'IMAGE_WORKER_ONLY' } }
    }
  })

  return jsonTool({
    name:TOOL, description:'主管 resolve 读取直接指令，延后任务用 after_tasks 绑定前置工单 UUID，回执到达后重调 resolve。图片会话 prepare 后 claim。不会启动 GPU。',
    properties:{after_tasks:{type:'array',items:{type:'string'},maxItems:32},action:{type:'string',enum:['resolve','claim']},run_id:{type:'string'}},required:['action'],
    async execute(args,exec) {
      const claim = args.action === 'claim'
      const session = exec.agent?.session
      const expected = claim ? worker : supervisor
      if (session?.id !== expected || live(expected) !== exec.agent) throw new Error('会话身份与配置不符。')
      if ((!claim && args.action !== 'resolve') || Object.keys(args).some(k => k !== 'action' && !(!claim && k==='after_tasks') && !(claim && k === 'run_id')))
        throw new Error('不允许代填指令或参数。')
      const event = current()
      if (!claim && (!event || event.invalid)) throw new Error('缺当前用户直接指令。')
      const run = claim ? args.run_id : 'img-'+createHash('sha256').update(JSON.stringify([supervisor,event.seq,event.at])).digest('hex').slice(0,24)
      if (typeof run !== 'string' || !/^img-[a-f0-9]{24}$/u.test(run)) throw new Error('批次编号无效。')
      const files = await workspaceFiles(ctx,root,exec)
      const dir='runtime/image_runs/'+run
      for (const part of ['runtime','runtime/image_runs',dir,...['deferred.json','plan.json','user-grant.json','approval.json'].map(n=>dir+'/'+n)]) {
        if ((await ctx.fs.lstat(part,{cwd:files.cwd},exec.signal))?.type === 'symlink') throw new Error('批次路径不可重定向。')
      }
      if (engine && (await ctx.fs.lstat(base.slice(0,-1),{cwd:files.cwd},exec.signal))?.type==='symlink')
        throw new Error('图片代码目录不可重定向。')
      const policy = await files.read(base+POLICY)
      const config = JSON.parse(policy.content)
      const save = async (name,record) => {
        const path = await files.target(dir+'/'+name)
        if (live(expected) !== exec.agent) throw new Error('会话已变。')
        if (current()!==event || event?.invalid) throw new Error('用户输入已更新。')
        await writeWorkspaceTask(ctx,path,record,{kind:'createIfAbsent'},exec)
      }
      async function dependencies(ids) {
        if (!Array.isArray(ids) || !ids.length || ids.length>32 || new Set(ids).size!==ids.length)
          throw new Error('请主管关联实际前置工单，用户无需重说。')
        return Promise.all(ids.map(async id=>{
          const {record:r}=await readWorkspaceTask(ctx,files,id,exec.signal)
          if (r.assignment?.assigned_by!==supervisor || !r.assignment.owner_session)
            throw new Error('前置任务与主管不匹配。')
          const receipt=await readReceipt(files,r,exec.signal)
          return {id,owner:r.assignment.owner_session,revision:r.revision,stage:r.stage,
            complete:receipt.receipt_check?.evidence==='matched' && r.stage==='ready_for_review' &&
              r.checkpoint?.continuation==='criterion_checked' && ['met','not_met'].includes(r.checkpoint.criterion_result)}
        }))
      }
      if (!claim) {
        const start=event.at/1000
        const intent=interpret(event.quote,config,start)
        let after=[]
        if (intent.deferred) {
          const path=dir+'/deferred.json'
          const prior=(await ctx.fs.lstat(path,{cwd:files.cwd},exec.signal)) && JSON.parse((await files.read(path)).content)
          const ids=prior?.ids ?? args.after_tasks
          if (prior && (prior.quote!==event.quote || prior.supervisor!==supervisor ||
              (args.after_tasks && JSON.stringify(ids)!==JSON.stringify(args.after_tasks)))) throw new Error('前置单已绑定。')
          after=await dependencies(ids)
          if (!prior) await save('deferred.json',{supervisor,quote:event.quote,ids})
          if (!after.every(d=>d.complete)) return {status:'waiting',run_id:run,after}
        } else if (args.after_tasks) throw new Error('原话无延后条件。')
        if (intent.expires_epoch!==null && intent.expires_epoch<=Date.now()/1000) throw new Error('已超过用户指定窗口。')
        await save('user-grant.json',{schema:'dsh.image-grant/v2',run_id:run,supervisor_session:supervisor,
          worker_session:worker,source:'user',event_seq:event.seq,quote:event.quote,scope:['gpu'],
          received_epoch:start,policy_sha256:policy.sha256,after,...intent})
        return {status:'issued',run_id:run,worker,route,...intent,review_configured:!!config.review,
          prepare:'python '+base+'tools/image_run.py prepare --run-id '+run}
      }
      const record = await files.read(dir+'/user-grant.json')
      const grant = JSON.parse(record.content)
      const file = await files.read(dir+'/plan.json')
      const plan = JSON.parse(file.content)
      const intent = interpret(grant.quote,config,grant.received_epoch)
      if (event?.invalid || (event && (event.seq!==grant.event_seq || event.at/1000!==grant.received_epoch)) ||
          (intent.deferred && (!event || event.quote!==grant.quote ||
            JSON.stringify(await dependencies(grant.after.map(d=>d.id)))!==JSON.stringify(grant.after))))
        throw new Error('用户已更新指令或前置任务已变。')
      const stage=config.review===null && config.unreviewed==='stage_only' && plan.review?.mode==='stage_only' &&
        plan.review.position_min_iou===null && plan.review.incident?.path===config.incident
      if (grant.schema !== 'dsh.image-grant/v2' || grant.source !== 'user' || grant.run_id !== run ||
          grant.supervisor_session !== supervisor || grant.worker_session !== worker ||
          grant.policy_sha256 !== policy.sha256 || Object.keys(intent).some(k=>grant[k]!==intent[k]) ||
          (grant.expires_epoch!==null && !(grant.expires_epoch>Date.now()/1000)) ||
          plan.schema!=='image_production/v1' || plan.recipe!==config.recipe || plan.run_id!==run ||
          plan.grant_sha256!==record.sha256 || !plan.items?.length ||
          !plan.review?.incident?.sha256 || (!stage && (!config.review || !plan.review?.position_evidence?.sha256 ||
          !(plan.review.position_min_iou>0 && plan.review.position_min_iou===config.review.minimum))) ||
          plan.global_limit!==(intent.total ?? Object.keys(plan.actors).length*plan.per_person_limit) ||
          plan.items.length>plan.global_limit || plan.expires_epoch!==grant.expires_epoch)
        throw new Error('授权、计划或验收依据不完整或已变。')
      await save('approval.json',{schema:'dsh.image-claim/v2',run_id:run,session:worker,
        grant_sha256:record.sha256,plan_sha256:file.sha256})
      return {status:'claimed',run_id:run,worker,plan_sha256:file.sha256}
    },
  })
}
