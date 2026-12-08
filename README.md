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
dsh plugin --profile workspace-test add github:cyh1995/dsh-workspace-governance
```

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
      supervisorSession: '<派单会话 ID>'
      routes:
        review: '<接收会话 ID>'
```

1. 发起会话先用 `workspace_task start` 登记目标和停点，再用 `assign` 指定角色，并提供当前任务 `revision`。
2. 使用返回的 `dispatch` 参数调用 `session_send`。仅匹配已配置会话、任务版本和排队参数的首次投递，才按固定路由处理。插件在投递前记录尝试的调用 ID。
3. 指定接收会话用 `read` 核对原任务，再用 `claim` 领取。需确认投递时，沿任务 ID 核对原尝试和领取回执。

多个会话可共用一个 profile。任务版本、指定接收者和审批回执用于约束各自的操作。跨任务的消息和不在固定路由内的操作按其实际工具权限处理。

## 任务状态与验收

在 `workspace_task` 中启用 `review_required: true` 并填写 `acceptance`，为该任务记录原始验收条件。

| 情况 | 建议记录 |
| --- | --- |
| 还有当前授权范围内的检查 | `in_progress`，写出 `next`。可用 `can_continue` 记录可推进的检查。 |
| 遇到卡点或需要用户输入 | `blocked` 或 `waiting`，标出需要的批准、输入或停止条件，留存已取得的证据。 |
| 已按验收条件完成核对 | `ready_for_review`，以原任务的 `subject` 为范围，写出结果和原始证据。 |

证据引用由工作区内的 `path`、`line` 和单行 `excerpt` 组成。工具核对原文，并将路径、行号和哈希写入回执。任务验收还应确认引用覆盖了原始目标。

## 可选的运行回执与试验工具

- `workspace_run_status` 在兼容的 `manifest.jsonl` 中查找确切 `job_id`，返回最近的状态、记录时间和归档产物的存在性检查。
- `workspace_h3_run_receipt` 核对兼容的 ComfyUI `/prompt`、`/history` 和 WebSocket 回执，关联同一作业的提交结果、采样或缓存及输出。
- 配置 `comfyTrialPython: python` 或 `python3` 后，可用 `workspace_comfy_trial` 管理实现了 `tools/workflow_trial.py` 接口的工作区。先用 `preview` 生成批准清单与哈希，再经宿主审批执行 `fetch` 或 `run`。`status` 查询已有试验，`collect` 核对同一次运行并保存回执。

## 测试和问题反馈

在仓库根目录运行 `npm test`。测试使用替身宿主，覆盖审批拒绝和批准、固定路由、任务领取、版本冲突、恢复与证据核对。现场安装可先用两个会话和一个只读任务，核对投递次数、接收方和领取状态。

在 [Issue 模板](https://github.com/cyh1995/dsh-workspace-governance/issues/new/choose) 中报告缺陷或提出改进。请附 DSH 版本、profile、插件提交、最小复现和相关的脱敏回执。

## 相关插件

[DSH Turn Recovery](https://github.com/cyh1995/dsh-turn-recovery) 提供回合收尾诊断和按会话隔离的续跑提示。相关上游讨论见 [#8594](https://github.com/deepseek-ai/deepseek-harness/discussions/8594) 和 [#5583](https://github.com/deepseek-ai/deepseek-harness/discussions/5583)。
