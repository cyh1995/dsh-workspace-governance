import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { apply as applyPlugin } from './index.mjs'

const LOG_TEXT = 'run abc\r\nRequested to load MiniMaxH3TEModel_\r\nloaded partially; 13070.07 MB loaded\r\nRequested to load MiniMaxH3\r\n'
const BYTES = Buffer.from(LOG_TEXT)
const SHA256 = createHash('sha256').update(BYTES).digest('hex')
const apply = (ctx, config) => applyPlugin(ctx, { workspaceRoot: tmpdir(), ...config })
const execution = signal => ({ signal, agent: { session: { id: 'test-session' } } })

function host(options = {}) {
  const guards = []
  const sections = []
  const tools = new Map()
  const reads = []
  const ctx = {
    get: key => key === 'workingDirectory' ? { get: () => '/workspace' } : undefined,
    systemPrompt: { section: section => sections.push(section) },
    tools: {
      guard: guard => guards.push(guard),
      register: tool => tools.set(tool.name, tool),
    },
    fs: {
      processPathFromHostPath: () => options.unmapped ? undefined : '/workspace',
      async resolve(path, { cwd, signal }) {
        signal.throwIfAborted()
        if (path === '/workspace') return path
        assert.equal(cwd, '/workspace')
        return path === 'runtime/link.log' ? '/outside/link.log' : `${cwd}/${path}`
      },
      contains: (parent, target) => target === parent || target.startsWith(`${parent}/`),
      async readBytes(path, signal, maxBytes) {
        signal.throwIfAborted()
        reads.push(path)
        assert.equal(maxBytes, 2 * 1024 * 1024)
        if (path !== '/workspace/runtime/fixture.log') throw new Error('missing fixture')
        return BYTES
      },
    },
    logger: { info() {} },
  }
  return { ctx, guards, sections, tools, reads }
}

function fact(overrides = {}) {
  return {
    subject: 'run abc',
    status: 'verified',
    claim: 'The text encoder load record precedes the H3 request.',
    evidence: [{
      path: 'runtime/fixture.log', line: 2, excerpt: 'Requested to load MiniMaxH3TEModel_',
    }],
    ...overrides,
  }
}

test('verify preset installs a system section and blocks simulated dispatch of effectful and unlisted tools', () => {
  const h = host()
  apply(h.ctx, { mode: 'verify' })
  assert.equal(h.sections.length, 1)
  assert.ok(h.sections[0].text.includes('diagnose-and-verify'))
  assert.equal(h.sections[0].complete, undefined)
  assert.equal(h.guards.length, 1)
  assert.ok(h.tools.has('workspace_verify_evidence'))
  for (const name of ['read', 'grep', 'skill', 'session_list', 'session_read', 'workspace_verify_evidence']) {
    assert.equal(h.guards[0]({ name }), undefined, name)
  }
  let ran = 0
  for (const name of ['session_send', 'session_ask', 'session_reply', 'bash', 'pwsh', 'run_code',
    'write', 'edit', 'apply_patch', 'download_model', 'start_gpu', 'schedule_create', 'unknown_tool']) {
    // Simulate an earlier allow. The final guard is the dispatch decision.
    const denial = h.guards[0]({ name, arguments: { approved: true, permission_id: 'invented' } })
    if (denial === undefined) ran += 1
    assert.equal(denial?.info.code, 'VERIFY_ONLY_DENIED', name)
  }
  assert.equal(ran, 0)
})

test('default and explicit prompt mode register the evidence tool without any guard', () => {
  for (const config of [undefined, {}, { mode: 'prompt' }]) {
    const h = host()
    apply(h.ctx, config)
    assert.equal(h.guards.length, 0)
    assert.equal(h.sections.length, 1)
    assert.ok(h.tools.has('workspace_verify_evidence'))
    assert.ok(!h.sections[0].text().includes('只读核验模式'))
    const text = h.sections[0].text()
    assert.match(text, /查进度、提交已有改动.*无需另建任务/)
    assert.match(text, /保留既有验收条件和 required_reads/)
  }
  assert.throws(() => apply(host().ctx, { mode: 'typo' }), /mode/)
})

test('report receipt checks exact line excerpts and binds them to one file version', async () => {
  const h = host()
  apply(h.ctx)
  const run = (args, signal = new AbortController().signal) =>
    h.tools.get('workspace_verify_evidence').execute(args, execution(signal))
  const base = fact()
  const good = await run(fact({ evidence: [
    ...base.evidence,
    { path: 'runtime/fixture.log', line: 4, excerpt: 'Requested to load MiniMaxH3' },
  ] }))
  assert.deepEqual(good, {
    subject: 'run abc',
    claim_status: 'verified',
    citations: [2, 4].map(line => ({ path: 'runtime/fixture.log', line, sha256: SHA256 })),
  })
  assert.deepEqual(h.reads, ['/workspace/runtime/fixture.log'])
  await assert.rejects(run(fact({ evidence: [{ ...base.evidence[0], line: 4 }] })), /证据与原文不符/)
  // A prefix shared by the text encoder and H3 does not qualify as a match.
  await assert.rejects(run(fact({ evidence: [{ ...base.evidence[0], excerpt: 'Requested to load MiniMaxH3' }] })), /证据与原文不符/)
  await assert.rejects(run(fact({ evidence: [] })), /至少一条/)
  await assert.rejects(run(fact({ status: 'inferred' })), /next_check/)
  await assert.rejects(run(fact({ status: 'inferred', next_check: 'capture sampler timestamps', evidence: [] })), /至少一条/)
  const unknown = await run(fact({ status: 'unverified', evidence: [], next_check: 'retrieve actual submitted graph' }))
  assert.equal(unknown.claim_status, 'unverified')
  assert.deepEqual(unknown.citations, [])
})

test('bad paths, symlinks out, missing mapping and cancellation do not produce receipts', async () => {
  const h = host()
  apply(h.ctx)
  const tool = h.tools.get('workspace_verify_evidence')
  const call = (path, signal = new AbortController().signal) =>
    tool.execute(fact({ evidence: [{ path, line: 1, excerpt: 'run abc' }] }), execution(signal))
  for (const path of ['../secrets.log', '/etc/passwd', 'C:\\data\\secret.txt', '.git/config', 'runtime//fixture.log']) {
    await assert.rejects(call(path), /普通相对路径/)
  }
  await assert.rejects(call('runtime/link.log'), /工作区外/)
  await assert.rejects(call('runtime/no.log'), /missing fixture/)
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(call('runtime/fixture.log', aborted.signal), { name: 'AbortError' })
  const other = host({ unmapped: true })
  apply(other.ctx)
  await assert.rejects(other.tools.get('workspace_verify_evidence').execute(
    fact(), execution(new AbortController().signal),
  ), /无法定位/)
})

test('an unconfigured installation starts in prompt mode and requires explicit workspace configuration for file tools', async () => {
  const h = host()
  applyPlugin(h.ctx)
  assert.match(h.sections[0].text(), /RULES_VERSION=unconfigured/)
  const exec = execution(new AbortController().signal)
  await assert.rejects(h.tools.get('workspace_verify_evidence').execute(fact(), exec), /workspaceRoot/)
  await assert.rejects(h.tools.get('workspace_h3_run_receipt').execute({}, exec), /workspaceRoot/)
  assert.throws(() => applyPlugin(host().ctx, { workspaceRoot: './relative' }), /绝对路径/)
})

test('brief progress limits only the rendered read and preserves stop and failed receipt checks', () => {
  const h = host()
  apply(h.ctx)
  const { render } = h.tools.get('workspace_task').output
  const record = { task_id: 'fixture', stage: 'ready_for_review', revision: 9, stop: 'read only',
    progress: 'sample produced', next: 'review', receipt_check: { evidence: 'changed' },
    assignment: { route: 'worker', claimed_at: 'today' }, checkpoint: { observation: 'x'.repeat(500) } }
  const original = structuredClone(record)
  const view = args => JSON.parse(render(args, record)[0].text)
  const summary = view({ action: 'read', brief: true })
  assert.equal(summary.stop, record.stop)
  assert.equal(summary.receipt_check.evidence, 'changed')
  assert.equal(summary.claimed_at, 'today')
  assert.equal(summary.checkpoint, undefined)
  assert.deepEqual(view({ action: 'read' }), original)
  assert.deepEqual(view({ action: 'update', brief: true }), original)
  assert.deepEqual(record, original)
})
