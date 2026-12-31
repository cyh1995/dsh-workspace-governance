import { jsonTool, workspaceFiles } from './workspace.mjs'

const requireValue = (ok, code) => { if (!ok) throw new Error(code) }

// The administrator supplies a single trusted, narrowly scoped local helper.
// No executable, address, arguments or credentials come from a conversation.
export function localWeb(ctx,{root,config,python,supervisor,routing}) {
  const {runner,port,page} = config ?? {}
  requireValue(typeof runner === 'string' && /^[0-9a-f]{64}$/u.test(runner) &&
    Number.isSafeInteger(port) && port > 0 && port <= 65535 &&
    typeof page === 'string' && /^[\w-]+\.html$/u.test(page) &&
    ['python','python3'].includes(python),'invalid_local_web')
  const dir = 'runtime/dsh-governance/services'
  const script = dir + '/' + runner + '.py'
  const readers = new Set((routing?.receiptOnlyRoutes ?? []).map(key=>routing.routes[key]))
  const authorized = new Set([supervisor,...Object.values(routing?.routes ?? {})])
  async function invoke(action,exec) {
    const {agent,signal} = exec
    const session = agent?.session
    const check = () => {
      signal.throwIfAborted()
      requireValue(session?.id && ctx.get('agents')?.get(session.id) === agent &&
        !ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(session.id) &&
        !ctx.get('workingDirectory')?.host?.(session),'invalid_web_session')
    }
    check()
    requireValue(['status','ensure'].includes(action),'invalid_web_action')
    const files = await workspaceFiles(ctx,root,exec)
    for (const part of ['runtime','runtime/dsh-governance',dir,script])
      requireValue((await ctx.fs.lstat(part,{cwd:files.cwd},signal))?.type !== 'symlink','redirected_web_helper')
    requireValue((await files.read(script)).sha256 === runner,'changed_web_helper')
    const sandboxPolicy = ctx.get('sandboxPolicy')?.resolve({session})
    const shell = ctx.get('shell')
    requireValue(shell?.resolve && shell.execute && ['workspace-write','danger-full-access'].includes(sandboxPolicy?.mode),
      'web_helper_unavailable')
    check()
    const spec = shell.resolve({command:python+' -I -B -X utf8 '+script+' '+action,workdir:files.cwd,
      sandboxPolicy,signal,timeoutMs:60000,stdoutMaxBytes:4096})
    const result = await (await shell.execute(spec)).result()
    requireValue(result.exitCode === 0 && !result.aborted && !result.timedOut && !result.stdout?.truncated,'web_result_unknown')
    const row = JSON.parse(result.stdout.text)
    requireValue(row?.port === port && ['ready','offline','blocked','started'].includes(row.status) &&
      (action === 'ensure' || row.status !== 'started'),'invalid_web_result')
    return {status:row.status,port,...(row.status === 'blocked' ?
      {reason:typeof row.reason === 'string' && /^\w{1,64}$/u.test(row.reason) ? row.reason : 'web_blocked'} : {})}
  }
  return {port,page,runner,ensure:exec=>invoke('ensure',exec),
    tool:jsonTool({name:'workspace_local_web',
      description:'仅限已登记的本机画廊页面服务。status 检查，ensure 按需恢复并回读。禁止用于计算服务或用户明确停用的服务。',
      properties:{action:{type:'string',enum:['status','ensure']}},required:['action'],
      async execute({action},exec) {
        const id=exec.agent?.session?.id
        requireValue(authorized.has(id) && !readers.has(id),'web_role_denied')
        return invoke(action,exec)
      }})}
}
