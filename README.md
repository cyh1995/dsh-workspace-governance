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
dsh plugin --profile workspace-test add github:cyh1995/dsh-workspace-governance#v0.5.0-issue-queue.4
```

`v0.5.0-issue-queue.4` 是支持 DSH `0.3.0-rc.1` 的工作单候选。它沿用原审批身份、工作单版本与写回设置，并为原生 `session_send_message` 校验收件会话和单次审批。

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

## GitHub 工作单队列（候选版）

GitHub Issue 保存目标、停止条件和验收标准。主题、正文和仓库绑定成工作单版本。`workspace_issue_queue` 在配置的主机上按线路领取，共用 `workspace_task` 的本地记录与证据检查。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/example-workspace'
    githubQueue:
      repository: 'owner/repository'
      issueLabel: 'dsh:queue-pilot'
      tokenEnv: 'DSH_GITHUB_ISSUES_TOKEN'
      approverIds: [123456] # 换成可信人工 GitHub 账号的数字 ID
      supervisorSession: '<验收和协调会话 ID>'
      routes:
        picture: ['<图片会话 A>', '<图片会话 B>']
      agentNames:
        '<验收和协调会话 ID>': '验收 Agent'
        '<图片会话 A>': '图片 Agent A'
        '<图片会话 B>': '图片 Agent B'
      writeBack: false
```

先在隔离 profile 验收。`tokenEnv` 是宿主的变量名，凭据使用与人工审批人分开的专用 GitHub 账号。连接一个指定仓库，读取阶段给 Issues 读权限及 Metadata 读权限，写回阶段给 Issues 写权限。只读 `preview` 可用人工账号现有的读取连接，返回 `same_account_preview_only`。试点领取与写回使用独立连接账号。保持现用的跨会话、队员和受管 GPU 审批配置。需要限制主管使用某个精确的执行工具时，可配置 `githubQueue.workerOnlyTools`，保持独立只读入口可用。插件以当前宿主的已配置会话 ID 识别领取人和验收人。

工作单带 `issueLabel`，正文包含四个 Markdown 标题 `### 线路`、`### 目标`、`### 停止条件`、`### 验收标准`。线路填配置中的单个键。`preview` 返回具体内容和 `/dsh ready sha256:…`。可信审批人核对原卡后在 GitHub 用原值发表评论。改动标题或正文会改变摘要。可信 `/dsh pause` 可暂停，但已经启动的外部作业仍以其现场回执和停止入口处理。

| 操作 | 调用人与效果 |
| --- | --- |
| `list` / `preview` | 主管查看队列，Worker 查看自己的线路。候选卡的授权在 `preview` 与领取时查询。 |
| `claim` / `resume` | 对应 Worker 获得同一张卡的唯一任务 ID。重启后先 `resume` 取已有链接、当前阶段及授权状态。 |
| `workspace_task update` | 领取人记录进度、停点和证据。提交验收用 `ready_for_review`，保留试验 ID 和真实运行回执。 |
| `accept` / `return` | 主管带精确任务版本和备注验收或打回。验收前重读引用文件哈希。 |
| `publish` | 显式启用 `writeBack` 后，领取人或主管按当前版本写入结构化评论和状态标签。评论发送结果不明时先回查同一版本。 |

使用写回前在 GitHub 仓库创建 `dsh:working`、`dsh:blocked`、`dsh:review`、`dsh:done` 标签。`publish` 更新这些标签并保留原有标签。GitHub Issue 关闭由现有人工关单流程负责。写回评论只含结构化进展、任务及试验证据引用，`note` 填可发到该仓库的摘要。`publish_unknown` 保留待查记录，请按回执对账。插件以单个工作区宿主为队列控制入口。

新写回的回执根据宿主会话记录署名，包含更新者、原领取者和工单版本。由另一会话代写 GitHub 时同时列出写回者。可在 `agentNames` 给已配置会话指定不同的显示名，未设置时显示会话 ID。自由备注单独引用。GitHub 显示的账号对应实际写回所用的凭据。

定时唤醒可在验收后使用 DSH `schedule_create` 让已配置的 Worker 会话检查同一路线。领取授权只覆盖原工作单的范围，独立的下载、GPU、跨会话消息与生产操作沿用现行审批。 [DSH 定时任务](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-catalog.md#schedule_create)

## 测试和问题反馈

在仓库根目录运行 `npm test`。测试使用替身宿主，覆盖审批拒绝和批准、固定路由、任务领取、版本冲突、恢复与证据核对。现场安装可先用两个会话和一个只读任务，核对投递次数、接收方和领取状态。

在 [Issue 模板](https://github.com/cyh1995/dsh-workspace-governance/issues/new/choose) 中报告缺陷或提出改进。请附 DSH 版本、profile、插件提交、最小复现和相关的脱敏回执。

## 相关插件

[DSH Turn Recovery](https://github.com/cyh1995/dsh-turn-recovery) 提供回合收尾诊断和按会话隔离的续跑提示。相关上游讨论见 [#8594](https://github.com/deepseek-ai/deepseek-harness/discussions/8594) 和 [#5583](https://github.com/deepseek-ai/deepseek-harness/discussions/5583)。
