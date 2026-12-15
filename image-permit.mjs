import { jsonTool, workspaceFiles } from './workspace.mjs'
import { writeWorkspaceTask } from './tasks.mjs'

const TOOL = 'workspace_image_permit'
const TTL = 15 * 60 * 1000

// This is a coordination boundary for cooperating agents, not a Windows security boundary.
export function imagePermit(ctx, root, routing, route) {
  const supervisor = routing?.supervisorSession
  const worker = routing?.routes?.[route]
  if (!root || typeof route !== 'string' || !Object.hasOwn(routing?.routes ?? {}, route) ||
      !worker || !supervisor || worker === supervisor) throw new Error('需要独立的图片执行会话和主管会话。')
  const previews = new WeakMap()
  const pending = new WeakMap()
  const live = id => ctx.get('agents')?.get(id)
  const fresh = at => Number.isSafeInteger(at) && at <= Date.now() && Date.now() - at < TTL

  ctx.on('session/event', (session, event) => {
    if (session.id !== supervisor || event.type !== 'user/message') return
    const { source, content } = event.data
    if (source?.kind === 'runtime-context') return
    const preview = previews.get(session)
    previews.delete(session)
    pending.delete(session)
    if (source?.kind !== 'user' || !Number.isSafeInteger(event.seq) || !fresh(event.time) ||
        !Array.isArray(content) || content.length !== 1 || content[0].type !== 'text' ||
        typeof content[0].text !== 'string') return
    const quote = content[0].text.trim()
    const explicit = /^批准图片生产 ([a-zA-Z0-9_-]{1,64}) ([a-f0-9]{12})$/u.exec(quote)
    if (explicit) {
      pending.set(session, { quote, run: explicit[1], prefix: explicit[2], seq: event.seq, at: event.time })
    } else if (preview && fresh(preview.at) && event.time >= preview.at && [preview.phrase, preview.phrase.replace("今晚","本批")].includes(quote)) {
      pending.set(session, { quote, run: preview.run, prefix: preview.hash, seq: event.seq, at: event.time })
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    previews.delete(agent.session)
    pending.delete(agent.session)
  })
  ctx.tools.guard(exec => {
    if (exec.agent?.session?.id !== supervisor || exec.name === TOOL) return
    const command = exec.arguments?.command ?? exec.arguments?.cmd ?? exec.arguments?.script
    if (typeof command === 'string' && /(?:image_run\.py["']?\s+(?:execute|resume)\b|night_(?:chain|schedule)\.py\b|pipeline_v3\.py\b)/iu.test(command)) {
      return { reason: '主管不能代跑图片生产，请派给图片会话。', info: { name: TOOL, code: 'IMAGE_WORKER_ONLY' } }
    }
  })

  return jsonTool({
    name: TOOL,
    description: '主管 preview 批次、issue 绑定最近一条用户原话，指定图片会话 claim。不会启动 GPU。',
    properties: { action: { type:'string', enum:['preview','issue','claim'] }, run_id: { type:'string' } },
    required: ['action','run_id'],
    async execute(args, exec) {
      const { action, run_id: run } = args
      if (!['preview','issue','claim'].includes(action) || typeof run !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(run) ||
          Object.keys(args).some(k => !['action','run_id'].includes(k))) throw new Error('批次参数无效。')
      const expected = action === 'claim' ? worker : supervisor
      const session = exec.agent?.session
      if (session?.id !== expected || live(expected) !== exec.agent) throw new Error('会话身份与配置不符。')
      const files = await workspaceFiles(ctx, root, exec)
      const dir = 'runtime/image_runs/' + run
      for (const part of ['runtime','runtime/image_runs',dir, ...['plan.json','user-grant.json','approval.json'].map(n=>dir+'/'+n)]) {
        if ((await ctx.fs.lstat(part, {cwd:files.cwd}, exec.signal))?.type === 'symlink') throw new Error('批次路径不可重定向。')
      }
      const { content, sha256: hash } = await files.read(dir+'/plan.json')
      const plan = JSON.parse(content)
      if (plan.schema !== 'image_production/v1' || plan.recipe !== 'image_v46' || plan.run_id !== run ||
          !(plan.review?.position_min_iou > 0 && plan.review.position_min_iou <= 1) ||
          !plan.review.incident?.sha256 || !plan.review.position_evidence?.sha256 ||
          !Number.isSafeInteger(plan.global_limit) || plan.global_limit <= 0 ||
          !Number.isSafeInteger(plan.per_person_limit) || plan.per_person_limit <= 0 ||
          !Number.isFinite(plan.hours) || plan.hours <= 0 || !plan.items?.length) {
        throw new Error('计划或验收依据不完整。')
      }
      if (action === 'preview') {
        const phrase = '今晚生产' + plan.global_limit + '张，跑' + plan.hours + '小时'
        previews.set(session, {run,hash,phrase,at:Date.now()})
        return {run_id:run, plan_sha256:hash, worker, hours:plan.hours, total:plan.global_limit,
          per_person:plan.per_person_limit, coverage:plan.coverage, uncovered:plan.uncovered,
          dirs:plan.dirs, attempts:plan.items.length, review:plan.review,
          confirmation:'批准图片生产 '+run+' '+hash.slice(0,12), phrase}
      }
      const save = async (name, record) => {
        const target = await files.target(dir+'/'+name)
        if (live(expected) !== exec.agent) throw new Error('会话已变。')
        await writeWorkspaceTask(ctx,target,record,{kind:'createIfAbsent'},exec)
        return {run_id:run,plan_sha256:hash,worker,status:name==='approval.json'?'claimed':'issued'}
      }
      if (action === 'issue') {
        const event = pending.get(session)
        if (!event || !fresh(event.at) || event.run !== run || !hash.startsWith(event.prefix)) {
          throw new Error('缺少当前批次的明确用户授权，禁止代签。')
        }
        pending.delete(session)
        const start = event.at / 1000
        return save('user-grant.json',{schema:'dsh.image-grant/v1',run_id:run,plan_sha256:hash,
          supervisor_session:supervisor,worker_session:worker,source:'user',event_seq:event.seq,
          quote:event.quote,scope:['gpu'],received_epoch:start,expires_epoch:start+plan.hours*3600})
      }
      const record = await files.read(dir+'/user-grant.json')
      const grant = JSON.parse(record.content)
      if (grant.schema !== 'dsh.image-grant/v1' || grant.run_id !== run || grant.source !== 'user' ||
          grant.plan_sha256 !== hash || grant.supervisor_session !== supervisor ||
          grant.worker_session !== worker || !(grant.expires_epoch > Date.now()/1000)) {
        throw new Error('授权过期或与批次不符。')
      }
      return save('approval.json',{schema:'dsh.image-claim/v1',run_id:run,session:worker,grant_sha256:record.sha256})
    },
  })
}
