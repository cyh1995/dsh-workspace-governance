# DSH Workspace Governance

DeepSeek Harness 的工作区治理插件。适合需要跨会话协作、可核对的执行回执和可恢复任务进度的项目。

## 功能

- 在 `prompt` 模式加载简短的核验规则，按需刷新工作区 `AGENTS.md` 的规则版本。
- 用 `workspace_verify_evidence` 核对文件行和原文，返回文件哈希。
- 用 `workspace_h3_run_receipt` 核对 ComfyUI 的提交拒绝、采样缓存和同一轮实际执行。输入是原始 `/prompt`、`/history`、`/ws` 回执及输出路径。
- 用 `workspace_task` 按 ID 保存和恢复任务进度。更新带版本号，交接方可以接着查证据。
- 按需给 `dsh-cross-session` 的投递工具接入一次性审批，查会话和读记录照常。

## 安装和配置

在 DSH 宿主准备好本仓库的本地检出。到测试实例的插件页添加 `link:` 加检出目录的绝对路径。也可在 Creator 会话授权一次安装，让它调用 `plugin_manager` 的 `install_bundle`。用命令行安装时，在本仓库根目录运行下面的命令，profile 名用已有测试 profile。

```powershell
$bundlePath = (Get-Location).Path
dsh plugin --profile governance-test add "link:$bundlePath"
```

在测试 profile 的 `cordis.patch.yml` 中覆盖插件条目。下面的目录换成 **要治理的工作区** 在 DSH 宿主上的绝对路径：

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/my-workspace'
    crossSessionApproval: false
```

插件 ID 沿用 `comfy-workspace-governance`，方便已有配置迁移。插件和业务工作区可放在不同的目录。引用、H3 回执和任务文件只在 `workspaceRoot` 下访问，且调用会话需位于该工作区。Windows 和 macOS 分别填写宿主可访问的路径格式。任务记录位于业务工作区的 `runtime/dsh-governance/tasks/`。如需留在本地，把该路径加到业务仓库的忽略规则。[DSH 本地包安装与配置顺序](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

实际加载后，在日志确认 `comfy-workspace-governance: active (prompt)`，再在工作区内新开会话，调用一次引用核验。若业务工作区提供 `diagnose-and-verify` Skill，Agent 也可以用它执行该项目的排查步骤。

自 0.2.2 起，宿主每次组装 `prompt` 时使用当前规则版本，文件读取按需且最多每两秒一次。版本变化后，提示词指导 Agent 核对当前 `AGENTS.md`，新建或更新任务也使用同一版本。已有任务回执保留写入时的版本。测试 profile 可在同一会话修改规则版本后核对下一次组装的系统提示与任务记录。[DSH 系统提示词组装](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/system-prompt.md#prompt-sections)

## 开启跨会话审批

在已安装 `dsh-cross-session` 并由人手动应答的测试 profile，将 `crossSessionApproval` 改为 `true`。试用目标会话需已打开，投递使用 `session_list` 给出的确切 ID。审批绑定本次工具调用，包含消息、目标和投递方式。未得到同意、超时或目标失效时，插件拒绝投递。测试时在两条专用会话中先拒绝一次，确认收到 0 条，再批准一次，确认收到 1 条。单次消息等待超时时先读目标回执，再决定是否重新申请批准。[跨会话插件](https://github.com/xyzYaeMiko/dsh-cross-session) · [DSH 一次性审批](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md)

交接时可先保存任务，再经批准发送任务 ID。接手方使用 `workspace_task` 读取记录。记录里的进度是工作笔记。批准以 DSH 当次审批回执为准。下载、GPU 作业和其他投递入口按各自的现场权限执行。

## 从嵌入版迁移

先在测试 profile 加载独立版，填好 `workspaceRoot` 并核验三种工具。切换日常 profile 时，用插件管理器把同 ID 的旧链接替换为独立仓库的 `link:` 路径，同时清理指向嵌入版的 overlay。在同一个 profile 只加载一份实例。确认切换成功后，再同步移除嵌入版的业务仓库提交。需要回滚时，可临时将旧插件检出到独立目录，再按原配置切换链接。

## 测试

```sh
npm test
```

离线测试使用替身 DSH 宿主和原始回执格式样本。现场验收从实际日志检查加载模式，再核对一条引用、两段会话之间的一次拒绝和一次批准，以及按 ID 接手任务。
