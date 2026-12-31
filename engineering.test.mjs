import { localWeb } from './local-web.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path/posix'
import { engineeringQueue } from './engineering.mjs'

function fixture(t,override={}) {
  const source = 'fixture'
  const plan = {session:'eng',issue:3,reviewIssue:4,version:'sha256:'+'a'.repeat(64),
    reviewVersion:'sha256:'+'b'.repeat(64),comment:8,runner:createHash('sha256').update(source).digest('hex'),
    commit:'c'.repeat(40),artifact:'d'.repeat(64),previous:'e'.repeat(64),port:8000,page:'site/page.html',
    tests:2,approvalRef:'local approval',expiresAt:new Date(Date.now()+3600000).toISOString(),...override}
  const files = new Map(), messages = [], calls = [], comments = []
  const agents = new Map(['eng','qa','worker','lead'].map(id=>[id,{id, session:{id,
    cwd:['eng','lead'].includes(id)?'/daily':'/work'},followup:async m=>messages.push([id,m.content[0].text])}]))
  const runner = '/daily/runtime/dsh-governance/engineering/'+plan.runner+'.py'
  files.set(runner,source)
  const f = {agents,files,messages,calls,comments,plan,runner,ready:true}
  const shell = {resolve:x=>x,execute:async spec=>({result:async()=>{
    calls.push(spec)
    const pub = spec.command.includes(' publish ')
    const data = {status:'prepared',commit:plan.commit,previous:plan.previous,artifact:plan.artifact,
      tests:plan.tests,port:plan.port,page:plan.page,http:true,base:'f'.repeat(40),
      ...(pub?{status:'published',field:'a'.repeat(40),remote:true}:{}),...f.fake}
    return {exitCode:0,stdout:{text:JSON.stringify(data)}}
  }})}
  const stat = p=>files.has(p)?{type:'file',size:files.get(p).length,version:files.get(p)}:undefined
  const services = {agents,shell,sandboxPolicy:{resolve:()=>({mode:'workspace-write'})},workingDirectory:{get:s=>s.cwd}}
  f.services=services
  const ctx = {on(){},effect:fn=>t.after(fn()),get:k=>services[k],fs:{
    processPathFromHostPath:s=>s,resolve:(p,o)=>resolve(o.cwd??'/',p),contains:(p,t)=>p===t||t.startsWith(p+'/'),
    stat,lstat:(p,o)=>stat(resolve(o.cwd,p)),readBytes:p=>Buffer.from(files.get(p)),
    writeText(p,body,intent,signal) {
      signal.throwIfAborted()
      if (intent.kind==='createIfAbsent' ? files.has(p) : files.get(p)!==intent.version) throw Error('conflict')
      files.set(p,body)
    }}}
  const opts = {plan,repository:'local/test',daily:'/daily',inbox:'/work',worker:'worker',reviewer:'qa',
    supervisor:'lead',reserved:['other'],python:'python',active(){if(f.pause)throw Error('paused')},
    source:async()=>f.ready,verifyTarget:async()=>{if(f.change)throw Error('changed')},verify:async()=>{if(f.change)throw Error('changed')},
    client:{viewer:async()=>({id:1}),comments:async()=>comments,comment:async(n,body)=>{
      assert.equal(n,plan.issue)
      const c = {id:10+comments.length,body,user:{id:1},created_at:'t',updated_at:'t'}
      comments.push(c)
      if(f.lost) throw Error('lost')
      return c
    }}}
  f.ctx=ctx
  f.opts=opts
  f.restart = ()=>{f.q=engineeringQueue(ctx,opts)}
  f.restart()
  f.call = (id,action,digest)=>f.q.tool.execute({action,digest},{agent:agents.get(id),signal:new AbortController().signal})
  return f
}
test('assessment drives a cold handoff without assistant or a second worker claim',async t=>{
  const f=fixture(t)
  f.agents.delete('lead')
  f.ready=false
  await f.q.wake()
  assert.deepEqual(f.messages,[])
  f.ready=true
  await f.q.wake()
  await f.q.wake()
  assert.equal(f.messages.length,1)
  assert.equal(f.messages[0][0],'eng')
  assert.equal((await f.call('eng','run')).status,'prepared')
  await f.q.wake()
  assert.equal(f.messages.at(-1)[0],'qa')
  assert.equal((await f.call('eng','run')).next,'review')
  const review=await f.call('qa','review')
  assert.equal(review.proof.tests,2)
  await assert.rejects(f.call('qa','accept','incorrect'),/stale/)
  await f.call('qa','accept',review.digest)
  f.restart()
  await f.q.wake()
  assert.equal(f.messages.at(-1)[0],'eng')
  const done=await f.call('eng','run')
  assert.equal(done.status,'published')
  assert.equal(done.report,10)
  assert.equal(f.comments.length,1)
  assert.match(f.comments[0].body,/HTTP/)
  await f.call('eng','run')
  assert.equal(f.calls.length,2)
  assert.equal(f.calls[1].command,'python -I -B -X utf8 '+f.runner.slice(7)+' publish 8000 '+'f'.repeat(40))
  assert.equal(f.calls[1].workdir,'/daily')
})
test('no arbitrary tools, duplicate roles, impersonation or stale authorization',async t=>{
  for (const session of ['worker','qa','lead','other']) assert.throws(()=>fixture(t,{session}))
  const f=fixture(t)
  assert.ok(f.q.deny({name:'shell',agent:f.agents.get('eng')}))
  for(const id of ['lead','qa','worker'])await assert.rejects(f.call(id,'run'))
  await assert.rejects(f.call('eng','accept'))
  f.pause=true
  await assert.rejects(f.call('eng','run'),/paused/)
  f.pause=false
  f.change=true
  await assert.rejects(f.call('eng','run'),/changed/)
  assert.equal(f.calls.length,0)
})
test('QA return is final, concurrent runs cannot repeat an action',async t=>{
  const f=fixture(t)
  await Promise.allSettled([f.call('eng','run'),f.call('eng','run')])
  const {digest}=await f.call('qa','review')
  await f.call('qa','return',digest)
  assert.equal((await f.call('eng','run')).status,'returned')
  assert.equal(f.calls.length,1)
  assert.equal(f.comments.length,1)
})
test('invalid proof, changed runner and uncertain GitHub replies never replay',async t=>{
  const f=fixture(t)
  f.files.set(f.runner,'changed')
  assert.equal((await f.call('eng','run')).status,'blocked')
  assert.equal(f.calls.length,0)
  const g=fixture(t)
  await g.call('eng','run')
  await g.call('qa','accept',(await g.call('qa','review')).digest)
  g.change=true
  await assert.rejects(g.call('eng','run'),/changed/)
  g.change=false
  g.fake={remote:false}
  g.lost=true
  await assert.rejects(g.call('eng','run'),/lost/)
  await new Promise(r=>setTimeout(r,10))
  g.restart()
  const result=await g.call('eng','run')
  assert.equal(result.status,'blocked')
  assert.equal(result.report,10)
  assert.equal(g.comments.length,1)
  assert.equal(g.calls.length,2)
})

test('only independent QA can read back the pinned file and local page before reporting',async t=>{
  const {createServer} = await import('node:http')
  const html = '<style>new</style><main>approved</main>'
  const server = createServer((req,res)=>{
    assert.equal(req.url,'/page.html')
    res.end('<body>'+served+'</body>')
  })
  let served = html
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  for (const ok of [true,false]) {
    const f = fixture(t,{port:server.address().port,artifact:createHash('sha256').update(html).digest('hex'),
      readback:[['<style>','</style>'],['<main>','</main>']]})
    f.files.set('/daily/site/page.html',html)
    await f.call('eng','run')
    await f.call('qa','accept',(await f.call('qa','review')).digest)
    assert.equal((await f.call('eng','run')).next,'check_live')
    assert.equal(f.comments.length,0)
    await assert.rejects(f.call('eng','check_live'))
    served = ok ? html : html.replace('approved','old')
    assert.equal((await f.call('qa','check_live')).live,ok ? 'verified' : 'live_fragment_mismatch')
    assert.equal((await f.call('eng','run')).report,10)
    assert.match(f.comments[0].body,ok ? /QA 已独立比对/ : /回读异常/)
    assert.equal(f.calls.length,2)
  }
})

function native(f) {
  const ws = {id:'ws',path:'/daily',sessionIds:[]}
  const rows = new Map()
  const {agents,services} = f
  const engineer = agents.get('eng')
  agents.delete('eng')
  services.workspaceRegistry = {archivedSessionIds:[],resolveByPath:async()=>ws}
  services.sessionTitle = {get:s=>({title:rows.get(s.id)?.title})}
  let created = 0
  services.sessionController = {
    list:async()=>({items:[...rows.values()]}),
    async create({workspaceId,sessionId}) {
      assert.equal(workspaceId,'ws')
      assert.equal(sessionId,'eng')
      created++
      ws.sessionIds.push(sessionId)
      rows.set(sessionId,{sessionId,cwd:'/daily',blank:true,running:false})
      agents.set(sessionId,engineer)
      if (f.dropCreate) throw Error('lost_create_response')
      return {sessionId}
    },
    async rename({sessionId,title}) {
      rows.get(sessionId).title=title
      return {title}
    },
    async resolveAgent(sessionId) {
      assert.equal(sessionId,'eng')
      agents.set(sessionId,engineer)
      return {agent:engineer}
    },
  }
  return {rows,ws,count:()=>created}
}

test('no management transport: recover a lost host create, reuse cold session, survive supervisor absence',async t=>{
  const f=fixture(t,{hostSession:true})
  const h=native(f)
  f.agents.delete('lead')
  f.dropCreate=true
  await Promise.all([f.q.wake(),f.q.wake()])
  assert.equal(f.messages.length,0)
  assert.equal(h.count(),1)
  f.restart()
  await f.q.wake()
  assert.equal(h.rows.get('eng').title,'#3 · 工程')
  assert.equal(f.messages[0][0],'eng')
  f.agents.delete('eng')
  f.restart()
  await f.q.wake()
  assert.equal((await f.call('eng','status')).session_ready,true)
  assert.equal((await f.call('eng','run')).status,'prepared')
  assert.equal(h.count(),1)
})
test('no title collision, foreign directory, archived session or service absence can redirect a delivery',async t=>{
  for (const reason of ['session_controller_unavailable','engineer_archived','duplicate_engineer','wrong_engineer','occupied_engineer']) {
    const f=fixture(t,{hostSession:true})
    const h=native(f)
    if(reason==='session_controller_unavailable')delete f.services.sessionController
    if(reason==='engineer_archived')f.services.workspaceRegistry.archivedSessionIds.push('eng')
    if(reason==='duplicate_engineer')h.rows.set('other',{sessionId:'other',cwd:'/daily',title:'#3 · 工程'})
    if(reason==='wrong_engineer'||reason==='occupied_engineer'){
      h.ws.sessionIds.push('eng')
      h.rows.set('eng',{sessionId:'eng',cwd:reason==='wrong_engineer'?'/other':'/daily',title:'Other'})
    }
    await f.q.wake()
    const state=await f.call('lead','status')
    assert.equal(state.wake,reason)
    assert.equal(state.session_ready,false)
    assert.equal(h.count(),0)
    assert.deepEqual(f.messages,[])
  }
})
test('closed port and 503 park the right step, no agent reminders until recovery',async t=>{
  const {createServer}=await import('node:http')
  const html='<main>new</main>'
  let status=503
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/page.html')
    res.writeHead(status,{'Connection':'close'})
    res.end(html)
  })
  const listen=port=>new Promise(resolve=>server.listen(port,'127.0.0.1',resolve))
  await listen(0)
  const port=server.address().port
  await new Promise(resolve=>server.close(resolve))
  t.after(()=>server.close())
  const f=fixture(t,{hostSession:true,waitForPage:true,port,readback:[['<main>','</main>']],
    artifact:createHash('sha256').update(html).digest('hex')})
  const h=native(f)
  f.files.set('/daily/site/page.html',html)
  for(let n=0;n<4;n++)await f.q.wake()
  assert.equal((await f.call('lead','status')).waiting_for,'service')
  assert.equal(h.count(),1)
  await listen(port)
  await f.q.wake()
  assert.equal(f.messages.length,0)
  assert.equal((await f.call('eng','run')).next,'prepare')
  assert.equal(f.calls.length,0)
  assert.equal(f.comments.length,0)
  status=200
  await f.q.wake()
  assert.equal(f.messages.length,1)
  f.fake={status:'waiting_service',phase:'prepare',mutated:false}
  assert.equal((await f.call('eng','run')).status,'waiting_service')
  f.fake={}
  assert.equal((await f.call('eng','run')).next,'review')
  await f.call('qa','accept',(await f.call('qa','review')).digest)
  status=503
  assert.equal((await f.call('eng','run')).next,'publish')
  assert.equal(f.calls.length,2)
  status=200
  f.fake={status:'waiting_service',phase:'publish',mutated:false}
  const deferred=await f.call('eng','run')
  assert.equal(deferred.status,'waiting_service')
  assert.equal(deferred.review,'accept')
  f.restart()
  f.fake={}
  await f.q.wake()
  assert.equal((await f.call('eng','run')).next,'check_live')
  status=503
  assert.equal((await f.call('qa','check_live')).next,'check_live')
  assert.equal(f.comments.length,0)
  status=200
  await f.q.wake()
  assert.equal((await f.call('qa','check_live')).live,'verified')
  assert.equal((await f.call('eng','run')).report,10)
  assert.equal(f.calls.length,4)
  assert.equal(f.comments.length,1)
  assert.equal(h.count(),1)
})
test('runner cannot retry a potentially mutated page',async t=>{
  const f=fixture(t)
  f.fake={status:'waiting_service',phase:'prepare',mutated:true}
  assert.equal((await f.call('eng','run')).status,'blocked')
  assert.equal((await f.call('eng','run')).next,null)
  assert.equal(f.calls.length,1)
})
test('only the bound helper may restore an offline page. QA and receipt-only routes get no shell',async t=>{
  const {createServer}=await import('node:http')
  let online=false
  const server=createServer((req,res)=>{
    res.writeHead(online?200:503,{'Connection':'close'})
    res.end('fixture')
  })
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(()=>server.close())
  const port=server.address().port
  const runner=createHash('sha256').update('service').digest('hex')
  const f=fixture(t,{waitForPage:true,port,readback:[['<a>','</a>']]})
  Object.assign(f.plan,{serviceRunner:runner})
  const path='runtime/dsh-governance/services/'+runner+'.py'
  f.files.set('/daily/'+path,'service')
  const web=localWeb(f.ctx,{root:'/daily',config:{runner,port,page:'page.html'},python:'python',
    supervisor:'lead',routing:{routes:{ops:'ops',eng:'dev'},receiptOnlyRoutes:['ops']}})
  f.opts.web=web
  f.restart()
  const calls=[]
  const execute=f.services.shell.execute
  let allow=false
  f.services.shell.execute=async spec=>{
    if(!spec.command.includes('/services/'))return execute(spec)
    calls.push(spec.command)
    if(allow && spec.command.endsWith(' ensure'))online=true
    return {result:async()=>({exitCode:0,stdout:{text:JSON.stringify(
      {status:online?'started':'blocked',reason:'stop_service',port})}})}
  }
  await f.q.wake()
  assert.match(f.messages.at(-1)[1],/restore_web/)
  assert.equal(calls.length,0)
  const paused=await f.call('eng','run')
  assert.equal(paused.service_restore.reason,'stop_service')
  assert.equal(f.calls.length,0)
  for(let i=0;i<3;i++)await f.q.wake()
  assert.equal(f.messages.length,1)
  assert.deepEqual(calls,['python -I -B -X utf8 '+path+' ensure'])
  f.agents.set('ops',{session:{id:'ops',cwd:'/daily'}})
  const call=(id,action)=>web.tool.execute({action},{agent:f.agents.get(id),signal:new AbortController().signal})
  for(const id of ['ops','qa','worker','eng'])await assert.rejects(call(id,'ensure'),/web_role_denied/)
  await assert.rejects(call('lead','shell'),/invalid_web_action/)
  f.files.set('/daily/'+path,'tampered')
  await assert.rejects(call('lead','ensure'),/changed_web_helper/)
  f.files.set('/daily/'+path,'service')
  allow=true
  assert.equal((await call('lead','ensure')).status,'started')
  await f.q.wake()
  assert.equal((await f.call('eng','run')).next,'review')
  assert.equal(f.calls.length,1)
  assert.equal(calls.length,2)
})
test('successful native recovery continues the same delivery without a second prompt',async t=>{
  const {createServer}=await import('node:http')
  let online=false
  const server=createServer((_,res)=>{res.writeHead(online?200:503);res.end('fixture')})
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(()=>server.close())
  const port=server.address().port
  const f=fixture(t,{waitForPage:true,port,readback:[['<a>','</a>']]})
  f.plan.serviceRunner='a'.repeat(64)
  f.opts.web={runner:f.plan.serviceRunner,port,page:'page.html',ensure:async exec=>{
    assert.equal(exec.agent.session.id,'eng')
    online=true
    return {status:'started',port}
  }}
  f.restart()
  f.change=true
  await assert.rejects(f.call('eng','run'),/changed/)
  assert.equal(online,false)
  f.change=false
  assert.equal((await f.call('eng','run')).status,'prepared')
  assert.equal(online,true)
  assert.equal(f.calls.length,1)
})

async function failAtPublish(f,reason='head_changed_since_qa') {
  f.fake=undefined
  await f.call('eng','run')
  const vote=await f.call('qa','review')
  await f.call('qa','accept',vote.digest)
  f.fake={status:'blocked',reason}
  await f.call('eng','run')
  f.fake=undefined
  return vote
}
test('upgrade keeps a legacy failed delivery and its QA vote, then binds a fresh round to its report',async t=>{
  const f=fixture(t)
  const old=await failAtPublish(f)
  assert.equal((await f.call('eng','status')).next,null)
  // 0.7.1 did not retain the posting time in a completed record.
  for(const [path,content] of f.files) if(path.endsWith('.json') && path.startsWith('/daily/')){
    const r=JSON.parse(content)
    delete r.reportAt
    r.at=new Date(Date.parse(r.at)+500).toISOString()
    f.files.set(path,JSON.stringify(r))
  }
  const snapshot=new Map(f.files)
  f.opts.headRetries=2
  f.restart()
  await f.q.wake()
  assert.match(f.messages.at(-1)[1],/· prepare/)
  const next=await f.call('eng','status')
  assert.equal(next.attempt,2)
  assert.equal(next.previous_report,10)
  assert.equal(next.review,null)
  assert.equal(next.next,'prepare')
  const base='2'.repeat(40)
  f.fake={base}
  await Promise.allSettled([f.call('eng','run'),f.call('eng','run')])
  assert.equal(f.calls.length,3)
  const current=await f.call('qa','review')
  assert.equal(current.base,base)
  await assert.rejects(f.call('qa','accept',old.digest),/stale_review/)
  await f.call('qa','accept',current.digest)
  f.restart()
  const done=await f.call('eng','run')
  assert.equal(done.report,11)
  assert.equal(done.status,'published')
  assert.ok(f.calls.at(-1).command.endsWith(base))
  assert.match(f.comments[1].body,/接续回执 10/)
  assert.notEqual(f.comments[0].body.split('\n')[0],f.comments[1].body.split('\n')[0])
  for(const [path,content] of snapshot) assert.equal(f.files.get(path),content)
  f.restart()
  await f.call('eng','run')
  assert.equal(f.calls.length,4)
})
test('a retry requires a matching immutable remote report and unpaused authority',async t=>{
  const f=fixture(t)
  f.opts.headRetries=1
  f.restart()
  await failAtPublish(f)
  const [c]=f.comments
  for(const sample of [[],[c,c],[{...c,body:c.body+' '}],[{...c,updated_at:'edited'}],
      [{...c,id:18}],[{...c,user:{id:2}}]]) {
    f.comments.splice(0,f.comments.length,...sample)
    await assert.rejects(f.call('eng','run'),/check_previous_report/)
  }
  f.comments.splice(0,f.comments.length,c)
  f.pause=true
  await assert.rejects(f.call('eng','run'),/paused/)
  f.pause=false
  f.change=true
  await assert.rejects(f.call('eng','run'),/changed/)
  assert.equal(f.calls.length,2)
})
test('each retry needs a new vote even for identical evidence, then stops at the limit',async t=>{
  const f=fixture(t)
  for(const invalid of [-1,3,1.5,'1']) {
    f.opts.headRetries=invalid
    assert.throws(f.restart,/invalid_head_retries/)
  }
  f.opts.headRetries=2
  f.restart()
  const rounds=[]
  for(let i=0;i<3;i++) rounds.push(await failAtPublish(f))
  assert.equal(new Set(rounds.map(x=>x.digest)).size,3)
  f.restart()
  const status=await f.call('eng','run')
  assert.equal(status.attempt,3)
  assert.equal(status.status,'blocked')
  assert.equal(status.next,null)
  assert.equal(f.calls.length,6)
  assert.equal(f.comments.length,3)
})
test('no recovery for an ambiguous or post-write error, nor an exception named like a safe refusal',async t=>{
  for(const reason of ['unknown_result','remote_changed','reconcile_head','already_served_check_history','shell']) {
    const f=fixture(t)
    f.opts.headRetries=2
    f.restart()
    if(reason==='shell'){
      const original=f.services.shell.execute
      f.services.shell.execute=spec=>{
        if(spec.command.includes(' publish ')) throw Error('head_changed_since_qa')
        return original(spec)
      }
    }
    await failAtPublish(f,reason)
    const status=await f.call('eng','run')
    assert.equal(status.attempt,1)
    assert.equal(status.status,'blocked')
    assert.equal(status.next,null)
  }
})
