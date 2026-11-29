import { jsonTool, text, workspaceFiles } from './workspace.mjs'

export function runStatusTool(ctx, workspaceRoot) {
  return jsonTool({
    name: 'workspace_run_status',
    description: '按确切 job_id 读取 Studio 已保存的运行状态和证据行，检查产物是否存在。可用来对账，结果以文件记录时间为准。',
    properties: {
      manifest_path: { type: 'string', description: '本工作区内的 manifest.jsonl 路径' },
      job_id: { type: 'string', description: '完整作业 ID' },
    },
    required: ['manifest_path', 'job_id'],
    async execute(args, exec) {
      text(args.job_id, 'job_id', 400)
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      const { content, sha256 } = await files.read(args.manifest_path)
      const lines = content.split(/\r?\n/u)
      const evidence = { path: args.manifest_path, sha256 }
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i].trim()) continue
        let row
        try {
          row = JSON.parse(lines[i])
        } catch {
          return { job_id: args.job_id, recorded_status: 'unknown', reason: '回执行无法解析，请重读或核对源文件。',
            evidence: { ...evidence, line: i + 1 } }
        }
        if (row?.job_id !== args.job_id) continue
        evidence.line = i + 1
        let artifact = { status: 'unrecorded' }
        if (row.output) {
          const stat = await ctx.fs.stat(await files.target(row.output), exec.signal)
          const present = stat?.type === 'file' && stat.size > 0
          const sizeMismatch = present && Number.isSafeInteger(row.output_size) && stat.size !== row.output_size
          artifact = { path: row.output, status: present ? (sizeMismatch ? 'size_mismatch' : 'present') : 'missing',
            size: present ? stat.size : null, recorded_sha256: row.output_sha256 ?? null }
        }
        return { job_id: args.job_id, recorded_status: row.status ?? 'unknown',
          prompt_id: row.prompt_id ?? null, recorded_at: row.finished_at ?? row.started_at ?? null,
          comfy_origin: row.comfy_origin ?? null, request_sha256: row.request_sha256 ?? null,
          execution_graph_sha256: row.execution_graph_sha256 ?? null,
          error: row.error ?? null, artifact, evidence }
      }
      return { job_id: args.job_id, recorded_status: 'unknown', reason: '没有找到该作业的记录。', evidence }
    },
  })
}
