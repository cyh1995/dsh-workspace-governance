# DSH Workspace Governance

为 DeepSeek Harness 提供工作区任务记录、可核对的证据和多会话协作控制。适合需要交接任务、核对交付结果或对特定工具调用请求人工审批的工作区。

## 适用场景

| 需要解决的问题 | 提供的能力 |
| --- | --- |
| 换会话后难以恢复任务进度 | `workspace_task` 保存任务 ID、版本、当前进度、停点和验收条件。 |
| 多个会话之间的分工和接单状态难以核对 | 按配置路由派单，记录指定接收会话和派发尝试，由接收会话领取。 |
| 工具执行、用户授权和交付结论混在一起 | 支持在宿主为跨会话通信、部分 Team 操作或指定工具请求一次性审批，并用 `workspace_verify_evidence` 核对文件路径、行号、原文和哈希。 |
| 工作区规则更新后需要让既有会话重新核对 | 在 `prompt` 模式按需读取工作区 `AGENTS.md` 的规则版本，每次组装提示时提供当前版本。 |

## 安装和配置

在 DSH 宿主运行，`workspace-test` 换成实际的 profile 名称。

```sh
dsh plugin --profile workspace-test add github:cyh1995/dsh-workspace-governance#v0.4.2
```

`v0.4.2` 支持 DSH `0.3.0-rc.1` 和 0.2 系列。原生 `session_send_message` 开启 `crossSessionApproval` 后按确切 `session_id` 和消息内容请求一次性批准。

也可以先检出仓库，再安装 `link:<仓库绝对路径>`。在所选 profile 的 `cordis.patch.yml` 中配置插件。示例路径换成 DSH 宿主上要治理的工作区绝对路径。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/example-workspace'
    crossSessionApproval: false
    teamApproval: false
```

从宿主之外的终端或服务管理器重启所选 profile，在宿主日志中确认出现 `comfy-workspace-governance: active (prompt)`。用位于该工作区的会话做一次引用核验。任务记录保存在工作区的 `runtime/dsh-governance/tasks/`。引用和回执也以配置的工作区为边界。 [DSH 插件安装与配置](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

## 多会话协作

### 工具审批

- 配合 [dsh-cross-session](https://github.com/xyzYaeMiko/dsh-cross-session) 使用时，`crossSessionApproval: true` 会为投递类调用接入宿主审批。查询和读取会话的工具沿用原权限。审批绑定实际调用、所选目标和发送方式。
- `teamApproval: true` 对原生 Team 的创建、续发和中断等操作请求一次性审批。已经启用原生 Agent Teams 的会话还可用 `workspace_team` 将任务挂到 Team 看板，按阶段登记依赖和查看交付状态。登记看板本身只写计划。 [DSH Team 工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/tool-agent-team/README.md)
- `controlledTools` 接受 profile 中实际注册的工具名称。运行时可对照 `approval/asked`、`approval/decided` 和工具结果，区分请求、批准与实际执行。终端及外部执行入口由相应的宿主权限控制。 [DSH 审批机制](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md#dispatch-and-audit)

### 固定路由和领取

在选定工作区启用跨会话审批，并配置负责派单的会话和接单角色。示例角色名 `review` 可以按自己的分工调整。会话 ID 可通过 `session_list` 核对。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/example-workspace'
    crossSessionApproval: true
    taskRouting:
      # 只有主管另有只读 Git 入口时再把通用 shell 列为执行角色专用。
      # workerOnlyTools: [pwsh]
      supervisorSession: '<派单会话 ID>'
      routes:
        review: '<接收会话 ID>'
```

1. 主管为已获交办的新任务用 `workspace_task start` 登记目标、停点和 `route`。登记与指定执行人在同一次写入完成，并返回派单参数。已有任务用 `assign` 配合当前 `revision`，并可读取它已有的执行人。
2. 使用返回的 `dispatch` 参数调用 `session_send`。仅匹配已配置会话、任务版本和排队参数的首次投递，才按固定路由处理。插件在投递前记录尝试的调用 ID。
3. 指定接收会话用 `read` 核对原任务，再用 `claim` 领取。需确认投递时，沿任务 ID 核对原尝试和领取回执。

多个会话可共用一个 profile。任务版本、指定接收者和审批回执用于约束各自的操作。跨任务的消息和不在固定路由内的操作按其实际工具权限处理。

在启用固定路由的 profile 中，主管可查试验计划、状态和结果。受管试验的 `fetch`、`run` 由执行角色发起，与现有下载和运行审批一起核对。可用 `taskRouting.workerOnlyTools` 把其他执行工具按注册名称限定给执行角色。在宿主拒绝结果中可核对 `SUPERVISOR_EXECUTION_DENIED`。同一 profile 的其他会话继续使用本来就有的权限。

例如，主管用独立的只读 Git 和证据入口时，可以把生产执行工具列在 `workerOnlyTools`。通用 shell 同时承载只读和写入，角色边界应配合宿主的独立能力配置和资源权限。把整个 shell 列入此配置时，主管通过该工具发起的 Git 和诊断命令也会被拦。先在测试 profile 核对主管拒绝、正确角色执行、普通读取与固定派单四条路径。

## 任务状态与验收

在 `workspace_task` 中启用 `review_required: true` 并填写 `acceptance`，为该任务记录原始验收条件。

| 情况 | 建议记录 |
| --- | --- |
| 还有当前授权范围内的检查 | `in_progress`，写出 `next`。可用 `can_continue` 记录可推进的检查。 |
| 遇到卡点或需要用户输入 | `blocked` 或 `waiting`，标出需要的批准、输入或停止条件，留存已取得的证据。 |
| 已按验收条件完成核对 | `ready_for_review`，以原任务的 `subject` 为范围，写出结果和原始证据。 |

证据引用由工作区内的 `path`、`line` 和单行 `excerpt` 组成。工具核对原文，并将路径、行号和哈希写入回执。任务验收还应确认引用覆盖了原始目标。

### 已登记文件的收尾检查

当用户已授权核对一组明确的工作区文件时，执行会话在 `workspace_task start` 登记 `required_reads`，例如 `["A.txt", "B.txt", "C.txt"]`。已有任务也可以由当前执行会话在首次启用此功能的 `update` 中登记。清单支持 1 至 16 个工作区相对路径。同一任务的清单固定。

登记或领取以后，用 DSH 原生 `read` 读取文件。工作区治理从本会话的工具调用和宿主返回的真实路径核对每一项，失败和缺少路径回执的调用仍留在待检查清单里。已绑定回合的回执可以在本会话复用。继续同一个任务时先查询其当前版本，再用 `workspace_task bind` 绑定本轮。普通的任务状态查询只返回记录。全部必读文件都有成功读取回执后，才可以提交 `ready_for_review`。读取回执只说明工具返回过相应文件内容，具体检查结果仍按原任务验收。

同一 profile 启用 [DSH Turn Recovery v0.2.0](https://github.com/cyh1995/dsh-turn-recovery/tree/v0.2.0) 后，进入收尾时会核对当前任务版本、执行会话和待检查清单。`observe` 记录缺项数量。`continue` 可在同一回合追加一次缺项清单。任务等待、当前 `read` 受本插件审批或会话仍有原生后台作业运行时暂停续跑。

## 可选的运行回执与试验工具

- `workspace_run_status` 在兼容的 `manifest.jsonl` 中查找确切 `job_id`，返回最近的状态、记录时间和归档产物的存在性检查。
- `workspace_h3_run_receipt` 核对兼容的 ComfyUI `/prompt`、`/history` 和 WebSocket 回执，关联同一作业的提交结果、采样或缓存及输出。
- 配置 `comfyTrialPython: python` 或 `python3` 后，可用 `workspace_comfy_trial` 管理实现了 `tools/workflow_trial.py` 接口的工作区。先用 `preview` 生成批准清单与哈希，再经宿主审批执行 `fetch` 或 `run`。`status` 查询已有试验，`collect` 核对同一次运行并保存回执。

## 测试和问题反馈

在仓库根目录运行 `npm test`。测试使用替身宿主，覆盖审批拒绝和批准、固定路由、任务领取、版本冲突、恢复与证据核对。现场安装可先用两个会话和一个只读任务，核对投递次数、接收方和领取状态。

在 [Issue 模板](https://github.com/cyh1995/dsh-workspace-governance/issues/new/choose) 中报告缺陷或提出改进。请附 DSH 版本、profile、插件提交、最小复现和相关的脱敏回执。

## 相关插件

[DSH Turn Recovery](https://github.com/cyh1995/dsh-turn-recovery) 提供回合收尾诊断和按会话隔离的续跑提示。相关上游讨论见 [#8594](https://github.com/deepseek-ai/deepseek-harness/discussions/8594) 和 [#5583](https://github.com/deepseek-ai/deepseek-harness/discussions/5583)。

### 单账户图片批次授权（可选）

从 v0.4.2 起可在已有固定派单配置中增加 `imagePermitRoute: picture`，与 `taskRouting` 同级。这里的 picture 是 routes 中已有的执行角色键。默认不开启。需要配套的 image_production/v1 计划、批次审核依据和支持会话事件的宿主。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/example-workspace'
    crossSessionApproval: true
    imagePermitRoute: picture
    taskRouting:
      supervisorSession: '<主管会话 ID>'
      routes:
        picture: '<图片会话 ID>'
```

1. 图片执行人准备好计划。主管调用 `workspace_image_permit`，传 `action=preview` 和 `run_id`。向用户完整展示批次、角色分布、遗漏项、时限和每人上限。
2. 主管收到用户直接发送的确认语后，以同一个 run_id 调用 issue。只接收当前主管会话的 user/message 事件。可直接发送 preview 返回的 confirmation（批准图片生产、批次号、12 位摘要，空格分隔），或在预览后 15 分钟内按 phrase 回复，例如「本批生产90张，跑6小时」。数字取预览值，逗号用全角。后一种也接受「今晚生产90张，跑6小时」。时间从消息发出时计算，不会自动设置定时任务。首条普通想法、模糊指令和转发不能授权。
3. 指定图片会话以同一 run_id 调用 claim。两个动作分别只创建一次 user-grant.json 和 approval.json，位于 runtime/image_runs 的该批次目录。工具不收模型提供的签名、用户原话或授权时长。工具本身不发送消息、不启 GPU，不自动清除停线。
4. 主管不能通过此工具领取或通过常见直接命令代跑。真正执行仍由图片会话调用配套工作区入口，受配方、停线、账本和批次许可约束。需要终止在途工作请使用项目停线流程。普通聊天消息不撤销已落盘的授权。

同账户仍有共享文件权限。此功能减少误操作，不能防止有权改写工作区的人伪造文件或绕开入口。运行记录含用户原话和会话标识，不要提交到公开仓库。
