// Optional, offline SDK smoke. Real session commands and named-session logic,
// with an in-memory agent store and no gateway, transport, model or login.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { engineeringSession } from '../engineering-session.mjs'

const api = import.meta.resolve('@deepseek-ai/dsh-api-session-controller')
const { SessionCommandController } = await import(new URL('./types/commands.js',api))
const { ApiSessionAgentController } = await import(new URL('./types/agent.js',api))
const daily = mkdtempSync(join(tmpdir(),'engineering-'))
try {
  const id = 'session-11111111-1111-4111-8111-111111111111'
  const agents = new Map()
  let created = 0
  agents.create = async ({sessionId,meta})=>{
    assert.equal(meta.cwd,daily)
    assert.equal(sessionId,id)
    const agent = {id,session:{id,header:meta}}
    agents.set(id,agent)
    created++
    return {agent}
  }
  const titles = new Map()
  const ws = {id:'workspace',path:daily,sessionIds:[],async attachSession(sid){this.sessionIds.push(sid)}}
  const ctx = {agents,sessions:new Map(),get(k){return this[k]},
    workingDirectory:{get:s=>s.header.cwd},
    workspaceRegistry:{get:key=>key===ws.id?ws:undefined,resolveByPath:async()=>ws,archivedSessionIds:[]},
    remoteAccess:{allows:()=>true},
    sessionQuery:{async observeSession(){throw new SessionQueryError('fixture','SESSION_QUERY_SESSION_NOT_FOUND')}},
    sessionTitle:{get:s=>titles.get(s.id),rename(s,title){
      titles.set(s.id,{title})
      return {title,eventSeq:1}
    }}}
  const owner = new ApiSessionAgentController(ctx)
  const controller = Object.create(SessionController.prototype)
  Object.assign(controller,{ctx,agents:owner,commands:new SessionCommandController(ctx,owner,daily),
    listState:{list:async()=>[...agents.values()].map(({session})=>({
      sessionId:session.id,blank:true,cwd:session.header.cwd,projections:{values:{title:titles.get(session.id)?.title}}
    }))}})
  ctx.sessionController = controller
  const cordis = new Context()
  class Registry extends Service {
    constructor(c) { super(c,'workspaceRegistry') }
    resolveByPath(path) { return ctx.workspaceRegistry.resolveByPath(path) }
    get(key) { return ctx.workspaceRegistry.get(key) }
    get archivedSessionIds() { return [] }
  }
  class Controller extends Service {
    constructor(c) { super(c,'sessionController') }
    list(...args){ return controller.list(...args) }
    create(...args){ return controller.create(...args) }
    rename(...args){ return controller.rename(...args) }
    resolveAgent(...args){ return controller.resolveAgent(...args) }
  }
  for(const key of ['agents','workingDirectory','sessionTitle'])cordis.provide(key,ctx[key])
  cordis.plugin(Registry)
  cordis.plugin(Controller)
  await new Promise(resolve=>setImmediate(resolve))
  const setup = ()=>engineeringSession(cordis,{daily,id,issue:3,active(){}})
  const signal = new AbortController().signal
  const first = await setup().ensure(signal)
  assert.equal(first.id,id)
  assert.equal(titles.get(id).title,'#3 · 工程')
  assert.deepEqual(ws.sessionIds,[id])
  assert.equal(await setup().ensure(signal),first)
  assert.equal(created,1)
  console.log('PASS DSH native create, workspace attachment, rename and reuse with no management RPC')
} finally {rmSync(daily,{recursive:true,force:true})}
