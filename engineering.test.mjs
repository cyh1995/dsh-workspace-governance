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
      const c = {id:10,body,user:{id:1},created_at:'t',updated_at:'t'}
      comments.push(c)
      if(f.lost) throw Error('lost')
      return c
    }}}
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
