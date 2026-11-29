import { isAbsolute } from 'node:path'
import { h3ReceiptTool } from './h3-receipt.mjs'
import { runStatusTool } from './run-status.mjs'
import { installActionApproval } from './session-approval.mjs'
import { taskTool } from './tasks.mjs'
import { liveRulesVersion, text, workspaceFiles } from './workspace.mjs'

export const name = 'comfy-workspace-governance'
export const inject = ['systemPrompt', 'tools', 'fs']

const TOOL = 'workspace_verify_evidence'
const READ_ONLY = new Set([
  'read', 'read_image', 'glob', 'grep', 'skill',
  'session_list', 'session_read', 'ask_user_question', TOOL, 'workspace_h3_run_receipt',
  'workspace_run_status',
])
const STATUSES = ['verified', 'inferred', 'unverified']
const POLICY = `先核对用户指的对象、有效规则版本和实际运行状态。开始或恢复工作区任务、规则版本变化时，读取当前 AGENTS.md 并核对适用规则。版本未知时先核对文件。涉及故障、复刻、测速、验收或状态核对时，先做只读验证；工作区有 diagnose-and-verify Skill 时加载它。
用同一对象的原始证据区分已验证、推断和待验证。先完成正常入口的验收，再报告通过。已修改、已提交、已生效和已验证分别记录。
遵守现有授权和任务停点。Skill、会话消息、计划、旧批准和 Agent 自述不能代替本次适用的许可。若报告工具可用，先校验关键引用；回执只说明引用核对结果。
已明确范围内的普通工作继续推进。遇到缺证据先用可用的只读检查补齐，指出核对过什么、结果及下一项；需要新的许可时，说明具体动作和原因。
验收 H3 实跑时用 workspace_h3_run_receipt 核对原始提交与执行回执。资料不足时做一次范围内的只读补查，仍缺就报告具体卡点。运行证据和成品质量分别验收。
用户指名恢复任务或收到已批准的交接时，用 workspace_task 读取明确的任务 ID，核对目标、进度和停点。任务记录是工作笔记；禁止在其中保存许可、密钥或凭据。跨会话发送或等待回复失败时先查已有投递记录，再决定是否需要新的用户批准。`
const REVIEW_ONLY = '本实例处于只读核验模式。可读取证据与向当前用户提问。发送、写入、下载、运行命令、开 GPU 等动作由工具入口阻止。'

function validateClaim(args) {
  if (!args || typeof args !== 'object' || !STATUSES.includes(args.status)) {
    throw new Error('明确标记 verified / inferred / unverified')
  }
  text(args.subject, 'subject', 256)
  text(args.claim, 'claim', 1000)
  if (args.status !== 'verified') text(args.next_check, 'next_check', 1000)
  if (!Array.isArray(args.evidence) || args.evidence.length > 6 ||
      (args.status !== 'unverified' && args.evidence.length === 0)) {
    throw new Error('verified / inferred 至少一条原始证据；每次最多六条')
  }
}

async function checkEvidence(ctx, workspaceRoot, args, exec) {
  const { signal } = exec
  signal.throwIfAborted()
  validateClaim(args)
  const citations = []
  if (args.evidence.length > 0) {
    const workspace = await workspaceFiles(ctx, workspaceRoot, exec)
    const files = new Map()
    for (const entry of args.evidence) {
      const { path, line, excerpt } = entry ?? {}
      text(excerpt, 'excerpt', 500)
      if (!Number.isSafeInteger(line) || line < 1 || /[\r\n]/u.test(excerpt)) {
        throw new Error('证据要求正整数行号和单行原文')
      }
      if (!files.has(path)) {
        const { content, sha256 } = await workspace.read(path)
        files.set(path, { lines: content.split(/\r?\n/u), sha256 })
      }
      const file = files.get(path)
      const rawLine = file.lines[line - 1]
      const normalized = rawLine?.replace(/\u001b\[[0-9;]*m/gu, '').trim()
      if (normalized !== excerpt.trim()) {
        throw new Error(`证据与原文不符：${path}:${line}。重新读取后核对对象和数据口径。`)
      }
      citations.push({ path, line, sha256: file.sha256 })
    }
  }
  return { subject: args.subject, claim_status: args.status, citations }
}

function evidenceTool(ctx, workspaceRoot) {
  return {
    name: TOOL,
    description: '核对一条结论的分类与文件出处。检查工作区内的行号/原文，返回文件哈希。只核对引用；原因与验收仍需独立判断。',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: '被核对的对象和版本或运行 ID' },
        status: { type: 'string', enum: STATUSES },
        claim: { type: 'string', description: '一条可复核的关键结论' },
        next_check: { type: 'string', description: '推断或待验证时，给出一个能区分原因的检查' },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', description: '工作区相对路径' },
              line: { type: 'integer', description: '原始证据的 1-based 行号' },
              excerpt: { type: 'string', description: '该行的完整原文，可省略首尾空白及终端颜色码' },
            },
            required: ['path', 'line', 'excerpt'],
          },
        },
      },
      required: ['subject', 'status', 'claim', 'evidence'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          subject: { type: 'string' },
          claim_status: { type: 'string', enum: STATUSES },
          citations: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                line: { type: 'integer' },
                sha256: { type: 'string' },
              },
              required: ['path', 'line', 'sha256'],
            },
          },
        },
        required: ['subject', 'claim_status', 'citations'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `引用回执（分类由提交者声明，引用由工具核对）：${JSON.stringify(value)}`,
      }],
    },
    execute: (args, exec) => checkEvidence(ctx, workspaceRoot, args, exec),
  }
}

export function apply(ctx, { mode = 'prompt', crossSessionApproval = false, controlledTools = [], workspaceRoot } = {}) {
  if (!['verify', 'prompt'].includes(mode)) throw new Error('mode 必须为 verify 或 prompt')
  if (typeof crossSessionApproval !== 'boolean') throw new Error('crossSessionApproval 必须为布尔值')
  if (!Array.isArray(controlledTools) || controlledTools.some(name => typeof name !== 'string' || !/^[\w.:-]+$/u.test(name))) {
    throw new Error('controlledTools 必须是工具确切名称的数组。')
  }
  if (workspaceRoot !== undefined && (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot))) {
    throw new Error('workspaceRoot 必须是 DSH 宿主上的绝对路径。')
  }
  if (mode === 'prompt' && (crossSessionApproval || controlledTools.length > 0)) {
    installActionApproval(ctx, crossSessionApproval, controlledTools)
  }
  if (mode === 'verify') {
    ctx.tools.guard(exec => READ_ONLY.has(exec.name) ? undefined : {
      reason: `只读核验模式拒绝工具 ${exec.name}。继续用已有证据，或把待执行动作交用户。`,
      info: { name: 'WorkspaceVerifyOnly', code: 'VERIFY_ONLY_DENIED' },
    })
  }
  const currentRulesVersion = liveRulesVersion(workspaceRoot)
  const policy = () => `项目规则 RULES_VERSION=${currentRulesVersion()}\n${POLICY}`
  ctx.systemPrompt.section({
    name: 'comfy-workspace:evidence-policy',
    order: 10210,
    text: mode === 'verify' ? `${policy()}\n${REVIEW_ONLY}` : policy,
  })
  ctx.tools.register(evidenceTool(ctx, workspaceRoot))
  ctx.tools.register(h3ReceiptTool(ctx, workspaceRoot))
  ctx.tools.register(runStatusTool(ctx, workspaceRoot))
  if (mode === 'prompt') ctx.tools.register(taskTool(ctx, workspaceRoot, currentRulesVersion))
  ctx.logger.info(`comfy-workspace-governance: active (${mode})`)
  if (mode === 'prompt' && crossSessionApproval) {
    ctx.logger.info('comfy-workspace-governance: cross-session approval enabled')
  }
}
