import { closeSync, openSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const MAX_BYTES = 2 * 1024 * 1024
const RULE_VERSION_REFRESH_MS = 2_000

function rulesVersion(workspaceRoot) {
  const buffer = Buffer.alloc(4096)
  const fd = openSync(join(workspaceRoot, 'AGENTS.md'), 'r')
  try {
    const size = readSync(fd, buffer)
    const header = buffer.toString('utf8', 0, size)
    return header.match(/\bRULES_VERSION\s*=\s*([\w.-]+)/u)?.[1] ?? 'unknown'
  } finally {
    closeSync(fd)
  }
}

export function liveRulesVersion(workspaceRoot) {
  if (!workspaceRoot) return () => 'unconfigured'
  let version = 'unknown'
  let nextRead = 0
  return () => {
    const now = performance.now()
    if (now >= nextRead) {
      nextRead = now + RULE_VERSION_REFRESH_MS
      try {
        version = rulesVersion(workspaceRoot)
      } catch {
        version = 'unknown'
      }
    }
    return version
  }
}

export function text(value, label, max) {
  if (typeof value !== 'string' || value.length > max || !value.trim()) {
    throw new Error(`${label} 为空或超过 ${max} 字符`)
  }
}

function safeRelativePath(path) {
  text(path, 'path', 400)
  const parts = path.split(/[\\/]/u)
  return !/[:\u0000-\u001f]/u.test(path) &&
    parts.every(part => part && !part.startsWith('.') && !/[. ]$/u.test(part))
}

export async function workspaceFiles(ctx, workspaceRoot, exec) {
  const { fs } = ctx
  const { signal } = exec
  signal.throwIfAborted()
  if (!workspaceRoot) throw new Error('请在 DSH profile 中设置 workspaceRoot。')
  const cwd = fs.processPathFromHostPath(workspaceRoot)
  if (!cwd) throw new Error('当前 DSH 文件系统无法定位已配置的工作区。')
  const root = await fs.resolve(cwd, { signal })
  const session = exec.agent?.session
  const activePath = session && ctx.get('workingDirectory')?.get(session)
  if (!activePath || !fs.contains(root, await fs.resolve(activePath, { signal }))) {
    throw new Error('仅已配置工作区内的会话可以使用此工具。')
  }
  async function target(path) {
    if (!safeRelativePath(path)) throw new Error('证据需使用工作区中的普通相对路径')
    const resolved = await fs.resolve(path, { cwd, signal })
    if (!fs.contains(root, resolved)) throw new Error('路径解析到了工作区外')
    return resolved
  }
  async function read(path) {
    const bytes = await fs.readBytes(await target(path), signal, MAX_BYTES)
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (content.includes('\u0000')) throw new Error('证据应为 UTF-8 文本')
    return { content, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  return { cwd, target, read }
}

export function jsonTool({ name, description, properties, required, execute }) {
  return {
    name,
    description,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute,
  }
}
