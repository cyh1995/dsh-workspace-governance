const BIND_ACTIONS = new Set(['start', 'claim', 'bind'])
const TRACKED_ACTIONS = new Set([...BIND_ACTIONS, 'assign', 'update'])
export const MAX_REQUIRED_READS = 16

export function sessionEvents(session) {
  return session.snapshotEvents?.() ?? session.events ?? []
}

function parseObject(value) {
  if (typeof value !== 'string') return undefined
  try {
    const result = JSON.parse(value)
    if (result && typeof result === 'object' && !Array.isArray(result)) return result
  } catch {
    // Ignore malformed tool arguments or results.
  }
}

export function readCheckOwner(record, sessionId) {
  if (record.assignment) {
    return record.assignment.owner_session === sessionId && Boolean(record.assignment.claimed_at)
  }
  return record.read_check_owner === sessionId
}

export function sameRequiredReads(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
    left.every((path, index) => path === right[index])
}

export async function requiredReadPaths(ctx, files, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_REQUIRED_READS) {
    throw new Error('required_reads 需要 1 到 16 个工作区相对文件路径。')
  }
  const targets = await Promise.all(paths.map(async path => ctx.fs.processPath(await files.target(path))))
  if (new Set(targets).size !== targets.length) {
    throw new Error('required_reads 包含指向同一文件的路径。')
  }
  return targets
}

export async function readProgress(ctx, files, record, receipts) {
  const paths = await requiredReadPaths(ctx, files, record.required_reads)
  const remaining = paths.filter(path => !receipts?.has(path))
  return { completed: paths.length - remaining.length, remaining }
}

// A successful task tool result binds only the turn in which the tool ran.
// Read receipts from previously bound turns can still supply evidence for the same task.
export function foldTaskReads(events) {
  const receipts = new Map()
  const calls = new Map()
  let binding
  let turn

  for (const event of events) {
    const data = event.data
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      turn = event.type === 'turn/start' ? data?.turn : undefined
      calls.clear()
      binding = undefined
      continue
    }
    if (turn === undefined || data?.turn !== turn) continue

    if (event.type === 'tool/call') {
      if (data.name === 'read' && binding?.stage === 'in_progress') {
        calls.set(data.callId, { kind: 'read', taskId: binding.task_id, step: data.step })
      } else if (data.name === 'workspace_task') {
        const args = parseObject(data.arguments)
        if (TRACKED_ACTIONS.has(args?.action)) {
          calls.set(data.callId, { kind: 'task', args, step: data.step })
        }
      }
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = data.message
    const id = message?.toolCallId ?? message?.source?.callId
    const call = calls.get(id)
    calls.delete(id)
    if (!call || call.step !== data.step || message?.role !== 'tool' || message.isError || data.error) continue

    if (call.kind === 'read') {
      const { path, totalLines } = data.meta ?? {}
      // The native read tool reports its canonical path, including for reads made from a subdirectory.
      if (typeof path !== 'string' || !Number.isSafeInteger(totalLines) || totalLines < 0) continue
      let paths = receipts.get(call.taskId)
      if (!paths) {
        paths = new Set()
        receipts.set(call.taskId, paths)
      }
      paths.add(path)
      continue
    }

    const { args } = call
    const content = message.content
    const record = content?.length === 1 && content[0]?.type === 'text'
      ? parseObject(content[0].text) : undefined
    if (typeof record?.task_id !== 'string' || !Number.isSafeInteger(record.revision) ||
        (args.action !== 'start' && record.task_id !== args.task_id)) continue
    if (BIND_ACTIONS.has(args.action) || args.required_reads !== undefined || binding?.task_id === record.task_id) {
      binding = Array.isArray(record.required_reads) ? record : undefined
    }
  }

  return { turn, binding, receipts }
}
