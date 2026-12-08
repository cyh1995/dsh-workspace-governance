# DSH Workspace Governance

DeepSeek Harness 的工作区治理插件。适合需要跨会话协作、可核对的执行回执和可恢复任务进度的项目。

按会话隔离的回合续跑和本地取证日志由独立插件 [DSH Turn Recovery](https://github.com/cyh1995/dsh-turn-recovery) 提供。它可安装到同一个普通工作 profile。

## 功能

- 在 `prompt` 模式加载简短的核验规则，按需刷新工作区 `AGENTS.md` 的规则版本。
- 用 `workspace_verify_evidence` 核对文件行和原文，返回文件哈希。
- 用 `workspace_h3_run_receipt` 核对 ComfyUI 的提交拒绝、采样缓存和同一轮实际执行。输入是原始 `/prompt`、`/history`、`/ws` 回执及输出路径。
- 用 `workspace_task` 按 ID 保存和恢复任务进度。更新带版本号，交接方可以接着查证据。
- 重要任务可为 `workspace_task` 启用验收回执，检查结论范围、引用和继续条件。
- 用 `workspace_run_status` 按作业 ID 对账 Studio 的 `manifest.jsonl`，返回最近记录、原文行号、文件哈希和归档文件状态。
- 按需给 `dsh-cross-session` 的投递工具接入一次性审批，查会话和读记录照常。
- 按确切工具名为其他已有动作接入一次性审批，未配置的工具沿用宿主策略。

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

### 按需控制其他实际入口

自 0.2.3 起，`controlledTools` 可填 profile 里实际注册的工具确切名称。例如现场已注册 `download_model` 时可用 `controlledTools: [download_model]`。空数组为默认值。工具内部各步骤沿用本次获准调用的参数和宿主权限。选择入口时先核对真实工具名及参数，再用替身对照拒绝和批准后的副作用次数。普通读写、诊断和未列出的工具仍由宿主处理。通过终端或外部 HTTP 直接调用的动作由各自入口与宿主权限控制。

审批绑定调用 ID、发起会话和完整参数，跨会话还绑定当前目标。参数改变、取消或宿主审批记录写入失败时，调用会返回拒绝结果。核对许可用会话日志里的 `approval/asked` 和 `approval/decided`，工具结果用于确认实际执行。要求人工批准的 profile 需验证实际应答渠道。[DSH 审计事件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md#dispatch-and-audit)

## 固定分工派单（0.3.1）

使用现有 `dsh-cross-session`。从 `session_list` 核对主管和 `picture` 的实际会话 ID，在已获用户授权的 profile 中一次性绑定。其他角色可在 `routes` 中登记。主管和接单者需要在当前宿主开着，并位于已配置工作区内。

```yaml
mode: prompt
workspaceRoot: 'D:/comfy work space'
crossSessionApproval: true
taskRouting:
  supervisorSession: '<Supervisor 会话 ID>'
  routes:
    picture: '<picture 会话 ID>'
```

1. 主管对已交办任务调用 `workspace_task start` 保存目标和停点，再调用 `assign`，带任务 ID、当前 `revision` 和角色（如 `picture`）。分工明确时自行选择，归属不明确时请用户决定。
2. 使用回执的 `dispatch` 参数原样调用 `session_send`。固定消息只含任务 ID 和指令版本，使用排队方式。插件核对主管、接收会话、任务、版本和参数，在实际投递前记录调用 ID。已记录的尝试先查原投递和领取回执。会话未开时保留待办。
3. 指定接收会话收到任务后，用 `workspace_task read` 查当前版本，再用 `claim` 领取。领取后由该会话更新并执行受管试验。试验下载和 GPU 仍各自经许可。任意文本、追问、回复、强插消息和新增子 Agent 走原工具政策。

先用只读任务确认实际投递是一次、无逐条审批、接收者能领取。记录任务 ID、实际调用 ID 和领取回执。检查未配置角色、错误接收者以及重复发送产生零投递。通用终端、外部 HTTP 和文件入口的权限以宿主配置为准。 [跨会话排队语义](https://github.com/xyzYaeMiko/dsh-cross-session#how-it-works)

## 按已有回执核对进度

- `workspace_run_status` 需要 `manifest_path` 与确切 `job_id`，返回最近一行的记录时间、`prompt_id`、相关哈希和归档文件是否存在。`present` 表示文件与记录的大小相符或旧记录未提供大小。要判断当前队列状态，继续按 `prompt_id` 读取实例的队列或历史。
- H3 回执新增可选 `output_root`。用实际启动参数确认的目录就能要求完整产物路径一致。旧调用只核对文件名与子目录，结果的 `artifact.path_binding` 会注明这种匹配范围。视觉质量按相应工作流的验收要求复核。

## 重要任务的继续条件与验收

0.2.4 在 `prompt` 模式复用 `workspace_task`。重要任务可在 `start` 或旧任务的 `update` 中设置 `review_required: true`，并填写 `acceptance`。原任务对象与验收标准随任务保存。普通进度更新沿用已有用法。

| 情况 | 回执 |
|---|---|
| 当前授权内还有一项能区分原因的检查 | 保持 `in_progress`，填写 `next`。可附 `checkpoint`，将 `continuation` 设为 `can_continue` |
| 当前尝试受阻 | 写 `blocked`，记录实际尝试的 `scope`、`observation`，至少一条原始证据，以及 `next` 中的恢复条件。`continuation` 填 `needs_approval`、`needs_input` 或 `stop_reached` |
| 等待批准、缺输入或用户叫停 | 写 `waiting`，用 `checkpoint` 说明实际等待原因，`next` 留下继续条件。还没有原始证据时可省略引用 |
| 按原标准完成了核对 | 写 `ready_for_review`，范围用原任务的 `subject`，`continuation` 填 `criterion_checked`，给出 `criterion_result` 和可核对的原始证据 |

每条引用使用工作区 `path`、`line` 和单行 `excerpt`。工具核对原文后保存路径、行号和哈希。验收人仍要核对这条证据能否支持结论。旧任务的读取、普通工具调用和宿主权限沿用现有方式。

## 插件缺陷和工作项

需要持续跟进的插件缺陷、行为回归和升级任务，用仓库的 [Issue 模板](https://github.com/cyh1995/dsh-workspace-governance/issues/new/choose) 记录。一个问题沿用同一条 Issue。领取时记录负责人、实际插件提交及对应的 DSH 版本或 profile，关联项目任务 ID。关闭前补上变更、实际运行入口和回归证据。涉及宿主行为的结论注明现场复核范围。

## 从嵌入版迁移

先在测试 profile 加载独立版，填好 `workspaceRoot` 并核验三种工具。切换日常 profile 时，用插件管理器把同 ID 的旧链接替换为独立仓库的 `link:` 路径，同时清理指向嵌入版的 overlay。在同一个 profile 只加载一份实例。确认切换成功后，再同步移除嵌入版的业务仓库提交。需要回滚时，可临时将旧插件检出到独立目录，再按原配置切换链接。

## 测试

```sh
npm test
```

离线测试使用替身 DSH 宿主和原始回执格式样本。现场验收从实际日志检查加载模式，再核对一条引用、两段会话之间的一次拒绝和一次批准，以及按 ID 接手任务。

## Agent Team 与受管试验（0.3.0）

保留现有插件 ID 和任务记录。更新已链接的检出后重载选定的 DSH 测试 profile。新装可使用上文的 `link:`。对已有的同 ID 项替换旧链接，核对插件版本与加载日志。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/comfy work space'
    crossSessionApproval: true
    teamApproval: true
    comfyTrialPython: python
```

- `teamApproval` 默认关闭。在选定 profile 打开后，原生子 Agent 的创建、续发和中断与 cross-session 分别走宿主一次性审批。原生发消息和中断在执行前重核目标。查看成员和管理看板照常。需要另外控制现场注册的工具别名时填入 `controlledTools`。
- 在根会话开启 DSH **Use Agent Teams**。用 `workspace_task` 创建项目任务，`workspace_team({action:"prepare",task_id,steps})` 在原生看板添加任务。每步有 `key`、`subject`、`description` 和可选的 `after`，依赖步骤先列。创建计划不唤醒 Agent。相同计划在中断后可从已创建的条目继续。`workspace_team({action:"status",task_id})` 返回依赖、领取和完成状态，或说明当前会话缺少 Team 能力。[DSH 原生 Team 工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/tool-agent-team/README.md)
- `workspace_task.links` 支持 `candidate_id`、`trial_id`。任务恢复时沿固定的 ID 找候选和试验。另一个试验用另一个项目任务。
- `comfyTrialPython` 可选 `python` 或 `python3`。配置后提供 `workspace_comfy_trial`，由 DSH 当前 shell 和沙箱策略执行业务仓库里的固定 CLI。先更新业务仓库的 `tools/workflow_trial.py`，从可信项目检出工作。未配置时仍可用看板、任务和原有工具。
- `workspace_comfy_trial` 的 `preview` 展示与项目任务、试验和操作绑定的清单与哈希。实际 `fetch` 或 `run` 需要相同哈希，并经宿主审批和业务闸门。`status` 只读本地试验状态，`collect` 只按已提交的运行收集回执。已绑定试验的项目任务在提交满足标准的验收回执时，会重核同次运行与成品。受管调用以 DSH 工具入口为准，通用终端、外部下载方式、其他服务端口由现场权限控制。

首次验收在专用测试 profile 做一次拒绝和一次批准，分别观察零副作用和一次预期动作。先用两个只读子任务核对看板依赖和同一计划重入。随后用业务仓库的安装验收手册接试跑。`npm test` 覆盖宿主替身上的审批、部分计划恢复、清单修改拒绝和试验入口，实际加载的 profile 需现场验证。
