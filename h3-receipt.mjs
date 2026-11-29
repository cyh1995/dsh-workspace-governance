import { jsonTool, workspaceFiles } from './workspace.mjs'

const SAMPLERS = new Set(['KSampler', 'KSamplerAdvanced', 'SamplerCustom', 'SamplerCustomAdvanced'])
const VIDEO_FILE = /\.(mp4|webm|mov|mkv|avi)$/iu

// ComfyUI v0.46.1 /history supplies timestamps and cache hits. Sampler progress
// must come from /ws, where it carries both the prompt and node identities.
export function h3ReceiptTool(ctx, workspaceRoot) {
  return jsonTool({
    name: 'workspace_h3_run_receipt',
    description: '从现存 ComfyUI 原始回执判断提交是否被拒绝，以及同一 prompt 是否采样完成并生成视频。所有路径相对本仓库。',
    properties: {
      submission_path: { type: 'string', description: '/prompt 原始响应正文 JSON（含 prompt_id 或 error）' },
      prompt_id: { type: 'string', description: '要查的确切 prompt ID，缺失时取提交成功回执的 ID' },
      history_path: { type: 'string', description: '/history/{prompt_id} 原始 JSON' },
      progress_path: { type: 'string', description: '保存的 /ws JSON 文本事件数组' },
      sampler_node_id: { type: 'string', description: '提交图中负责采样的节点 ID' },
      artifact_path: { type: 'string', description: '历史输出中对应的本地视频文件' },
      output_root: { type: 'string', description: '从该实例实际启动参数核对的输出目录，相对本仓库' },
    },
    required: [],
    async execute(args, exec) {
      const files = await workspaceFiles(ctx, workspaceRoot, exec)
      const evidence = {}
      async function load(key, path) {
        const { content, sha256 } = await files.read(path)
        const value = JSON.parse(content)
        evidence[key] = { path, sha256 }
        return value
      }
      const waiting = (reason, prompt_id) => ({
        status: 'unverified', reason, prompt_id: prompt_id ?? null, evidence,
      })
      const submission = args.submission_path
        ? await load('submission', args.submission_path) : undefined
      if (typeof submission?.error?.type === 'string') {
        if (args.prompt_id || args.history_path) {
          return waiting('提交拒绝与指定历史同时存在。请按单次提交分别核对。')
        }
        const error = submission.error
        const classType = error.type === 'missing_node_type' && typeof error.extra_info?.class_type === 'string'
          ? error.extra_info.class_type : null
        return {
          status: 'submission_rejected',
          error_type: error.type,
          missing_class: classType,
          node_id: error.extra_info?.node_id ?? null,
          next_check: classType
            ? '对照该图和实例的 /object_info，再读缺失节点包的第一条完整导入 traceback。'
            : '检查原始提交错误和对应节点的输入。',
          evidence,
        }
      }

      const promptId = args.prompt_id ?? submission?.prompt_id
      if (typeof promptId !== 'string' || !promptId) {
        return waiting('需要该次提交的原始响应，或可与历史核对的 prompt ID。')
      }
      if (submission && submission.prompt_id !== promptId) {
        return waiting('提交回执的 prompt ID 与指定对象不符。', promptId)
      }
      if (!args.history_path) return waiting('缺少同一 prompt ID 的 /history 原始回执。', promptId)
      const history = await load('history', args.history_path)
      const item = Object.hasOwn(history ?? {}, promptId) ? history[promptId] : undefined
      if (item?.prompt?.[1] !== promptId) return waiting('历史回执未包含该 prompt ID。', promptId)
      const messages = Array.isArray(item.status?.messages) ? item.status.messages : []
      const events = messages.filter(row => Array.isArray(row) && row[1]?.prompt_id === promptId)
      const started = events.find(([kind]) => kind === 'execution_start')?.[1]?.timestamp
      const finished = events.find(([kind]) => kind === 'execution_success')?.[1]?.timestamp
      if (item.status?.completed !== true || item.status.status_str !== 'success' ||
          !Number.isSafeInteger(started) || !Number.isSafeInteger(finished) || finished <= started) {
        return waiting('缺少同一 prompt 的成功执行回执及起止时间。', promptId)
      }
      const sampler = args.sampler_node_id
      if (!sampler || !SAMPLERS.has(item.prompt[2]?.[sampler]?.class_type)) {
        return waiting('请从该次提交图确认实际采样节点 ID。', promptId)
      }
      if (events.some(([kind, data]) => kind === 'execution_cached' &&
          Array.isArray(data.nodes) && data.nodes.includes(sampler))) {
        return { status: 'sampler_cached', prompt_id: promptId, sampler_node_id: sampler, evidence }
      }
      if (!args.progress_path) return waiting('缺少该 prompt 和采样节点的 /ws 进度。', promptId)
      const progress = await load('progress', args.progress_path)
      const finishedSample = Array.isArray(progress) && progress.find(event => {
        const data = event?.data
        return event?.type === 'progress' && data?.prompt_id === promptId && data.node === sampler &&
          Number.isSafeInteger(data.max) && data.max > 0 && data.value === data.max
      })
      if (!finishedSample) return waiting('缺少同一 prompt、同一采样节点的完成进度。', promptId)
      if (!args.artifact_path) return waiting('缺少历史回执里对应的本地视频文件。', promptId)
      const path = args.artifact_path.replaceAll('\\', '/')
      const outputRoot = args.output_root?.replaceAll('\\', '/').replace(/\/+$/u, '')
      if (args.output_root !== undefined && !outputRoot) return waiting('缺少有效的实例输出目录。', promptId)
      const hasOutput = Object.values(item.outputs ?? {}).some(node => ['videos', 'gifs', 'images'].some(key =>
        Array.isArray(node?.[key]) && node[key].some(file => {
          if (file?.type !== 'output' || typeof file.filename !== 'string' || !VIDEO_FILE.test(file.filename)) return false
          const relative = [file.subfolder, file.filename].filter(Boolean).join('/').replaceAll('\\', '/')
          if (outputRoot) return path === `${outputRoot}/${relative}`
          return path === relative || path.endsWith('/' + relative)
        }),
      ))
      if (!hasOutput) return waiting('视频路径与该 prompt 的历史输出不符。', promptId)
      const stat = await ctx.fs.stat(await files.target(args.artifact_path), exec.signal)
      if (stat?.type !== 'file' || !(stat.size > 0)) return waiting('历史对应的视频文件缺失或为空。', promptId)
      return {
        status: 'execution_confirmed', prompt_id: promptId, sampler_node_id: sampler,
        steps: finishedSample.data.max, execution_seconds: (finished - started) / 1000,
        artifact: { path: args.artifact_path, size: stat.size,
          path_binding: outputRoot ? 'output_root' : 'filename_and_subfolder' }, evidence,
      }
    },
  })
}
