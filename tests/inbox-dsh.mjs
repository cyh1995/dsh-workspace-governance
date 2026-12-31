// Optional SDK test. Run in a disposable DSH development install with matching
// versions of cordis, dsh-scope and dsh-tools. No task store or model required.
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { engineeringQueue } from '../engineering.mjs'
import { inboxRuntime } from '../inbox-runtime.mjs'

const ctx = new Context()
ctx.provide('systemPrompt', { tools() {} })
ctx.plugin(ToolsService)
await new Promise(resolve => setImmediate(resolve))
ctx.tools.setRoot(new NativeToolRegistry())
const agents = new Map()
ctx.provide('agents', agents)
function agent(id) {
  const instance = { session: { id } }
  const scope = createScope(ctx, instance)
  instance.ctx = scope.ctx
  instance.dispose = scope.dispose
  agents.set(id, instance)
  return instance
}
function add(name, where = ctx) {
  return where.get('tools').register({
    name, description: 'fixture', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
    execute() { return {} },
  })
}
const names = a => ToolStep.capture(ctx.tools, a).declarations.map(d => d.name).sort()
const reviewer = agent('qa')
const other = agent('other')
const allowed = ['read', 'workspace_issue_queue', 'workspace_session_identity', 'workspace_task']
for (const name of [...allowed, 'compress', 'shell', 'search_context', 'acp_status']) add(name)
assert.ok(names(reviewer).includes('compress'))
let runtime
const plugin = ctx.plugin({
  name: 'inbox-sdk-test', inject: ['tools', 'agents'],
  apply(c) {
    runtime = inboxRuntime(c, { worker: 'worker', reviewer: 'qa', wake: false })
    runtime.attachExisting()
  },
})
await new Promise(resolve => setImmediate(resolve))
const worker = agent('worker')
await ctx.serial('agent/created', { agent: worker })
add('decompress')
for (const a of [reviewer, worker]) assert.deepEqual(names(a), allowed)
assert.equal(names(other).length, 9)
assert.equal(runtime.summary().qa, 'hidden')
const p = { sections: [{ name:'billion-context-dsh' }, { name:'other' }], contexts: [], variables: {} }
const assemble = a => ctx.waterfall(scopeTarget(ctx,a), 'system-prompt/assemble', p, {session:a.session}, async () => p)
assert.deepEqual((await assemble(worker)).sections, [p.sections[1]])
assert.equal((await assemble(other)).sections.length, 2)
// Scoped registrations cannot be removed by an inherited-tool filter.
const release = add('compress', reviewer.ctx)
assert.equal(runtime.summary().qa, 'still_visible')
assert.equal(runtime.summary().worker, 'hidden')
release()
await plugin.dispose()
assert.deepEqual(names(reviewer), names(other))
const engineer = agent('engineer')
add('workspace_engineering')
const delivery = ctx.plugin({
  name:'engineering-sdk-test', inject:['tools','agents'],
  apply(c) {
    const inbox = inboxRuntime(c,{worker:'worker',reviewer:'qa',wake:false,engineering:true})
    inbox.attachExisting()
    const q = engineeringQueue(c,{repository:'test/example',worker:'worker',reviewer:'qa',supervisor:'lead',
      daily:'daily',inbox:'work',reserved:[],python:'python',active(){throw Error('test')},
      plan:{session:'engineer',issue:3,reviewIssue:4,version:'sha256:'+'0'.repeat(64),reviewVersion:'sha256:'+'1'.repeat(64),
        runner:'a'.repeat(64),artifact:'b'.repeat(64),previous:'c'.repeat(64),commit:'d'.repeat(40),approvalRef:'fixture',
        expiresAt:'2030-01-01T10:00:00Z',page:'index.html',port:8000,tests:3}})
    q.start()
  },
})
await new Promise(resolve=>setImmediate(resolve))
assert.deepEqual(names(engineer),['workspace_engineering','workspace_session_identity'])
assert.deepEqual(names(worker),allowed)
assert.deepEqual(names(reviewer),[...allowed,'workspace_engineering'].sort())
await delivery.dispose()
assert.deepEqual(names(engineer),names(other))
assert.deepEqual(names(reviewer),names(other))
for (const a of agents.values()) await a.dispose()
console.log('PASS DSH ToolStep capture, presentation, scoped override and hot unload')
