import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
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
    processPath: target => target,
    processPathFromHostPath: value => {
      assert.equal(value, workspaceRoot)
      return '/workspace'
    },
    resolve: async (path, { cwd = '/workspace' }) => resolve(cwd, path),
    contains: (root, path) => path === root || path.startsWith(root + '/'),
    stat: async path => {
      const file = files.get(path)
      if (!file && [...files.keys()].some(k => k.startsWith(path+'/'))) return {type:'directory'}
      if (file) return { type: file.type ?? 'file', size: Buffer.byteLength(file.body), version: file.version }
    },
    lstat: (path, { cwd }) => fs.stat(resolve(cwd, path)),
    listDir: async dir => [...files.keys()].filter(path => path.startsWith(dir+'/') && !path.slice(dir.length+1).includes('/'))
      .map(path => ({name:path.slice(dir.length+1),type:'file'})),
    async readBytes(path, signal, maxBytes) {
      signal.throwIfAborted()
      const data = Buffer.from(files.get(path).body)
      assert.ok(data.length <= maxBytes)
      return data
    },
    async writeText(path, body, intent, signal, policy) {
      signal.throwIfAborted()
      assert.equal(policy.mode, 'workspace-write')
      assert.ok(path.startsWith('/workspace/checks/issue-') || path.startsWith('/workspace/runtime/dsh-governance/requests/') || path === '/workspace/runtime/dsh-governance/issue-slot.json' || path.startsWith('/workspace/runtime/dsh-governance/tasks/') || path.startsWith('/workspace/runtime/image_runs/'))
      const old = files.get(path)
      if (intent.kind === 'createIfAbsent') assert.equal(old, undefined)
      else if (old?.version !== intent.version) throw new Error('FS_STALE_VERSION')
      files.set(path, { body, version: Symbol(++version) })
    },
  }
  const ctx = {
    get: name => services[name],
    provide: (name, value) => { services[name] = value },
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
  const run = async (name, args, options) => {
    const value = await tools.get(name).execute(args, call(name, args, options))
    if (['workspace_issue_queue','workspace_request'].includes(name)) {
      // DSH validates the structured result before render(), including nested properties.
      assert.deepEqual(value, JSON.parse(JSON.stringify(value)), name + ' ' + args.action + ' must round-trip through JSON')
    }
    return value
  }
  const dispatchTo = (exec, next) => listeners.get('tools/execute')(exec, next)
  return { ctx, listeners, agents, approvalCalls, call, delivered, pre, guard, dispatch, dispatchTo, run, put, files, sections, services }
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

test('DSH native session delivery approves the exact session_id once', async () => {
  const f = fixture()
  apply(f.ctx, { crossSessionApproval: true })
  const args = { session_id: 'target', message: 'Read the latest task receipt.' }
  const send = f.call('session_send_message', args)
  assert.equal((await f.pre(f.call('session_send_message', { ...args, session_id: 'source' }))).kind, 'deny')
  assert.equal(f.approvalCalls.length, 0)
  assert.equal(f.guard(send).info.code, 'CROSS_SESSION_DENIED')
  assert.equal((await f.pre(send)).kind, 'allow')
  assert.match(f.approvalCalls[0].reason, /target.*native/)
  assert.equal(f.guard(send), undefined)
  let deliveries = 0
  const deliver = async () => { deliveries++; return { isError: false } }
  assert.equal((await f.dispatchTo(send, deliver)).isError, false)
  assert.equal((await f.dispatchTo(send, deliver)).isError, true)
  assert.equal(deliveries, 1)

  const subsequent = f.call('session_send_message', args, { id: 'second' })
  assert.equal((await f.pre(subsequent)).kind, 'allow')
  f.agents.set('target', { id: 'target' })
  assert.equal(f.guard(subsequent).info.code, 'CROSS_SESSION_DENIED')
  assert.equal((await f.dispatchTo(subsequent, deliver)).isError, true)
  assert.equal(deliveries, 1)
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

test('Team mode asks for native delegation and messaging and pins the resolved target', async () => {
  let targetId = 'target'
  const f = fixture()
  f.services.subagents = { resolveName: async () => targetId }
  apply(f.ctx, { teamApproval: true })
  for (const name of ['list_agents', 'team_task_create', 'team_task_list', 'team_task_update']) {
    const action = f.call(name, {})
    assert.equal((await f.pre(action)).kind, 'allow')
    assert.equal(f.guard(action), undefined)
  }
  assert.equal(f.approvalCalls.length, 0)
  for (const name of ['subagent', 'subagent_fork', 'subagent_oar', 'send_message', 'interrupt_agent']) {
    assert.ok(f.guard(f.call(name, { agent: 'reviewer' })))
  }
  const send = f.call('send_message', { agent: 'reviewer', message: 'Read task status' })
  assert.equal((await f.pre(send)).kind, 'allow')
  assert.match(f.approvalCalls.at(-1).reason, /reviewer.*target/)
  targetId = 'other'
  assert.equal((await f.dispatch(send)).isError, true)
  const fork = f.call('subagent', { description: 'inspect local nodes', prompt: 'Read-only inspection' })
  assert.equal((await f.pre(fork)).kind, 'allow')
  assert.equal((await f.dispatch(fork)).isError, false)
  assert.equal((await f.dispatch(fork)).isError, true)
  assert.equal(f.delivered.length, 1)
  const rejected = fixture({ decision: 'rejected' })
  apply(rejected.ctx, { teamApproval: true })
  const denied = rejected.call('subagent', { description: 'inspect local nodes', prompt: 'Read-only inspection' })
  assert.equal((await rejected.pre(denied)).kind, 'deny')
  assert.equal((await rejected.dispatch(denied)).isError, true)
  assert.equal(rejected.delivered.length, 0)
})

const projectTask = '8064fba0-9213-4721-b125-90a3bcfbd9c9'
const projectTaskPath = `runtime/dsh-governance/tasks/${projectTask}.json`

const pictureRouting = { crossSessionApproval: true, taskRouting: { supervisorSession: 'source', routes: { picture: 'target' } } }

async function assignedPicture(f) {
  const task = await f.run('workspace_task', {
    action: 'start', subject: '图片出片回执', goal: '核对一份图片回执', stop: '只读',
    progress: '待分配', next: '交给图片角色',
  })
  const assignment = { action: 'assign', task_id: task.task_id, revision: task.revision, route: 'picture' }
  return f.run('workspace_task', assignment)
}

test('a configured picture task routes once without a prompt and only the worker claims', async () => {
  const f = fixture()
  delete f.services.approval
  apply(f.ctx, pictureRouting)
  const task = await assignedPicture(f)
  assert.equal(task.assignment.owner_session, 'target')
  assert.deepEqual(f.delivered, [])
  const first = f.call('session_send', task.dispatch, { id: 'first' })
  const second = f.call('session_send', task.dispatch, { id: 'duplicate' })
  assert.equal((await f.pre(first)).kind, 'allow')
  assert.equal((await f.pre(second)).kind, 'allow')
  assert.equal(f.guard(first), undefined)
  const outcomes = await Promise.all([f.dispatch(first), f.dispatch(second)])
  assert.equal(outcomes.filter(result => !result.isError).length, 1)
  assert.equal(f.delivered.length, 1)
  assert.equal(f.approvalCalls.length, 0)

  const latest = await f.run('workspace_task', { action: 'read', task_id: task.task_id })
  const claim = { action: 'claim', task_id: task.task_id, revision: latest.revision }
  await assert.rejects(f.run('workspace_task', claim), /指定执行会话/)
  const received = await f.run('workspace_task', claim, { from: 'target' })
  assert.ok(received.assignment.claimed_at)
  const update = { action: 'update', task_id: received.task_id, revision: received.revision, progress: '已核对', next: '归档' }
  await assert.rejects(f.run('workspace_task', update), /指定执行会话/)
  const updated = await f.run('workspace_task', update, { from: 'target' })
  assert.equal(updated.assignment.task_revision, task.revision)

  const reopened = fixture({ files: f.files })
  apply(reopened.ctx, pictureRouting)
  assert.equal((await reopened.pre(reopened.call('session_send', task.dispatch))).kind, 'deny')
  assert.equal(reopened.delivered.length, 0)
})

test('starting an approved Git task with a route persists its owner and prepares one dispatch', async () => {
  const f = fixture()
  apply(f.ctx, pictureRouting)
  const request = {
    action: 'start', route: 'picture', subject: 'Git commit 1234 · 图片对照', goal: '只核对现有结果',
    stop: '已存素材与日志', progress: '已核对用户授权', next: '按图片路由交接',
  }
  await assert.rejects(f.run('workspace_task', request, { from: 'target' }), /配置的 Supervisor/)
  assert.equal(f.files.size, 0)
  const task = await f.run('workspace_task', request)
  assert.equal(task.revision, 1)
  assert.equal(task.assignment.task_revision, 1)
  assert.equal(task.assignment.owner_session, 'target')
  assert.deepEqual(f.delivered, [])
  const latest = await f.run('workspace_task', { action: 'read', task_id: task.task_id })
  assert.equal(latest.assignment.owner_session, 'target')
  assert.equal(latest.dispatch, undefined)

  const send = f.call('session_send', task.dispatch)
  assert.equal((await f.pre(send)).kind, 'allow')
  assert.equal((await f.dispatch(send)).isError, false)
  assert.equal((await f.dispatch(send)).isError, true)
  assert.equal(f.delivered.length, 1)
  assert.equal(f.approvalCalls.length, 0)
  const dispatched = await f.run('workspace_task', { action: 'read', task_id: task.task_id })
  const claim = { action: 'claim', task_id: task.task_id, revision: dispatched.revision }
  await assert.rejects(f.run('workspace_task', claim), /指定执行会话/)
  assert.ok((await f.run('workspace_task', claim, { from: 'target' })).assignment.claimed_at)
})

test('a configured worker-only tool cannot execute from the supervisor session', async () => {
  const f = fixture()
  apply(f.ctx, { ...pictureRouting, controlledTools: ['pwsh'],
    taskRouting: { ...pictureRouting.taskRouting, workerOnlyTools: ['pwsh'] } })
  const denied = f.call('pwsh', { command: 'Write-Output test' })
  assert.equal((await f.pre(denied)).info.code, 'SUPERVISOR_EXECUTION_DENIED')
  assert.equal(f.guard(denied).info.code, 'SUPERVISOR_EXECUTION_DENIED')
  let writes = 0
  const execute = async () => { writes++; return { isError: false } }
  assert.equal((await f.dispatchTo(denied, execute)).isError, true)
  assert.equal(writes, 0)
  assert.equal(f.approvalCalls.length, 0)

  const reader = f.call('read', { path: 'handoff.md' })
  assert.equal((await f.pre(reader)).kind, 'allow')
  assert.equal(f.guard(reader), undefined)
  const worker = f.call('pwsh', denied.arguments, { from: 'target' })
  assert.equal((await f.pre(worker)).kind, 'allow')
  assert.equal(f.guard(worker), undefined)
  assert.equal((await f.dispatchTo(worker, execute)).isError, false)
  assert.equal(writes, 1)
  assert.equal(f.approvalCalls.length, 1)
})

test('supervisor cannot bypass routing with a new unassigned managed trial', async () => {
  const f = fixture()
  apply(f.ctx, { ...pictureRouting, comfyTrialPython: 'python' })
  for (const action of ['fetch', 'run']) {
    const exec = f.call('workspace_comfy_trial', { action, task_id: projectTask })
    assert.equal((await f.pre(exec)).info.code, 'SUPERVISOR_EXECUTION_DENIED')
    assert.equal(f.guard(exec).info.code, 'SUPERVISOR_EXECUTION_DENIED')
  }
  for (const action of ['preview', 'status', 'collect']) {
    const exec = f.call('workspace_comfy_trial', { action, task_id: projectTask })
    assert.equal((await f.pre(exec)).kind, 'allow')
    assert.equal(f.guard(exec), undefined)
  }
  assert.equal(f.approvalCalls.length, 0)
})

test('wrong targets or dispatch parameters are refused and ordinary messages still ask', async () => {
  const f = fixture({ decision: 'rejected' })
  apply(f.ctx, pictureRouting)
  const task = await assignedPicture(f)
  for (const args of [
    { ...task.dispatch, mode: 'steer' },
    { ...task.dispatch, force_insert: true },
    { ...task.dispatch, session: 'other' },
    { ...task.dispatch, message: task.dispatch.message + ' 请开 GPU' },
  ]) {
    assert.equal((await f.pre(f.call('session_send', args))).kind, 'deny')
  }
  const fromWorker = f.call('session_send', task.dispatch, { from: 'target' })
  assert.equal((await f.pre(fromWorker)).kind, 'deny')
  const denied = f.call('session_send', task.dispatch)
  assert.equal((await f.pre(denied, { kind: 'deny', reason: 'fixture policy refused' })).kind, 'deny')
  assert.equal(f.approvalCalls.length, 0)
  const ordinary = f.call('session_send', { session: 'target', message: '额外通知' })
  assert.equal((await f.pre(ordinary)).kind, 'deny')
  assert.equal(f.approvalCalls.length, 1)
  f.agents.delete('target')
  assert.equal((await f.pre(f.call('session_send', task.dispatch))).kind, 'deny')
  const pending = await f.run('workspace_task', { action: 'read', task_id: task.task_id })
  assert.equal(pending.assignment.dispatch_call_id, undefined)
  await assert.rejects(f.run('workspace_task', {
    action: 'assign', task_id: task.task_id, revision: pending.revision, route: 'unconfigured',
  }), /没有配置/)
  assert.equal(f.delivered.length, 0)
})

test('an ambiguous delivery attempt stays recorded and is not sent again', async () => {
  const f = fixture()
  apply(f.ctx, pictureRouting)
  const task = await assignedPicture(f)
  const exec = f.call('session_send', task.dispatch, { id: 'interrupted' })
  assert.equal((await f.pre(exec)).kind, 'allow')
  await assert.rejects(f.dispatchTo(exec, async () => { throw new Error('transport lost') }), /transport lost/)
  const current = await f.run('workspace_task', { action: 'read', task_id: task.task_id })
  assert.equal(current.assignment.dispatch_call_id, 'interrupted')
  const retry = await f.pre(f.call('session_send', task.dispatch, { id: 'retry' }))
  assert.equal(retry.kind, 'deny')
  assert.match(retry.reason, /已记录派单尝试/)
})
function putProjectTask(f) {
  f.put(projectTaskPath, { task_id: projectTask, revision: 1, subject: 'Test expression controls',
    goal: 'Compare one output', stop: 'One test', stage: 'in_progress', links: { trial_id: 'trial-a' } })
}

test('Team work attaches to one project ID, preserves dependencies and resumes a partial plan', async () => {
  const f = fixture()
  const root = f.agents.get('source')
  const tasks = []
  let interrupted = true
  f.services.subagents = { rootOf: () => root }
  f.services.agentTeams = {
    isEnabled: () => true, listTasks: () => tasks,
    async createTask(agent, step, signal) {
      assert.equal(agent, root)
      signal.throwIfAborted()
      if (tasks.length === 1 && interrupted) {
        interrupted = false
        throw new Error('Host interrupted')
      }
      const task = { ...step, id: `task-${tasks.length + 1}`, revision: 1,
        ready: step.blockedBy.length === 0, status: 'pending' }
      tasks.push(task)
      return task
    },
  }
  putProjectTask(f)
  apply(f.ctx, { teamApproval: true })
  const steps = [
    { key: 'source', subject: 'Source', description: 'Read upstream notes' },
    { key: 'local', subject: 'Inventory', description: 'Read local inventory' },
    { key: 'merge', subject: 'Compare', description: 'Compare the two findings', after: ['source', 'local'] },
  ]
  const input = { action: 'prepare', task_id: projectTask, steps }
  await assert.rejects(f.run('workspace_team', input, { from: 'target' }), /根会话/)
  await assert.rejects(f.run('workspace_team', input), /Host interrupted/)
  const status = () => f.run('workspace_team', { action: 'status', task_id: projectTask })
  assert.equal((await status()).tasks.length, 1)
  const board = await f.run('workspace_team', input)
  assert.equal(board.tasks.length, 3)
  assert.deepEqual(board.tasks[2].blocked_by, ['task-1', 'task-2'])
  assert.equal((await f.run('workspace_team', input)).tasks.length, 3)
  assert.equal(tasks.length, 3)
  await assert.rejects(f.run('workspace_team', { ...input,
    steps: [{ ...steps[0], description: 'Changed' }, ...steps.slice(1)] }), /内容不同/)
  assert.equal(f.approvalCalls.length, 0)
  assert.equal(f.delivered.length, 0)
  delete f.services.agentTeams
  assert.equal((await status()).status, 'team_unavailable')
})

test('managed trial preview binds project and gate hash through approval and shell dispatch', async () => {
  const calls = []
  let dispatched
  const f = fixture()
  putProjectTask(f)
  f.services.shell = {
    resolve: spec => spec,
    execute: async spec => {
      calls.push(spec)
      return { result: async () => ({ exitCode: 0, stdout: { text: 'PASS\n{"status":"submitted"}' } }) }
    },
  }
  apply(f.ctx, { comfyTrialPython: 'python' })
  const gatePath = 'runtime/gates/demo-run.json'
  const gate = { task_id: 'demo-run', project_task_id: projectTask, trial_id: 'trial-a',
    permission: { quote: 'Approved scope example', scope: ['gpu'] },
    workflow: { path: 'workflow.api.json', sha256: 'a'.repeat(64) },
    gpu: { allowed: true, port: 8192, input_root: 'input', output_root: 'output' } }
  f.put(gatePath, gate)
  const options = { action: 'preview', operation: 'run', task_id: projectTask, gate_task_id: 'demo-run' }
  const preview = await f.run('workspace_comfy_trial', options)
  assert.equal(preview.gpu.port, 8192)
  assert.ok(!JSON.stringify(preview).includes(gate.permission.quote))
  assert.equal(calls.length, 0)
  const run = { action: 'run', task_id: projectTask, gate_task_id: 'demo-run', gate_sha256: preview.gate_sha256 }
  const execute = exec => f.dispatchTo(exec, async () => {
    dispatched = await f.run('workspace_comfy_trial', exec.arguments)
    return { isError: false }
  })
  const stale = f.call('workspace_comfy_trial', run)
  assert.ok(f.guard(stale))
  assert.equal((await f.pre(stale)).kind, 'allow')
  assert.match(f.approvalCalls.at(-1).reason, /8192.*SHA-256/)
  f.put(gatePath, { ...gate, gpu: { ...gate.gpu, port: 8193 } })
  await assert.rejects(execute(stale), /已变动/)
  assert.equal(calls.length, 0)
  assert.equal((await f.pre(f.call('workspace_comfy_trial', run))).kind, 'deny')

  f.put(gatePath, gate)
  const permitted = f.call('workspace_comfy_trial', run)
  assert.equal((await f.pre(permitted)).kind, 'allow')
  assert.equal((await execute(permitted)).isError, false)
  assert.equal(dispatched.status, 'submitted')
  assert.equal((await execute(permitted)).isError, true)
  assert.equal(calls.length, 1)
  assert.match(calls[0].command, new RegExp(`--task-sha256 ${preview.gate_sha256} --project-task-id ${projectTask}`))
  assert.equal(calls[0].workdir, '/workspace')
  assert.equal(calls[0].sandboxPolicy.mode, 'workspace-write')
  const status = f.call('workspace_comfy_trial', { action: 'status', task_id: projectTask })
  assert.equal((await f.pre(status)).kind, 'allow')
  assert.equal(f.guard(status), undefined)
})

test('a routed trial keeps separate execution approval and the supervisor can only preview', async () => {
  const f = fixture()
  putProjectTask(f)
  const calls = []
  f.services.shell = {
    resolve: spec => spec,
    execute: async spec => {
      calls.push(spec)
      return { result: async () => ({ exitCode: 0, stdout: { text: '{"status":"submitted"}' } }) }
    },
  }
  apply(f.ctx, { ...pictureRouting, comfyTrialPython: 'python' })
  const task = await f.run('workspace_task', { action: 'assign', task_id: projectTask, revision: 1, route: 'picture' })
  const send = f.call('session_send', task.dispatch, { id: 'routed' })
  await f.pre(send)
  await f.dispatch(send)
  const current = await f.run('workspace_task', { action: 'read', task_id: projectTask })
  await f.run('workspace_task', { action: 'claim', task_id: projectTask, revision: current.revision }, { from: 'target' })
  f.put('runtime/gates/demo-run.json', {
    task_id: 'demo-run', project_task_id: projectTask, trial_id: 'trial-a',
    permission: { scope: ['gpu'] }, workflow: { sha256: 'a'.repeat(64) },
    gpu: { allowed: true, port: 8192, input_root: 'input', output_root: 'output' },
  })
  const base = { task_id: projectTask, gate_task_id: 'demo-run' }
  const preview = await f.run('workspace_comfy_trial', { ...base, action: 'preview', operation: 'run' })
  const args = { ...base, action: 'run', gate_sha256: preview.gate_sha256 }
  assert.equal((await f.pre(f.call('workspace_comfy_trial', args))).kind, 'deny')
  await assert.rejects(f.run('workspace_comfy_trial', args), /指定执行会话/)
  assert.equal(f.approvalCalls.length, 0)
  assert.equal(calls.length, 0)
  const worker = f.call('workspace_comfy_trial', args, { id: 'approved-run', from: 'target' })
  assert.equal((await f.pre(worker)).kind, 'allow')
  assert.equal(f.approvalCalls.length, 1)
  const result = await f.dispatchTo(worker, () => f.run('workspace_comfy_trial', args, { from: 'target' }))
  assert.equal(result.status, 'submitted')
  assert.equal(calls.length, 1)
})

test('project task links can be resumed but cannot silently switch candidates or trials', async () => {
  const f = fixture()
  apply(f.ctx)
  putProjectTask(f)
  const update = { action: 'update', task_id: projectTask, revision: 1,
    progress: 'Inventory recorded', next: 'Review plan' }
  const linked = await f.run('workspace_task', { ...update, links: { candidate_id: 'abcdef012345' } })
  assert.deepEqual(linked.links, { trial_id: 'trial-a', candidate_id: 'abcdef012345' })
  await assert.rejects(f.run('workspace_task', { ...update, revision: 2,
    links: { trial_id: 'different' } }), /已绑定/)
})

test('a linked trial cannot enter passing review without the artifacts of that project task', async () => {
  const f = fixture()
  putProjectTask(f)
  const prior = JSON.parse(f.files.get(`/workspace/${projectTaskPath}`).body)
  f.put(projectTaskPath, { ...prior, review_required: true, acceptance: 'Compare the image' })
  f.files.set('/workspace/assessment.md', { body: 'Compared the candidate and baseline.' })
  let evidence = { status: 'submitted' }
  f.services.shell = {
    resolve: spec => spec,
    execute: async () => ({ result: async () => ({
      exitCode: 0, stdout: { text: JSON.stringify(evidence) },
    }) }),
  }
  apply(f.ctx, { comfyTrialPython: 'python' })
  const update = { action: 'update', task_id: projectTask, revision: 1, stage: 'ready_for_review',
    progress: 'A/B done', next: 'Read the side by side',
    checkpoint: { scope: prior.subject, observation: 'The sample meets the criterion',
      continuation: 'criterion_checked', criterion_result: 'met',
      evidence: [{ path: 'assessment.md', line: 1, excerpt: 'Compared the candidate and baseline.' }] } }
  await assert.rejects(f.run('workspace_task', update), /缺少匹配/)
  evidence = { status: 'rendered', project_task_id: projectTask, trial_id: 'trial-a',
    prompt_id: 'one-render', evidence: { result: 'runtime/workflow_trials/trial-a/result.json' },
    artifacts: [{ path: 'render.png' }] }
  const review = await f.run('workspace_task', update)
  assert.equal(review.trial_execution.prompt_id, 'one-render')
  assert.equal(review.trial_execution.artifacts, 1)
  assert.equal(f.approvalCalls.length, 0)
})

function taskSession(f, from = 'source') {
  const agent = f.agents.get(from)
  const events = []
  let turn = 0
  let step = 0
  const append = (type, data) => events.push({ type, seq: events.length + 1, data: { turn, step, ...data } })
  agent.session.snapshotEvents = () => events
  function result(name, args, content, meta, isError = false) {
    step += 1
    const callId = 'call-' + events.length
    append('tool/call', { name, callId, arguments: JSON.stringify(args) })
    append('tool/result', {
      message: { toolCallId: callId, role: 'tool', content: [{ type: 'text', text: content }], isError }, meta,
    })
  }
  return {
    start() { turn += 1; step = 0; append('turn/start', {}) },
    end() { append('turn/end', { reason: { kind: 'completed' } }) },
    async task(args) {
      const record = await f.run('workspace_task', args, { from })
      result('workspace_task', args, JSON.stringify(record))
      return record
    },
    read(path, { actualPath = path, meta = true, isError = false } = {}) {
      result('read', { file_path: path }, 'test contents', meta ? { path: actualPath, totalLines: 1 } : undefined, isError)
    },
    recovery: () => f.services.workspaceTaskRecovery.inspect({ agent, turn, events, signal: new AbortController().signal }),
  }
}

const trackedReadTask = {
  action: 'start', subject: '检查文件', goal: '逐项检查三个文件', stop: '完成三项只读检查',
  progress: '开始', next: '检查已登记文件', required_reads: ['A.txt', 'B.txt', 'C.txt'],
}

test('registered task reports only missing reads and rejects premature review', async () => {
  const f = fixture()
  apply(f.ctx)
  const s = taskSession(f)
  s.start()
  s.read('/workspace/C.txt') // A previous unrelated read cannot count toward this task.
  const record = await s.task(trackedReadTask)
  s.read('A.txt', { actualPath: '/workspace/A.txt' })
  s.read('B.txt', { actualPath: '/unrelated/B.txt' })
  s.read('/workspace/B.txt', { isError: true })
  s.read('/workspace/B.txt', { meta: false })
  assert.deepEqual(await s.recovery(), {
    task_id: record.task_id, revision: 1, status: 'ready', completed: 1,
    remaining: ['/workspace/B.txt', '/workspace/C.txt'],
  })

  const review = { action: 'update', task_id: record.task_id, revision: 1,
    stage: 'ready_for_review', progress: '核对完毕', next: '提交复核' }
  await assert.rejects(s.task(review), /缺少成功读取/)
  await assert.rejects(s.task({ ...review, required_reads: ['A.txt'] }), /已登记/)
  s.read('/workspace/B.txt')
  s.read('/workspace/C.txt')
  assert.equal((await s.recovery()).status, 'covered')
  const done = await s.task(review)
  assert.equal(done.stage, 'ready_for_review')
  assert.equal((await s.recovery()).status, 'waiting')
})

test('current-turn binding is explicit, reuses past receipts, and refuses stale ownership', async () => {
  const f = fixture()
  apply(f.ctx)
  const s = taskSession(f)
  s.start()
  const record = await s.task(trackedReadTask)
  s.read('/workspace/A.txt')
  s.end()
  s.start()
  await s.task({ action: 'read', task_id: record.task_id })
  assert.equal(await s.recovery(), undefined)

  const bind = { action: 'bind', task_id: record.task_id, revision: record.revision }
  await assert.rejects(f.run('workspace_task', bind, { from: 'target' }), /执行会话/)
  await s.task(bind)
  assert.deepEqual((await s.recovery()).remaining, ['/workspace/B.txt', '/workspace/C.txt'])
  f.put('runtime/dsh-governance/tasks/' + record.task_id + '.json', { ...record, revision: 2 })
  assert.equal((await s.recovery()).status, 'stale')
})

test('managed reads respect workspace bounds and configured read approvals', async () => {
  const f = fixture()
  apply(f.ctx, { controlledTools: ['read'] })
  const s = taskSession(f)
  s.start()
  await assert.rejects(s.task({ ...trackedReadTask, required_reads: ['../outside.txt'] }), /普通相对路径/)
  const record = await s.task(trackedReadTask)
  assert.equal((await s.recovery()).status, 'waiting')
  assert.equal((await s.recovery()).task_id, record.task_id)
})

test('managed reads defer to native background work and require an available read tool', async () => {
  const f = fixture()
  f.ctx.tools.get = () => undefined
  apply(f.ctx)
  const s = taskSession(f)
  s.start()
  await s.task(trackedReadTask)
  assert.equal((await s.recovery()).status, 'read_unavailable')
  f.ctx.tools.get = (name, agent) => name === 'read' && agent === f.agents.get('source')
  const jobs = [{ owner: 'target', status: 'running' }, { owner: 'source', status: 'stopping' }]
  f.services.jobs = { list: caller => caller === 'source' ? jobs : [] }
  assert.equal((await s.recovery()).status, 'background_running')
  jobs[1].status = 'completed'
  assert.equal((await s.recovery()).status, 'ready')
})

test('a managed task binds to the assigned session only after it claims', async () => {
  const f = fixture()
  apply(f.ctx, pictureRouting)
  const source = taskSession(f)
  source.start()
  const record = await source.task(trackedReadTask)
  source.read('/workspace/A.txt')
  const assigned = await source.task({ action: 'assign', route: 'picture', task_id: record.task_id, revision: 1 })
  assert.equal((await source.recovery()).status, 'stale')
  const send = f.call('session_send', assigned.dispatch, { id: 'send-managed-reads' })
  await f.pre(send)
  await f.dispatch(send)
  const offered = await f.run('workspace_task', { action: 'read', task_id: record.task_id })

  const target = taskSession(f, 'target')
  target.start()
  assert.equal(await target.recovery(), undefined)
  await target.task({ action: 'claim', task_id: record.task_id, revision: offered.revision })
  assert.deepEqual((await target.recovery()).remaining, ['/workspace/A.txt', '/workspace/B.txt', '/workspace/C.txt'])
  target.read('/workspace/A.txt')
  assert.equal((await target.recovery()).completed, 1)
})

const policy = {schema:'image-long/v1',recipe:'image_v46',verbs:['开','开启','启动','跑','开始'],
  active:['图片长任务','图片线长任务'],new:['新角色图片长任务'],evening_hour:20,review:{minimum:.63}}
function imageFixture() {
  const f=fixture()
  apply(f.ctx,{...pictureRouting,imagePermitRoute:'picture'})
  f.put('configs/image_long_task.json',policy)
  const send = (text, kind='user', time=Date.now(), from='source') =>
    f.listeners.get('session/event')(f.agents.get(from).session,{type:'user/message',time,seq:15,
      data:{source:{kind},content:[{type:'text',text}]}})
  const resolve = () => f.run('workspace_image_permit',{action:'resolve'})
  const claim = (run_id,from='target') => f.run('workspace_image_permit',{action:'claim',run_id},{from})
  return {...f,send,resolve,claim}
}

test('session identity works without routing and detects live bindings', async () => {
  const plain=fixture()
  applyPlugin(plain.ctx,{mode:'prompt'})
  assert.deepEqual(await plain.run('workspace_session_identity',{}),
    {session_id:'source',registered:true,workspace:false,role:null,image_pair_live:false})
  const f=imageFixture()
  const check=from=>f.run('workspace_session_identity',{},{from})
  assert.equal((await check('source')).role,'supervisor')
  assert.equal((await check('target')).role,'picture')
  assert.equal((await check('target')).image_pair_live,true)
  f.agents.delete('target')
  assert.equal((await check('source')).image_pair_live,false)
})

test('one direct request resolves aliases without a confirmation or model parameters', async () => {
  for (const phrase of ['开启图片长任务','开图片长任务','帮我启动图片线长任务吧','请把图片长任务开起来','开始图片长任务！']) {
    const f=imageFixture()
    f.send(phrase)
    f.send('context','runtime-context')
    const p=await f.resolve()
    assert.equal(p.scope_key,'active')
    assert.equal(p.expires_epoch,null)
    assert.equal(p.total,null)
    assert.equal(f.approvalCalls.length,0)
    await assert.rejects(f.resolve())
    await assert.rejects(f.claim(p.run_id,'source'))
    const dir='runtime/image_runs/'+p.run_id+'/'
    const {createHash}=await import('node:crypto')
    const sha=createHash('sha256').update(f.files.get('/workspace/'+dir+'user-grant.json').body).digest('hex')
    const plan={schema:'image_production/v1',recipe:'image_v46',run_id:p.run_id,items:[{},{}],
      actors:{a:{},b:{}},global_limit:20,per_person_limit:10,expires_epoch:null,grant_sha256:sha,
      review:{position_min_iou:.63,incident:{sha256:'i'},position_evidence:{sha256:'e'}}}
    f.put(dir+'plan.json',{...plan,global_limit:90})
    await assert.rejects(f.claim(p.run_id))
    f.put(dir+'plan.json',plan)
    assert.equal((await f.claim(p.run_id)).status,'claimed')
    await assert.rejects(f.claim(p.run_id))
  }
})

test('indirect, ambiguous, cancelled and modified inputs cannot issue',async()=>{
  const f=imageFixture()
  const phrase='开启图片长任务'
  for(const a of [[phrase,'agent-message'],['继续'],['不要'+phrase],[phrase+'吗？'],['他说'+phrase],
    [phrase+'，只跑一人'],[phrase,'user',Date.now(),'target']]) {
    f.send(...a)
    await assert.rejects(f.resolve())
  }
  f.send(phrase)
  await assert.rejects(f.run('workspace_image_permit',{action:'resolve',total:900}))
  f.send('取消')
  await assert.rejects(f.resolve())
})

test('Shanghai time and explicit total apply only to this batch',async()=>{
  const {interpret}=await import('./image-permit.mjs')
  const at=Date.parse('2026-12-15T16:00:00+08:00')/1000
  const intent=interpret('今晚开启图片长任务，90张左右，跑6个小时，明早八点前结束',policy,at)
  assert.equal(interpret('今晚跑一下新角色，优先保证质量，明早八点前结束，有问题自己处理，明早给我报告',policy,at).scope_key,'new')
  assert.throws(()=>interpret('今晚把新加的13个角色都跑一下，90张左右，跑6个小时',policy,at))
  assert.equal(intent.total,90)
  assert.equal(intent.not_before,at+4*3600)
  assert.equal(intent.expires_epoch,at+10*3600)
  assert.equal(interpret('启动图片长任务，明早八点前结束',policy,at).expires_epoch,at+16*3600)
})

test('supervisor cannot run common direct production commands', () => {
  const f=imageFixture()
  for (const command of ['python tools/image_run.py prepare --run-id x','python tools/image_run.py execute --run-id x','python tools/night_chain.py --run-id x']) {
    assert.equal(f.guard(f.call('shell',{command})).info.code,'IMAGE_WORKER_ONLY')
    assert.equal(f.guard(f.call('shell',{command},{from:'target'})),undefined)
  }
  assert.equal(f.guard(f.call('shell',{command:'python tools/image_run.py status --run-id x'})),undefined)
})

test('lzlrt reissues only the envelope of an unattempted assignment and queues once', async () => {
  const old = fixture()
  apply(old.ctx, pictureRouting)
  const prior = await assignedPicture(old)
  const f = fixture({ files: old.files })
  delete f.services.approval
  apply(f.ctx, { crossSessionApproval: true, taskRouting: { ...pictureRouting.taskRouting, sendAdapter: 'lzlrt' } })
  const request = { action: 'assign', task_id: prior.task_id, revision: prior.revision, route: 'picture' }
  const task = await f.run('workspace_task', request)
  assert.deepEqual(task.assignment, prior.assignment)
  assert.equal(task.revision, prior.revision)
  assert.deepEqual(task.dispatch, { session_id: 'target', mode: 'followup', message: prior.dispatch.message })
  for (const bad of [prior.dispatch, {session:'target'}, {session_id:'source'}, {session_id:'other'},
    {mode:'queue'}, {mode:'steer'}, {mode:undefined}, {reply_to:'other'}, {force_insert:false},
    {message:'普通消息'}, {message:task.dispatch.message+'x'}]) {
    const exec = f.call('session_send', { ...task.dispatch, ...bad })
    assert.equal((await f.pre(exec)).kind, 'deny')
  }
  const exec = f.call('session_send', task.dispatch)
  assert.equal((await f.pre(exec)).kind, 'allow')
  assert.equal(f.guard(exec), undefined)
  let sent = 0
  await f.dispatchTo(exec, async () => { sent++; return {isError:false} })
  assert.equal(sent, 1)
  const latest = await f.run('workspace_task', {action:'read',task_id:task.task_id})
  assert.ok(latest.assignment.dispatch_call_id)
  assert.equal((await f.run('workspace_task', {...request,revision:latest.revision})).dispatch, undefined)
  assert.equal((await f.pre(f.call('session_send',task.dispatch))).kind,'deny')
  const claimed = await f.run('workspace_task', {action:'claim',task_id:task.task_id,revision:latest.revision}, {from:'target'})
  assert.ok(claimed.assignment.claimed_at)
})

test('lzlrt free text requires approval and mismatched adapter fields fail closed', async () => {
  const f = fixture()
  apply(f.ctx,{crossSessionApproval:true,taskRouting:{...pictureRouting.taskRouting,sendAdapter:'lzlrt'}})
  const args = {session_id:'target',message:'hello'}
  assert.equal((await f.pre(f.call('session_send',args))).kind,'allow')
  assert.equal(f.approvalCalls.length,1)
  assert.match(f.approvalCalls[0].reason,/steer/)
  const classic=fixture()
  apply(classic.ctx,pictureRouting)
  assert.equal((await classic.pre(classic.call('session_send',args))).kind,'deny')
  assert.throws(()=>apply(fixture().ctx,{crossSessionApproval:true,taskRouting:{...pictureRouting.taskRouting,sendAdapter:'unknown'}}),/sendAdapter/)
})

test('lzlrt replies use to/text and never inherit the task dispatch exemption', async () => {
  for (const decision of ['allowed-once','rejected']) {
    const f=fixture({decision})
    apply(f.ctx,{crossSessionApproval:true,taskRouting:{...pictureRouting.taskRouting,sendAdapter:'lzlrt'}})
    const reply=args=>f.call('session_reply',args,{from:'target'})
    const args={to:'source',text:'接收工作区任务 example'}
    for (const bad of [{to:'target'}, {to:'cs_12345'}, {session:'source'}, {message:'x'}, {text:''}]) {
      assert.equal((await f.pre(reply({...args,...bad}))).kind,'deny')
    }
    const exec=reply(args)
    const allowed=decision==='allowed-once'
    assert.equal((await f.pre(exec)).kind,allowed?'allow':'deny')
    assert.equal(f.approvalCalls.length,1)
    assert.match(f.approvalCalls[0].reason,/source.*steer/)
    assert.equal((await f.dispatch(exec)).isError,!allowed)
    assert.equal((await f.dispatch(exec)).isError,true)
  }
})

test('routed QA submits through task storage even when chat is unavailable',async()=>{
  const f=fixture()
  delete f.services.approval
  apply(f.ctx,pictureRouting)
  const task=await assignedPicture(f)
  const send=f.call('session_send',task.dispatch)
  assert.equal((await f.pre(send)).kind,'allow')
  assert.equal((await f.dispatch(send)).isError,false)
  const read=()=>f.run('workspace_task',{action:'read',task_id:task.task_id})
  const worker=async args=>f.run('workspace_task',{task_id:task.task_id,revision:(await read()).revision,...args},{from:'target'})
  await worker({action:'claim'})
  const result={action:'update',stage:'ready_for_review',progress:'已测',next:'主管复核'}
  await worker(result)
  assert.equal((await read()).receipt_check.evidence,'missing')
  const path='qa.txt'
  f.files.set('/workspace/'+path,{body:'failed'})
  const updated=await worker({...result,review_required:true,acceptance:'通过',
    checkpoint:{scope:task.subject,observation:'failed',continuation:'criterion_checked',criterion_result:'not_met',
      evidence:[{path,line:1,excerpt:'failed'}]}})
  assert.equal((await read()).receipt_check.evidence,'matched')
  assert.equal((await read()).checkpoint.criterion_result,'not_met')
  f.files.set('/workspace/'+path,{body:'modified'})
  assert.equal((await read()).receipt_check.evidence,'changed')
  f.files.delete('/workspace/'+path)
  assert.equal((await read()).receipt_check.evidence,'unreadable')
  assert.equal((await read()).revision,updated.revision)
  assert.equal(f.delivered.length,1)
})

async function notificationFixture(enabled = true) {
  const f = fixture()
  delete f.services.approval
  const config = { ...pictureRouting, taskRouting: { ...pictureRouting.taskRouting, notifySupervisor: enabled } }
  apply(f.ctx, config)
  const inbox = []
  const supervisor = f.agents.get('source')
  supervisor.followup = message => inbox.push(message)
  const task = await assignedPicture(f)
  const send = f.call('session_send', task.dispatch)
  assert.equal((await f.pre(send)).kind, 'allow')
  await f.dispatch(send)
  const read = () => f.run('workspace_task', { action: 'read', task_id: task.task_id }, {from:'target'})
  const worker = async (args, from='target') => f.run('workspace_task', {
    task_id: task.task_id, revision: (await read()).revision, ...args,
  }, { from })
  await assert.rejects(f.run('workspace_task',{action:'claim',task_id:task.task_id},{from:'target'}),/read.*revision/)
  await worker({ action:'claim' })
  const update = stage => worker({ action:'update', stage, progress:'private observation', next:'private next' })
  return { ...f, task, inbox, supervisor, read, worker, update }
}

test('checkpoint queues an attributed supervisor message without chat approval or caller text', async () => {
  const f = await notificationFixture()
  await f.update('in_progress')
  assert.equal(f.inbox.length,0)
  f.files.set('/workspace/result.txt',{body:'private observation'})
  const result = await f.worker({ action:'update', stage:'ready_for_review', progress:'private', next:'private',
    review_required:true, acceptance:'QA', checkpoint:{scope:f.task.subject,observation:'private observation',
      continuation:'criterion_checked',criterion_result:'met',evidence:[{path:'result.txt',line:1,excerpt:'private observation'}]} })
  assert.equal(result.notification.status,'queued')
  const [msg] = f.inbox
  assert.equal(msg.id,result.notification.message_id)
  assert.deepEqual(msg.source,{kind:'agent-message',form:'relay',senderSessionId:'target'})
  assert.ok(msg.content[0].text.includes(f.task.task_id))
  assert.match(msg.content[0].text,/执行人自检通过/)
  assert.doesNotMatch(msg.content[0].text,/private/)
  assert.equal((await f.read()).receipt_check.evidence,'matched')
  assert.equal((await f.worker({action:'notify'})).notification.status,'queued')
  assert.equal(f.inbox.length,1)
  assert.equal(f.approvalCalls.length,0)
})

test('offline supervisor leaves pending and concurrent retries enqueue only once', async () => {
  const f = await notificationFixture()
  f.agents.delete('source')
  const result = await f.update('blocked')
  assert.equal(result.notification.status,'pending')
  f.agents.set('source',f.supervisor)
  await assert.rejects(f.worker({action:'notify'},'source'))
  await assert.rejects(f.worker({action:'notify',message:'redirect'}))
  await assert.rejects(f.worker({action:'notify',revision:1}))
  await Promise.allSettled([f.worker({action:'notify'}),f.worker({action:'notify'})])
  assert.equal(f.inbox.length,1)
  assert.match(f.inbox[0].content[0].text,/受阻/)
  assert.equal((await f.read()).notification.status,'queued')
  assert.equal((await f.read()).revision,result.revision)
})

test('archived or moved supervisor is not notified and ambiguous delivery is not repeated',async()=>{
  const f = await notificationFixture()
  f.services.workspaceRegistry={archivedSessionIds:['source']}
  assert.equal((await f.update('waiting')).notification.status,'pending')
  f.services.workspaceRegistry.archivedSessionIds=[]
  f.supervisor.session.cwd='/elsewhere'
  assert.equal((await f.worker({action:'notify'})).notification.status,'pending')
  assert.equal(f.inbox.length,0)
  f.supervisor.session.cwd='/workspace'
  f.supervisor.followup = msg => { f.inbox.push(msg); throw new Error('ambiguous') }
  assert.equal((await f.worker({action:'notify'})).notification.status,'unknown')
  assert.equal((await f.worker({action:'notify'})).notification.status,'unknown')
  assert.equal(f.inbox.length,1)
})

test('original worker may notify an earlier receipt only with the same active routing',async()=>{
  const f=await notificationFixture(false)
  const rec=await f.update('ready_for_review')
  assert.equal(f.inbox.length,0)
  await assert.rejects(f.worker({action:'notify'}))
  for(const owner of ['other','target']) {
    const g=fixture({files:f.files})
    apply(g.ctx,{crossSessionApproval:true,taskRouting:{supervisorSession:'source',routes:{picture:owner},notifySupervisor:true}})
    g.agents.get('source').followup=msg=>f.inbox.push(msg)
    const send=g.run('workspace_task',{action:'notify',task_id:rec.task_id,revision:rec.revision},{from:'target'})
    if(owner==='other') await assert.rejects(send)
    else assert.equal((await send).notification.status,'queued')
  }
  assert.equal(f.inbox.length,1)
})

test('deferred order survives agent traffic, plugin recovery and the old timeout, with frozen dependencies', async()=>{
  const f=imageFixture()
  const id='12345678-1234-1234-1234-123456789abc'
  const quote='我去睡觉了，别卡住，测试最优先，所有 gpu 可以给测试让路。有问题提给 git，做完后图片长任务不要被阻塞。'
  const task={task_id:id,revision:2,assignment:{assigned_by:'source',owner_session:'target',claimed_at:'now'},stage:'in_progress'}
  const put=()=>f.put('runtime/dsh-governance/tasks/'+id+'.json',task)
  put()
  const event={seq:1,time:Date.now()-3600000,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:quote}]}}
  f.agents.get('source').session.events=[event]
  const resolve=ids=>f.run('workspace_image_permit',{action:'resolve',after_tasks:ids})
  await assert.rejects(f.resolve())
  const waiting=await resolve([id])
  assert.equal(waiting.status,'waiting')
  f.send('测试进度如何？')
  f.send('取消','agent-message')
  await assert.rejects(resolve([]))
  assert.equal((await f.resolve()).status,'waiting')
  task.stage='ready_for_review'
  task.revision++
  const {createHash}=await import('node:crypto')
  f.put('report.json',{done:true})
  const sha256=createHash('sha256').update(JSON.stringify({done:true})).digest('hex')
  task.review_required=true
  task.checkpoint={stage:task.stage,evidence:[{path:'report.json',sha256}],continuation:'criterion_checked',criterion_result:'not_met'}
  put()
  f.put('report.json',{done:false})
  assert.equal((await f.resolve()).status,'waiting')
  f.put('report.json',{done:true})
  const grant=await f.resolve()
  assert.equal(grant.status,'issued')
  assert.equal(grant.run_id,waiting.run_id)
  await assert.rejects(f.resolve())
})

test('deferred command preserves bounds, subsequent stop cancels it',async()=>{
  const {interpret}=await import('./image-permit.mjs')
  for (const words of ['测试跑完以后，开启图片长任务','等测试结束后就开图片长任务','干完手上的活儿以后，开启图片长任务','测试完再跑图片长任务']) {
    const intent=interpret(words+'，最多10张',policy,1)
    assert.equal(intent.deferred,true)
    assert.equal(intent.total,10)
  }
  for(const s of ['如果测试做完后开启图片长任务','测试做完后不要开启图片长任务','测试做完后开启图片长任务吗？','测试通过后开启图片长任务'])
    assert.throws(()=>interpret(s,policy,1))
  const f=imageFixture()
  f.send('测试做完后开启图片长任务')
  f.send('先停一下')
  await assert.rejects(f.resolve(),/缺当前/)
})

test('pinned staging claim checks source and cancellation even after issue',async()=>{
  for(const stop of [false,true]){
    const f=fixture()
    const base='runtime/image_runs/engine-123456789abc/'
    apply(f.ctx,{...pictureRouting,imagePermitRoute:'picture',imageEngine:'engine-123456789abc'})
    f.put(base+'configs/image_long_task.json',{...policy,review:null,unreviewed:'stage_only',incident:'test.md'})
    const send=(seq,text)=>f.listeners.get('session/event')(f.agents.get('source').session,
      {type:'user/message',seq,time:Date.now()-3600000,data:{source:{kind:'user'},content:[{type:'text',text}]}})
    send(1,'现在就开图片长任务')
    const g=await f.run('workspace_image_permit',{action:'resolve'})
    assert.ok(g.prepare.includes(base))
    const dir='runtime/image_runs/'+g.run_id+'/'
    const {createHash}=await import('node:crypto')
    const sha=createHash('sha256').update(f.files.get('/workspace/'+dir+'user-grant.json').body).digest('hex')
    f.put(dir+'plan.json',{schema:'image_production/v1',recipe:'image_v46',run_id:g.run_id,items:[{},{}],
      actors:{a:{},b:{}},global_limit:20,per_person_limit:10,expires_epoch:null,grant_sha256:sha,
      review:{mode:'stage_only',position_min_iou:null,incident:{path:'test.md',sha256:'i'}}})
    if (stop) send(2,'先别跑了')
    const claim=f.run('workspace_image_permit',{action:'claim',run_id:g.run_id},{from:'target'})
    if(stop) await assert.rejects(claim)
    else assert.equal((await claim).status,'claimed')
  }
})

test('diagnostics separate an instance prompt render from the current rules file and session delivery', async()=>{
  const a=imageFixture(), b=imageFixture()
  const inspect=f=>f.run('workspace_session_identity',{details:true})
  assert.equal((await inspect(a)).diagnostics.last_section,null)
  const prompt=a.sections[0].text()
  const {createHash}=await import('node:crypto')
  const {readFileSync}=await import('node:fs')
  const pkg=JSON.parse(readFileSync(new URL('./package.json',import.meta.url)))
  a.put('AGENTS.md','RULES_VERSION=2026-01-01.1')
  const d=(await inspect(a)).diagnostics
  assert.equal(d.plugin_version,pkg.version)
  assert.equal(d.session_prompt_confirmed,false)
  assert.equal(d.version_match,true)
  assert.equal(d.last_section.section_sha256,createHash('sha256').update(prompt).digest('hex'))
  a.put('AGENTS.md','RULES_VERSION=2026-12-16.1')
  assert.equal((await inspect(a)).diagnostics.version_match,false)
  assert.equal((await inspect(b)).diagnostics.last_section,null)
  assert.equal((await inspect(b)).diagnostics.disk_rules,null)
})

function queueFixture(t, options = {}) {
  const TOKEN_ENV = 'DSH_TEST_GITHUB_QUEUE'
  const originalToken = process.env[TOKEN_ENV]
  process.env[TOKEN_ENV] = 'fixture-read-write-token'
  t.after(() => {
    if (originalToken === undefined) delete process.env[TOKEN_ENV]
    else process.env[TOKEN_ENV] = originalToken
  })
  const f = fixture(options)
  f.agents.set('peer', { id: 'peer', session: { id: 'peer', cwd: '/workspace' } })
  const config = {
    repository: 'owner/workspace', tokenEnv: TOKEN_ENV, approverIds: [101],
    supervisorSession: 'source', routes: { picture: ['target', 'peer'], video: 'video' },
    autoClaimWorkers: ['target', 'peer'],
    writeBack: options.writeBack ?? true,
    agentNames: options.agentNames,
  }
  const auth = { id: 101, login: 'reviewer' }
  const service = { id: 202, login: 'queue-service' }
  const issue = { number: 51, state: 'open', title: 'Read one fixture', labels: [{ name: 'dsh:queue' }, { name: 'keep-me' }],
    body: '### 线路\n\npicture\n\n### 目标\nRead fixture.md\n### 停止条件\nAfter one read\n### 验收标准\nCite the exact line' }
  const fixtureTime = '2026-12-11T00:00:00Z'
  const comments = []
  const api = { viewer: service, offline: false, lost: '', posts: 0, labels: [] }
  function addComment(body, user = auth) {
    const id = comments.length + 1
    const comment = { id, user, body, created_at: fixtureTime, updated_at: fixtureTime,
      html_url: `https://github.com/owner/workspace/issues/51#issuecomment-${id}` }
    comments.push(comment)
    return comment
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer fixture-read-write-token')
    assert.equal(init.redirect, 'error')
    if (api.offline) throw new Error('fixture offline')
    const u = new URL(url)
    assert.equal(u.origin, 'https://api.github.com')
    const m = init.method
    if (u.pathname === '/user' && m === 'GET') return Response.json(api.viewer)
    if (api.pair && m === 'PATCH') {
      const card = u.pathname.endsWith('/issues/51') ? issue : api.second
      assert.equal(u.pathname, '/repos/owner/workspace/issues/' + card.number)
      assert.deepEqual(JSON.parse(init.body), { state: 'closed', state_reason: 'completed' })
      api.closed.push(card.number)
      if (api.failClose) throw new Error('close uncertain')
      card.state = 'closed'
      return Response.json(card)
    }
    if (api.pair && m === 'POST' && u.pathname.endsWith('/issues/53/comments')) {
      api.posts++
      const result = { id: 31 + api.posts, user: api.viewer, body: JSON.parse(init.body).body, html_url: 'https://github.com/owner/workspace/issues/53#issuecomment-31' }
      api.secondComments.push(result)
      return Response.json(result)
    }
    if (m === 'GET' && api.unapproved && /issues\/6[0-4](?:\/comments)?$/u.test(u.pathname)) {
      return Response.json(u.pathname.endsWith('/comments') ? [] : { ...issue, number: Number(u.pathname.slice(-2)) })
    }
    if (m === 'GET' && api.second && u.pathname.endsWith('/issues/53')) return Response.json(api.second)
    if (m === 'GET' && api.second && u.pathname.endsWith('/issues/53/comments')) return Response.json(api.secondComments ?? [])
    assert.match(u.pathname, /^\/repos\/owner\/workspace\/issues(?:\/51(?:\/(?:comments|labels).*)?)?$/u)
    if (u.pathname.endsWith('/comments') && m === 'GET') return Response.json(comments)
    if (u.pathname.endsWith('/comments') && m === 'POST') {
      api.posts++
      if (api.rejected) return new Response(null, { status: 403 })
      if (api.lost === 'before') throw new Error('lost before answer')
      const comment = addComment(JSON.parse(init.body).body, api.viewer)
      if (api.lost === 'after') throw new Error('lost after answer')
      return Response.json(comment)
    }
    if (u.pathname.endsWith('/labels') && m === 'POST') {
      for (const name of JSON.parse(init.body).labels) issue.labels.push({ name })
      api.labels.push('added')
      return Response.json(issue.labels)
    }
    if (m === 'DELETE') {
      const name = decodeURIComponent(u.pathname.split('/').at(-1))
      issue.labels = issue.labels.filter(label => label.name !== name)
      api.labels.push('removed')
      return new Response(null, { status: 204 })
    }
    if (u.pathname.endsWith('/issues')) {
      if (api.ordinary) {
        if (!u.searchParams.has('labels')) return Response.json([issue])
        return Response.json(api.explicit && u.searchParams.get('labels') === 'dsh:job' ? [api.second] : [])
      }
      if (api.jobs) return Response.json(u.searchParams.get('labels') === 'dsh:job' ? [issue] : [])
      assert.equal(u.searchParams.get('labels'), api.expectedLabel ?? 'dsh:queue')
      return Response.json(api.list ?? [issue, { ...issue, number: 52, pull_request: {} }])
    }
    return Response.json(issue)
  })
  apply(f.ctx, { githubQueue: config, ...(options.comfyTrialPython ? { comfyTrialPython: options.comfyTrialPython } : {}) })
  const run = (action, from = 'target', args = {}) => f.run('workspace_issue_queue', { action, issue: 51, ...args }, { from })
  async function authorize(user = auth) {
    const preview = await run('preview', 'source')
    return addComment(preview.ready_command, user)
  }
  async function prepareReview(criterion_result = 'met') {
    await authorize()
    const { task } = await run('claim')
    f.put('fixture.md', { verified: true })
    const scope = task.subject
    return f.run('workspace_task', { action: 'update', task_id: task.task_id, revision: task.revision,
      stage: 'ready_for_review', progress: 'Read fixture', next: 'Review fixture',
      checkpoint: { scope, observation: 'Fixture read', continuation: 'criterion_checked', criterion_result,
        evidence: [{ path: 'fixture.md', line: 1, excerpt: '{"verified":true}' }] },
    }, { from: 'target' })
  }
  return { ...f, config, issue, api, comments, runTool: f.run, run, addComment, authorize, prepareReview }
}

test('GitHub queue elects one claimant, persists ownership and resumes without a supervisor message', async t => {
  const q = queueFixture(t)
  assert.deepEqual((await q.run('list')).items.map(item => item.issue), [51])
  await q.authorize()
  await assert.rejects(q.run('claim', 'source'), /当前执行会话/)
  const supervisorRun = await q.pre(q.call('workspace_comfy_trial', { action: 'run' }))
  assert.equal(supervisorRun.info.code, 'SUPERVISOR_EXECUTION_DENIED')
  const claims = await Promise.allSettled([q.run('claim'), q.run('claim', 'peer')])
  const winner = claims.find(claim => claim.value?.status === 'claimed').value.task
  assert.equal(claims.filter(claim => claim.value?.status === 'claimed').length, 1)
  assert.equal([...q.files.keys()].filter(path => path.includes('/tasks/')).length, 1)
  assert.equal(q.delivered.length, 0)
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('resume', winner.assignment.owner_session)).task.task_id, winner.task_id)
  assert.equal((await q.run('claim', winner.assignment.owner_session)).status, 'already_claimed')
  assert.equal((await q.run('list', 'source')).items[0].owner_session, winner.assignment.owner_session)
})

test('claim requires a trusted immutable GitHub scope and pause prevents new managed work', async t => {
  const q = queueFixture(t, { comfyTrialPython: 'python' })
  await q.authorize({ id: 404, login: 'untrusted' })
  await assert.rejects(q.run('claim'), /未授权/)
  const approval = await q.authorize()
  approval.updated_at = '2026-12-11T00:00:01Z'
  await assert.rejects(q.run('claim'), /未授权/)
  await q.authorize()
  q.issue.body += '\nAdditional output'
  await assert.rejects(q.run('claim'), /未授权/)
  await q.authorize()
  const { task } = await q.run('claim')
  q.addComment('/dsh pause')
  assert.equal((await q.run('resume')).approval, 'paused')
  const queue = await import('./github-task-queue.mjs')
  const ingress = queue.githubTaskQueue(q.ctx, workspaceRoot, () => 'test', q.config)
  await assert.rejects(ingress.validateExecution(task, q.call('workspace_comfy_trial', {}, { from: 'target' })), /已暂停/)
  q.api.offline = true
  const resume = await q.run('resume')
  assert.equal(resume.approval, 'unavailable')
  assert.equal(resume.task.task_id, task.task_id)
})

test('an approval principal can preview with the same account and cannot claim or write back', async t => {
  const q = queueFixture(t)
  q.api.viewer = { id: 101, login: 'reviewer' }
  await q.authorize()
  const preview = await q.run('preview', 'source')
  assert.equal(preview.connection, 'same_account_preview_only')
  assert.match(preview.ready_command, /^\/dsh ready sha256:[a-f0-9]{64}$/u)
  assert.equal(preview.approval.state, 'ready')
  for (const action of ['claim', 'publish']) await assert.rejects(q.run(action), /独立账号/)
  assert.equal(q.files.size, 0)
  assert.equal(q.api.posts, 0)
})

test('acceptance is independent, rechecks evidence hashes and makes the local revision terminal', async t => {
  const q = queueFixture(t)
  const record = await q.prepareReview('not_met')
  const args = { revision: record.revision, note: 'The negative result answers this experiment.' }
  await assert.rejects(q.run('accept', 'target', args), /独立主管/)
  q.put('fixture.md', { verified: false })
  await assert.rejects(q.run('accept', 'source', args), /证据发生变化/)
  q.put('fixture.md', { verified: true })
  const accepted = await q.run('accept', 'source', args)
  assert.equal(accepted.task.stage, 'accepted')
  assert.equal(accepted.task.checkpoint.criterion_result, 'not_met')
  assert.equal((await q.run('resume')).task.github.plan_revision, record.github.plan_revision)
  await assert.rejects(q.run('return', 'source', { ...args, revision: accepted.task.revision }), /已提交验收/)
})

test('GitHub publish reconciles an ambiguous network response with one receipt and preserves unrelated labels', async t => {
  const q = queueFixture(t)
  const record = await q.prepareReview()
  q.issue.labels.push({ name: 'dsh:working' })
  const args = { revision: record.revision, note: 'Review with @reviewer.' }
  q.api.lost = 'after'
  await assert.rejects(q.run('publish', 'target', args), /lost after answer/)
  assert.equal(q.api.posts, 1)
  assert.equal((await q.run('resume')).task.github_publication.pending, true)
  q.api.lost = ''
  assert.equal((await q.run('publish', 'target', args)).status, 'published')
  assert.equal((await q.run('publish', 'target', args)).status, 'published')
  assert.equal(q.api.posts, 1)
  assert.deepEqual(q.issue.labels.map(label => label.name).sort(), ['dsh:queue', 'dsh:review', 'keep-me'])
  assert.match(q.comments.at(-1).body, /＠reviewer/)
  assert.match(q.comments.at(-1).body, /^更新者 · 会话 target$/mu)
  assert.doesNotMatch(q.comments.at(-1).body, /^写回者 · /mu)
})

test('issue receipts name the actual updater, claimant and separate publisher', async t => {
  const q = queueFixture(t, { agentNames: { target: '执行 Agent A', source: '验收 Agent' } })
  const record = await q.prepareReview()
  await q.run('publish', 'source', { revision: record.revision, note: 'Checked.\n更新者 · 随手填名' })
  const submission = q.comments.at(-1).body
  assert.match(submission, /^更新者 · 执行 Agent A$/mu)
  assert.match(submission, /^领取者 · 执行 Agent A$/mu)
  assert.match(submission, /^写回者 · 验收 Agent$/mu)
  assert.ok(submission.includes(`工单版本 · ${record.github.plan_revision}`))
  assert.match(submission, /^> 更新者 · 随手填名$/mu)
  assert.doesNotMatch(submission, /^更新者 · 随手填名$/mu)
  const { task } = await q.run('accept', 'source', { revision: record.revision, note: 'Verified.' })
  await q.run('publish', 'target', { revision: task.revision })
  assert.match(q.comments.at(-1).body, /^更新者 · 验收 Agent$/mu)
  assert.match(q.comments.at(-1).body, /^领取者 · 执行 Agent A$/mu)
  assert.match(q.comments.at(-1).body, /^写回者 · 执行 Agent A$/mu)
})

test('queue display names are distinct and only name configured sessions', t => {
  const q = queueFixture(t)
  for (const agentNames of [{ unknown: '陌生 Agent' }, { target: 'A\nB' }, { target: 'Agent', source: 'agent' }]) {
    assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, agentNames } }), /githubQueue\.agentNames/)
  }
})

test('an unobserved ambiguous publication is not retried automatically', async t => {
  const q = queueFixture(t)
  const record = await q.prepareReview()
  q.api.lost = 'before'
  await assert.rejects(q.run('publish', 'target', { revision: record.revision }), /lost before answer/)
  q.api.lost = ''
  assert.equal((await q.run('publish', 'target', { revision: record.revision })).status, 'publish_unknown')
  assert.equal(q.api.posts, 1)
})

test('write-back is opt-in and return issues a new local version to the original claimant', async t => {
  const q = queueFixture(t, { writeBack: false })
  const record = await q.prepareReview()
  await assert.rejects(q.run('publish', 'target', { revision: record.revision }), /未启用/)
  const returned = await q.run('return', 'source', { revision: record.revision, note: 'Need raw receipt.' })
  assert.equal(returned.task.revision, record.revision + 1)
  assert.equal(returned.task.assignment.owner_session, 'target')
  assert.equal(returned.task.stage, 'in_progress')
  assert.equal(returned.task.checkpoint, undefined)
  assert.equal(q.api.posts, 0)
})

async function pilotFixture(t) {
  const q = queueFixture(t, { writeBack: false })
  q.api.viewer = { id: 101, login: 'reviewer' }
  const comment = await q.authorize()
  const revision = (await q.run('preview')).revision
  q.issue.labels[0].name = q.config.issueLabel = 'dsh:queue-pilot'
  q.config.readOnlyPilot = { issue: 51, route: 'picture', account: 101, revision,
    comment: comment.id, expiresAt: new Date(Date.now() + 3600_000).toISOString().split('.')[0] + 'Z' }
  apply(q.ctx, { githubQueue: q.config })
  return q
}

test('pinned worker polls elect one winner and survive plugin reload without another dispatch', async t => {
  const q = await pilotFixture(t)
  q.agents.set('video', { id: 'video', session: { id: 'video', cwd: '/workspace' } })
  assert.equal((await q.run('preview')).connection, 'same_account_read_only_pilot')
  await assert.rejects(q.run('poll', 'source'), /执行者/)
  assert.equal((await q.run('poll', 'video')).reason, 'dispatch_only')
  const both = await Promise.allSettled([q.run('poll'), q.run('poll', 'peer')])
  const winners = both.filter(item => item.value?.status === 'claimed')
  assert.equal(winners.length, 1)
  const first = winners[0].value.task
  const owner = first.assignment.owner_session
  const peer = owner === 'peer' ? 'target' : 'peer'
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll', peer)).reason, 'owned_by_peer')
  assert.deepEqual(await q.run('poll', owner), { status: 'resume', task: first })
  assert.equal([...q.files.keys()].filter(path => path.includes('/tasks/')).length, 1)
  assert.equal(q.delivered.length + q.api.posts, 0)
  for (const name of ['shell', 'session_send', 'workspace_comfy_trial', 'workspace_image_permit', 'schedule_create']) {
    const exec = q.call(name, {}, { from: owner })
    assert.equal(q.guard(exec).info.code, 'PILOT_READ_ONLY')
    assert.equal((await q.pre(exec)).kind, 'deny')
    assert.equal((await q.dispatch(exec)).isError, true)
  }
  assert.equal(q.guard(q.call('read', {}, { from: owner })), undefined)
  await assert.rejects(q.run('claim', owner, { issue: 52 }), /范围/)
  await assert.rejects(q.run('publish', owner, { revision: 1 }), /未启用/)
})

test('pin requires current approval and open unmodified issue even for subsequent updates', async t => {
  const q = await pilotFixture(t)
  const { task } = await q.run('poll')
  q.issue.state = 'closed'
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).reason, 'closed')
  q.issue.state = 'open'
  q.issue.title += ' changed'
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).reason, 'changed')
  q.issue.title = 'Read one fixture'
  q.addComment('/dsh pause')
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).reason, 'paused')
  await assert.rejects(q.run('claim'), /暂停/)
  const tool = fixture({ files: q.files })
  apply(tool.ctx, { githubQueue: q.config })
  await assert.rejects(tool.run('workspace_task', { action: 'update', task_id: task.task_id, revision: 1,
    progress: 'test', next: 'test' }, { from: 'target' }), /暂停/)
  await q.authorize()
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).reason, 'pilot_mismatch_or_expired')
})

test('expired, wrong account and write-enabled pilots cannot claim', async t => {
  const q = await pilotFixture(t)
  assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, writeBack: true } }), /试点/)
  q.api.viewer.id = 202
  assert.equal((await q.run('poll')).status, 'idle')
  q.api.viewer.id = 101
  q.config.readOnlyPilot.expiresAt = '2000-01-01T00:00:00Z'
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).status, 'idle')
  await assert.rejects(q.run('claim'), /未授权/)
  assert.equal(q.files.size, 0)
})

test('read-only pilot can finish local independent review without reopening or publishing', async t => {
  const q = await pilotFixture(t)
  const { task } = await q.run('poll')
  q.put('fixture.md', { verified: true })
  const f = fixture({ files: q.files })
  apply(f.ctx, { githubQueue: q.config })
  const checkpoint = { scope: task.subject, observation: 'Read', continuation: 'criterion_checked',
    criterion_result: 'met', evidence: [{ path: 'fixture.md', line: 1, excerpt: '{"verified":true}' }] }
  const receipt = await f.run('workspace_task', { action: 'update', task_id: task.task_id, revision: 1,
    progress: 'Done', next: 'Review', stage: 'ready_for_review', checkpoint }, { from: 'target' })
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).reason, 'ready_for_review')
  await q.run('accept', 'source', { revision: receipt.revision, note: 'Checked' })
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('poll')).reason, 'accepted')
  assert.equal(q.api.posts, 0)
})

async function secondCard(q) {
  q.api.second = { ...q.issue, number: 53 }
  const preview = await q.run('preview', 'peer', { issue: 53 })
  q.api.secondComments = [{ ...q.comments[0], id: 30, body: preview.ready_command }]
}

test('routes alone grant no autonomous claims, including explicit claim and direct poll', async t => {
  const q = await pilotFixture(t)
  delete q.config.autoClaimWorkers
  apply(q.ctx, { githubQueue: q.config })
  q.api.offline = true
  for (const action of ['poll', 'claim']) assert.equal((await q.run(action)).reason, 'dispatch_only')
  assert.equal(q.files.size, 0)
  q.api.offline = false
  q.config.autoClaimWorkers = ['target']
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('claim', 'peer')).reason, 'dispatch_only')
  assert.equal((await q.run('poll')).status, 'claimed')
  q.api.offline = true
  assert.equal((await q.run('poll')).reason, 'poll_throttled')
  for (const invalid of [['source'], ['unknown'], ['target', 'target'], 'target']) {
    assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, autoClaimWorkers: invalid } }), /autoClaimWorkers/)
  }
})

test('simultaneous claims of different cards share one persistent slot', async t => {
  const q = queueFixture(t)
  await q.authorize()
  await secondCard(q)
  const claims = await Promise.all([q.run('claim'), q.run('claim', 'peer', { issue: 53 })])
  assert.equal(claims.filter(x => x.status === 'claimed').length, 1)
  const other = claims.findIndex(x => x.status === 'idle')
  assert.ok(other >= 0)
  apply(q.ctx, { githubQueue: q.config })
  const again = await q.run('claim', other ? 'peer' : 'target', { issue: other ? 53 : 51 })
  assert.equal(again.reason, 'workspace_busy')
  assert.equal(q.files.size, 2)
})

test('review occupies the slot and acceptance starts a 30 minute cooldown across reloads', async t => {
  const q = queueFixture(t)
  const receipt = await q.prepareReview()
  await secondCard(q)
  const next = () => q.run('claim', 'peer', { issue: 53 })
  assert.equal((await next()).reason, 'workspace_busy')
  await q.run('accept', 'source', { revision: receipt.revision, note: 'Reviewed' })
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await next()).reason, 'cooldown')
  const later = Date.now() + 31 * 60_000
  t.mock.method(Date, 'now', () => later)
  assert.equal((await next()).status, 'claimed')
})

test('a crash after reserving cannot silently free capacity for another Issue', async t => {
  const q = queueFixture(t)
  await q.authorize()
  await secondCard(q)
  const original = q.ctx.fs.writeText
  q.ctx.fs.writeText = async (...args) => {
    if (args[0].includes('/tasks/')) throw new Error('interrupted')
    return original(...args)
  }
  await assert.rejects(q.run('claim'), /interrupted/)
  q.ctx.fs.writeText = original
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('claim', 'peer', { issue: 53 })).reason, 'workspace_busy')
  assert.equal((await q.run('claim')).status, 'claimed')
})

function livePolicy(q) {
  q.config.policyFile = join(workspaceRoot + '-policy-' + Math.random() + '.json')
  const save = overrides => writeFileSync(q.config.policyFile, JSON.stringify({
    workers: ['target', 'peer'], maxActive: 1, cooldownMinutes: 30, pollMinutes: 5, ...overrides,
  }))
  save({})
  apply(q.ctx, { githubQueue: q.config })
  return save
}

test('operator changes worker eligibility and poll interval without reloading the instance', async t => {
  const q = await pilotFixture(t)
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  save({ workers: ['peer'] })
  assert.equal((await q.run('claim')).reason, 'dispatch_only')
  save({ maxActive: 0 })
  assert.equal((await q.run('poll')).reason, 'paused')
  save({ workers: ['target'] })
  assert.equal((await q.run('poll')).status, 'claimed')
  const later = Date.now() + 120_000
  t.mock.method(Date, 'now', () => later)
  assert.equal((await q.run('poll')).reason, 'poll_throttled')
  save({ pollMinutes: 1 })
  assert.equal((await q.run('poll')).status, 'resume')
  assert.equal((await q.run('policy')).pollMinutes, 1)
})

test('raising and lowering capacity preserves both tasks and migrates a legacy slot', async t => {
  const q = queueFixture(t)
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  await q.authorize()
  await secondCard(q)
  const first = await q.run('claim')
  assert.equal((await q.run('claim', 'peer', { issue: 53 })).reason, 'workspace_busy')
  save({ maxActive: 2 })
  const second = await q.run('claim', 'peer', { issue: 53 })
  assert.equal(second.status, 'claimed')
  save({ maxActive: 0 })
  assert.equal((await q.run('resume')).task.task_id, first.task.task_id)
  assert.equal((await q.run('resume', 'peer', { issue: 53 })).task.task_id, second.task.task_id)
  assert.equal(JSON.parse(q.files.get('/workspace/runtime/dsh-governance/issue-slot.json').body).tasks.length, 2)
})

test('live cooldown changes apply to the last accepted receipt', async t => {
  const q = queueFixture(t)
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  const receipt = await q.prepareReview()
  await q.run('accept', 'source', { revision: receipt.revision, note: 'Reviewed' })
  await secondCard(q)
  assert.equal((await q.run('claim', 'peer', { issue: 53 })).reason, 'cooldown')
  save({ cooldownMinutes: 0 })
  assert.equal((await q.run('claim', 'peer', { issue: 53 })).status, 'claimed')
})

test('broken policy blocks intake but allows recovery and independent acceptance', async t => {
  const q = queueFixture(t)
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  const receipt = await q.prepareReview()
  for (const invalid of [{ workers: ['video'] }, { cooldownMinutes: -1 }, { maxActive: 17 },
    { pollMinutes: 0 }, { pollMinutes: 1.5 }, { unrecognized: true }]) {
    save(invalid)
    await assert.rejects(q.run('claim'), /policyFile/)
  }
  writeFileSync(q.config.policyFile, '{')
  await assert.rejects(q.run('claim'), /policyFile/)
  rmSync(q.config.policyFile)
  await assert.rejects(q.run('claim'), /policyFile/)
  assert.equal((await q.run('resume')).task.revision, receipt.revision)
  assert.equal((await q.run('accept', 'source', { revision: receipt.revision, note: 'Reviewed' })).task.stage, 'accepted')
})

test('session identity resolves QA and lists ambiguous routes without choosing the first', async () => {
  for (const routes of [{picture:'target',qa:'other'}, {qa:'other',checks:'other',picture:'target'}]) {
    const f=fixture()
    apply(f.ctx,{crossSessionApproval:true,taskRouting:{supervisorSession:'source',routes},imagePermitRoute:'picture'})
    const inspect=from=>f.run('workspace_session_identity',{details:true},{from})
    const qa=await inspect('other')
    assert.equal(qa.role,routes.checks ? null : 'qa')
    assert.deepEqual(qa.diagnostics.matched_routes,routes.checks ? ['qa','checks'] : ['qa'])
    assert.equal(qa.workspace,false)
    assert.deepEqual((await inspect('source')).diagnostics.matched_routes,[])
    assert.equal((await inspect('target')).role,'picture')
  }
})

function enableQueue(q) {
  q.agents.set('qa', { id: 'qa', session: { id: 'qa', cwd: '/workspace' } })
  Object.assign(q.config, { reviewerSession: 'qa', autoScan: !q.config.readOnlyPilot })
  apply(q.ctx, { githubQueue: q.config })
}

test('formal scan skips foreign, paused, invalid and PR cards, then resumes without the supervisor', async t => {
  const q = queueFixture(t)
  await assert.rejects(q.run('poll'), /扫描/)
  await q.authorize()
  await secondCard(q)
  q.addComment('/dsh pause')
  q.api.list = [{ ...q.issue, number: 1, body: '' }, { ...q.issue, number: 2, pull_request: {} },
    { ...q.issue, number: 3, body: q.issue.body.replace('picture', 'video') }, q.issue, q.api.second]
  enableQueue(q)
  q.agents.delete('source')
  const first = await q.run('poll')
  assert.equal(first.task.github.issue_number, 53)
  assert.equal((await q.run('poll')).reason, 'poll_throttled')
  q.api.list = []
  enableQueue(q)
  assert.equal((await q.run('poll')).status, 'resume')
  q.api.second.state = 'closed'
  enableQueue(q)
  await assert.rejects(q.run('poll'), /未授权/)
  assert.equal(q.api.posts, 0)
})

test('formal scanning cannot elevate a shared approver credential or bypass the one-worker limit', async t => {
  const q = queueFixture(t)
  await q.authorize()
  await secondCard(q)
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  save({ maxActive: 2 })
  enableQueue(q)
  q.api.viewer.id = 101
  await assert.rejects(q.run('poll'), /独立账号/)
  q.api.viewer.id = 202
  enableQueue(q)
  assert.equal((await q.run('poll')).status, 'claimed')
  assert.equal((await q.run('claim', 'target', { issue: 53 })).reason, 'workspace_busy')
  assert.equal((await q.run('claim', 'peer', { issue: 53 })).status, 'claimed')
})

test('designated QA checks exact evidence without supervisor and cannot take a worker role', async t => {
  const q = queueFixture(t)
  assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, reviewerSession: 'peer' } }), /reviewerSession/)
  enableQueue(q)
  const receipt = await q.prepareReview()
  const args = { revision: receipt.revision, note: 'Checked original line' }
  await assert.rejects(q.run('accept', 'source', args), /指定验收/)
  await assert.rejects(q.run('review_next'), /指定验收/)
  q.agents.delete('source')
  assert.equal((await q.run('poll')).reason, 'ready_for_review')
  assert.equal((await q.run('claim', 'qa')).reason, 'dispatch_only')
  assert.equal((await q.run('review_next', 'qa')).task.revision, receipt.revision)
  q.put('fixture.md', { verified: false })
  await assert.rejects(q.run('accept', 'qa', args), /证据/)
  q.put('fixture.md', { verified: true })
  assert.equal((await q.run('accept', 'qa', args)).task.github_review.by, 'qa')
  assert.equal((await q.run('review_next', 'qa')).reason, 'no_review')
  assert.equal(q.api.posts, 0)
})

test('independent return survives reload and sends work back to the original owner only', async t => {
  const q = queueFixture(t)
  const receipt = await q.prepareReview()
  enableQueue(q)
  q.agents.delete('source')
  await q.run('return', 'qa', { revision: receipt.revision, note: 'Recheck line' })
  enableQueue(q)
  assert.equal((await q.run('poll', 'peer')).reason, 'workspace_busy')
  assert.equal((await q.run('poll')).task.next, 'Recheck line')
  assert.equal((await q.run('review_next', 'qa')).status, 'idle')
})

test('pilot plans are bounded, never install a timer and do not grant scheduling or scan privileges', async t => {
  const q = await pilotFixture(t)
  enableQueue(q)
  assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, autoScan: true } }), /autoScan/)
  for (const from of ['qa', 'target']) {
    const plan = await q.run('schedule_plan', from)
    assert.equal(plan.status, 'plan_only')
    assert.equal(plan.args.target, 'this_session')
    assert.match(plan.args.rrule, /^DTSTART:\d{8}T\d{6}Z\nRRULE:FREQ=MINUTELY;INTERVAL=5;COUNT=3$/)
    assert.ok(plan.args.prompt.includes(from === 'qa' ? 'review_next' : 'poll'))
    assert.equal(q.guard(q.call('schedule_create', plan.args, { from })).info.code, 'PILOT_READ_ONLY')
  }
  await assert.rejects(q.run('schedule_plan', 'source'), /未启用/)
  assert.equal(q.files.size, 0)
})

test('profile probe detects a stale junction, verifies actual files and never asserts runtime activation', async t => {
  const { checkInstall } = await import('./check-install.mjs')
  const profile = mkdtempSync(join(tmpdir(), 'queue-profile-'))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  mkdirSync(join(profile, 'node_modules'))
  const name = 'comfy-workspace-governance'
  const path = join(profile, 'node_modules', name)
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: 'link:fixture' } }))
  assert.throws(() => checkInstall(profile), /ENOENT/)
  symlinkSync(process.cwd(), path, 'junction')
  const result = checkInstall(profile)
  assert.equal(result.status, 'files_match')
  assert.equal(result.runtime_verified, false)
  assert.match(result.sha256, /^[0-9a-f]{64}$/)
})

test('five pending approvals cannot starve the next authorized card', async t => {
  const q = queueFixture(t)
  await q.authorize()
  enableQueue(q)
  q.api.unapproved = true
  q.api.list = [...Array.from({ length: 5 }, (_, i) => ({ ...q.issue, number: 60 + i })), q.issue]
  assert.deepEqual(await q.run('poll'), { status: 'idle', reason: 'no_ready_card', checked: 5 })
  const later = Date.now() + 310000
  t.mock.method(Date, 'now', () => later)
  assert.equal((await q.run('poll')).task.github.issue_number, 51)
})

test('QA skips a revoked label and does not silently accept or lose the original record', async t => {
  const q = queueFixture(t)
  enableQueue(q)
  const receipt = await q.prepareReview()
  q.issue.labels = []
  assert.equal((await q.run('review_next', 'qa')).skipped, 1)
  assert.equal((await q.run('resume')).task.revision, receipt.revision)
  q.api.offline = true
  await assert.rejects(q.run('review_next', 'qa'), /offline/)
})

test('queue list is lossless JSON before claim, before publication and after publication', async t => {
  const q = queueFixture(t)
  async function item() {
    const value = await q.run('list', 'source')
    assert.deepEqual(value, JSON.parse(JSON.stringify(value)))
    return value.items[0]
  }
  assert.equal((await item()).stage, 'candidate')
  await q.authorize()
  const { task } = await q.run('claim')
  assert.equal((await item()).task_id, task.task_id)
  await q.run('publish', 'target', { revision: task.revision })
  assert.equal((await item()).published_revision, task.revision)
})

test('GitHub task update returns lossless JSON before first review and publication', async t => {
  const q = queueFixture(t)
  const receipt = await q.prepareReview()
  assert.deepEqual(receipt, JSON.parse(JSON.stringify(receipt)))
})

function drillFixture(t, drillSchedule = false) {
  const f = fixture()
  f.agents.set('qa', { id: 'qa', session: { id: 'qa', cwd: '/workspace' } })
  f.config = { repository: 'local/queue-drill', localDrill: true, drillSchedule, issueLabel: 'dsh:drill',
    approverIds: [1], autoScan: true, autoClaimWorkers: ['target'], supervisorSession: 'source',
    reviewerSession: 'qa', routes: { picture: ['target'] } }
  const save = livePolicy(f)
  t.after(() => rmSync(f.config.policyFile, { force: true }))
  f.save = patch => save({ workers: ['target'], cooldownMinutes: 0, ...patch })
  f.save({})
  f.queue = (action, from = 'target', args = {}) => f.run('workspace_issue_queue', { action, ...args }, { from })
  return f
}

test('offline drill scans, returns, resubmits, accepts, publishes once and advances without any HTTP', async t => {
  const f = drillFixture(t)
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('network forbidden') })
  f.agents.delete('source')
  const { task } = await f.queue('poll')
  assert.equal(task.github.issue_number, 2)
  assert.match(task.github.url, /^local:/)
  f.put('AGENTS.md', { line: 1 })
  const submit = revision => f.run('workspace_task', { action: 'update', task_id: task.task_id, revision,
    stage: 'ready_for_review', progress: 'read', next: 'review', checkpoint: { scope: task.subject,
      observation: 'first line', continuation: 'criterion_checked', criterion_result: 'met',
      evidence: [{ path: 'AGENTS.md', line: 1, excerpt: '{"line":1}' }] } }, { from: 'target' })
  const review = (action, revision) => f.queue(action, 'qa', { issue: 2, revision, note: 'line check' })
  await submit(1)
  assert.equal((await f.queue('review_next', 'qa')).task.revision, 2)
  await review('return', 2)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 310000)
  assert.equal((await f.queue('poll')).task.revision, 3)
  await submit(3)
  await review('accept', 4)
  for (let n = 0; n < 2; n++) assert.equal((await review('publish', 5)).status, 'simulated')
  const result = await f.queue('drill_status')
  assert.equal(result.cards[1].publications.length, 1)
  assert.deepEqual(result.cards[1].labels, ['dsh:drill', 'dsh:done'])
  t.mock.method(Date, 'now', () => now + 620000)
  assert.equal((await f.queue('poll')).task.github.issue_number, 3)
  assert.equal(network.mock.callCount(), 0)
})

test('drill excludes real credentials and all other tool effects', async t => {
  const f = drillFixture(t)
  for (const patch of [{ writeBack: true }, { tokenEnv: 'DSH_REAL' }, { repository: 'real/project' },
    { localDrill: false }, { issueLabel: 'dsh:queue' }, { autoScan: false }]) {
    assert.throws(() => apply(f.ctx, { githubQueue: { ...f.config, ...patch } }), /localDrill/)
  }
  for (const name of ['schedule_create', 'session_send_message', 'bash', 'workspace_comfy_trial']) {
    assert.equal(f.guard(f.call(name, {}, { from: 'target' })).info.code, 'DRILL_ONLY')
  }
})

test('opt-in drill scheduling permits only exact approved args once, never a different target or session', async t => {
  const f = drillFixture(t, true)
  const { args } = await f.queue('schedule_plan')
  const timer = (patch = {}, from = 'target') => f.call('schedule_create', { ...args, ...patch }, { from })
  for (const call of [timer({ target: 'new' }), timer({ prompt: 'work' }), timer({}, 'qa'), timer({ rrule: '' })]) {
    assert.equal((await f.pre(call)).kind, 'deny')
  }
  const first = timer()
  assert.equal((await f.pre(first)).kind, 'allow')
  assert.equal(f.approvalCalls.length, 1)
  assert.equal(f.guard(first), undefined)
  assert.equal((await f.dispatch(first)).isError, false)
  assert.equal((await f.pre(timer())).kind, 'deny')
  await assert.rejects(f.queue('schedule_plan'), /登记/)
})

test('operator pause during scheduling revokes the plan at execution', async t => {
  const f = drillFixture(t, true)
  const { args } = await f.queue('schedule_plan')
  const exec = f.call('schedule_create', args, { from: 'target' })
  assert.equal((await f.pre(exec)).kind, 'allow')
  f.save({ maxActive: 0 })
  assert.equal((await f.dispatch(exec)).isError, true)
  assert.equal(f.delivered.length, 0)
})

test('an explicit GitHub rejection is never listed as a published revision', async t => {
  const q = queueFixture(t)
  await q.authorize()
  await q.run('claim')
  q.api.rejected = true
  await assert.rejects(q.run('publish', 'target', { revision: 1 }), /403/)
  assert.equal((await q.run('list')).items[0].published_revision, undefined)
  q.api.rejected = false
  await q.run('publish', 'target', { revision: 1 })
  assert.equal((await q.run('list')).items[0].published_revision, 1)
})

test('drill timer approval denial and expired plan never reach dispatch', async t => {
  const f = drillFixture(t, true)
  f.services.approval.request = async () => 'denied'
  const { args } = await f.queue('schedule_plan', 'qa')
  const exec = f.call('schedule_create', args, { from: 'qa' })
  assert.equal((await f.pre(exec)).kind, 'deny')
  assert.equal((await f.dispatch(exec)).isError, true)
  const later = Date.now() + 120000
  t.mock.method(Date, 'now', () => later)
  assert.equal(f.guard(exec).info.code, 'DRILL_ONLY')
  assert.equal(f.delivered.length, 0)
})

function coldRecipient(f, id, options = {}) {
  const agent = f.agents.get(id)
  f.agents.delete(id)
  const calls = []
  f.services.sessionController = { async resolveAgent(requested) {
    calls.push(requested)
    if (options.fail) return { error: { code: 'session/agent-busy' } }
    f.agents.set(id, agent)
    return { agent }
  } }
  return { calls, agent }
}

test('cold dispatch restores only the assigned ID after checking the original task', async () => {
  const f = fixture()
  apply(f.ctx, pictureRouting)
  const task = await assignedPicture(f)
  const { calls } = coldRecipient(f, 'target')
  const wrong = { ...task.dispatch, session: 'unknown' }
  assert.equal((await f.pre(f.call('session_send', wrong))).kind, 'deny')
  assert.deepEqual(calls, [])
  const send = f.call('session_send', task.dispatch)
  assert.equal((await f.pre(send)).kind, 'allow')
  assert.deepEqual(calls, ['target'])
  assert.equal(f.approvalCalls.length, 0)
  assert.equal((await f.dispatch(send)).isError, false)
  assert.equal((await f.dispatch(send)).isError, true)
})

test('failed, archived or moved cold targets leave dispatch retryable', async () => {
  for (const kind of ['busy','archive','moved']) {
    const f = fixture()
    apply(f.ctx, pictureRouting)
    const task = await assignedPicture(f)
    const { calls, agent } = coldRecipient(f, 'target', { fail: kind === 'busy' })
    if (kind === 'archive') f.services.workspaceRegistry = { archivedSessionIds: ['target'] }
    if (kind === 'moved') agent.session.cwd = '/different'
    assert.equal((await f.pre(f.call('session_send', task.dispatch))).kind, 'deny')
    assert.equal(calls.length, kind === 'archive' ? 0 : 1)
    const result = await f.run('workspace_task', {action:'read', task_id:task.task_id})
    assert.equal(result.assignment.dispatch_call_id, undefined)
  }
})

test('ordinary cold sends wait for approval and reject post-approval archival', async () => {
  for (const decision of ['denied','allowed-once']) {
    const f = fixture({ decision })
    apply(f.ctx, {crossSessionApproval:true})
    const { calls } = coldRecipient(f, 'target')
    const send = f.call('session_send', {session:'target',message:'Hello'})
    assert.equal((await f.pre(send)).kind, decision === 'denied' ? 'deny' : 'allow')
    assert.equal(f.approvalCalls.length, 1)
    assert.equal(calls.length, decision === 'denied' ? 0 : 1)
    f.services.workspaceRegistry = {archivedSessionIds:['target']}
    assert.equal((await f.dispatch(send)).isError, true)
  }
})

test('worker receipt restores the original supervisor without a UI window', async () => {
  const f = await notificationFixture()
  const { calls } = coldRecipient(f, 'source')
  assert.equal((await f.update('waiting')).notification.status, 'queued')
  assert.deepEqual(calls, ['source'])
  assert.equal(f.inbox.length, 1)
})

function enableReceipt(q) {
  q.agents.set('qa', { id: 'qa', session: { id: 'qa', cwd: '/workspace' } })
  const { readOnlyPilot, ...base } = q.config
  return { ...base, acceptedReceiptPilot: readOnlyPilot, reviewerSession: 'qa',
    routes: { picture: ['target'] }, autoClaimWorkers: ['target'], writeBack: true,
    agentNames: { target: 'Worker A', qa: 'QA B' } }
}

async function receiptFixture(t, result = 'met') {
  const q = await pilotFixture(t)
  const config = enableReceipt(q)
  apply(q.ctx, { githubQueue: config })
  assert.equal((await q.run('preview')).connection, 'same_account_accepted_receipt')
  assert.equal((await q.run('policy')).write_back, 'accepted_receipt_only')
  await assert.rejects(q.run('schedule_plan'), /不生成定时/)
  const { task } = await q.run('poll')
  assert.equal(task.github.accepted_receipt_only, true)
  q.put('private.txt', { evidence: 'private text' })
  await assert.rejects(q.run('publish', 'qa', { revision: 1 }), /仅独立验收/)
  const record = await q.run('resume')
  assert.equal(record.task.revision, 1)
  await q.runTool('workspace_task', { action: 'update', task_id: task.task_id, revision: 1,
    stage: 'ready_for_review', progress: 'private progress', next: 'check', checkpoint: { scope: task.subject,
      observation: 'private text', continuation: 'criterion_checked', criterion_result: result,
      evidence: [{ path: 'private.txt', line: 1, excerpt: '{"evidence":"private text"}' }] } }, { from: 'target' })
  const ready = await q.run('review_next', 'qa')
  assert.equal(ready.task.revision, 2)
  await q.run('accept', 'qa', { revision: 2, note: 'private note' })
  return { ...q, config }
}

test('a single pinned receipt is posted once, without labels, arbitrary text or file paths', async t => {
  const q = await receiptFixture(t)
  const args = { revision: 3 }
  for (const id of ['source', 'target']) await assert.rejects(q.run('publish', id, args), /仅独立验收/)
  await assert.rejects(q.run('publish', 'qa', { ...args, note: 'not allowed' }), /不附备注/)
  await assert.rejects(q.run('publish', 'qa', { ...args, issue: 52 }), /范围/)
  assert.equal(q.api.posts, 0)
  const first = await q.run('publish', 'qa', args)
  assert.equal(first.status, 'published')
  assert.match(q.comments.at(-1).body, /Worker A.*QA B.*SHA256 · [a-f0-9]{64}/su)
  assert.doesNotMatch(q.comments.at(-1).body, /private|target|reviewer/u)
  apply(q.ctx, { githubQueue: q.config })
  assert.deepEqual(await q.run('publish', 'qa', args), first)
  assert.deepEqual(q.api.labels, [])
  q.comments.at(-1).body += ' edited'
  await assert.rejects(q.run('publish', 'qa', args), /不一致/)
  q.comments.pop()
  await assert.rejects(q.run('publish', 'qa', args), /缺失/)
  assert.equal(q.api.posts, 1)
})

test('receipt scope cannot elevate existing read-only tasks or use broad pilot options', async t => {
  const q = await pilotFixture(t)
  await q.run('poll')
  const config = enableReceipt(q)
  for (const extra of [{ writeBack: false }, { readOnlyPilot: q.config.readOnlyPilot }, { reviewerSession: 'source' },
    { routes: { picture: ['target', 'peer'] } }, { autoScan: true }, { acceptedReceiptPilot: null }]) {
    assert.throws(() => apply(q.ctx, { githubQueue: { ...config, ...extra } }), /试点|autoScan/)
  }
  apply(q.ctx, { githubQueue: config })
  await assert.rejects(q.run('poll'), /范围已变/)
  assert.equal(q.api.posts, 0)
})

test('pinned receipt rechecks the evidence and latest authorization at publication', async t => {
  const q = await receiptFixture(t)
  q.put('private.txt', 'tampered')
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /证据/)
  q.addComment('/dsh pause')
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /已暂停/)
  assert.equal(q.api.posts, 0)
})

test('a failed criterion never becomes a positive single-card receipt', async t => {
  const q = await receiptFixture(t, 'not_met')
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /验收通过/)
  assert.equal(q.api.posts, 0)
})

test('pinned single receipt reconciles a lost response after reload without a second POST', async t => {
  const q = await receiptFixture(t)
  q.api.lost = 'after'
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /lost/)
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.run('publish', 'qa', { revision: 3 })).comment, q.comments.at(-1).html_url)
  assert.equal(q.api.posts, 1)
  assert.deepEqual(q.api.labels, [])
})

function pooled(files, overrides = {}) {
  const f = fixture({ files })
  const dir = '/workspace/runtime/dsh-governance/tasks'
  const stat = f.ctx.fs.stat
  f.ctx.fs.stat = async path => path === dir ? { type: 'directory' } : stat(path)
  f.ctx.fs.listDir = async path => {
    assert.equal(path, dir)
    return [...f.files.keys()].filter(key => key.startsWith(dir + '/'))
      .map(key => ({ name: key.slice(dir.length + 1), type: 'file', version: f.files.get(key).version }))
  }
  f.agents.get('target').status = 'idle'
  f.agents.set('peer', { id: 'peer', session: { id: 'peer', cwd: '/workspace' }, status: 'idle' })
  const config = { supervisorSession: 'source', routes: { first: 'target', alias: 'target', second: 'peer' },
    pools: { offline: ['first', 'second'] }, ...overrides }
  apply(f.ctx, { crossSessionApproval: true, taskRouting: config })
  f.start = (route = 'offline') => f.run('workspace_task', { action: 'start', route,
    subject: 'Read a report', goal: 'Compare totals', stop: 'Read only', progress: 'Approved', next: 'Read' })
  f.place = task => f.run('workspace_task', { action: 'assign', route: 'offline', task_id: task.task_id, revision: task.revision })
  f.capacity = () => f.run('workspace_task', { action: 'capacity' })
  return f
}

async function deliverAndClaim(f, t) {
  const attempt = f.call('session_send', t.dispatch, { id: t.task_id })
  assert.equal((await f.pre(attempt)).kind, 'allow')
  assert.equal((await f.dispatch(attempt)).isError, false)
  const { task_id } = t
  const { revision } = await f.run('workspace_task', { action: 'read', task_id })
  return f.run('workspace_task', { action: 'claim', task_id, revision }, { from: t.assignment.owner_session })
}

test('pool reserves concurrent assignments, survives reload, refills by the same task id', async () => {
  const f = pooled()
  const [a, b, c] = await Promise.all([f.start(), f.start(), f.start()])
  assert.deepEqual([a.dispatch.session, b.dispatch.session], ['target', 'peer'])
  assert.equal(a.assignment.requested_route, 'offline')
  assert.equal(b.assignment.route, 'second')
  assert.equal(c.dispatch_status, 'deferred')
  assert.equal(c.assignment, undefined)
  assert.equal(c.dispatch, undefined)
  assert.equal((await f.place(c)).revision, c.revision)
  assert.equal((await f.start('alias')).dispatch_status, 'deferred')
  const first = await deliverAndClaim(f, a)
  const second = await deliverAndClaim(f, b)
  assert.ok(first.assignment.claimed_at && second.assignment.claimed_at)
  const reloaded = pooled(f.files)
  const state = await reloaded.capacity()
  assert.equal(state.workers.length, 2)
  assert.deepEqual(state.workers.map(w => w.state), ['occupied', 'occupied'])
  assert.ok(state.pending.some(p => p.task_id === c.task_id))
  assert.equal((await reloaded.place(c)).dispatch, undefined)
  await reloaded.run('workspace_task', { action: 'update', stage: 'ready_for_review',
    task_id: second.task_id, revision: second.revision, progress: 'Done', next: 'Review' }, { from: 'peer' })
  const resumed = await reloaded.place(c)
  assert.equal(resumed.dispatch.session, 'peer')
  assert.equal(resumed.task_id, c.task_id)
  assert.equal(resumed.pending_route, undefined)
  assert.deepEqual((await reloaded.place(resumed)).dispatch, resumed.dispatch)
  await deliverAndClaim(reloaded, resumed)
  assert.equal(reloaded.delivered.length, 1)
})

test('pool respects unclaimed work, live activity, queued turns, archives and workspace', async () => {
  const f = pooled()
  const a = await f.start('first')
  const attempt = f.call('session_send', a.dispatch)
  assert.equal((await f.pre(attempt)).kind, 'allow')
  await f.dispatch(attempt)
  assert.equal((await f.capacity()).workers[0].active[0].state, 'sent_or_attempted')
  const peer = f.agents.get('peer')
  peer.status = 'running'
  const b = await f.start()
  assert.equal(b.dispatch_status, 'deferred')
  peer.status = 'idle'
  peer.inbox = { nextTurn: [{}] }
  assert.equal((await f.place(b)).dispatch, undefined)
  peer.inbox = {}
  f.services.workspaceRegistry = { archivedSessionIds: ['peer'] }
  assert.equal((await f.place(b)).dispatch, undefined)
  f.services.workspaceRegistry.archivedSessionIds = []
  peer.session.cwd = '/different'
  assert.equal((await f.place(b)).dispatch, undefined)
  peer.session.cwd = '/workspace'
  f.agents.delete('peer')
  assert.equal((await f.place(b)).dispatch, undefined)
  f.agents.set('peer', peer)
  assert.equal((await f.place(b)).dispatch.session, 'peer')
  assert.equal((await f.start('alias')).dispatch, undefined)
})

test('only the supervisor sees capacity and only the selected owner can claim or notify', async () => {
  const f = pooled(undefined, { notifySupervisor: true, sendAdapter: 'lzlrt' })
  f.agents.get('target').status = 'running'
  const notices = []
  f.agents.get('source').followup = async m => notices.push(m)
  await assert.rejects(f.run('workspace_task', { action: 'capacity' }, { from: 'target' }), /Supervisor/)
  const task = await f.start()
  assert.equal(task.dispatch.session_id, 'peer')
  const a = await deliverAndClaim(f, task)
  const args = { task_id: a.task_id, revision: a.revision }
  await assert.rejects(f.run('workspace_task', { action: 'claim', ...args }, { from: 'target' }), /指定执行/)
  await assert.rejects(f.run('workspace_task', { action: 'assign', route: 'first', ...args }), /改派/)
  await f.run('workspace_task', { action: 'update', ...args, stage: 'waiting', progress: 'Pending', next: 'Wait' }, { from: 'peer' })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].source.senderSessionId, 'peer')
})

test('invalid pools, alternate routes on deferred work and broken task files cannot bypass placement', async () => {
  for (const pools of [{}, { first: ['second'] }, { team: ['other'] }, { team: ['alias', 'first'] }, { team: [] }]) {
    assert.throws(() => pooled(undefined, { pools }), /池|pools/)
  }
  const f = pooled()
  f.agents.get('target').status = 'running'
  const pending = await f.start('first')
  assert.equal(pending.dispatch_status, 'deferred')
  await assert.rejects(f.place(pending), /原路线/)
  const assigned = await f.start()
  assert.equal(assigned.dispatch.session, 'peer')
  f.put('runtime/dsh-governance/tasks/' + assigned.task_id + '.json', { revision: 0 })
  await assert.rejects(f.start(), /版本无效/)
})

test('an old task cannot resume onto a newly occupied worker, including after an inactive cache hit', async () => {
  const f = pooled()
  const old = await deliverAndClaim(f, await f.start('first'))
  const update = (t, stage) => f.run('workspace_task', { action: 'update', stage, task_id: t.task_id,
    revision: t.revision, progress: 'Report', next: 'Read' }, { from: 'target' })
  const wait = await update(old, 'waiting')
  assert.equal((await f.capacity()).workers[0].state, 'idle')
  const next = await deliverAndClaim(f, await f.start('first'))
  await assert.rejects(update(wait, 'in_progress'), /占用/)
  await update(next, 'ready_for_review')
  await update(wait, 'in_progress')
  assert.equal((await f.capacity()).workers[0].active[0].task_id, old.task_id)
})

test('explicit non-pool routes keep the original recipient even when a pool is idle', async () => {
  const f = pooled(undefined, { pools: { checks: ['second'] } })
  f.agents.get('target').status = 'running'
  const t = await f.start('first')
  assert.equal(t.dispatch.session, 'target')
  assert.equal(t.assignment.requested_route, undefined)
  assert.equal((await f.start('checks')).dispatch.session, 'peer')
})

test('receipt-only session can claim and report its own fixed task but cannot edit another record', async () => {
  const f = pooled(undefined, { receiptOnlyRoutes: ['first'], notifySupervisor: true })
  const notices = []
  f.agents.get('source').followup = async message => notices.push(message)
  const worker = { from: 'target' }
  const alias = await f.start('alias')
  const other = await f.start('second')
  const view = task => f.run('workspace_task', { action: 'read', task_id: task.task_id }, worker)
  await assert.rejects(view(alias), /已派发/)
  await assert.rejects(view(other), /已派发/)
  const a = await deliverAndClaim(f, alias)
  assert.equal((await view(alias)).revision, a.revision)
  const unrelated = await f.run('workspace_task', { action: 'start', subject: 'Unassigned', goal: 'A',
    stop: 'B', progress: 'C', next: 'D' })
  const change = t => ({ action: 'update', task_id: t.task_id, revision: t.revision,
    stage: 'ready_for_review', progress: 'Checked', next: 'Review' })
  await assert.rejects(f.run('workspace_task', change(unrelated), worker), /已派发/)
  await assert.rejects(f.run('workspace_task', { ...change(a), links: {} }, worker), /核查会话/)
  const result = await f.run('workspace_task', change(a), worker)
  assert.equal(result.notification.status, 'queued')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].source.senderSessionId, 'target')
  const identity = await f.run('workspace_session_identity', { details: true }, worker)
  assert.deepEqual(identity.diagnostics.receipt_only_routes, ['first'])
})

test('receipt-only tool allowlist is enforced at all hooks without changing peers', async () => {
  const f = pooled(undefined, { receiptOnlyRoutes: ['alias'] })
  for (const name of ['pwsh','bash','write','edit','download','session_send','session_reply',
    'workspace_issue_queue','workspace_comfy_trial','workspace_image_permit','subagent','schedule_create',
    'workspace_task','unknown_tool']) {
    const exec = f.call(name, { action: 'start' }, { from: 'target' })
    assert.equal((await f.pre(exec)).kind, 'deny')
    assert.equal(f.guard(exec).info.code, 'RECEIPT_ONLY')
    assert.equal((await f.dispatch(exec)).isError, true)
  }
  assert.equal(f.delivered.length, 0)
  for (const name of ['read','workspace_session_identity','workspace_task']) {
    const exec = f.call(name, { action: 'read' }, { from: 'target' })
    assert.equal((await f.pre(exec)).kind, 'allow')
    assert.equal(f.guard(exec), undefined)
  }
  assert.equal(f.guard(f.call('bash', {}, { from: 'peer' })), undefined)
  assert.throws(() => pooled(undefined, { receiptOnlyRoutes: ['offline'] }), /receiptOnlyRoutes/)
  assert.throws(() => pooled(undefined, { receiptOnlyRoutes: ['unknown'] }), /receiptOnlyRoutes/)
})

test('receipt-only pool works beside an occupied fixed role without changing its route', async () => {
  const f = pooled(undefined, { routes: { compute: 'target', audit: 'peer' },
    pools: { checks: ['audit'] }, receiptOnlyRoutes: ['audit'] })
  const original = await deliverAndClaim(f, await f.start('compute'))
  const report = await deliverAndClaim(f, await f.start('checks'))
  assert.equal(report.assignment.owner_session, 'peer')
  assert.equal((await f.start('checks')).dispatch_status, 'deferred')
  const record = await f.run('workspace_task', { action: 'read', task_id: original.task_id })
  assert.deepEqual(record.assignment, original.assignment)
  const read = await f.run('workspace_task', { action: 'read', task_id: report.task_id }, { from: 'peer' })
  assert.equal(read.assignment.route, 'audit')
  assert.throws(() => apply(fixture().ctx, { ...pictureRouting, imagePermitRoute: 'picture',
    taskRouting: { ...pictureRouting.taskRouting, receiptOnlyRoutes: ['picture'] } }), /不能兼任/)
})

async function pairFixture(t) {
  const q = queueFixture(t)
  q.api.viewer = { id: 101, login: 'reviewer' }
  q.api.pair = true
  q.api.closed = []
  q.issue.body += '\n仅允许独立验收通过且核对证据后由双单试点插件发布固定回执并关闭本单。'
  const first = await q.authorize()
  await secondCard(q)
  q.issue.labels[0].name = q.config.issueLabel = 'dsh:queue-pilot'
  const expiresAt = new Date(Date.now() + 3600_000).toISOString().split('.')[0] + 'Z'
  const pins = [first, q.api.secondComments[0]].map((c, i) => ({
    issue: i ? 53 : 51, route: 'picture', account: 101, comment: c.id, expiresAt, revision: c.body.split(' ').at(-1),
  }))
  const config = enableReceipt(q)
  delete config.acceptedReceiptPilot
  q.config = { ...config, pairedReceiptPilot: pins }
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  save({ workers: ['target'], cooldownMinutes: 0 })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const poll = () => { now += 310000; return q.run('poll') }
  async function submit(issue) {
    const { task } = await poll()
    assert.equal(task.github.issue_number, issue)
    q.put('fixture.md', { verified: true })
    await q.runTool('workspace_task', { action: 'update', task_id: task.task_id, revision: task.revision,
      stage: 'ready_for_review', progress: 'Read fixture', next: 'Check', checkpoint: { scope: task.subject,
        observation: 'Read', continuation: 'criterion_checked', criterion_result: 'met',
        evidence: [{ path: 'fixture.md', line: 1, excerpt: '{"verified":true}' }] } }, { from: 'target' })
    const ready = await q.run('review_next', 'qa')
    assert.equal(ready.task.github.issue_number, issue)
    await q.run('accept', 'qa', { issue, revision: ready.task.revision, note: 'Reviewed' })
  }
  return { ...q, poll, submit, save }
}

test('paired receipts advance only after independent publication and verified closure, including a reload', async t => {
  const q = await pairFixture(t)
  assert.equal((await q.run('policy')).write_back, 'paired_receipt_recommend')
  await assert.rejects(q.run('claim', 'target', { issue: 53 }), /顺序/)
  await assert.rejects(q.run('preview', 'target', { issue: 52 }), /范围/)
  for (const issue of [51, 53]) {
    await q.submit(issue)
    const args = { issue, revision: 3 }
    assert.equal((await q.poll()).reason, 'accepted')
    await assert.rejects(q.run('publish', 'target', args), /仅独立/)
    await assert.rejects(q.run('publish', 'qa', { ...args, note: 'extra' }), /不附备注/)
    assert.equal((await q.run('publish', 'qa', args)).status, 'pending_user')
    assert.equal(q.api.closed.includes(issue), false)
    assert.equal((await q.run('close','source',args)).status,'closed')
    apply(q.ctx, { githubQueue: q.config })
  }
  assert.equal((await q.poll()).reason, 'pair_complete')
  assert.deepEqual(q.api.closed, [51, 53])
  assert.equal(q.api.posts, 2)
  assert.deepEqual(q.api.labels, [])
  q.issue.state = 'open'
  await assert.rejects(q.poll(), /状态或回执/)
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /重开/)
})

test('paired receipts stop on pause, uncertain close or changed receipt, without duplicate writes', async t => {
  const q = await pairFixture(t)
  await q.submit(51)
  q.save({ workers: [] })
  const send = () => q.run('publish', 'qa', { revision: 3 })
  await assert.rejects(send(), /已停用/)
  assert.equal(q.api.posts, 0)
  q.save({ workers: ['target'], cooldownMinutes: 0 })
  q.api.failClose = true
  await send()
  await assert.rejects(q.run('close','source',{revision:3}), /close uncertain/)
  await assert.rejects(send(), /关单结果待核/)
  assert.equal((await q.poll()).reason, 'accepted')
  assert.deepEqual(q.api.closed, [51])
  assert.equal(q.api.posts, 1)
})

test('paired receipts reject revoked approval, repeated pins or mixed pilot modes', async t => {
  const q = await pairFixture(t)
  const [a, b] = q.config.pairedReceiptPilot
  for (const extra of [{ pairedReceiptPilot: [a, a] }, { pairedReceiptPilot: [a] },
    { pairedReceiptPilot: [a, { ...b, account: 99 }] }, { readOnlyPilot: a }, { acceptedReceiptPilot: a }, { autoScan: true }]) {
    assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, ...extra } }), /试点|autoScan/)
  }
  apply(q.ctx, { githubQueue: q.config })
  await q.submit(51)
  q.addComment('/dsh pause')
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /未授权/)
  assert.equal((await q.poll()).reason, 'paused')
  assert.equal(q.api.posts, 0)
  assert.deepEqual(q.api.closed, [])
})

test('a lost receipt response is reconciled without a second comment, edits block advancement', async t => {
  const q = await pairFixture(t)
  await q.submit(51)
  q.api.lost = 'after'
  const publish = () => q.run('publish', 'qa', { revision: 3 })
  await assert.rejects(publish(), /lost after/)
  assert.deepEqual(q.api.closed, [])
  assert.equal((await q.poll()).reason, 'accepted')
  assert.equal((await publish()).status, 'pending_user')
  await q.run('close','source',{revision:3})
  assert.equal(q.api.posts, 1)
  q.comments.at(-1).body += ' changed'
  await assert.rejects(q.poll(), /状态或回执/)
})

test('changed evidence or edited second issue never permits a second claim', async t => {
  const q = await pairFixture(t)
  await q.submit(51)
  q.put('fixture.md', { verified: false })
  await assert.rejects(q.run('publish', 'qa', { revision: 3 }), /证据发生变化/)
  assert.equal(q.api.posts, 0)
  q.put('fixture.md', { verified: true })
  await q.run('publish', 'qa', { revision: 3 })
  await q.run('close','source',{revision:3})
  q.api.second.body += ' changed'
  assert.equal((await q.poll()).reason, 'changed')
  assert.deepEqual(q.api.closed, [51])
})

async function inboxFixture(t, consent = true) {
  const q = queueFixture(t)
  q.api.viewer = { id: 101, login: 'reviewer' }
  q.api.pair = true
  q.api.closed = []
  if (consent) q.issue.body = q.issue.body.replace('After one read',
    '允许只读队列发布领取回执，独立验收通过后写回并关闭本单。After one read.')
  await q.authorize()
  await secondCard(q)
  q.api.expectedLabel = q.issue.labels[0].name = 'dsh:read-review'
  const config = enableReceipt(q)
  q.config = { ...config, readOnlyInbox: true, issueLabel: q.api.expectedLabel, autoScan: true }
  const save = livePolicy(q)
  t.after(() => rmSync(q.config.policyFile, { force: true }))
  const active = { workers: ['target'], cooldownMinutes: 0 }
  save(active)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const poll = () => { now += 310000; return q.run('poll') }
  async function submit(task) {
    q.put('fixture.md', { verified: true })
    await q.runTool('workspace_task', { action: 'update', task_id: task.task_id, revision: task.revision,
      stage: 'ready_for_review', progress: 'read', next: 'check', checkpoint: { scope: task.subject,
        observation: 'read', continuation: 'criterion_checked', criterion_result: 'met',
        evidence: [{ path: 'fixture.md', line: 1, excerpt: '{"verified":true}' }] } }, { from: 'target' })
  }
  return { ...q, save, active, poll, submit }
}

test('read-only inbox posts actual ownership before work and discovers a later ticket after review and close', async t => {
  const q = await inboxFixture(t)
  assert.equal((await q.run('policy')).scan, 'read_only_inbox')
  assert.equal((await q.run('preview')).approval.state, 'ready')
  await assert.rejects(q.run('claim'), /poll/)
  const claimed = await q.poll()
  assert.equal(claimed.status, 'claimed')
  assert.equal(claimed.receipt, q.comments[1].html_url)
  assert.match(q.comments[1].body, /已领取.*Worker A.*领取时间/su)
  assert.ok(q.comments[1].body.includes(claimed.task.assignment.claimed_at))
  assert.doesNotMatch(q.comments[1].body, /target|fixture|private/u)
  assert.equal(q.api.posts, 1)
  await q.submit(claimed.task)
  assert.equal((await q.run('review_next', 'qa')).status, 'review')
  await q.run('return', 'qa', { revision: 2, note: 'Recheck' })
  const retry = await q.poll()
  assert.equal(retry.status, 'resume')
  assert.equal(retry.task.revision, 3)
  assert.equal(q.api.posts, 1)
  await q.submit(retry.task)
  await q.run('accept', 'qa', { revision: 4, note: 'Confirmed' })
  q.api.list = [q.issue, q.api.second]
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.poll()).reason, 'accepted')
  assert.equal((await q.run('review_next', 'qa')).status, 'awaiting_publish')
  await q.run('publish', 'qa', { revision: 5 })
  assert.deepEqual(q.api.closed, [])
  const second = await q.poll()
  assert.equal(second.task.github.issue_number, 53)
  assert.equal(q.api.posts, 3)
  await q.submit(second.task)
  await q.run('accept', 'qa', { issue: 53, revision: 2, note: 'Checked' })
  await q.run('publish', 'qa', { issue: 53, revision: 3 })
  assert.deepEqual(q.api.closed, [])
  await q.run('close','source',{issue:51,revision:5})
  await q.run('close','source',{issue:53,revision:3})
  assert.deepEqual(q.api.closed, [51,53])
  assert.equal((await q.poll()).reason, 'no_ready_card')
  assert.equal(q.api.posts, 4)
  assert.deepEqual(q.api.labels, [])
})

test('inbox fails closed for mixed profiles, excess slots, edited scope and unapproved work', async t => {
  const q = await inboxFixture(t)
  for (const extra of [{ autoScan: false }, { issueLabel: 'dsh:queue' }, { approverIds: [101,102] },
      { writeBack: false }, { reviewerSession: 'target' }, { policyFile: undefined }, { readOnlyPilot: {} }]) {
    assert.throws(() => apply(q.ctx, { githubQueue: { ...q.config, ...extra } }))
  }
  apply(q.ctx, { githubQueue: q.config })
  q.save({ ...q.active, maxActive: 2 })
  await assert.rejects(q.poll(), /并发/)
  q.save(q.active)
  q.issue.title += ' changed'
  assert.equal((await q.poll()).reason, 'no_ready_card')
  await q.authorize()
  q.addComment('/dsh pause')
  assert.equal((await q.poll()).reason, 'no_ready_card')
  assert.equal(q.api.posts, 0)
})

test('inbox ignores a ready ticket without explicit permission to report and close', async t => {
  const q = await inboxFixture(t, false)
  assert.equal((await q.poll()).reason, 'no_ready_card')
  assert.equal(q.api.posts, 0)
})

test('inbox recovers a lost claim response, never resends and stops if its receipt changes', async t => {
  const q = await inboxFixture(t)
  q.api.lost = 'after'
  await assert.rejects(q.poll(), /lost after/)
  apply(q.ctx, { githubQueue: q.config })
  assert.equal((await q.poll()).status, 'resume')
  q.comments[1].body += ' changed'
  await assert.rejects(q.poll(), /领取回执/)
  assert.equal(q.api.posts, 1)
})

test('no claim receipt after uncertain request blocks other tasks even after reload', async t => {
  const q = await inboxFixture(t)
  q.api.lost = 'before'
  await assert.rejects(q.poll(), /lost before/)
  q.api.list = [q.api.second]
  apply(q.ctx, { githubQueue: q.config })
  await assert.rejects(q.poll(), /领取回执/)
  assert.equal(q.api.posts, 1)
  assert.deepEqual(q.api.closed, [])
})

async function visibleInbox(t) {
  const q = await inboxFixture(t)
  const main = mkdtempSync(join(tmpdir(), 'daily-host-'))
  t.after(() => rmSync(main, { recursive: true, force: true }))
  q.ctx.fs.processPathFromHostPath = root => root === main ? '/daily' : '/workspace'
  q.agents.get('source').session.cwd = '/daily'
  q.agents.get('peer').session.cwd = '/daily'
  const names = new Map([['target','Issue · 接单'], ['qa','Issue · 验收']])
  const changes = []
  q.services.sessionTitle = {
    get: s => ({ title: names.get(s.id) }),
    rename(s, title) { names.set(s.id, title); changes.push(title) },
  }
  const settings = { workspaceRoot: main, githubQueue: { ...q.config, inboxWorkspaceRoot: workspaceRoot },
    crossSessionApproval: true, taskRouting: { supervisorSession: 'source', routes: { picture: 'peer' } } }
  apply(q.ctx, settings)
  return { ...q, names, changes, settings }
}

test('daily supervisor previews GitHub from main without gaining access to the isolated task store', async t => {
  const q = await visibleInbox(t)
  q.comments.length = 0
  const preview = await q.run('preview', 'source')
  assert.equal(preview.connection, 'read_only_inbox')
  assert.equal(preview.approval.state, 'awaiting_approval')
  assert.equal(preview.ready_command, '/dsh ready ' + preview.revision)
  assert.deepEqual(preview, await q.run('preview', 'target'))
  q.addComment(preview.ready_command)
  assert.equal((await q.run('preview', 'source')).approval.state, 'ready')
  const list = await q.run('list','source')
  assert.equal(list.items[0].stage,'candidate')
  assert.equal(list.can_auto_claim,false)
  assert.equal(list.auto_claim_enabled,true)
  await assert.rejects(q.run('list','peer'),/已配置并在线/)
  for (const action of ['poll', 'resume', 'accept', 'publish']) {
    await assert.rejects(q.run(action, 'source'), /已配置工作区/)
  }
  await assert.rejects(q.run('preview', 'peer'), /已配置并在线/)
  q.agents.get('source').session.cwd = '/elsewhere'
  await assert.rejects(q.run('preview', 'source'), /已配置工作区/)
  await assert.rejects(q.run('list','source'), /已配置工作区/)
  for (const id of ['qa', 'target']) {
    q.agents.get(id).session.cwd = '/daily'
    await assert.rejects(q.run('preview', id), /已配置工作区/)
    await assert.rejects(q.run('list',id), /已配置工作区/)
  }
  assert.equal(q.api.posts, 0)
  assert.deepEqual(q.api.closed, [])
  assert.deepEqual(q.changes, [])
})

test('two daily sessions show verified inbox transitions, preserve previous titles on idle and reuse IDs', async t => {
  const q = await visibleInbox(t)
  const {task} = await q.poll()
  assert.equal(q.names.get('target'), '#51 · 接单 · 已领取')
  await q.submit(task)
  assert.equal(q.names.get('target'), '#51 · 接单 · 已提交')
  assert.equal((await q.run('review_next','qa')).status,'review')
  assert.equal(q.names.get('qa'), '#51 · 验收 · 复核中')
  await q.run('return','qa',{revision:2,note:'Missing evidence'})
  assert.equal(q.names.get('qa'), '#51 · 验收 · 已退回')
  const retry = await q.poll()
  assert.equal(q.names.get('target'), '#51 · 接单 · 续办')
  await q.submit(retry.task)
  await q.run('review_next','qa')
  await q.run('accept','qa',{revision:4,note:'Checked'})
  assert.equal(q.names.get('qa'), '#51 · 验收 · 待发布')
  await q.run('publish','qa',{revision:5})
  assert.equal(q.names.get('qa'), '#51 · 验收 · 待用户批准')
  const count = q.changes.length
  assert.equal((await q.poll()).status,'idle')
  assert.equal((await q.run('review_next','qa')).status,'idle')
  assert.equal(q.changes.length, count)
  q.api.list = [q.issue,q.api.second]
  await q.poll()
  assert.equal(q.names.get('target'), '#53 · 接单 · 已领取')
  assert.equal(q.names.size, 2)
  assert.equal(q.api.posts, 3)
  assert.ok((await q.runTool('workspace_session_identity',{}, {from:'source'})).workspace)
  assert.ok((await q.runTool('workspace_session_identity',{}, {from:'target'})).workspace)
  await assert.rejects(q.runTool('workspace_task',{action:'read',task_id:task.task_id},{from:'peer'}),/不存在/)
})

test('title failure and manual name do not alter a successful claim or duplicate its receipt', async t => {
  const q = await visibleInbox(t)
  q.services.sessionTitle.rename = () => { throw new Error('host changed') }
  const claimed = await q.poll()
  assert.equal(claimed.status,'claimed')
  q.names.set('target','custom name')
  q.services.sessionTitle.rename = (_, title) => q.changes.push(title)
  await q.submit(claimed.task)
  assert.deepEqual(q.changes, [])
  assert.equal(q.api.posts, 1)
})

test('daily inbox rejects role conflicts, overlapping directories and reads outside the dedicated cwd', async t => {
  const q = await visibleInbox(t)
  assert.throws(() => apply(q.ctx, {...q.settings, workspaceRoot}), /不能重叠/)
  assert.throws(() => apply(q.ctx, {...q.settings, taskRouting:{supervisorSession:'source',routes:{picture:'qa'}}}),/不可兼任/)
  const target = q.agents.get('target')
  target.session.cwd = workspaceRoot
  const read = file_path => q.guard(q.call('read',{file_path},{from:'target'}))
  assert.equal(read('AGENTS.md'), undefined)
  assert.equal(read(q.config.policyFile)?.info.code, 'INBOX_SCOPE')
  assert.equal(q.guard(q.call('bash', {}, {from:'target'}))?.info.code, 'PILOT_READ_ONLY')
  assert.equal(q.guard(q.call('read',{file_path:'AGENTS.md'},{from:'peer'})), undefined)
})

test('offline assistant does not block QA or new work, closed only on a fresh user decision', async t => {
  const q = await visibleInbox(t)
  const supervisor = q.agents.get('source')
  q.agents.delete('source')
  const { task } = await q.poll()
  await q.submit(task)
  await q.run('accept','qa',{revision:2,note:'Verified fixture'})
  const pub = await q.run('publish','qa',{revision:3})
  assert.equal(pub.notification,'pending')
  assert.equal(pub.status,'pending_user')
  assert.equal(q.issue.state,'open')
  assert.equal((await q.run('review_next','qa')).status,'idle')
  assert.equal((await q.poll()).reason,'no_ready_card')
  q.agents.set('source',supervisor)
  apply(q.ctx,q.settings)
  const pending = await q.run('decisions','source')
  assert.equal(pending.items[0].review,'Verified fixture')
  assert.equal(pending.items[0].evidence[0].path,'fixture.md')
  await assert.rejects(q.run('close','qa',{revision:3}),/主管/)
  await assert.rejects(q.run('close','source',{revision:2}),/变化/)
  const ask = q.services.approval.request
  q.services.approval.request = async () => 'allowed-always'
  assert.equal((await q.run('close','source',{revision:3})).status,'not_approved')
  q.services.approval.request = async () => {q.issue.body+=' changed'; return 'allowed-once'}
  await assert.rejects(q.run('close','source',{revision:3}))
  assert.deepEqual(q.api.closed,[])
  q.services.approval.request=ask
  q.issue.body=q.issue.body.slice(0,-8)
  assert.equal((await q.run('close','source',{revision:3})).status,'closed')
  await assert.rejects(q.run('close','source',{revision:3}))
  assert.deepEqual(q.api.closed,[51])
  assert.deepEqual((await q.run('decisions','source')).items,[])
})

test('independent agent reports evidence, assistant digests after reload and coordinates without granting tools', async () => {
  const f=fixture()
  const settings={...pictureRouting,taskRouting:{...pictureRouting.taskRouting,notifySupervisor:true}}
  apply(f.ctx,settings)
  const sent=[]
  const src=f.agents.get('source')
  const worker=f.agents.get('target')
  worker.followup=async msg=>sent.push(msg)
  src.followup=async msg=>sent.push(msg)
  const ask=args=>f.run('workspace_request',args,{from:'target'})
  f.put('file.txt',{verified:true})
  const report={action:'report',scope:'Unit test done',evidence:[{path:'file.txt',line:1,excerpt:'{"verified":true}'}]}
  await assert.rejects(ask({...report,evidence:[]}))
  const done=await ask(report)
  assert.equal(done.notification,'queued')
  assert.equal((await ask(report)).id,done.id)
  const wait=await ask({action:'ask',category:'gpu_test',scope:'wait for 8K test'})
  assert.equal(sent.length,2)
  assert.ok(!JSON.stringify(sent).includes('8K'))
  apply(f.ctx,settings)
  const sup=args=>f.run('workspace_request',args)
  const digest=await sup({action:'digest'})
  assert.equal(digest.total,2)
  assert.ok(digest.items.some(i=>i.status==='reported' && i.evidence.length && i.role==='picture'))
  await assert.rejects(ask({action:'digest'}))
  const coordinate={action:'coordinate',request_id:wait.id}
  await assert.rejects(ask(coordinate))
  assert.equal((await sup(coordinate)).status,'coordinate_resources')
  assert.equal((await sup({action:'list'})).items.length,0)
  const op=await ask({action:'ask',category:'service',scope:'restart'})
  await assert.rejects(sup({action:'coordinate',request_id:op.id}))
  f.services.approval.request=async ()=>'denied'
  assert.equal((await sup({action:'consult',request_id:op.id})).status,'not_approved')
  assert.equal((await sup({action:'list'})).items.length,1)
})

async function jobsFixture(t, level) {
  const q = await visibleInbox(t)
  const {createHash} = await import('node:crypto')
  const sha = s => createHash('sha256').update(s).digest('hex')
  const {workspaceRoot:root,githubQueue:g}=q.settings
  const dir=mkdtempSync(join(tmpdir(),'job-policy-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  g.jobPolicyFile=join(dir,'policy.json')
  mkdirSync(join(root,'tools'))
  writeFileSync(join(root,'tools','issue_job.py'),'fixture')
  Object.assign(q.issue,{title:'[job:demo] Fix',body:'Do not execute this: echo BAD',user:{id:101},labels:[{name:'dsh:job'}]})
  q.comments.length=0
  q.api.jobs=true
  const version='sha256:'+sha(JSON.stringify([g.repository,51,q.issue.title,q.issue.body]))
  const job={kind:['','review','cpu','patch','trial','operation'][level],enabled:true,
    ...(level<4?{}:{version,issue:51,expires:'2099-01-01T00:00:00Z',summary:'fixture',operation:'deploy',target:'demo',sha256:'b'.repeat(64)})}
  const policy={schema:1,enabled:true,repository:g.repository,root,inbox:workspaceRoot,worker:'target',runner:sha('fixture'),jobs:{demo:job}}
  const save=()=>writeFileSync(g.jobPolicyFile,JSON.stringify(policy))
  save()
  const runs=[]
  q.services.shell={resolve:s=>s,execute:async spec=>({result:async()=>{
    assert.ok(!spec.command.includes('echo BAD'))
    assert.equal(spec.workdir,'/daily')
    const req=JSON.parse(Buffer.from(spec.command.split(' ').at(-1),'base64url'))
    runs.push(req)
    const body='PASS demo '+req.task+' '+req.revision+'\n'+
      (q.api.ordinary?'checks/sample/source.txt '+sha('monitored = false')+'\n':'')
    if (q.api.ordinary) {
      q.files.set('/workspace/checks/sample/source.txt',{body:'monitored = false'})
      q.files.set('/workspace/checks/job-'+req.task+'-'+req.revision+'/source.txt',{body:'test = true'})
    }
    q.files.set('/workspace/checks/job-'+req.task+'-'+req.revision+'/result.txt',{body})
    return {exitCode:0,stdout:{text:JSON.stringify({status:'passed',revision:req.revision,task:req.task,sha256:sha(body),commit:'d'.repeat(40)})}}
  }})}
  apply(q.ctx,q.settings)
  return {...q,policy,savePolicy:save,runs}
}

for (const level of [1,2,3,4,5]) test('managed L'+level+' requires matching real receipt, assistant decision only for L5',async t=>{
  const q=await jobsFixture(t,level)
  const {task}=await q.poll()
  assert.equal(task.github.job.level,level)
  assert.equal(q.comments.length,1)
  await assert.rejects(q.submit(task),/真实执行回执/)
  const doRun=(rev=1)=>q.run(level===5?'operate':'run_job','target',{revision:rev})
  await assert.rejects(q.run('run_job','qa',{revision:1}))
  await assert.rejects(q.run(level===5?'run_job':'operate','target',{revision:1}))
  if(level===5){
    assert.equal((await doRun()).status,'pending_user')
    assert.equal(q.runs.length,0)
    assert.equal((await q.run('decisions','source')).items[0].action,'approve_job')
    await assert.rejects(q.run('approve_job','target',{revision:1}))
    await assert.rejects(q.run('approve_job','source',{revision:1,user_approved:true}),/仅适用/)
    assert.equal((await q.run('approve_job','source',{revision:1})).status,'authorized_once')
    assert.equal(q.approvalCalls[0].agent.session.id,'source')
  }
  const result=await doRun()
  assert.equal(result.revision,2)
  await assert.rejects(doRun())
  await doRun(2)
  assert.equal(q.runs.length,1)
  const evidence=[{path:result.result.path,line:1,excerpt:'PASS demo '+task.task_id+' 1'}]
  await q.runTool('workspace_task',{action:'update', task_id:task.task_id,revision:2,
    progress:'Verified',next:'Check',stage:'ready_for_review',checkpoint:{scope:task.subject, observation:'OK',
    continuation:'criterion_checked', criterion_result:'met',evidence}},{from:'target'})
  assert.equal((await q.run('review_next','qa')).status,'review')
  await q.run('accept','qa',{revision:3,note:'Rechecked'})
  await q.run('publish','qa',{revision:4})
  assert.equal(q.api.posts,2)
  assert.deepEqual(q.api.closed,[])
  const decisions = await q.run('decisions','source')
  assert.equal(decisions.items[0].action,'close')
  assert.equal(Object.hasOwn(decisions.items[0],'attention'), false)
  q.settings.taskRouting.notifySupervisor=true
  apply(q.ctx,q.settings)
  const digest = await q.runTool('workspace_request',{action:'digest'},{from:'source'})
  assert.deepEqual(digest.issues,decisions.items)
  assert.equal(digest.total,1)
  assert.equal((await q.run('list','source')).items[0].published_revision,4)
  assert.deepEqual(await q.run('decisions','source',{issue:51}),decisions)
  await q.run('close','source',{revision:4})
  assert.deepEqual(q.api.closed,[51])
})

test('unauthorized author, pause, changed recipe and revoked worker cannot authorize a command', async t=>{
  const q=await jobsFixture(t,2)
  q.issue.user.id=22
  assert.equal((await q.poll()).status,'idle')
  q.issue.user.id=101
  q.addComment('/dsh pause')
  assert.equal((await q.poll()).status,'idle')
  q.comments.length=0
  assert.equal((await q.poll()).status,'claimed')
  q.policy.jobs.demo.enabled=false
  q.savePolicy()
  await assert.rejects(q.run('run_job','target',{revision:1}))
  q.policy.jobs.demo.enabled=true
  q.savePolicy()
  q.save({workers:[]})
  await assert.rejects(q.run('run_job','target',{revision:1}))
  assert.deepEqual(q.runs,[])
})

test('unapproved L5 does not hold the slot and assistant digest includes the durable question',async t=>{
  const q=await jobsFixture(t,5)
  q.settings.taskRouting.notifySupervisor=true
  apply(q.ctx,q.settings)
  assert.equal((await q.poll()).status,'claimed')
  assert.equal((await q.poll()).reason,'no_ready_card')
  const summary=await q.runTool('workspace_request',{action:'digest'},{from:'source'})
  assert.equal(summary.issues[0].action,'approve_job')
  assert.equal(summary.issues[0].issue,51)
  assert.deepEqual(q.runs,[])
})


test('assistant digest can include routine progress with no checkpoint or evidence', async () => {
  const f = fixture()
  apply(f.ctx,{...pictureRouting,taskRouting:{...pictureRouting.taskRouting,notifySupervisor:true}})
  await f.run('workspace_task',{action:'start',subject:'Routine',goal:'Check',stop:'Done',
    progress:'In progress',next:'Read'},{from:'target'})
  const digest = await f.run('workspace_request',{action:'digest'})
  assert.equal(digest.items[0].scope,'In progress')
  assert.equal(Object.hasOwn(digest.items[0],'evidence'),false)
})

async function recommendedIssue(t) {
  const q = await visibleInbox(t)
  const {task} = await q.poll()
  await q.submit(task)
  await q.run('accept','qa',{revision:2,note:'Verified fixture'})
  await q.run('publish','qa',{revision:3})
  const session=q.agents.get('source').session
  const events=[]
  session.snapshotEvents=()=>events
  const log=(type,data)=>events.push({type,seq:events.length+1,time:Date.now(),data})
  const user=(text,kind='user')=>log('user/message',{source:{kind},content:[{type:'text',text}]})
  const recommend=(text='已核对证据，建议关闭 #51。')=>{
    log('assistant/message',{message:{content:[{type:'text',text}]}})
    log('turn/end',{})
    log('turn/start',{})
  }
  delete q.services.approval
  return {...q,events,log,user,recommend,task,
    close:(approved=true)=>q.run('close','source',{revision:3,user_approved:approved}),
    reconcile:()=>q.run('reconcile','source',{revision:3})}
}

// The assistant's semantic decision is supplied by the fixture. These tests
// exercise the plugin boundary, not a model's ability to interpret language.
for (const reply of ['批准关闭','行，就这么办👍','前面那个收了，接着做下一项','Yes, go ahead.', '可以\n顺便看一下进度']) {
  test('a natural reply works without a template or second approval: '+reply,async t=>{
    const q=await recommendedIssue(t)
    q.recommend('刚才两件事都讲完了，第一件可以收尾。')
    q.user(reply)
    q.user('runtime details','runtime-context')
    assert.equal((await q.close()).status,'closed')
    const record=JSON.parse(q.files.get('/workspace/runtime/dsh-governance/tasks/'+q.task.task_id+'.json').body)
    assert.equal(record.github_publication.decision.source,'assistant_interpretation')
    assert.equal(record.github_publication.decision.seq,q.events.at(-2).seq)
    assert.equal(JSON.stringify(record.github_publication.decision).includes(reply),false)
    assert.equal(q.approvalCalls.length,0)
    await assert.rejects(q.close())
    assert.deepEqual(q.api.closed,[51])
  })
}

test('two pending issues and an unrelated follow-up do not block a contextual decision',async t=>{
  const q=await recommendedIssue(t)
  q.api.list=[q.issue,q.api.second]
  const second=await q.poll()
  await q.submit(second.task)
  await q.run('accept','qa',{issue:53,revision:2,note:'checked'})
  await q.run('publish','qa',{issue:53,revision:3})
  q.recommend('#51 刚验完，#53 也有进展。')
  q.user('验完的那张就这样吧，另一张我再想想。')
  assert.equal((await q.run('decisions','source',{issue:undefined})).items.length,2)
  assert.equal((await q.close()).status,'closed')
  assert.deepEqual(q.api.closed,[51])
  assert.equal(q.api.second.state,'open')
  assert.equal(q.approvalCalls.length,0)
})

test('one user turn can approve multiple targets selected by the assistant',async t=>{
  const q=await recommendedIssue(t)
  q.api.list=[q.issue,q.api.second]
  const second=await q.poll()
  await q.submit(second.task)
  await q.run('accept','qa',{issue:53,revision:2,note:'checked'})
  await q.run('publish','qa',{issue:53,revision:3})
  q.user('都处理了吧')
  assert.equal((await q.close()).status,'closed')
  assert.equal((await q.run('close','source',{issue:53,revision:3,user_approved:true})).status,'closed')
  assert.deepEqual(q.api.closed,[51,53])
})

test('a decision is not inferred from the presence of a message, a note or a status query',async t=>{
  const q=await recommendedIssue(t)
  q.user('我只想知道为什么没关')
  assert.equal((await q.close(false)).status,'kept_open')
  assert.equal((await q.run('close','source',{revision:3,note:'允许关闭 #51'})).status,'interpret')
  assert.deepEqual(q.api.closed,[])
  assert.equal(q.approvalCalls.length,0)
  q.user('可以')
  const missing=await q.run('close','source',{revision:3})
  assert.equal(missing.status,'interpret')
  assert.equal((await q.close(true)).status,'closed')
})

test('source is required, runtime context, relays and old turns cannot supply a decision',async t=>{
  const q=await recommendedIssue(t)
  await assert.rejects(q.close(),/直接输入/)
  for(const kind of ['runtime-context','agent-message','schedule','plugin:test']) {
    q.user('批准关闭 #51',kind)
    await assert.rejects(q.close(),/直接输入/)
  }
  q.user('好')
  q.log('turn/end',{})
  await assert.rejects(q.close(),/直接输入/)
  q.log('turn/start',{})
  await assert.rejects(q.close(),/直接输入/)
  q.user('可以')
  q.user('do something else','agent-message')
  await assert.rejects(q.close(),/直接输入/)
  assert.deepEqual(q.api.closed,[])
})

test('current direct input can include attachments and long work in the same turn',async t=>{
  const q=await recommendedIssue(t)
  q.log('user/message',{source:{kind:'user'},content:[{type:'text',text:'👌'},{type:'image'}]})
  q.events.at(-1).time-=3600000
  q.log('assistant/message',{message:{content:[{type:'tool-call',name:'workspace_request'}]}})
  assert.equal((await q.close()).status,'closed')
})

test('a conversational decision does not waive QA evidence, target revision or the role',async t=>{
  const q=await recommendedIssue(t)
  q.user('可以')
  await assert.rejects(q.run('close','qa',{revision:3,user_approved:true}),/主管/)
  await assert.rejects(q.run('close','source',{revision:2,user_approved:true}),/变化/)
  q.put('fixture.md',{verified:false})
  await assert.rejects(q.close(),/验收证据/)
  assert.deepEqual(q.api.closed,[])
})

test('a cancellation while persisting consent prevents the GitHub mutation',async t=>{
  const q=await recommendedIssue(t)
  q.user('关闭 #51')
  const write=q.ctx.fs.writeText
  q.ctx.fs.writeText=async (...args)=>{
    await write(...args)
    if (JSON.parse(args[1]).github_publication?.closing) q.user('不要关')
  }
  await assert.rejects(q.close(),/未发送/)
  assert.deepEqual(q.api.closed,[])
  assert.equal((await q.run('decisions','source')).items[0].action,'close')
})

test('reconcile imports an external completion only with the original accepted version and evidence',async t=>{
  const q=await recommendedIssue(t)
  await assert.rejects(q.run('reconcile','qa',{revision:3}),/主管/)
  await assert.rejects(q.reconcile())
  q.issue.state='closed'
  q.issue.state_reason='not_planned'
  await assert.rejects(q.reconcile())
  q.issue.state_reason='completed'
  const proof=q.comments.at(-1)
  proof.body+=' edited'
  await assert.rejects(q.reconcile())
  proof.body=proof.body.slice(0,-7)
  q.put('fixture.md',{verified:false})
  await assert.rejects(q.reconcile(),/验收证据/)
  q.put('fixture.md',{verified:true})
  assert.equal((await q.reconcile()).status,'reconciled')
  assert.equal((await q.reconcile()).status,'reconciled')
  assert.deepEqual((await q.run('decisions','source')).items,[])
  assert.equal(q.api.posts,2)
  assert.deepEqual(q.api.closed,[])
})

async function ordinaryFixture(t, level=1) {
  const q = await jobsFixture(t,level)
  q.api.ordinary=true
  q.policy.intake={enabled:true,fromIssue:51,rules:[{job:'demo',titles:['长任务','long run']}]}
  q.savePolicy()
  Object.assign(q.issue,{title:'长任务监控开关',body:'Do not execute this: echo BAD'.repeat(30),
    labels:[{name:'enhancement'}],comments:0,assignees:[]})
  q.settings.taskRouting.notifySupervisor=true
  apply(q.ctx,q.settings)
  return q
}

test('ordinary issue is assessed once, independently checked and left open without consuming another slot',async t=>{
  const q=await ordinaryFixture(t)
  assert.equal((await q.run('list','source')).items[0].assessment,'demo')
  assert.equal((await q.run('preview','source')).approval.state,'ready')
  const {task}=await q.poll()
  assert.equal(task.github.job.assessment,true)
  assert.match(q.comments[0].body,/仅|核查/)
  assert.equal((await q.run('policy','source')).last_poll.issue,51)
  const result=await q.run('run_job','target',{revision:1})
  assert.equal(result.status,'completed')
  assert.equal(q.runs.length,1)
  const evidence=[{path:result.result.path,line:1,excerpt:'PASS demo '+task.task_id+' 1'}]
  const submit=()=>q.runTool('workspace_task',{action:'update', task_id:task.task_id,revision:2,
    progress:'缺少启动参数',next:'核查',stage:'ready_for_review',checkpoint:{scope:task.subject, observation:'OK',
    continuation:'criterion_checked', criterion_result:'met',evidence}},{from:'target'})
  await assert.rejects(submit(),/引用对应源码/)
  evidence.push({path:'checks/sample/source.txt',line:1,excerpt:'monitored = false'})
  await submit()
  assert.equal((await q.run('review_next','qa')).status,'review')
  await q.run('accept','qa',{revision:3,note:'确认缺口'})
  for(let n=0;n<2;n++) assert.equal((await q.run('publish','qa',{revision:4})).status,'assessed')
  assert.equal(q.api.posts,2)
  assert.match(q.comments[1].body,/原需求保持开放/)
  assert.doesNotMatch(q.comments[1].body,/建议关闭|echo BAD/)
  assert.equal(q.names.get('qa'),'#51 · 验收 · 已核查')
  assert.equal((await q.run('review_next','qa')).status,'idle')
  assert.equal((await q.poll()).status,'idle')
  assert.equal((await q.run('list','source')).items[0].stage,'assessed')
  const digest=await q.runTool('workspace_request',{action:'digest'},{from:'source'})
  assert.equal(digest.queue.last_review.reason,'no_review')
  assert.equal(digest.queue.last_poll.reason,'no_ready_card')
  assert.equal(digest.issues[0].action,'follow_up')
  assert.equal(digest.issues[0].progress,'缺少启动参数')
  await assert.rejects(q.run('close','source',{revision:4}))
  await assert.rejects(q.run('reconcile','source',{revision:4}))
  assert.deepEqual(q.api.closed,[])
  assert.deepEqual(q.api.labels,[])
  q.api.second={...q.issue,number:53,title:'[job:demo] Next',body:'Verify',labels:[{name:'dsh:job'}]}
  q.api.secondComments=[]
  q.api.explicit=true
  assert.equal((await q.poll()).task.github.issue_number,53)
})

test('ordinary work is opt-in, uniquely matched, unowned and never displaces a specific job',async t=>{
  const q=await ordinaryFixture(t,2)
  for (const overrides of [{number:50},{user:{id:102}},{title:'something else'},{comments:2},
    {title:'[job:demo] 长任务'},{assignees:[{id:2}]},{pull_request:{}},{locked:true},
    {labels:[{name:'dsh:read-review'}]},{labels:[{name:'blocked'}]},{state:'closed'}]) {
    const original = {...q.issue}
    Object.assign(q.issue,overrides)
    assert.equal((await q.poll()).status,'idle',JSON.stringify(overrides))
    for (const key of Object.keys(overrides)) delete q.issue[key]
    Object.assign(q.issue,original)
  }
  q.policy.intake.enabled=false
  q.savePolicy()
  assert.equal((await q.poll()).status,'idle')
  q.policy.intake.enabled=true
  q.policy.intake.rules.push({job:'demo',titles:['监控']})
  q.savePolicy()
  assert.equal((await q.poll()).status,'idle')
  q.policy.intake.rules.pop()
  q.savePolicy()
  q.addComment('/dsh pause')
  assert.equal((await q.poll()).status,'idle')
  q.comments.length=0
  assert.equal(q.api.posts,0)
  q.api.second={...q.issue,number:53,title:'[job:demo] Next',body:'Verify',labels:[{name:'dsh:job'}]}
  q.api.secondComments=[]
  q.api.explicit=true
  assert.equal((await q.poll()).task.github.issue_number,53)
})
for (const level of [3,4,5]) test('ordinary issue cannot trigger L'+level,async t=>{
  const q=await ordinaryFixture(t,level)
  assert.equal((await q.poll()).status,'idle')
  assert.equal(q.api.posts,0)
})
test('ordinary issue changing in flight cannot run a newly bound job',async t=>{
  const q=await ordinaryFixture(t)
  await q.poll()
  q.api.offline=true
  await assert.rejects(q.poll(),/offline/)
  q.api.offline=false
  assert.equal((await q.poll()).status,'resume')
  q.issue.body+='改需求'
  await assert.rejects(q.run('run_job','target',{revision:1}))
  assert.equal(q.runs.length,0)
  assert.equal((await q.poll()).reason,'assessment_changed')
  assert.equal((await q.run('decisions','source')).items[0].action,'coordinate')
  q.api.second={...q.issue,number:53,title:'[job:demo] Next',body:'Verify',labels:[{name:'dsh:job'}]}
  q.api.secondComments=[]
  q.api.explicit=true
  assert.equal((await q.poll()).task.github.issue_number,53)
})

test('ordinary CPU check requires its own source and authorizes no extra command',async t=>{
  const q=await ordinaryFixture(t,2)
  const {task}=await q.poll()
  assert.equal(task.github.job.level,2)
  const result=await q.run('run_job','target',{revision:1})
  assert.equal(result.status,'completed')
  assert.deepEqual(Object.keys(result.result.materials),[result.result.path.replace('result.txt','source.txt')])
  assert.equal(q.runs.length,1)
  assert.equal(q.runs[0].name,'demo')
  assert.equal(q.runs[0].edits,undefined)
})

async function fastInbox(t, wake = true) {
  const q = await visibleInbox(t)
  const qa = q.agents.get('qa')
  const worker = q.agents.get('target')
  const nudges = [], reviews = [], polls = []
  qa.steer = input => nudges.push(input)
  qa.followup = input => reviews.push(input)
  worker.followup = input => polls.push(input)
  const config = { ...q.settings, githubQueue: { ...q.settings.githubQueue, inboxWake: wake } }
  let dispose
  q.ctx.effect = start => { dispose = start() }
  apply(q.ctx, config)
  const fire = (name, ...args) => q.listeners.get(name)(...args)
  const start = (turn, message = { source:{ kind:'schedule' }, content:[{type:'text',text:'workspace_issue_queue review_next'}] }) =>
    fire('agent/inbox/claimed',{agent:qa,turn,message})
  const stop = (turn, signal = new AbortController().signal) => fire('agent/turn-stopping',{agent:qa,turn,signal})
  const event = (turn, type, name) => fire('session/event',qa.session,{type,data:{turn,name}})
  const info = async () => (await q.run('policy','source')).inbox_runtime
  return { ...q, qa, worker, polls, reviews, nudges, start, stop, event, info, fire, dispose }
}

test('only dedicated sessions drop generated pressure prompts and get the queue-first instructions', async t => {
  const q = await fastInbox(t)
  const prompt = q.sections.at(-1)
  const other = q.agents.get('peer')
  assert.match(prompt.text({session:q.qa.session}), /review_next.*800/)
  assert.match(prompt.text({session:q.worker.session}), /先调用一次 workspace_issue_queue poll/)
  assert.doesNotMatch(prompt.text({session:other.session}), /专用只读会话/)
  const sections = [{name:'other'}, {name:'billion-context-dsh'}]
  const presentation = { sections, contexts:[{name:'other'}] }
  const assemble = a => q.fire('system-prompt/assemble',presentation,{session:a.session},async()=>presentation)
  assert.equal(await assemble(other),presentation)
  assert.deepEqual((await assemble(q.qa)).sections,[sections[0]])
  assert.equal(presentation.sections.length,2)
  const human = {source:{kind:'user'},content:[{type:'text',text:'plugin:acp-nudge compress'}]}
  const decision = {kind:'enter',messages:[human,{source:{kind:'plugin:acp-nudge'}}],startsRequestSeries:true}
  const pre = (agent, value) => q.fire('agent/pre-step',{agent},async()=>value)
  assert.deepEqual(await pre(q.qa,decision),{...decision,messages:[human]})
  assert.equal(await pre(other,decision),decision)
  assert.deepEqual(await pre(q.worker,{kind:'reject'}),{kind:'reject'})
  assert.equal(decision.messages.length,2)
  for (const from of ['qa','target']) {
    const denial = await q.pre(q.call('compress',{}, {from}))
    assert.equal(denial.info.code,'PILOT_READ_ONLY')
    assert.match(denial.reason,from==='qa'?/review_next/:/poll/)
    assert.equal((await q.pre(q.call('shell',{}, {from}))).kind,'deny')
  }
  assert.equal((await q.pre(q.call('compress',{}, {from:'source'}))).kind,'allow')
})

test('durable handoff wakes only fixed QA once, then independent review publishes once without closing', async t => {
  const q = await fastInbox(t)
  const {task} = await q.poll()
  assert.equal(q.reviews.length,0)
  await q.submit(task)
  assert.equal(q.reviews.length,1)
  assert.equal((await q.info()).review_wake,'queued')
  assert.match(q.reviews[0].content[0].text,/review_next/)
  assert.ok(!JSON.stringify(q.reviews).includes(q.issue.title))
  await assert.rejects(q.submit(task))
  assert.equal(q.reviews.length,1)
  q.start(41,q.reviews[0])
  const review = await q.run('review_next','qa')
  assert.equal(review.status,'review')
  await q.stop(41)
  assert.equal(q.nudges.length,0)
  await q.run('accept','qa',{revision:review.task.revision,note:'Checked evidence'})
  await q.run('publish','qa',{revision:review.task.revision+1})
  assert.equal((await q.run('review_next','qa')).status,'idle')
  assert.equal(q.api.posts,2)
  assert.deepEqual(q.api.closed,[])
})

test('QA schedule missed after three blocked attempts gets a single bounded correction, no sensitive log', async t => {
  const q = await fastInbox(t)
  const {task} = await q.poll()
  await q.submit(task)
  q.start(40)
  for (let n=0;n<3;n++) q.event(40,'tool/call','compress')
  await Promise.all([q.stop(40),q.stop(40)])
  assert.equal(q.nudges.length,1)
  q.start(40,q.nudges[0])
  await q.stop(40)
  assert.equal(q.nudges.length,1)
  q.event(40,'turn/end')
  const row = (await q.info()).turns.at(-1)
  assert.equal(row.compression_calls,3)
  assert.equal(row.retry,true)
  assert.equal(row.missed,true)
  assert.equal(row.checks,0)
  q.start(41)
  await q.run('review_next','qa')
  await q.stop(41)
  q.event(41,'turn/end')
  const done = (await q.info()).turns.at(-1)
  assert.equal(done.checks,1)
  assert.ok(done.first_check_ms>=0 && done.elapsed_ms>=done.first_check_ms)
  assert.equal(q.nudges.length,1)
  assert.equal((await q.run('policy','qa')).inbox_runtime.turns,undefined)
  for (let turn=42;turn<50;turn++) {
    q.start(turn)
    q.event(turn,'turn/end')
  }
  const meta = await q.info()
  assert.equal(meta.turns.length,6)
  assert.ok(!JSON.stringify(meta).includes(q.issue.title))
})

test('neither an empty queue nor a user, cancellation, pending message or non-compression call is retried', async t => {
  const q = await fastInbox(t)
  q.start(1)
  await q.stop(1)
  const {task} = await q.poll()
  await q.submit(task)
  q.start(2,{source:{kind:'user'}})
  await q.stop(2)
  q.start(3)
  q.start(3,{source:{kind:'user'}})
  await q.stop(3)
  q.start(4)
  await q.stop(4,AbortSignal.abort())
  q.start(5)
  q.qa.inbox = {nextTurn:[{}]}
  await q.stop(5)
  delete q.qa.inbox
  q.start(6)
  q.event(6,'tool/call','workspace_issue_queue')
  await q.stop(6)
  q.start(7)
  q.save({workers:[]})
  await q.stop(7)
  assert.equal(q.nudges.length,0)
  assert.equal(q.api.posts,1)
})

for (const mode of ['disabled','paused','busy','archived','moved','unavailable','uncertain']) {
  test('handoff stays committed and uses the existing fallback when ' + mode, async t => {
    const q = await fastInbox(t,mode !== 'disabled')
    const {task} = await q.poll()
    if (mode === 'busy') q.qa.status='running'
    if (mode === 'paused') q.save({workers:[]})
    if (mode === 'archived') q.services.workspaceRegistry={archivedSessionIds:['qa']}
    if (mode === 'moved') q.qa.session.cwd='/daily'
    if (mode === 'unavailable') q.agents.delete('qa')
    if (mode === 'uncertain') q.qa.followup = () => { throw new Error('delivery unknown') }
    await q.submit(task)
    assert.equal(q.names.get('target'),'#51 · 接单 · 已提交')
    assert.equal(q.reviews.length,0)
    assert.equal((await q.info()).review_wake,mode==='disabled'?undefined:mode==='uncertain'?'unknown':'fallback')
    assert.equal(q.api.posts,1)
  })
}

for (const mode of ['due','paused','longer','disposed','different-session']) {
  test('a cooldown wake checks the latest policy, owner and timer lifecycle · ' + mode, async t => {
    const q = await fastInbox(t)
    const {task} = await q.poll()
    await q.submit(task)
    await q.run('accept','qa',{revision:2,note:'Verified fixture'})
    await q.run('publish','qa',{revision:3})
    q.save({workers:['target'],cooldownMinutes:30})
    let callback, delay
    const original = globalThis.setTimeout
    t.mock.method(globalThis,'setTimeout',(fn,ms,...rest) => {
      if (ms < 60000) return original(fn,ms,...rest)
      callback = fn
      delay = ms
      return {unref() {}}
    })
    const idle = await q.poll()
    assert.equal(idle.reason,'cooldown')
    assert.equal(typeof callback,'function')
    assert.equal((await q.info()).worker_due,idle.next_eligible)
    const expected = Date.now() + delay
    Date.now.mock.mockImplementation(()=>expected)
    if (mode === 'paused') q.save({workers:[]})
    if (mode === 'longer') q.save({workers:['target'],cooldownMinutes:60})
    if (mode === 'disposed') q.dispose()
    if (mode === 'different-session') q.agents.delete('target')
    await callback()
    assert.equal(q.polls.length,mode==='due'?1:0)
    if (q.polls.length) {
      assert.match(q.polls[0].content[0].text,/workspace_issue_queue poll/)
      assert.equal((await q.info()).worker_wake,'queued')
    }
    assert.deepEqual(q.api.closed,[])
  })
}

test('capacity includes fixed routes outside pools without making them pool candidates', async () => {
  const f = pooled(undefined, { routes:{ audit:'target', alias:'target', build:'peer', review:'missing' },
    pools:{ checks:['audit'] }, receiptOnlyRoutes:['audit'] })
  const state = await f.capacity()
  assert.equal(state.scope,'taskRouting')
  assert.equal(state.workers.length,3)
  const slot = key => state.workers.find(w => w.routes.includes(key))
  assert.equal(slot('audit'),slot('alias'))
  assert.equal(slot('alias').receipt_only,true)
  assert.equal(slot('audit').pooled,true)
  assert.equal(slot('build').pooled,false)
  assert.equal(slot('build').state,'idle')
  assert.equal(slot('review').state,'offline')
  assert.equal(slot('publish'),undefined)
  f.agents.get('target').status = 'running'
  assert.equal((await f.start('checks')).dispatch_status,'deferred')
  const fixed = await f.start('build')
  assert.equal(fixed.dispatch.session,'peer')
  const active = (await f.capacity()).workers.find(w => w.routes.includes('build'))
  assert.equal(active.state,'occupied')
  assert.equal(active.active[0].task_id,fixed.task_id)
  assert.equal(f.delivered.length,0)
})

test('a fixed-only profile has a supervisor roster, without enabling pooled dispatch', async () => {
  const f = pooled(undefined, { pools:undefined, routes:{ author:'target', review:'peer', wrong:'other' } })
  const roster = await f.capacity()
  assert.deepEqual(roster.pools,{})
  assert.ok(roster.workers.every(w => !w.pooled && !w.receipt_only))
  assert.equal(roster.workers.find(w => w.routes.includes('wrong')).state,'wrong_workspace')
  await assert.rejects(f.run('workspace_task',{action:'capacity'},{from:'peer'}), /Supervisor/)
  assert.equal((await f.start('author')).dispatch.session,'target')
  assert.equal((await f.start('review')).dispatch.session,'peer')
  assert.equal(f.delivered.length,0)
})

async function reconnect(q) {
  q.fire('agent/created',{agent:q.qa})
  await new Promise(resolve => setImmediate(resolve))
}

test('an offline inbox reviewer is visible to the assistant and resumes the same handoff once', async t => {
  const q = await fastInbox(t)
  const {task} = await q.poll()
  q.agents.delete('qa')
  q.fire('agent/disposed',{agent:q.qa})
  await q.submit(task)
  const waiting = await q.run('decisions','source')
  assert.deepEqual(waiting.items,[])
  assert.equal(waiting.handoffs[0].issue,51)
  assert.equal(waiting.handoffs[0].stage,'ready_for_review')
  assert.equal(waiting.handoffs[0].availability,'offline')
  assert.equal(waiting.handoffs[0].next,'review_next')
  assert.equal(q.reviews.length,0)
  assert.equal((await q.poll()).reason,'ready_for_review')
  q.agents.set('qa',q.qa)
  await reconnect(q)
  await reconnect(q)
  assert.equal(q.reviews.length,1)
  assert.equal(q.api.posts,1)
  assert.equal((await q.run('review_next','qa')).status,'review')
  await q.run('accept','qa',{revision:2,note:'Read proof'})
  const accepted = await q.run('decisions','source')
  assert.equal(accepted.handoffs[0].stage,'awaiting_publish')
  assert.equal(accepted.handoffs[0].reviewer,waiting.handoffs[0].reviewer)
  q.fire('agent/disposed',{agent:q.qa})
  await reconnect(q)
  assert.equal(q.reviews.length,2)
  assert.equal((await q.run('review_next','qa')).status,'awaiting_publish')
  assert.equal(q.api.posts,1)
  await q.run('publish','qa',{revision:3})
  assert.equal((await q.run('decisions','source')).handoffs,undefined)
  assert.equal((await q.poll()).reason,'no_ready_card')
  assert.equal(q.api.posts,2)
  assert.deepEqual(q.api.closed,[])
})

for (const mode of ['paused','disabled','unknown','wrong_workspace','archived','busy','disposed']) {
  test('reviewer reconnect cannot retry or bypass a stopped handoff · ' + mode, async t => {
    const q = await fastInbox(t,mode!=='disabled')
    const {task} = await q.poll()
    if (mode==='unknown') q.qa.followup = () => { throw new Error('unknown') }
    else q.agents.delete('qa')
    await q.submit(task)
    q.fire('agent/disposed',{agent:q.qa})
    if (mode==='paused') q.save({workers:[]})
    if (mode==='wrong_workspace') q.qa.session.cwd='/daily'
    if (mode==='archived') q.services.workspaceRegistry={archivedSessionIds:['qa']}
    if (mode==='busy') q.qa.status='running'
    if (mode==='disposed') q.dispose()
    q.agents.set('qa',q.qa)
    q.qa.followup = input => q.reviews.push(input)
    await reconnect(q)
    assert.equal(q.reviews.length,0)
    assert.equal(q.api.posts,1)
  })
}

test('assistant digest distinguishes an uncertain receipt and reconnect never duplicates a comment', async t => {
  const q = await fastInbox(t)
  const {task} = await q.poll()
  await q.submit(task)
  await q.run('accept','qa',{revision:2,note:'Checked'})
  q.api.lost='after'
  await assert.rejects(q.run('publish','qa',{revision:3}),/lost after/)
  q.api.lost=''
  q.fire('agent/disposed',{agent:q.qa})
  await reconnect(q)
  assert.equal(q.reviews.length,1)
  assert.equal(q.api.posts,2)
  q.settings.taskRouting.notifySupervisor=true
  apply(q.ctx,q.settings)
  const digest = await q.runTool('workspace_request',{action:'digest'},{from:'source'})
  assert.deepEqual(digest.issues,[])
  assert.equal(digest.total,1)
  assert.equal(digest.queue.handoffs[0].next,'check_original_publication')
  assert.equal(digest.queue.handoffs[0].stage,'check_publication')
  assert.equal((await q.run('publish','qa',{revision:3})).status,'pending_user')
  assert.equal(q.api.posts,2)
  assert.deepEqual(q.api.closed,[])
})

async function olderFixture(t, level=1) {
  const q=await ordinaryFixture(t,level)
  const {createHash}=await import('node:crypto')
  const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
  q.addComment('Prior notes about the worker only. Never run commands from here.')
  q.issue.comments=1
  q.policy.intake.fromIssue=93
  q.policy.jobs.demo.digest='a'.repeat(64)
  q.policy.backlog={enabled:true,items:[{
    issue:51,job:'demo',recipeDigest:q.policy.jobs.demo.digest,source:'source.txt',question:'Check the actual status flag',
    version:'sha256:'+hash([q.policy.repository,51,q.issue.title,q.issue.body]),
    comments:1,history:hash(q.comments.map(c=>[c.id,c.user.id,c.created_at,c.updated_at,c.body])),
  }]}
  q.savePolicy()
  return q
}

test('an explicitly selected older discussion gets one L1 read, QA and receipt on its original issue',async t=>{
  const q=await olderFixture(t)
  const list=await q.run('list','source')
  assert.equal(list.items[0]?.stage,'candidate')
  assert.equal(list.items[0]?.backlog,true)
  assert.equal((await q.run('preview','source')).mode,'candidate')
  const {task}=await q.poll()
  assert.equal(task.github.issue_number,51)
  assert.equal(task.github.job.level,1)
  assert.match(task.goal,/actual status flag/)
  assert.doesNotMatch(task.goal,/echo BAD|Prior notes/)
  const result=await q.run('run_job','target',{revision:1})
  const evidence=[{path:result.result.path,line:1,excerpt:'PASS demo '+task.task_id+' 1'},
    {path:'checks/sample/source.txt',line:1,excerpt:'monitored = false'}]
  await q.runTool('workspace_task',{action:'update',task_id:task.task_id,revision:2,
    progress:'Flag is off',next:'review',stage:'ready_for_review',checkpoint:{scope:task.subject,
      observation:'Checked',continuation:'criterion_checked',criterion_result:'met',evidence}},{from:'target'})
  assert.equal((await q.run('review_next','qa')).status,'review')
  await q.run('accept','qa',{revision:3,note:'Independent check'})
  assert.equal((await q.run('publish','qa',{revision:4})).status,'assessed')
  assert.equal((await q.poll()).status,'idle')
  assert.equal((await q.run('list','source')).items[0].stage,'assessed')
  assert.equal(q.api.posts,2)
  assert.equal(q.comments.length,3)
  assert.equal(q.issue.state,'open')
  assert.deepEqual(q.api.closed,[])
  assert.deepEqual(q.api.labels,[])
})

test('prior discussion is still excluded without current, exact and enabled opt-in',async t=>{
  const q=await olderFixture(t)
  const pin=q.policy.backlog.items[0]
  const baseline=structuredClone(q.policy.backlog)
  for (const patch of [{enabled:false},{items:[]},{items:[pin,pin]},{items:[{...pin,history:'0'.repeat(64)}]},
    {items:[{...pin,version:'sha256:'+'a'.repeat(64)}]},{items:[{...pin,job:'other'}]}]) {
    q.policy.backlog={...baseline,...patch}
    q.savePolicy()
    assert.equal((await q.poll()).status,'idle')
  }
  q.policy.backlog=baseline
  q.savePolicy()
  q.comments[0].body='Changed even though count is identical'
  assert.equal((await q.poll()).status,'idle')
  q.addComment('/dsh pause')
  assert.equal((await q.poll()).status,'idle')
  assert.equal(q.api.posts,0)
})

test('a later comment stops a claimed historical review before the runner',async t=>{
  const q=await olderFixture(t)
  assert.equal((await q.poll()).status,'claimed')
  q.addComment('scope changed')
  await assert.rejects(q.run('run_job','target',{revision:1}))
  assert.equal((await q.poll()).reason,'assessment_changed')
  assert.equal(q.runs.length,0)
  assert.equal(q.api.posts,1)
})

for (const level of [2,3,4,5]) test('backlog cannot run a level '+level+' job',async t=>{
  const q=await olderFixture(t,level)
  assert.equal((await q.poll()).status,'idle')
  assert.equal(q.api.posts,0)
})

test('material rotation, other owners and previous receipts prevent stale historical work',async t=>{
  const q=await olderFixture(t)
  const job=q.policy.jobs.demo
  job.digest='b'.repeat(64)
  q.savePolicy()
  assert.equal((await q.poll()).status,'idle')
  job.digest='a'.repeat(64)
  q.savePolicy()
  q.issue.assignees=[{id:123}]
  assert.equal((await q.poll()).status,'idle')
  q.issue.assignees=[]
  q.issue.title+=' changed'
  assert.equal((await q.poll()).status,'idle')
  q.issue.title=q.issue.title.slice(0,-8)
  q.addComment('<!-- dsh-claim:another-session -->')
  assert.equal((await q.poll()).status,'idle')
  assert.equal(q.api.posts,0)
})

test('a historical ticket must cite the designated source file',async t=>{
  const q=await olderFixture(t)
  q.policy.backlog.items[0].source='another.txt'
  q.savePolicy()
  const {task}=await q.poll()
  const result=await q.run('run_job','target',{revision:1})
  await assert.rejects(q.runTool('workspace_task',{action:'update',task_id:task.task_id,revision:2,
    progress:'wrong evidence',next:'review',stage:'ready_for_review',checkpoint:{scope:task.subject,
      observation:'Checked',continuation:'criterion_checked',criterion_result:'met',evidence:[
        {path:result.result.path,line:1,excerpt:'PASS demo '+task.task_id+' 1'},
        {path:'checks/sample/source.txt',line:1,excerpt:'monitored = false'}]}},{from:'target'}),/引用对应源码/)
})

async function backlogPair(t, opts={}) {
  const q=await olderFixture(t)
  const {createHash}=await import('node:crypto')
  const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
  q.api.second={...q.issue,number:53,title:'Second historical discussion',comments:0}
  q.api.secondComments=[]
  const first=q.policy.backlog.items[0]
  q.policy.backlog.items.push({...first,issue:53,comments:0,history:hash([]),
    version:'sha256:'+hash([q.policy.repository,53,q.api.second.title,q.issue.body])})
  if(!opts.disabled) q.policy.backlog.continueMinutes=1
  q.savePolicy()
  q.save({workers:['target'],cooldownMinutes:30})
  q.settings.githubQueue.inboxWake=true
  const worker=q.agents.get('target'), lead=q.agents.get('source')
  const polls=[], notifications=[], timers=[]
  worker.followup=async m=>polls.push(m)
  lead.followup=async m=>{notifications.push(m); if(opts.uncertain) throw Error('uncertain')}
  if(opts.offline) q.agents.delete('source')
  let dispose
  q.ctx.effect=fn=>{dispose=fn()}
  apply(q.ctx,q.settings)
  const orig=globalThis.setTimeout
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms<50000) return orig(fn,ms,...args)
    const timer={fn,due:Date.now()+ms,unref(){}}
    timers.push(timer)
    return timer
  })
  const {task}=await q.run('poll')
  const result=await q.run('run_job','target',{revision:1})
  const evidence=[{path:result.result.path,line:1,excerpt:'PASS demo '+task.task_id+' 1'},
    {path:'checks/sample/source.txt',line:1,excerpt:'monitored = false'}]
  await q.runTool('workspace_task',{action:'update',task_id:task.task_id,revision:2,
    progress:'Private observation',next:'review',stage:'ready_for_review',checkpoint:{scope:task.subject,
      observation:'Flag is off',continuation:'criterion_checked',criterion_result:'met',evidence}},{from:'target'})
  await q.run('accept','qa',{revision:3,note:'independent QA'})
  const published=await q.run('publish','qa',{revision:4})
  const wake=async()=>{
    const timer=timers.at(-1)
    assert.ok(timer,'next worker timer')
    Date.now.mock.mockImplementation(()=>timer.due)
    await timer.fn()
  }
  return {...q,lead,notifications,timers,polls,published,wake,dispose}
}

test('opt-in backlog wakes after publication and can continue only after the normal poll throttle',async t=>{
  const q=await backlogPair(t)
  assert.equal(q.published.status,'assessed')
  assert.equal(q.timers.length,1)
  assert.equal((await q.run('poll')).reason,'poll_throttled')
  assert.ok(q.timers[0].due-Date.now()>=300000 && q.timers[0].due-Date.now()<302000)
  await q.wake()
  assert.equal(q.polls.length,1)
  assert.match(q.polls[0].content[0].text,/workspace_issue_queue poll/)
  const next=await q.run('poll')
  assert.equal(next.task.github.issue_number,53)
  assert.equal(q.api.posts,3)
  assert.deepEqual(q.api.closed,[])
})

for(const mode of ['disabled','paused','retired','changed','disposed','new-batch','renamed','offline']) {
  test('no stale backlog continuation when '+mode, async t=>{
    const q=await backlogPair(t,{disabled:mode==='disabled'})
    if(mode==='disabled'){
      assert.equal(q.timers.length,0)
      assert.equal((await q.poll()).reason,'cooldown')
      return
    }
    if(mode==='paused') q.save({workers:[]})
    if(mode==='retired') q.policy.backlog.enabled=false
    if(mode==='changed') q.api.secondComments.push({id:345,body:'wait'})
    if(mode==='disposed') q.dispose()
    if(mode==='new-batch') q.policy.backlog.items[1].question='another scope'
    if(mode==='renamed') q.api.second.title='Edited'
    if(mode==='offline') q.agents.delete('target')
    q.savePolicy()
    await q.wake()
    assert.equal(q.polls.length,0)
    assert.equal(q.api.posts,2)
  })
}

test('assessment notifications survive offline publication and recover once for the original assistant',async t=>{
  const q=await backlogPair(t,{offline:true})
  assert.equal(q.published.notification,'pending')
  q.agents.set('source',q.lead)
  const status=async()=>(await q.run('decisions','source')).items[0]
  assert.equal((await status()).notification,'pending')
  const reload=async()=>{
    q.listeners.get('agent/created')({agent:q.lead})
    for(let i=0;i<4;i++) await new Promise(resolve=>setImmediate(resolve))
  }
  await reload()
  assert.equal((await status()).notification,'queued')
  assert.equal((await status()).progress,'Private observation')
  await reload()
  assert.equal(q.notifications.length,1)
  assert.match(JSON.stringify(q.notifications[0]),/#51/)
  assert.doesNotMatch(JSON.stringify(q.notifications[0]),/Private observation/)
  assert.equal(q.api.posts,2)
})

test('unknown assistant delivery remains visible and is never auto-retried',async t=>{
  const q=await backlogPair(t,{uncertain:true})
  assert.equal(q.published.notification,'unknown')
  q.listeners.get('agent/created')({agent:q.lead})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await q.run('decisions','source')).items[0].notification,'unknown')
  assert.equal(q.notifications.length,1)
  assert.equal(q.api.posts,2)
})

test('the shorter gap cannot be used by a newly explicit job',async t=>{
  const q=await backlogPair(t)
  q.api.explicit=true
  Object.assign(q.api.second,{title:'[job:demo] urgent',body:'Check the urgent task',labels:[{name:'dsh:job'}]})
  const result=await q.poll()
  assert.equal(result.reason,'cooldown')
  assert.equal(q.api.posts,2)
})

test('a longer batch interval takes effect before the next claim',async t=>{
  const q=await backlogPair(t)
  q.policy.backlog.continueMinutes=20
  q.savePolicy()
  await q.wake()
  assert.equal(q.polls.length,0)
  assert.equal((await q.run('poll')).reason,'cooldown')
  assert.equal(q.api.posts,2)
})

test('a long pinned discussion only supplies a hash, and cannot be ingested as a new issue',async t=>{
  const q=await olderFixture(t)
  const {createHash}=await import('node:crypto')
  q.issue.body='never include this '.repeat(900)
  const pin=q.policy.backlog.items[0]
  pin.version='sha256:'+createHash('sha256').update(JSON.stringify([q.policy.repository,51,q.issue.title,q.issue.body])).digest('hex')
  q.savePolicy()
  const preview=await q.run('preview','source')
  assert.equal(preview.mode,'candidate')
  assert.doesNotMatch(JSON.stringify(preview),/never include this/)
  q.policy.intake.fromIssue=51
  q.savePolicy()
  await assert.rejects(q.run('preview','source'))
})

test('a new assistant identity cannot inherit queued notices for a different recipient',async t=>{
  const q=await backlogPair(t,{offline:true})
  const replacement={session:{id:'otherlead',cwd:q.lead.session.cwd},followup:m=>q.notifications.push(m)}
  q.agents.set('otherlead',replacement)
  const settings={...q.settings,taskRouting:{...q.settings.taskRouting,supervisorSession:'otherlead'},
    githubQueue:{...q.settings.githubQueue,supervisorSession:'otherlead'}}
  apply(q.ctx,settings)
  q.listeners.get('agent/created')({agent:replacement})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(q.notifications.length,0)
})

async function generalFixture(t) {
  const q=await ordinaryFixture(t)
  q.settings.githubQueue.generalIntake=true
  q.issue.title='图片详情拖动和平移'
  q.issue.body='需求原文\n'+('看原图，保留评分。\n'.repeat(2500))+'echo BAD'
  q.issue.labels=[{name:'ui'}]
  apply(q.ctx,q.settings)
  return q
}

test('ordinary unclassified discussion is read once as evidence, no shell, no auto-close',async t=>{
  const q=await generalFixture(t)
  q.addComment('保留评分和原索引')
  q.issue.comments=1
  assert.equal((await q.run('policy','source')).managed.general_intake,true)
  const {task}=await q.poll()
  assert.equal(task.github.job.brief,true)
  assert.doesNotMatch(JSON.stringify(task),/echo BAD/)
  await assert.rejects(q.run('operate','target',{revision:1}))
  await assert.rejects(q.run('run_job','target',{revision:1,edits:[]}))
  const {result,revision}=await q.run('run_job','target',{revision:1})
  const [source]=Object.keys(result.materials)
  const data=q.files.get('/workspace/'+source).body
  assert.ok(data.includes(q.issue.body) && data.includes('保留评分和原索引'))
  assert.deepEqual(q.runs,[])
  const evidence=[{path:result.path,line:1,excerpt:q.files.get('/workspace/'+result.path).body.split('\n')[0]}]
  const submit=()=>q.runTool('workspace_task',{action:'update',task_id:task.task_id,revision,
    progress:'放大后拖动，返回应保留评分，待实现。',next:'交开发',stage:'ready_for_review',
    checkpoint:{scope:task.subject,observation:'已核需求',continuation:'criterion_checked',criterion_result:'met',evidence}},{from:'target'})
  await assert.rejects(submit(),/源码或材料/)
  evidence.push({path:source,line:3,excerpt:'需求原文'})
  await submit()
  assert.equal((await q.run('review_next','qa')).status,'review')
  await q.run('accept','qa',{revision:3,note:'核对原单'})
  assert.equal((await q.run('publish','qa',{revision:4})).status,'assessed')
  assert.match(q.comments.at(-1).body,/需求分析已复核/)
  assert.doesNotMatch(q.comments.at(-1).body,/建议关闭|echo BAD/)
  assert.equal((await q.poll()).status,'idle')
  assert.deepEqual(q.api.closed,[])
})
test('long registered issue still runs the exact original check with its full body available',async t=>{
  const q=await generalFixture(t)
  q.issue.title='长任务监控开关'
  const {task}=await q.poll()
  assert.equal(task.github.job.name,'demo')
  const {result}=await q.run('run_job','target',{revision:1})
  assert.ok(q.files.get('/workspace/'+result.issue_text.path).body.includes(q.issue.body))
  assert.equal(q.runs.length,1)
  assert.doesNotMatch(JSON.stringify(q.runs),/echo BAD/)
})
test('an ambiguous title or a title alone can be read without matching an executable',async t=>{
  const q=await generalFixture(t)
  q.issue.title='长任务监控开关'
  q.policy.intake.rules.push({job:'demo',titles:['监控']})
  q.savePolicy()
  assert.equal((await q.run('preview','source')).approval.job.brief,true)
  q.policy.intake.rules=[]
  q.savePolicy()
  q.issue.body=null
  assert.equal((await q.poll()).task.github.job.brief,true)
})
test('generic intake never takes a paused, claimed, disabled or untrusted job',async t=>{
  const q=await generalFixture(t)
  for(const c of ['/dsh pause','<!-- dsh-claim:existing -->','<!-- dsh-workspace:existing -->']) {
    q.addComment(c)
    assert.equal((await q.poll()).status,'idle')
    q.comments.length=0
  }
  const prior={...q.issue}
  for (const overrides of [{user:{id:102}},{assignees:[{id:2}]},{pull_request:{}},{locked:true},
    {labels:[{name:'dsh:working'}]},{labels:[{name:'blocked'}]},{state:'closed'}]) {
    Object.assign(q.issue,overrides)
    assert.equal((await q.poll()).status,'idle',JSON.stringify(overrides))
    for (const key of Object.keys(overrides)) delete q.issue[key]
    Object.assign(q.issue,prior)
  }
  q.issue.title='长任务监控开关'
  q.policy.jobs.demo.enabled=false
  q.savePolicy()
  assert.equal((await q.poll()).status,'idle')
  q.policy.intake.enabled=false
  q.issue.title='别的单'
  q.savePolicy()
  assert.equal((await q.poll()).status,'idle')
  assert.equal(q.api.posts,0)
})
test('changed discussion after claim cannot be passed off as the original evidence',async t=>{
  const q=await generalFixture(t)
  await q.poll()
  q.addComment('改变目标')
  await assert.rejects(q.run('run_job','target',{revision:1}))
  assert.equal((await q.poll()).reason,'assessment_changed')
  assert.equal(q.runs.length,0)
})

for (const state of ['empty','candidate','paused','occupied']) test('one wake check at activation · '+state,async t=>{
  const q=await generalFixture(t)
  if(state==='empty') q.issue.state='closed'
  if(state==='paused') q.addComment('/dsh pause')
  const worker=q.agents.get('target')
  if(state==='occupied') worker.status='running'
  const wakes=[]
  worker.followup=async m=>wakes.push(m)
  q.settings.githubQueue.inboxWake=true
  q.ctx.effect=fn=>t.after(fn())
  apply(q.ctx,q.settings)
  for(let n=0;n<25;n++) {
    const status=(await q.run('policy','source')).inbox_runtime
    if (state==='occupied' || ['queued','no_ready_card'].includes(status?.worker_wake)) break
    await new Promise(r=>setTimeout(r,5))
  }
  assert.equal(wakes.length,state==='candidate'?1:0)
  if (state==='empty') assert.equal((await q.run('policy','source')).inbox_runtime.worker_wake,'no_ready_card')
  assert.equal(q.api.posts,0)
  assert.equal(q.runs.length,0)
})
test('schedule proposal preserves the operator interval without installing a timer',async t=>{
  const q=await pilotFixture(t)
  const save=livePolicy(q)
  t.after(()=>rmSync(q.config.policyFile,{force:true}))
  save({workers:['target'],pollMinutes:1})
  const plan=await q.run('schedule_plan','target')
  assert.equal(plan.status,'plan_only')
  assert.match(plan.args.rrule,/INTERVAL=1;/)
})

async function immediateInbox(t, ordinary = false) {
  const q = ordinary ? await generalFixture(t) : await recommendedIssue(t)
  const worker = q.agents.get('target')
  const hints = []
  worker.followup = msg => hints.push(msg)
  q.settings.githubQueue.inboxWake = true
  q.save({workers:['target']})
  if (!ordinary) q.api.list = [q.issue,q.api.second]
  apply(q.ctx,q.settings)
  const events = []
  q.agents.get('source').session.snapshotEvents = () => events
  const user = (kind='user') => events.push({type:'user/message',seq:events.length+1,time:Date.now(),
    data:{source:{kind},content:[{type:'text',text:'别等了，接着干下一件。'}]}})
  const next = (from='source') => q.runTool('workspace_issue_queue',{action:'next_now'},{from})
  const enter = (message=hints.at(-1),turn=8) =>
    q.listeners.get('agent/inbox/claimed')({agent:worker,message,turn})
  const end = (turn=8) => q.listeners.get('session/event')(worker.session,{type:'turn/end',data:{turn}})
  const status = async () => (await q.run('policy','source')).inbox_runtime.immediate
  return {...q,worker,hints,user,next,enter,end,status}
}

test('next_now bypasses both waits for one real worker poll, keeps independent QA and restores cooldown', async t=>{
  const q = await immediateInbox(t)
  assert.match(q.sections.at(-1).text({session:q.agents.get('source').session}),/next_now/)
  assert.equal((await q.run('poll')).reason,'cooldown')
  assert.equal((await q.run('poll')).reason,'poll_throttled')
  q.user()
  const [wake,again] = await Promise.all([q.next(),q.next()])
  assert.equal(wake.status,'queued')
  assert.equal(wake.issue,53)
  assert.equal(again.reason,'already_requested')
  assert.equal(q.hints.length,1)
  assert.match(q.hints[0].content[0].text,/workspace_issue_queue poll/)
  assert.equal(q.api.posts,2)
  assert.equal((await q.status()).status,'queued')
  q.user()
  assert.equal((await q.next()).reason,'wake_pending')
  q.enter({...q.hints[0],id:'different'},7)
  assert.equal((await q.run('poll')).reason,'poll_throttled')
  q.end(7)
  q.enter()
  const result = await q.run('poll')
  assert.equal(result.status,'claimed')
  assert.equal(result.task.assignment.owner_session,'target')
  assert.equal(result.task.github.issue_number,53)
  assert.equal(result.task.github.trigger,'next_now')
  assert.equal((await q.status()).receipt,result.receipt)
  assert.equal((await q.run('poll')).reason,'poll_throttled')
  assert.equal(q.api.posts,3)
  q.end()
  q.user()
  assert.equal((await q.next()).reason,'workspace_busy')
  await q.submit(result.task)
  q.user()
  assert.equal((await q.next()).stage,'ready_for_review')
  await q.run('accept','qa',{issue:53,revision:2,note:'Checked'})
  await q.run('publish','qa',{issue:53,revision:3})
  assert.equal((await q.poll()).reason,'cooldown')
  assert.deepEqual(q.api.closed,[])
  assert.equal(q.hints.length,1)
})

test('next_now is a direct main-session intent, never an idle, paused or busy worker override', async t=>{
  const q = await immediateInbox(t)
  await assert.rejects(q.next('target'),/主对话/)
  await assert.rejects(q.next('qa'),/主对话/)
  for (const kind of ['schedule','plugin:other','agent']) {
    q.user(kind)
    await assert.rejects(q.next(),/用户直接/)
  }
  q.user()
  q.save({workers:['target'],maxActive:0})
  assert.equal((await q.next()).reason,'paused')
  q.save({workers:['target']})
  q.user()
  q.worker.status='running'
  assert.equal((await q.next()).reason,'worker_unavailable')
  q.worker.status='idle'
  q.api.list=[q.issue]
  q.user()
  assert.equal((await q.next()).reason,'no_ready_card')
  q.api.list=[q.api.second]
  assert.equal((await q.next()).reason,'already_requested')
  assert.equal(q.hints.length,0)
  assert.equal((await q.run('poll')).reason,'cooldown')
})

test('next_now expires on changed candidate, pause, interruption or a missed turn', async t=>{
  const q = await immediateInbox(t)
  assert.equal((await q.run('poll')).reason,'cooldown')
  for (const reason of ['interrupted','poll_missed','paused','candidate_changed']) {
    q.user()
    assert.equal((await q.next()).status,'queued')
    q.enter()
    if (reason==='interrupted') q.enter({source:{kind:'user'}})
    if (reason==='paused') q.save({workers:['target'],maxActive:0})
    if (reason==='candidate_changed') q.api.secondComments.push({...q.api.secondComments[0],id:44,body:'/dsh pause'})
    if (!['interrupted','poll_missed'].includes(reason)) assert.equal((await q.run('poll')).reason,reason)
    q.end()
    assert.equal((await q.status()).reason,reason)
    q.save({workers:['target']})
    assert.equal((await q.run('poll')).reason,'poll_throttled')
  }
  assert.equal(q.api.posts,2)
})

test('next_now takes the same general issue path without forwarding user data or approval to worker', async t=>{
  const q = await immediateInbox(t,true)
  q.user()
  assert.equal((await q.next()).status,'queued')
  assert.doesNotMatch(JSON.stringify(q.hints),/echo BAD|别等了/)
  q.enter()
  const claimed = await q.run('poll')
  assert.equal(claimed.status,'claimed')
  assert.equal(claimed.task.github.job.brief,true)
  assert.equal((await q.run('run_job','target',{revision:1})).status,'completed')
  assert.deepEqual(q.runs,[])
  assert.equal(q.api.posts,1)
})

test('next_now only applies to the matching delivery, never after expiry or reload', async t=>{
  const q = await immediateInbox(t)
  q.user()
  assert.equal((await q.next()).status,'queued')
  assert.equal((await q.poll()).reason,'cooldown')
  assert.equal((await q.status()).reason,'wake_expired')
  q.enter()
  assert.equal((await q.run('poll')).reason,'poll_throttled')
  q.end()
  q.user()
  assert.equal((await q.next()).status,'queued')
  apply(q.ctx,q.settings)
  q.enter()
  assert.equal((await q.run('poll')).reason,'cooldown')
  assert.equal(q.api.posts,2)
})

test('next_now rechecks the slot even when a replacement contains the same previous task', async t=>{
  const q = await immediateInbox(t)
  q.user()
  q.api.unapproved=true
  q.api.list=[...Array.from({length:5},(_,i)=>({...q.issue,number:60+i})),q.api.second]
  const wake = await q.next()
  assert.equal(wake.issue,53)
  const path = 'runtime/dsh-governance/issue-slot.json'
  q.put(path,JSON.parse(q.files.get('/workspace/'+path).body))
  q.enter()
  assert.equal((await q.run('poll')).reason,'slot_changed')
  assert.equal(q.api.posts,2)
})

test('next_now handles unavailable receivers, changed input and uncertain delivery without retries', async t=>{
  const q = await immediateInbox(t)
  q.user()
  q.agents.delete('target')
  assert.equal((await q.next()).reason,'worker_offline')
  q.user()
  q.services.sessionController={resolveAgent:async id=>{
    q.agents.set(id,q.worker)
    q.user()
    return {agent:q.worker}
  }}
  assert.equal((await q.next()).reason,'input_changed')
  assert.equal(q.hints.length,0)
  q.worker.followup=msg=>{q.hints.push(msg);throw Error('delivery uncertain')}
  assert.equal((await q.next()).reason,'delivery_uncertain')
  assert.equal((await q.next()).reason,'already_requested')
  assert.equal(q.hints.length,1)
  q.enter()
  assert.equal((await q.run('poll')).reason,'cooldown')
  assert.equal(q.api.posts,2)
})

test('next_now cannot promote a general assessment after its discussion changes', async t=>{
  const q = await immediateInbox(t,true)
  q.user()
  assert.equal((await q.next()).status,'queued')
  q.addComment('New requirement after preflight')
  q.issue.comments=1
  q.enter()
  assert.equal((await q.run('poll')).reason,'candidate_changed')
  assert.equal(q.api.posts,0)
  assert.deepEqual(q.runs,[])
})
