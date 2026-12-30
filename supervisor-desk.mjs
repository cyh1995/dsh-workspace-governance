import { randomUUID } from 'node:crypto'
import { CITATION, checkCitations, definedFields, jsonTool, text, workspaceFiles } from './workspace.mjs'
import { readWorkspaceTask, writeWorkspaceTask } from './tasks.mjs'

// Only fixed notifications. No caller-supplied message or destination is relayed.
export async function notifyRole(ctx, exec, id, root, message) {
  try {
    const agents = ctx.get('agents')
    const agent = agents?.get(id)
    if (!agent?.followup || agent.session?.id !== id || agents.get(id) !== agent ||
        ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id)) return 'pending'
    await workspaceFiles(ctx, root, { ...exec, agent })
    const senderSessionId = exec.agent.session.id
    try {
      await agent.followup({ id: randomUUID(), role: 'user',
        source: { kind: 'agent-message', form: 'relay', senderSessionId },
        content: [{type: 'text', text: message}] })
      return 'queued'
    } catch { return 'unknown' }
  } catch { return 'pending' }
}

export async function userDecision(ctx, exec, reason) {
  const approval = ctx.get('approval')
  if (!approval?.request || !exec.callId || !exec.definition) throw new Error('主管会话无交互审批入口，保留待办。')
  const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(120000)])
  const answer = await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId,
    reason, displayReason: { en: reason, 'zh-CN': reason }, signal })
  return answer === 'allowed-once' && !signal.aborted && ctx.get('agents')?.get(exec.agent.session.id) === exec.agent
}

export async function recordNames(ctx, files, directory, exec) {
  const path = await files.target(directory)
  const entries = await ctx.fs.stat(path, exec.signal) ? await ctx.fs.listDir(path, exec.signal) : []
  return entries.filter(e => e.type === 'file' && /^[a-f0-9-]{36}\.json$/u.test(e.name)).map(e => e.name.slice(0,-5))
}

// Fixed-route agents can surface resource/permission gaps even outside the Issue queue.
// A coordination reply is never a production permission or a substitute for a native gate.
export function supervisorDesk(ctx, root, config, issueSummary) {
  const supervisor = config.supervisorSession
  const workers = new Set(Object.values(config.routes))
  const dir = 'runtime/dsh-governance/requests'
  const keyFor = actor => Object.keys(config.routes).find(k => config.routes[k] === actor)
  const categories = ['gpu_test','gpu_production','download','install','service','access','other']
  return jsonTool({
    name: 'workspace_request', description: '独立工作完成用 report 附证据，主管 digest 看近期汇总，执行人向主管提出资源或权限缺口。主管 list 后协调、拒绝或在主会话请求用户决策。不会解除停令或签发工具权限。',
    properties: { action: {type:'string',enum:['ask','list','coordinate','decline','consult','report','digest']},
      category: {type:'string',enum:categories}, scope:{type:'string'}, evidence:{type:'array',items:CITATION,maxItems:3}, since:{type:'string'}, request_id:{type:'string'} },
    required: ['action'],
    async execute(args, exec) {
      const id = exec.agent?.session?.id
      if (ctx.get('agents')?.get(id) !== exec.agent || (id !== supervisor && !workers.has(id))) throw new Error('无此角色。')
      const files = await workspaceFiles(ctx, root, exec)
      for (const path of ['runtime','runtime/dsh-governance',dir]) {
        if ((await ctx.fs.lstat(path, { cwd: files.cwd }, exec.signal))?.type === 'symlink') throw new Error('请求目录异常。')
      }
      const read = async key => {
        if (!/^[a-f0-9-]{36}$/u.test(key)) throw new Error('请求 ID 无效。')
        const p = dir + '/' + key + '.json'
        const target = await files.target(p)
        const stat = await ctx.fs.stat(target, exec.signal)
        const item = JSON.parse((await files.read(p)).content)
        if (item.id !== key || !workers.has(item.from) || item.to !== supervisor) throw new Error('请求或路由已变。')
        return { item, target, stat }
      }
      if (args.action === 'digest') {
        if (id !== supervisor) throw new Error('仅助理可汇总。')
        const since = args.since ? Date.parse(args.since) : Date.now() - 86400000
        if (!Number.isFinite(since)) throw new Error('时间无效。')
        const items = []
        for (const key of await recordNames(ctx,files,dir,exec)) {
          const {item} = await read(key)
          if (Date.parse(item.at) >= since || item.status === 'pending')
            items.push({...item, role:keyFor(item.from)})
        }
        for (const key of await recordNames(ctx,files,'runtime/dsh-governance/tasks',exec)) {
          const {record:r} = await readWorkspaceTask(ctx,files,key,exec.signal)
          if (Date.parse(r.updated_at) < since || r.github || !workers.has(r.updated_by)) continue
          items.push(definedFields({id:key,at:r.updated_at,role:keyFor(r.updated_by),status:r.stage,
            scope:r.progress?.slice(0,320),evidence:r.checkpoint?.evidence}))
        }
        const digest = {total:items.length,items:items.sort((a,b) => b.at.localeCompare(a.at)).slice(0,30)}
        if (issueSummary) {
          try {
            const summary = await issueSummary(exec,since)
            digest.issues = summary.items
            if (summary.queue) digest.queue = summary.queue
            digest.total += digest.issues.length + (summary.handoffs?.length ?? 0)
          }
          catch { exec.signal.throwIfAborted(); digest.issues_error = '工单汇总暂不可读，请查原队列。' }
        }
        return digest
      }
      if (['ask','list','report'].includes(args.action)) {
        const items = []
        for (const key of await recordNames(ctx, files, dir, exec)) {
          const { item } = await read(key)
          if ((id === supervisor && item.status === 'pending') || item.from === id) items.push(item)
        }
        if (args.action === 'list') return { items: items.sort((a,b) => b.at.localeCompare(a.at)).slice(0,50) }
        const report = args.action === 'report'
        if (!workers.has(id) || (!report && !categories.includes(args.category))) throw new Error('请选择本人需要的资源。')
        text(args.scope,'scope',320)
        if (/[\r\n]/u.test(args.scope)) throw new Error('请用一句话说明范围，禁止凭据。')
        if (report) {
          if (!Array.isArray(args.evidence) || !args.evidence.length || args.evidence.length>3) throw new Error('报告应有原始证据。')
          const evidence = await checkCitations(files,args.evidence)
          const same = items.find(x => x.status === 'reported' && x.scope === args.scope &&
            JSON.stringify(x.evidence) === JSON.stringify(evidence))
          if (same) return same
          const item = {id:randomUUID(),from:id,to:supervisor,status:'reported',scope:args.scope,evidence,at:new Date().toISOString()}
          await writeWorkspaceTask(ctx,await files.target(dir+'/'+item.id+'.json'),item,{kind:'createIfAbsent'},exec)
          const notification = await notifyRole(ctx,exec,supervisor,root,
            '独立工作已结束 · '+keyFor(id)+' · '+item.id+'。用 workspace_request digest 汇总，非待命令或批准。')
          return {...item,notification}
        }
        const prior = items.find(x => x.status === 'pending' && x.scope === args.scope && x.category === args.category)
        if (prior) return prior
        const item = { id:randomUUID(), from:id, to:supervisor, category:args.category, scope:args.scope,
          status:'pending', at:new Date().toISOString() }
        await writeWorkspaceTask(ctx, await files.target(dir+'/'+item.id+'.json'), item, {kind:'createIfAbsent'}, exec)
        const notification = await notifyRole(ctx,exec,supervisor,root,
          '资源申请 '+item.id+' · '+item.category+'。请用 workspace_request list 核对。已有授权由你协调，缺授权在主对话告知用户。')
        return {...item,notification}
      }
      if (id !== supervisor || !['coordinate','decline','consult'].includes(args.action)) throw new Error('仅主管可处置。')
      const { item, target, stat } = await read(args.request_id)
      if (item.status !== 'pending') return item
      if (args.action === 'coordinate' && item.category !== 'gpu_test') throw new Error('仅已有常规授权的 GPU 测试可直接协调。')
      let status = args.action === 'coordinate' ? 'coordinate_resources' : 'declined'
      if (args.action === 'consult') {
        if (!await userDecision(ctx,exec,'是否同意此范围？仍须原执行闸门 · '+item.category+' · '+item.scope+' · '+item.id)) {
          return {status:'not_approved'}
        }
        status = 'user_agreed_scope'
      }
      const next = {...item,status,at:new Date().toISOString()}
      await writeWorkspaceTask(ctx,target,next,{kind:'replaceIfVersion',version:stat.version},exec)
      const notification = await notifyRole(ctx,exec,item.from,root,
        '资源申请 '+item.id+' 已有答复。workspace_request list 核对原范围，仍须检查停令、锁及原授权。')
      return {...next,notification}
    },
  })
}
