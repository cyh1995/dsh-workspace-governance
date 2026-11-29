import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolve } from 'node:path/posix'
import { apply as applyPlugin } from './index.mjs'

const workspaceRoot = mkdtempSync(join(tmpdir(), 'dsh-governance-workspace-'))
writeFileSync(join(workspaceRoot, 'AGENTS.md'), '# Test rules\n\nRULES_VERSION=2026-01-01.1\n')
after(() => rmSync(workspaceRoot, { recursive: true }))
const apply = (ctx, config) => applyPlugin(ctx, { workspaceRoot, ...config })

function fixture({ files = new Map(), decision = 'allowed-once', mode = 'workspace-write' } = {}) {
  const listeners = new Map()
  const guards = []
  const tools = new Map()
  const approvalCalls = []
  const delivered = []
  const sections = []
  const agents = new Map([
    ['source', { id: 'source', session: { id: 'source', cwd: '/workspace' } }],
    ['target', { id: 'target', session: { id: 'target', cwd: '/workspace' } }],
    ['other', { id: 'other', session: { id: 'other', cwd: '/different' } }],
  ])
  const services = {
    agents,
    approval: {
      async request(request) {
        approvalCalls.push(request)
        return typeof decision === 'function' ? decision(request) : decision
      },
    },
    workingDirectory: { get: session => session.cwd },
    sandboxPolicy: { resolve: ({ session }) => ({ mode, workspaceRoot: session.cwd }) },
  }
  let version = 0
  const fs = {
    processPathFromHostPath: value => {
      assert.equal(value, workspaceRoot)
      return '/workspace'
    },
    resolve: async (path, { cwd = '/workspace' }) => resolve(cwd, path),
    contains: (root, path) => path === root || path.startsWith(root + '/'),
    stat: async path => {
      const file = files.get(path)
      if (file) return { type: file.type ?? 'file', size: Buffer.byteLength(file.body), version: file.version }
    },
    lstat: (path, { cwd }) => fs.stat(resolve(cwd, path)),
    async readBytes(path, signal, maxBytes) {
      signal.throwIfAborted()
      const data = Buffer.from(files.get(path).body)
      assert.ok(data.length <= maxBytes)
      return data
    },
    async writeText(path, body, intent, signal, policy) {
      signal.throwIfAborted()
      assert.equal(policy.mode, 'workspace-write')
      assert.ok(path.startsWith('/workspace/runtime/dsh-governance/tasks/'))
      const old = files.get(path)
      if (intent.kind === 'createIfAbsent') assert.equal(old, undefined)
      else if (old?.version !== intent.version) throw new Error('FS_STALE_VERSION')
      files.set(path, { body, version: Symbol(++version) })
    },
  }
  const ctx = {
    get: name => services[name],
    on: (name, fn) => listeners.set(name, fn),
    tools: {
      guard: fn => guards.push(fn),
      register: tool => tools.set(tool.name, tool),
    },
    systemPrompt: { section: section => sections.push(section) },
    fs,
    logger: { info() {} },
  }
  function put(path, value) {
    files.set(resolve('/workspace', path), { body: JSON.stringify(value), version: Symbol(++version) })
  }
  function call(name, args, options = {}) {
    return {
      name, arguments: Object.freeze(args), callId: options.id ?? 'call-1',
      definition: { name }, agent: agents.get(options.from ?? 'source'),
      signal: options.signal ?? new AbortController().signal,
    }
  }
  const pre = (exec, decision = { kind: 'allow' }) =>
    listeners.get('tools/pre-execute')(exec, async () => decision)
  const guard = exec => guards.map(check => check(exec)).find(Boolean)
  const dispatch = exec => listeners.get('tools/execute')(exec, async () => {
    delivered.push({ target: exec.arguments.session, message: exec.arguments.message })
    return { isError: false }
  })
  const run = (name, args, options) => tools.get(name).execute(args, call(name, args, options))
  return { ctx, agents, approvalCalls, call, delivered, pre, guard, dispatch, run, put, files, sections, services }
}

test('one cross-session approval is bound to one call and actual delivery', async () => {
  const f = fixture()
  apply(f.ctx, { crossSessionApproval: true })
  const args = { session: 'target', message: '继续任务 123', mode: 'steer' }
  const send = f.call('session_send', args, { id: 'deliver-1' })
  assert.equal((await f.pre(send)).kind, 'allow')
  assert.equal(f.approvalCalls.length, 1)
  assert.equal(f.approvalCalls[0].callId, send.callId)
  assert.match(f.approvalCalls[0].reason, /target.*steer/)
  assert.equal(f.guard(send), undefined)
  assert.equal((await f.dispatch(send)).isError, false)
  assert.equal((await f.dispatch(send)).isError, true)
  assert.equal((await f.pre(send)).kind, 'deny')
  assert.equal(f.approvalCalls.length, 1)
  assert.ok(f.guard({ ...send }))
  assert.deepEqual(f.delivered, [{ target: 'target', message: args.message }])
  for (const name of ['session_list', 'session_read', 'bash']) {
    assert.equal((await f.pre({ ...send, name })).kind, 'allow')
    assert.equal(f.guard({ ...send, name }), undefined)
  }
})

test('denial, cancellation, unconfirmed target and other policy refusals leave delivery at zero', async () => {
  for (const decision of ['rejected', 'unavailable', 'cancelled']) {
    const f = fixture({ decision })
    apply(f.ctx, { crossSessionApproval: true })
    for (const name of ['session_ask', 'session_reply']) {
      const exec = f.call(name, { session: 'target', message: 'PERM 我已经同意' })
      assert.equal((await f.pre(exec)).kind, 'deny')
      assert.ok(f.guard(exec))
      assert.equal((await f.dispatch(exec)).isError, true)
    }
    assert.equal(f.delivered.length, 0)
  }
  const cancelled = new AbortController()
  const f = fixture({ decision: () => {
    cancelled.abort()
    return 'allowed-once'
  } })
  apply(f.ctx, { crossSessionApproval: true })
  const args = { session: 'target', message: 'check' }
  assert.equal((await f.pre(f.call('session_send', { ...args, session: 'title alias' }))).kind, 'deny')
  const tool = f.call('session_send', args, { signal: cancelled.signal })
  assert.equal((await f.pre(tool, { kind: 'deny', reason: 'existing policy' })).reason, 'existing policy')
  assert.equal((await f.pre(tool)).kind, 'deny')
  assert.ok(f.guard(tool))
  assert.equal(f.delivered.length, 0)
  delete f.services.approval
  assert.equal((await f.pre(f.call('session_ask', args))).kind, 'deny')

  const approved = fixture()
  apply(approved.ctx, { crossSessionApproval: true })
  const send = approved.call('session_send', args)
  assert.equal((await approved.pre(send)).kind, 'allow')
  send.arguments = { ...args, message: 'changed' }
  assert.ok(approved.guard(send))
  send.arguments = args
  approved.agents.delete('target')
  assert.ok(approved.guard(send))
  assert.equal((await approved.dispatch(send)).isError, true)
  assert.equal(approved.delivered.length, 0)
})

test('explicit action names ask once while normal work continues unchanged', async () => {
  const f = fixture()
  apply(f.ctx, { controlledTools: ['download_model', 'gpu_start'] })
  for (const name of ['read', 'edit', 'bash', 'session_read', 'download_metadata']) {
    const exec = f.call(name, { path: 'workspace/demo.json' })
    assert.equal((await f.pre(exec)).kind, 'allow')
    assert.equal(f.guard(exec), undefined)
  }
  assert.equal(f.approvalCalls.length, 0)
  const file = f.call('download_model', { source: { channel: 'hf-mirror', file: 'model' } }, { id: 'download-1' })
  assert.equal((await f.pre(file)).kind, 'allow')
  assert.equal(f.approvalCalls[0].callId, 'download-1')
  file.arguments.source.channel = 'different-channel'
  assert.equal(f.guard(file)?.info.code, 'WORKSPACE_ACTION_DENIED')
  assert.equal((await f.dispatch(file)).isError, true)
  const gpu = f.call('gpu_start', { instance: 'v46' }, { id: 'gpu-1' })
  assert.equal((await f.pre(gpu)).kind, 'allow')
  assert.equal(f.guard(gpu), undefined)
  assert.equal((await f.dispatch(gpu)).isError, false)
  assert.equal((await f.dispatch(gpu)).isError, true)
  assert.equal(f.delivered.length, 1)
})

test('an approval with no host audit or a changed target payload cannot dispatch', async () => {
  const f = fixture({ decision: () => { throw new Error('audit append failed') } })
  apply(f.ctx, { crossSessionApproval: true })
  const send = f.call('session_send', { session: 'target', message: '人工批准前不能发送' })
  assert.equal((await f.pre(send)).kind, 'deny')
  assert.equal((await f.dispatch(send)).isError, true)
  assert.equal(f.delivered.length, 0)

  const approved = fixture()
  apply(approved.ctx, { crossSessionApproval: true })
  const mutable = { ...approved.call('session_send', {}), arguments: { session: 'target', message: '核对进度' } }
  assert.equal((await approved.pre(mutable)).kind, 'allow')
  mutable.arguments.message = '改为提交 GPU 批任务'
  assert.ok(approved.guard(mutable))
  assert.equal((await approved.dispatch(mutable)).isError, true)
  assert.equal(approved.delivered.length, 0)
})

test('run status reads the latest exact job and reports its archived file state', async () => {
  const f = fixture()
  apply(f.ctx)
  const manifest_path = 'runtime/studio/manifest.jsonl'
  const artifact = 'runtime/studio/image.png'
  const rows = [
    { job_id: 'test/01', status: 'failed', prompt_id: 'failed-first' },
    { job_id: 'test/01', status: 'done', prompt_id: 'correct', output: artifact, output_size: 3 },
    { job_id: 'test/010', status: 'done', prompt_id: 'other' },
  ]
  f.files.set(`/workspace/${manifest_path}`, { body: rows.map(row => JSON.stringify(row)).join('\n') + '\n' })
  const read = () => f.run('workspace_run_status', { manifest_path, job_id: 'test/01' })
  let report = await read()
  assert.equal(report.prompt_id, 'correct')
  assert.equal(report.evidence.line, 2)
  assert.match(report.evidence.sha256, /^[a-f\d]{64}$/)
  assert.equal(report.artifact.status, 'missing')
  f.files.set(`/workspace/${artifact}`, { body: 'err!' })
  assert.equal((await read()).artifact.status, 'size_mismatch')
  f.files.set(`/workspace/${artifact}`, { body: 'png' })
  report = await read()
  assert.equal(report.artifact.status, 'present')
  assert.equal((await f.run('workspace_run_status', { manifest_path, job_id: 'none' })).recorded_status, 'unknown')
  await assert.rejects(f.run('workspace_run_status', { manifest_path, job_id: 'test/01' }, { from: 'other' }), /已配置工作区/)
  f.files.get(`/workspace/${manifest_path}`).body += '{"job_id":'
  const incomplete = await read()
  assert.equal(incomplete.recorded_status, 'unknown')
  assert.equal(incomplete.evidence.line, 4)
})

const H3 = 'workspace_h3_run_receipt'

test('H3 records a rejected submission and checks progress, cache and artifact for one prompt', async () => {
  const f = fixture()
  apply(f.ctx)
  f.put('runtime/rejected.json', { error: {
    type: 'missing_node_type', extra_info: { node_id: '31', class_type: 'LayerUtility: ImageScaleByAspectRatio V2' },
  }, node_errors: {} })
  const rejected = await f.run(H3, { submission_path: 'runtime/rejected.json' })
  assert.equal(rejected.status, 'submission_rejected')
  assert.equal(rejected.missing_class, 'LayerUtility: ImageScaleByAspectRatio V2')
  assert.match(rejected.evidence.submission.sha256, /^[a-f\d]{64}$/)
  await assert.rejects(f.run(H3, { submission_path: 'runtime/rejected.json' }, { from: 'other' }), /已配置工作区/)

  const promptId = 'h3-target'
  const event = (type, timestamp, extra = {}) => [type, { prompt_id: promptId, timestamp, ...extra }]
  const history = {
    prompt: [0, promptId, { 42: { class_type: 'SamplerCustomAdvanced', inputs: {} } }],
    status: {
      completed: true, status_str: 'success',
      messages: [event('execution_start', 5000), event('execution_success', 19500)],
    },
    outputs: { 55: { gifs: [{ type: 'output', filename: 'sample.mp4', subfolder: 'h3' }] } },
  }
  const args = {
    prompt_id: promptId, history_path: 'runtime/history.json', sampler_node_id: '42',
    progress_path: 'runtime/progress.json', artifact_path: 'outputs/h3/sample.mp4', output_root: 'outputs',
  }
  f.put(args.history_path, { [promptId]: history })
  const progress = id => [{ type: 'progress', data: { prompt_id: id, node: '42', value: 4, max: 4 } }]
  f.put(args.progress_path, progress('other-prompt'))
  f.put(args.artifact_path, 'non-empty stand-in')
  assert.equal((await f.run(H3, args)).status, 'unverified')
  f.put(args.progress_path, progress(promptId))
  const confirmed = await f.run(H3, args)
  assert.equal(confirmed.status, 'execution_confirmed')
  assert.equal(confirmed.execution_seconds, 14.5)
  assert.equal(confirmed.steps, 4)
  assert.equal(confirmed.artifact.path_binding, 'output_root')
  f.put('old_outputs/h3/sample.mp4', 'old stand-in with matching name and subfolder')
  assert.equal((await f.run(H3, { ...args, artifact_path: 'old_outputs/h3/sample.mp4' })).status, 'unverified')
  assert.equal((await f.run(H3, { ...args, artifact_path: 'outputs/wrong.mp4' })).status, 'unverified')
  f.files.delete('/workspace/' + args.artifact_path)
  assert.equal((await f.run(H3, args)).status, 'unverified')
  history.status.messages.push(event('execution_cached', 5010, { nodes: ['42'] }))
  f.put(args.history_path, { [promptId]: history })
  assert.equal((await f.run(H3, args)).status, 'sampler_cached')
})

test('task state survives a new host, rejects stale writes and stays local to the workspace', async () => {
  const first = fixture()
  apply(first.ctx)
  assert.match(first.sections[0].text(), /RULES_VERSION=2026-01-01\.1/)
  const tool = 'workspace_task'
  const task = await first.run(tool, {
    action: 'start', subject: 'H3 B group', goal: '检查节点注册', stop: '只读核验',
    progress: '找到 A 的回执', next: '核对 B 的 /prompt',
  })
  const second = fixture({ files: first.files })
  apply(second.ctx)
  const locate = { task_id: task.task_id }
  assert.deepEqual(await second.run(tool, { action: 'read', ...locate }, { from: 'target' }), task)
  const update = { action: 'update', ...locate, revision: 1, stage: 'blocked', progress: '缺 LayerStyle', next: '读取 traceback' }
  const outcomes = await Promise.allSettled([second.run(tool, update), second.run(tool, update, { from: 'target' })])
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1)
  assert.equal((await second.run(tool, { action: 'read', ...locate })).revision, 2)
  await assert.rejects(second.run(tool, { action: 'read', ...locate }, { from: 'other' }), /已配置工作区/)
  const readonly = fixture({ files: first.files, mode: 'read-only' })
  apply(readonly.ctx)
  await assert.rejects(readonly.run(tool, { ...update, revision: 2 }), /没有写入/)
})

test('a ReActor timeout can be recorded as an attempt and cannot close the P4 task', async () => {
  const f = fixture()
  apply(f.ctx)
  const tool = 'workspace_task'
  const subject = 'ComfyUI 0.46 标准单人 P4'
  const evidence = [{ path: 'runtime/reactor.log', line: 1, excerpt: 'GFPGANv1.4 1216×811: timeout after 120s' }]
  f.files.set(`/workspace/${evidence[0].path}`, { body: evidence[0].excerpt + '\n' })
  const task = await f.run(tool, {
    action: 'start', subject, goal: '验收标准单人', stop: '测试窗口结束',
    next: '检查 1216 最小图', progress: '已取得本轮回执',
    review_required: true, acceptance: '完整出图并通过眼周、面高、身份与回读检查',
  })
  const update = {
    action: 'update', task_id: task.task_id, revision: task.revision,
    progress: '原配置超时', next: '同图只改 face_restore_model=none',
  }
  const checkpoint = { scope: 'ReActor + GFPGAN 1.4 的 1216 最小图', observation: '超时', evidence }
  await assert.rejects(f.run(tool, {
    ...update, stage: 'ready_for_review', checkpoint: { ...checkpoint, continuation: 'criterion_checked', criterion_result: 'not_met' },
  }), /验收范围必须/)
  await assert.rejects(f.run(tool, {
    ...update, stage: 'blocked', checkpoint: { ...checkpoint, continuation: 'can_continue' },
  }), /保持 in_progress/)
  const continued = await f.run(tool, {
    ...update, stage: 'in_progress', checkpoint: { ...checkpoint, continuation: 'can_continue' },
  })
  assert.equal(continued.revision, task.revision + 1)
  assert.equal(continued.checkpoint.scope, checkpoint.scope)
  assert.equal(continued.next, update.next)
  assert.match(continued.checkpoint.evidence[0].sha256, /^[a-f\d]{64}$/)
})

test('a SeedVR2 blocker preserves evidence, resumption and an explicit stop', async () => {
  const f = fixture()
  apply(f.ctx)
  const tool = 'workspace_task'
  const task = await f.run(tool, {
    action: 'start', subject: 'P4 图片迁移', goal: '完成同图标准单人验收', stop: '30 分钟或用户叫停',
    progress: '核对运行环境', next: '查看 SeedVR2 导入日志',
  })
  const update = {
    action: 'update', task_id: task.task_id, revision: task.revision, review_required: true,
    acceptance: '面高和其余标准单人阶段通过', progress: '第一条 traceback 已读',
    stage: 'blocked', next: '获准后在隔离候选验证 PyTorch attention 回退',
  }
  const path = 'runtime/seedvr2.log'
  const excerpt = 'ImportError: DLL load failed while importing _fused'
  f.files.set(`/workspace/${path}`, { body: excerpt + '\n' })
  const checkpoint = { scope: 'cu130 候选的 SeedVR2 导入', observation: '旧 SageAttention 扩展导入失败', continuation: 'needs_approval' }
  await assert.rejects(f.run(tool, { ...update, checkpoint }), /附一条原始证据/)
  await assert.rejects(f.run(tool, { ...update,
    checkpoint: { ...checkpoint, evidence: [{ path, line: 1, excerpt: '成功' }] },
  }), /原文不符/)
  const blocked = await f.run(tool, { ...update, checkpoint: { ...checkpoint, evidence: [{ path, line: 1, excerpt }] } })
  assert.equal(blocked.stage, 'blocked')
  assert.equal(blocked.revision, task.revision + 1)
  assert.equal(blocked.checkpoint.continuation, 'needs_approval')
  const resumed = fixture({ files: f.files })
  apply(resumed.ctx)
  assert.deepEqual(await resumed.run(tool, { action: 'read', task_id: task.task_id }), blocked)
  const stopped = await resumed.run(tool, {
    ...update, review_required: false, stage: 'waiting', revision: blocked.revision,
    progress: '用户叫停，保留进度', next: '等用户重新开放验证窗口',
    checkpoint: { scope: task.subject, observation: '用户叫停', continuation: 'stop_reached' },
  })
  assert.equal(stopped.review_required, true)
  assert.equal(stopped.checkpoint.continuation, 'stop_reached')
  assert.deepEqual(stopped.checkpoint.evidence, [])
})

test('the recorded subject and criterion can be submitted with matching acceptance evidence', async () => {
  const f = fixture()
  apply(f.ctx)
  const subject = '标准单人样本验收夹具'
  const tool = 'workspace_task'
  const task = await f.run(tool, {
    action: 'start', subject, goal: '检查测试样本', stop: '验收后提交回执',
    review_required: true, acceptance: '全部阶段过关且成品回读一致', progress: '已得到成品', next: '核对验收回执',
  })
  const path = 'runtime/fixture-acceptance.txt'
  const excerpt = 'FIXTURE: all required stages and artifact check passed'
  f.files.set(`/workspace/${path}`, { body: excerpt + '\n' })
  const queued = await f.run(tool, {
    action: 'update', task_id: task.task_id, revision: task.revision, stage: 'ready_for_review',
    progress: '已核对全部阶段', next: '请验收人查看同一图的回执',
    checkpoint: { scope: subject, observation: excerpt, continuation: 'criterion_checked', criterion_result: 'met',
      evidence: [{ path, line: 1, excerpt }] },
  })
  assert.equal(queued.stage, 'ready_for_review')
  assert.equal(queued.checkpoint.criterion_result, 'met')
  assert.equal(queued.acceptance, task.acceptance)
  const failedExcerpt = 'FIXTURE: full acceptance run finished, required output check failed'
  f.files.set(`/workspace/${path}`, { body: failedExcerpt + '\n' })
  const failed = await f.run(tool, {
    action: 'update', task_id: task.task_id, revision: queued.revision, stage: 'ready_for_review',
    progress: '完整复核后确认成品回读失败', next: '请验收人核对原始输出记录',
    checkpoint: { scope: subject, observation: failedExcerpt, continuation: 'criterion_checked',
      criterion_result: 'not_met', evidence: [{ path, line: 1, excerpt: failedExcerpt }] },
  })
  assert.equal(failed.checkpoint.criterion_result, 'not_met')
})

test('an existing host refreshes the rules version for the prompt and subsequent task updates', async t => {
  const rules = join(workspaceRoot, 'AGENTS.md')
  t.after(() => writeFileSync(rules, '# Test rules\n\nRULES_VERSION=2026-01-01.1\n'))
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const f = fixture()
  apply(f.ctx)
  const section = f.sections[0]
  assert.match(section.text(), /RULES_VERSION=2026-01-01\.1/)

  const task = await f.run('workspace_task', {
    action: 'start', subject: 'Existing task', goal: '检查回执', stop: '只读核验',
    progress: '待查看结果', next: '打开回执',
  })
  writeFileSync(rules, '# Test rules\n\nRULES_VERSION=2026-01-01.2\n')
  assert.match(section.text(), /RULES_VERSION=2026-01-01\.1/)
  time += 2_001
  assert.match(section.text(), /RULES_VERSION=2026-01-01\.2/)
  assert.equal((await f.run('workspace_task', { action: 'read', task_id: task.task_id })).rules_version, '2026-01-01.1')
  const updated = await f.run('workspace_task', {
    action: 'update', task_id: task.task_id, revision: task.revision, progress: '已查看', next: '核对产物',
  })
  assert.equal(updated.rules_version, '2026-01-01.2')

  rmSync(rules)
  time += 2_001
  assert.match(section.text(), /RULES_VERSION=unknown/)
})
