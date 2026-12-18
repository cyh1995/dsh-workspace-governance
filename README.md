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
dsh plugin --profile workspace-test add github:cyh1995/dsh-workspace-governance#v0.4.12
```

`v0.4.12` 支持 DSH 0.2 系列和从 `0.3.0-rc.1` 起的 0.3 系列。原生 `session_send_message` 开启 `crossSessionApproval` 后按确切 `session_id` 和消息内容请求一次性批准。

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

在选定工作区启用跨会话审批，并配置负责派单的会话和接单角色。示例角色名 `review` 可以按自己的分工调整。会话 ID 由各会话调用 `workspace_session_identity` 核对。固定路由使用真实会话 ID。重启后无需先打开目标窗口。派单先核对任务、版本和固定接收方，再由宿主 sessionController.resolveAgent 恢复会话并复核工作区。普通消息仍需单次审批。恢复失败不会记为派单尝试。派单尝试不代表送达，需看到接单回执。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/example-workspace'
    crossSessionApproval: true
    taskRouting:
      # 使用 @lzlrt/dsh-cross-session 时取消下一行注释
      # sendAdapter: lzlrt
      # 启用固定任务回执时取消下一行注释
      # notifySupervisor: true
      # 只有主管另有只读 Git 入口时再把通用 shell 列为执行角色专用。
      # workerOnlyTools: [pwsh]
      supervisorSession: '<派单会话 ID>'
      routes:
        review: '<接收会话 ID>'
```

按实际安装的跨会话插件配置 `taskRouting.sendAdapter`。默认 `classic` 适配 session + queue。[lzlrt 版本](https://github.com/lzlrt/dsh-cross-session) 选 `lzlrt`，生成 session_id + followup，避免默认插队。不要混用字段或手动改写投递参数。该配置仅适配 session_send，普通消息仍需审批，原生 session_send_message 不承担固定派单。

升级前已分配但未投递的任务先 read。没有 dispatch_call_id 且版本未变时，按当前 revision 和原 route 再 assign 可取得新格式的 dispatch，不需要新建任务。已有尝试记录时先核实送达和领取，禁止重发。

1. 主管为已获交办的新任务用 `workspace_task start` 登记目标、停点和 `route`。登记与指定执行人在同一次写入完成，并返回派单参数。已有任务用 `assign` 配合当前 `revision`，并可读取它已有的执行人。
2. 使用返回的 `dispatch` 参数调用 `session_send`。仅匹配已配置会话、任务版本和排队参数的首次投递，才按固定路由处理。插件在投递前记录尝试的调用 ID。
3. 指定接收会话用 `read` 核对原任务，再用 `claim` 携带 read 返回的最新 revision 领取。投递时版本会递增，消息中的指令版本不能替代当前 revision。需确认投递时，沿任务 ID 核对原尝试和领取回执。

### 交付与通知

固定派单使用原任务台账交付。主管创建验收任务时设置 `review_required: true` 并填写 `acceptance`。执行会话领取后按最新版本 update，验收完成写 `ready_for_review`，在 checkpoint 填写与 subject 相同的范围、观察、criterion_checked、实际结论 met 或 not_met 及原始证据。任务本身需要输入或许可时才据实记录阻塞。聊天通知失败不改变验收结果。

主管续接、查询和收尾时按任务 ID 调用 read。已领取且待验收的任务会返回当前版本的 `receipt_check.evidence`。matched 表示证据文件摘要一致，changed 表示内容变化，missing 表示缺少审核记录，unreadable 表示当前无法读取。摘要一致仍需核对实际结论、范围、跳过项和验收条件。读取不写回台账。

启用 `taskRouting.notifySupervisor: true` 后，原执行会话提交 ready_for_review、blocked 或 waiting 时，插件把本次任务号、版本、角色和状态排入原主管的下一轮。在线但空闲的主管会被唤醒，忙碌时不插队。消息标注为 agent-message，不提供自由正文或改派目标。仅限已派发、已领取且路由仍匹配的原单。普通会话消息仍按原审批规则处理。

在原单 read 检查 notification。queued 只说明已入队，主管收到后应 read 核对版本、证据并汇总。若宿主无法恢复主管或工作区不匹配则保存 pending。主管恢复后，原执行人可用 `workspace_task` 的 notify 动作，传原 task_id 和最新 revision 补发。升级前已交付的旧单也可这样通知。相同版本不会重复投递，attempted 或 unknown 先查收件记录。不要为重发而重复 update。默认关闭，不扫描或群发历史任务。

使用 lzlrt 时，单独授权的 session_reply 使用 to 和 text，to 取会话真实 ID。短别名不能用于审批。回信会插队，仍需宿主单次审批。派单附带的回信提示不构成许可。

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

从 v0.4.3 起可在已有固定派单配置中增加 `imagePermitRoute: picture`，与 `taskRouting` 同级。这里的 picture 是 routes 中已有的执行角色键。默认不开启。需要配套的 image_production/v1 计划、批次审核依据和支持会话事件的宿主。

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

需要确认版本时，用 `workspace_session_identity` 并传 `{"details":true}`。返回插件版本、模式、路由键、主管通知状态、图片引擎名、磁盘 AGENTS.md 的版本及摘要，以及本插件实例最近生成的提示段摘要和时间。没有生成记录或无法读取时相应字段为 null。version_match 只比较规则版本号。多会话可共享同一实例，不能据此断言指定会话实际收到或遵循了提示。该项仍需该会话的宿主日志和行为回执。诊断不会发送消息、领取任务或重载插件。

配置前，两个会话分别调用 `workspace_session_identity`，无需参数或预先配置路由。将各自宿主返回的 session_id 填入对应位置，勿用聊天别名、历史记录或通配符。保留原有插件路径。配置后，两端分别检查 registered、workspace 和 image_pair_live 均为 true，role 分别为 supervisor 和指定角色。这只证明绑定和在线状态，仍须核实实际投递。

直接说“开启图片长任务”即可，也可以说“等测试跑完以后，开启图片长任务”。没有默认 15 分钟倒计时，无关消息不会清掉任务。明确的张数和截止时间仍然有效。工具只取主管会话中的用户原始事件，不能用转述代签。解析范围有限，未支持的限制、假设和问句不作为新授权。

1. 主管调用 `workspace_image_permit` 的 resolve。延后任务由主管给 after_tasks 填已分派的前置工单 UUID 列表。首次登记固定列表，用户不用提供编号。
2. waiting 时不占用 GPU。收到工单回执或重载后，主管再次 resolve。恢复依赖原会话仍可读取用户事件。所有前置单已完成检查且引用文件哈希吻合才签发一次。测试结论为负也算做完，等待及阻塞不算。要求“通过后”不按“做完后”处理。
3. 主管按返回的 route 和 run_id 派单。执行会话 prepare 后 claim，重新核对前置版本和证据，再按配套入口预检并执行。stage_only 仅保留待复核产物。独立检出可在 imagePermitRoute 同级配置 imageEngine，值为 runtime/image_runs 下的 engine- 加十二位小写提交摘要。
4. 工具不自行唤醒会话、启动 GPU、发送消息或清除停线。取消会阻止尚未领取的任务，已领取或运行中的任务使用项目停线流程。

同账户仍有共享文件权限，不能防止有权改写工作区的人伪造文件或绕开入口。运行记录含用户原话和会话标识，请勿提交。

### 核对迁移后的会话

`workspace_session_identity(details=true)` 的 `diagnostics.matched_routes` 只列本会话命中的线路。单一 QA 线路显示 `role=qa`。多线路时图片执行者沿用图片角色，其他多线路会话保留 `role=null` 并列出所有匹配。角色仅供诊断，交接仍须核实新工单实际领取人、收件记录与读回证据。

## DSH 升级与兼容性

同一 0.3 系列的后续 RC 和补丁版无需逐个修改版本号。DSH 读取 package.json 的 engines.dsh，范围止于 0.4 的首个预发布版之前。版本范围只决定能否加载。宿主若改变事件或服务接口，仍需适配和回归。不要关闭兼容检查或长期设置版本豁免。

在独立检出中使用目标 DSH 支持的 Node.js 版本运行下面的检查。示例检验 0.3.0-rc.4，换版时把命令中的包版本一起替换。不要在正在运行的 profile 目录安装测试依赖。

```sh
npm install --ignore-scripts --no-save --no-package-lock @deepseek-ai/dsh-app-boot@0.3.0-rc.4
npm test
npm run test:dsh
```

检查使用官方版本判定函数、插件真实入口及模拟会话。本机升级后再核对实际 profile 的加载路径、版本和日志。旧 tag 或旧副本需一次性换到新版本，原配置和数据目录保持不变。

[GitHub Actions 模板](docs/dsh-compat.yml) 可在每周二及主分支更新时检查 npm 的 DSH `next` 版本。由有工作流写权限的维护者将模板复制到 `.github/workflows/dsh-compat.yml` 并提交后生效。检查只运行测试，不会更新用户的 profile。
