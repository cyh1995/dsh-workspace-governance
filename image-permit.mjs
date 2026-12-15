import { createHash } from 'node:crypto'
import { jsonTool, workspaceFiles } from './workspace.mjs'
import { writeWorkspaceTask } from './tasks.mjs'

const TOOL = 'workspace_image_permit'
const POLICY = 'configs/image_long_task.json'
const TTL = 900000

export function sessionIdentity(ctx, root, routing, route) {
  return jsonTool({
    name:'workspace_session_identity', description:'只读查询本会话真实 ID 和图片路由匹配，未配置时也可用。',
    properties:{}, required:[],
    async execute(_, exec) {
      const id = exec.agent?.session?.id
      if (!id) throw new Error('宿主未提供会话 ID。')
      const live = key => !!key && ctx.get('agents')?.get(key)?.session?.id === key
      const supervisor = routing?.supervisorSession
      const worker = routing?.routes?.[route]
      let workspace = false
      if (root) {
        try { await workspaceFiles(ctx, root, exec); workspace = true }
        catch { exec.signal.throwIfAborted() }
      }
      return { session_id:id, registered:ctx.get('agents')?.get(id) === exec.agent, workspace,
        role:id === supervisor ? 'supervisor' : id === worker ? route : null,
        image_pair_live:!!worker && worker !== supervisor && live(worker) && live(supervisor) }
    },
  })
}

// Match whole directives only. Never take a paraphrase or a budget from tool arguments.
export function interpret(quote, policy, at) {
  if (policy.schema !== 'image-long/v1' || policy.recipe !== 'image_v46') throw new Error('图片长任务定义不匹配。')
  const words = quote.normalize('NFKC').replace(/[ \t]/gu,'').replace(/[。!]+$/u,'')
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
  return {scope_key:scope,total,not_before:begin,expires_epoch:Number.isFinite(end)?end:null,morning_report:morningReport}
}

export function imagePermit(ctx, root, routing, route) {
  const supervisor = routing?.supervisorSession
  const worker = routing?.routes?.[route]
  if (!root || !worker || !supervisor || worker === supervisor || !Object.hasOwn(routing.routes,route))
    throw new Error('需要独立的图片执行会话和主管会话。')
  const pending = new WeakMap()
  const live = id => ctx.get('agents')?.get(id)
  const fresh = at => Number.isSafeInteger(at) && at <= Date.now() && Date.now() - at < TTL
  ctx.on('session/event', (session, event) => {
    if (session.id !== supervisor || event.type !== 'user/message') return
    const {source,content} = event.data
    if (source?.kind === 'runtime-context') return
    pending.delete(session)
    if (source?.kind === 'user' && Number.isSafeInteger(event.seq) && fresh(event.time) &&
        Array.isArray(content) && content.length === 1 && content[0].type === 'text' &&
        typeof content[0].text === 'string' && content[0].text.length <= 500)
      pending.set(session,{quote:content[0].text.trim(),seq:event.seq,at:event.time})
  })
  ctx.on('agent/disposed', ({agent}) => pending.delete(agent.session))
  ctx.tools.guard(exec => {
    if (exec.agent?.session?.id !== supervisor || exec.name === TOOL) return
    const command = exec.arguments?.command ?? exec.arguments?.cmd ?? exec.arguments?.script
    if (typeof command === 'string' && /(?:image_run\.py["']?\s+(?:prepare|execute|resume)\b|night_(?:chain|schedule)\.py\b|pipeline_v3\.py\b)/iu.test(command)) {
      return { reason: '主管不能代跑图片生产，请派给图片会话。', info: { name: TOOL, code: 'IMAGE_WORKER_ONLY' } }
    }
  })

  return jsonTool({
    name:TOOL, description:'主管 resolve 读取本轮直接指令，一次派单。图片会话 prepare 后 claim。不会启动 GPU。',
    properties:{action:{type:'string',enum:['resolve','claim']},run_id:{type:'string'}},required:['action'],
    async execute(args,exec) {
      const claim = args.action === 'claim'
      const session = exec.agent?.session
      const expected = claim ? worker : supervisor
      if (session?.id !== expected || live(expected) !== exec.agent) throw new Error('会话身份与配置不符。')
      if ((!claim && args.action !== 'resolve') || Object.keys(args).some(k => k !== 'action' && !(claim && k === 'run_id')))
        throw new Error('不允许代填指令或参数。')
      const event = pending.get(session)
      if (!claim && (!event || !fresh(event.at))) throw new Error('缺当前用户直接指令。')
      const run = claim ? args.run_id : 'img-'+createHash('sha256').update(JSON.stringify([supervisor,event.seq,event.at])).digest('hex').slice(0,24)
      if (typeof run !== 'string' || !/^img-[a-f0-9]{24}$/u.test(run)) throw new Error('批次编号无效。')
      const files = await workspaceFiles(ctx,root,exec)
      const dir='runtime/image_runs/'+run
      for (const part of ['runtime','runtime/image_runs',dir,...['plan.json','user-grant.json','approval.json'].map(n=>dir+'/'+n)]) {
        if ((await ctx.fs.lstat(part,{cwd:files.cwd},exec.signal))?.type === 'symlink') throw new Error('批次路径不可重定向。')
      }
      const policy = await files.read(POLICY)
      const config = JSON.parse(policy.content)
      const save = async (name,record) => {
        const path = await files.target(dir+'/'+name)
        if (live(expected) !== exec.agent) throw new Error('会话已变。')
        if (!claim && (pending.get(session)!==event || !fresh(event.at))) throw new Error('用户输入已更新。')
        await writeWorkspaceTask(ctx,path,record,{kind:'createIfAbsent'},exec)
      }
      if (!claim) {
        const start=event.at/1000
        const intent=interpret(event.quote,config,start)
        await save('user-grant.json',{schema:'dsh.image-grant/v2',run_id:run,supervisor_session:supervisor,
          worker_session:worker,source:'user',event_seq:event.seq,quote:event.quote,scope:['gpu'],
          received_epoch:start,policy_sha256:policy.sha256,...intent})
        if (pending.get(session)===event) pending.delete(session)
        return {status:'issued',run_id:run,worker,route,...intent,review_configured:!!config.review,
          prepare:'python tools/image_run.py prepare --run-id '+run}
      }
      const record = await files.read(dir+'/user-grant.json')
      const grant = JSON.parse(record.content)
      const file = await files.read(dir+'/plan.json')
      const plan = JSON.parse(file.content)
      const intent = interpret(grant.quote,config,grant.received_epoch)
      if (grant.schema !== 'dsh.image-grant/v2' || grant.source !== 'user' || grant.run_id !== run ||
          grant.supervisor_session !== supervisor || grant.worker_session !== worker ||
          grant.policy_sha256 !== policy.sha256 || Object.keys(intent).some(k=>grant[k]!==intent[k]) ||
          (grant.expires_epoch!==null && !(grant.expires_epoch>Date.now()/1000)) ||
          plan.schema!=='image_production/v1' || plan.recipe!==config.recipe || plan.run_id!==run ||
          plan.grant_sha256!==record.sha256 || !plan.items?.length || !config.review ||
          !plan.review?.incident?.sha256 || !plan.review?.position_evidence?.sha256 ||
          !(plan.review.position_min_iou>0 && plan.review.position_min_iou===config.review.minimum) ||
          plan.global_limit!==(intent.total ?? Object.keys(plan.actors).length*plan.per_person_limit) ||
          plan.items.length>plan.global_limit || plan.expires_epoch!==grant.expires_epoch)
        throw new Error('授权、计划或验收依据不完整或已变。')
      await save('approval.json',{schema:'dsh.image-claim/v2',run_id:run,session:worker,
        grant_sha256:record.sha256,plan_sha256:file.sha256})
      return {status:'claimed',run_id:run,worker,plan_sha256:file.sha256}
    },
  })
}
