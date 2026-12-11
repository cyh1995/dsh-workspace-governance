import { readWorkspaceTask, TRIAL_ID } from './tasks.mjs'
import { jsonTool, workspaceFiles } from './workspace.mjs'

const ACTIONS = new Set(['preview', 'status', 'fetch', 'run', 'collect'])
const EFFECTS = new Set(['fetch', 'run'])
const GATE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u
const PROMPT_ID = /^[a-zA-Z0-9_-]{1,100}$/u
const MAX_STDOUT = 128 * 1024

function parseOutput(result) {
  if (result.stdout?.truncated) return null
  const stdout = result.stdout?.text?.trim() ?? ''
  const json = stdout.startsWith('{') ? stdout : stdout.slice(stdout.indexOf('\n{') + 1)
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

export function comfyTrialTool(ctx, workspaceRoot, python, validateIssueExecution) {
  async function boundTrial(args, exec) {
    const files = await workspaceFiles(ctx, workspaceRoot, exec)
    const { record } = await readWorkspaceTask(ctx, files, args.task_id, exec.signal)
    const trialId = record.links?.trial_id
    if (typeof trialId !== 'string' || !TRIAL_ID.test(trialId)) {
      throw new Error('先在 workspace_task.links.trial_id 绑定本地试验。')
    }
    return { files, trialId, record }
  }

  async function plan(args, exec, operation) {
    if (!EFFECTS.has(operation) || typeof args.gate_task_id !== 'string' || !GATE_ID.test(args.gate_task_id)) {
      throw new Error('请提供本次试验对应的 gate_task_id 和操作。')
    }
    const { files, trialId, record } = await boundTrial(args, exec)
    if (EFFECTS.has(args.action) && record.assignment &&
      (record.assignment.owner_session !== exec.agent.session.id || !record.assignment.claimed_at)) {
      throw new Error('已派单试验由指定执行会话领取后执行。')
    }
    if (EFFECTS.has(args.action) && record.github) {
      if (!validateIssueExecution) throw new Error('需要启用原工作单队列后再提交受管试验。')
      await validateIssueExecution(record, exec)
    }
    const path = `runtime/gates/${args.gate_task_id}.json`
    const { content, sha256 } = await files.read(path)
    const gate = JSON.parse(content)
    if (gate.task_id !== args.gate_task_id || gate.trial_id !== trialId || gate.project_task_id !== record.task_id) {
      throw new Error('闸门文件的 task_id、trial_id 和 project_task_id 必须与本次试验一致。')
    }
    if (args.action !== 'preview' && args.gate_sha256 !== sha256) {
      throw new Error('闸门文件已变动或缺少预览哈希。先重新执行 preview。')
    }
    const details = { path, gate_sha256: sha256, action: operation,
      task_id: record.task_id, trial_id: trialId }
    if (operation === 'fetch') {
      if (gate.phase !== 'acquisition' || !gate.downloads?.length || !gate.permission?.scope?.includes('download')) {
        throw new Error('下载必须使用独立的 acquisition 闸门。')
      }
      details.downloads = gate.downloads.map(({ name, kind, revision, channel, url, redirect_hosts, max_bytes,
        sha256: digest, git_blob_sha1 }) => ({
        name, kind, revision, channel, url, redirect_hosts, max_bytes, sha256: digest, git_blob_sha1,
      }))
      details.total_max_bytes = details.downloads.reduce((total, file) => total + file.max_bytes, 0)
    } else {
      if (gate.phase === 'acquisition' || gate.gpu?.allowed !== true || !gate.permission?.scope?.includes('gpu')) {
        throw new Error('提交必须使用独立的 GPU 闸门。')
      }
      details.gpu = { port: gate.gpu.port, input_root: gate.gpu.input_root, output_root: gate.gpu.output_root }
      details.workflow = { path: gate.workflow?.path, sha256: gate.workflow?.sha256 }
    }
    return { files, trialId, details }
  }

  async function approvalDetails(args, exec) {
    const { details } = await plan(args, exec, args.action)
    const files = details.downloads?.slice(0, 3).map(file =>
      `${String(file.name).slice(0, 80)}@${String(file.revision).slice(0, 24)} [${String(file.channel).slice(0, 45)}]`
    ).join('，')
    const action = args.action === 'fetch'
      ? `下载 ${details.downloads.length} 项，最多 ${details.total_max_bytes} 字节（${files}${details.downloads.length > 3 ? '，其余见预览' : ''}）`
      : `提交 1 次 GPU（本机端口 ${details.gpu.port}，图 SHA-256 ${details.workflow.sha256}）`
    return `${action} · 试验 ${details.trial_id} · ${details.path} · 审批清单 SHA-256 ${details.gate_sha256}`
  }

  const tool = jsonTool({
    name: 'workspace_comfy_trial',
    description: '读取真实试验状态，预览批准清单，或经宿主审批执行一次下载或测试提交。collect 只查询已提交试验并保存回执。',
    properties: {
      action: { type: 'string', enum: [...ACTIONS] },
      task_id: { type: 'string', description: 'workspace_task 的任务 ID' },
      operation: { type: 'string', enum: [...EFFECTS], description: 'preview 时选择 fetch 或 run' },
      gate_task_id: { type: 'string', description: 'runtime/gates 中使用的任务文件名，不带 .json' },
      gate_sha256: { type: 'string', description: 'preview 返回的清单 SHA-256，用于 fetch 或 run' },
      prompt_id: { type: 'string', description: 'collect 时用于恢复断线后的已确认 prompt_id' },
    },
    required: ['action', 'task_id'],
    async execute(args, exec) {
      if (!ACTIONS.has(args.action)) throw new Error('未知的试验操作。')
      if (args.action === 'preview') return (await plan(args, exec, args.operation)).details
      const managed = EFFECTS.has(args.action)
      const { files, trialId, details } = managed
        ? await plan(args, exec, args.action) : await boundTrial(args, exec)
      const shell = ctx.get('shell')
      const policy = ctx.get('sandboxPolicy')?.resolve({ session: exec.agent.session })
      const modes = args.action === 'status' ? ['read-only', 'workspace-write', 'danger-full-access']
        : ['workspace-write', 'danger-full-access']
      if (!shell?.resolve || !shell?.execute || !modes.includes(policy?.mode)) {
        throw new Error('当前 profile 没有适用的 shell 或工作区权限。')
      }
      const argv = [python, '-B', '-E', '-s', '-X', 'utf8', 'tools/workflow_trial.py', args.action, trialId]
      if (managed) {
        argv.push('--task', details.path, '--task-sha256', details.gate_sha256,
          '--project-task-id', details.task_id)
      }
      if (args.prompt_id !== undefined) {
        if (args.action !== 'collect' || typeof args.prompt_id !== 'string' || !PROMPT_ID.test(args.prompt_id)) {
          throw new Error('prompt_id 仅能用于恢复 collect，且必须是已核对的 ID。')
        }
        argv.push('--prompt-id', args.prompt_id)
      }
      exec.signal.throwIfAborted()
      const spec = shell.resolve({ command: argv.join(' '), workdir: files.cwd, sandboxPolicy: policy,
        signal: exec.signal, stdoutMaxBytes: MAX_STDOUT, timeoutMs: args.action === 'fetch' ? 1_800_000 : 90_000 })
      const result = await (await shell.execute(spec)).result()
      const report = parseOutput(result)
      const response = { task_id: args.task_id, trial_id: trialId, exit_code: result.exitCode,
        timed_out: result.timedOut === true, aborted: result.aborted === true }
      if (result.aborted || result.timedOut || result.exitCode !== 0 && !report?.status) {
        return { ...response, status: args.action === 'run' ? 'check_receipt' : 'blocked',
          detail: result.stderr?.text?.trim() || '查看试验状态和实际进程结果，再决定是否继续。' }
      }
      if (!report?.status) throw new Error('试验脚本未返回可识别的状态，先查看实际回执。')
      if (report.project_task_id && report.project_task_id !== args.task_id) {
        throw new Error('试验回执属于另一个项目任务。')
      }
      return { ...response, ...report }
    },
  })
  async function review(record, exec) {
    const status = await tool.execute({ action: 'status', task_id: record.task_id }, exec)
    if (status.status !== 'rendered' || status.project_task_id !== record.task_id ||
        !status.prompt_id || !status.artifacts?.length || !status.evidence?.result) {
      throw new Error('该项目任务缺少匹配的试验产物回执。先按同一个任务 ID 收集并核对成品。')
    }
    return { trial_id: status.trial_id, prompt_id: status.prompt_id,
      result_path: status.evidence.result, artifacts: status.artifacts.length }
  }
  return { tool, approvalDetails, review }
}
