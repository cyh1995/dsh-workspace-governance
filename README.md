# DSH Workspace Governance

为 DeepSeek Harness 提供工作区任务记录、可核对的证据和多会话协作控制。适合需要交接任务、核对交付结果或对特定工具调用请求人工审批的工作区。

日常问答、查进度和提交已有改动直接返回对应证据。0.5.5 精简了每轮注入的提示，只在复杂排查或正式验收时按需加载排查技能。既有任务记录、审批、角色权限和独立验收机制保持原设置。提示能引导模型减少重复动作，实际耗时取决于会话和工具执行。

0.5.6 起，单纯查看进度可用 `workspace_task` 的 `action=read, brief=true`。只精简返回给模型的文本，保留目标对象、版本、停点、进展、领取时间和核查状态。任务存储、原始结果和证据校验不变。领取、续接和验收仍读完整原单。

**0.6.0 变更**  日常队列和双单试点的 `publish` 只发布验收与关单建议。完成实际工作的 Agent 可以结束，最终关闭由用户决定。旧计划须先停用旧版发布动作，升级后回读 `write_back` 再恢复。详见[助理和受管任务](docs/assistant.md)。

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
dsh plugin --profile workspace-test add github:cyh1995/dsh-workspace-governance#v0.7.4
```

`v0.7.4` 支持 DSH 0.2 系列和从 `0.3.0-rc.1` 起的 0.3 系列。工作单队列默认关闭。它沿用原审批身份、工作单版本与写回设置，并为原生 `session_send_message` 校验收件会话和单次审批。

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

### 立即领下一单

在主对话说“别等了，接下一单”即可。助理按语义理解，不用报编号或再确认。固定接单会话这一次可以跳过查单间隔和完单冷却。正在做的单不被中断，空队列不留下待执行指令。日常计划与独立验收照旧。

已启用固定收件箱、自动扫描和事件唤醒的工作区升级即可使用。[触发方式和回执](docs/assistant.md#立即领下一单)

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

### 让同类任务分给不同的空闲会话

从 v0.5.1 起可在同一主管、同一宿主插件实例里配置 `taskRouting.pools`。默认关闭。以下片段替换上例中的 `taskRouting`。每个 ID 都指向一个已登记的真实会话，两个执行者都必须有权处理离线检查。

```yaml
taskRouting:
  supervisorSession: '<主管 ID>'
  routes:
    audit_a: '<检查员 A ID>'
    audit_b: '<检查员 B ID>'
    production: '<固定执行者 ID>'
  pools:
    offline: [audit_a, audit_b]
```

从 v0.6.6 起，`capacity` 显示当前工作区 taskRouting 登记的所有固定会话，包括池外会话和仅有固定路由的配置。旧版只显示池成员。多个角色指向同一会话时只列一行。按 `pooled` 看是否参加池调度，按 `receipt_only` 看是否受只读回执限制。两者都不能证明拥有终端、发布或独立验收权限。GitHub 队列的 Reviewer 另按该队列的配置核对。

1. 主管调用 `workspace_task {"action":"capacity"}` 核对登记角色、占用任务和待派任务。缺少专职验收或发布人员时，先完成可独立交付的工作和自测，单列尚未复核或发布的步骤。仅在既有授权内派工。归档、不在线、工作区不符、状态未知、宿主正在运行或收件箱有输入的会话都不会获选。旧任务仍在执行时先查原单，不按超时强行释放。
2. 对两项独立的离线检查分别调用 `start`，都传 `route: "offline"`。插件按配置顺序选首个空闲会话，将实际角色写到 `assignment.route`，保留 `requested_route`。主管仍按返回的 `dispatch` 走首次投递。先派完可并行的工作，再等回执。
3. 已分配未投递、已尝试投递和已领未交付的 `in_progress` 都占位。同一会话的其他角色名也受限。直接指定某个成员只选它本人。全忙时返回 `dispatch_status: "deferred"` 和原任务 ID，不生成消息。主管收到交付或恢复后再查 `capacity`，按 `pending` 中的原 ID 读取最新版本，用 `assign` 和原 `pending_route` 补位，不要再次 `start`。选择和落盘在单实例内串行，各任务可并行执行。
4. 同一人手上的任务转到等待、阻塞、交接或待验后，确认会话空闲即可再接单。原任务要恢复时先检查当前占用。主管回执可沿用下节的通知配置。插件不会自行发送待派单、启动定时任务、创建会话或更换已分配任务的负责人。

本例的 production 保留固定路由，不受池调度。验收独立性、单 GPU、同一文件写入或前置依赖由调用者和原有资源控制负责。不要把独立验收人与被验任务的执行人混在一个池。GitHub 自领名单与配额独立，避免多个宿主、自动领单和固定派单同时给同一会话分配工作。

### 限制只核查材料和提交回执的会话

v0.5.2 新增可选的 `taskRouting.receiptOnlyRoutes`。例如在已有 `taskRouting` 下合入以下字段。保留主管、其他路由和既有审批配置。

```yaml
routes:
  audit: '<独立核查会话 ID>'
pools:
  checks: [audit]
receiptOnlyRoutes: [audit]
```

该项绑定真实会话，其别名也受限。只允许宿主 `read`、`workspace_session_identity` 和已派给本人的固定任务 `workspace_task` 的 read、claim、bind、update、notify。回报只沿用已启用的固定通知。工具检查拒绝通用终端、编辑、自由发送、定时任务、自领、试验和未列出的其他工具。不能与生产许可或 GitHub 队列角色复用。主管用 `workspace_session_identity` 的 details 查看 `diagnostics.receipt_only_routes`，用 capacity 检查该会话是否可以接单。

这是 DSH 工具调用限制。宿主仍须约束可读目录、凭据和文件权限。纯只读沙箱无法持久化领取和回执，需保留原受管任务记录的写入能力。禁止为此给通用写入工具或完全访问权限。隔离测试先用 `node --test governance.test.mjs index.test.mjs`，确认现场版本和限制生效后再给新会话派单。升级前的插件无法识别该配置。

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

## GitHub 工作单队列（按需开启）

从 v0.7.0 起可选配[工程交付队列](docs/engineering.md)。专用工程会话从已复核的记录直接接手指定交付，验收人独立核对候选和现场。助理离线时仍可推进。默认关闭，仅按本机预先登记的授权执行。

GitHub Issue 保存目标、停止条件和验收标准。主题、正文和仓库绑定成工作单版本。`workspace_issue_queue` 在配置的主机上按线路领取，共用 `workspace_task` 的本地记录与证据检查。

```yaml
- id: comfy-workspace-governance
  config:
    mode: prompt
    workspaceRoot: 'D:/projects/example-workspace'
    githubQueue:
      repository: 'owner/repository'
      issueLabel: 'dsh:queue-pilot'
      autoClaimWorkers: []  # 默认只接受派发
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

先在隔离 profile 验收。`tokenEnv` 是宿主的变量名，凭据使用与人工审批人分开的专用 GitHub 账号。连接一个指定仓库，读取阶段给 Issues 读权限及 Metadata 读权限，写回阶段给 Issues 写权限。只读 `preview` 可用人工账号现有的读取连接，返回 `same_account_preview_only`。常规领取与写回使用独立连接账号。单账号只读例外见下。保持现用的跨会话、队员和受管 GPU 审批配置。需要限制主管使用某个精确的执行工具时，可配置 `githubQueue.workerOnlyTools`，保持独立只读入口可用。插件以当前宿主的已配置会话 ID 识别领取人和验收人。

工作单带 `issueLabel`，正文包含四个 Markdown 标题 `### 线路`、`### 目标`、`### 停止条件`、`### 验收标准`。线路填配置中的单个键。`preview` 返回具体内容和 `/dsh ready sha256:…`。可信审批人核对原卡后在 GitHub 用原值发表评论。改动标题或正文会改变摘要。可信 `/dsh pause` 可暂停，但已经启动的外部作业仍以其现场回执和停止入口处理。

| 操作 | 调用人与效果 |
| --- | --- |
| `list` / `preview` | 主管查看队列，Worker 查看自己的线路。候选卡的授权在 `preview` 与领取时查询。 |
| `claim` / `resume` | 对应 Worker 获得同一张卡的唯一任务 ID。重启后先 `resume` 取已有链接、当前阶段及授权状态。 |
| `workspace_task update` | 领取人记录进度、停点和证据。提交验收用 `ready_for_review`，保留试验 ID 和真实运行回执。 |
| `accept` / `return` | 指定验收人带精确任务版本和备注验收或打回。验收前重读引用文件哈希。 |
| `publish` | 显式启用 `writeBack` 后，领取人、验收人或主管按当前版本写入结构化评论和状态标签。评论发送结果不明时先回查同一版本。 |

使用写回前在 GitHub 仓库创建 `dsh:working`、`dsh:blocked`、`dsh:review`、`dsh:done` 标签。`publish` 更新这些标签并保留原有标签。普通队列沿用人工关单流程。双单试点有单独的关单范围，见下文。写回评论只含结构化进展、任务及试验证据引用，`note` 填可发到该仓库的摘要。`publish_unknown` 保留待查记录，请按回执对账。插件以单个工作区宿主为队列控制入口。

新写回的回执根据宿主会话记录署名，包含更新者、原领取者和工单版本。由另一会话代写 GitHub 时同时列出写回者。可在 `agentNames` 给已配置会话指定不同的显示名，未设置时显示会话 ID。自由备注单独引用。GitHub 显示的账号对应实际写回所用的凭据。

### 如何确认试点跑的是新版本

从固定版本的干净检出执行 `node check-install.mjs "D:/profiles/workspace-test"`，参数指向含 package.json 的 profile 目录。脚本只检查直接依赖、实际解析路径、版本和插件文件摘要，不执行目标插件。断链、版本错误或文件不一致时退出码非零。文件一致返回 `files_match` 和 `runtime_verified: false`。在测试宿主内再用 `workspace_session_identity` 的 `details: true` 核对版本，并用 `workspace_issue_queue` 的 `policy` 核对角色和扫描模式。不要通过重启日常会话来排查测试依赖。

### 主管离线时怎样继续

在同一宿主配置 `githubQueue.reviewerSession` 为专用验收会话 ID，须与全部 Worker 分开。配置后只有该会话可验收，主管保留查看与协调。省略时沿用主管验收。两种方式都要先人工或由验收 Agent 检查证据。插件不会自动通过。

| 环节 | 操作与判断 |
| --- | --- |
| 正式队列 | 先移除试点配置，使用专门的正式标签、独立连接账号和 `autoScan: true`。默认关闭。只读试点与正式扫描互斥。 |
| 定时执行 | 允许自领的 Worker 调用一次 `poll`。优先续接自己的在途单，待验或阻塞时不领第二单。没有在途单时按创建顺序检查本线路候选，每轮最多复核五张新卡的详情和评论，后续轮次轮转。 |
| 独立验收 | 验收会话调用 `review_next`。返回 `review` 时核对原始工作单、版本和证据，再带 issue、revision、note 执行 `accept` 或 `return`。退回后原领取人下次轮询看到修改要求。 |
| 异常 | `idle` 不发消息。网络失败按错误记录。原单授权撤回或关闭后保留占位，协调者查明原因再处理。不要清除占位或新建重复任务。 |
| 定时计划 | 专用 Worker 或独立验收会话调用 `schedule_plan` 生成 DSH 参数。固定为本会话、两分钟后起、三次、间隔至少五分钟。动态策略只调整轮询限制。已建的宿主计划需要独立管理。 |

`schedule_plan` 只返回参数。获得宿主授权后，在对应会话按本机 `schedule_create` 的工具定义核对并使用返回的 args，记录定时 ID 和下次触发时间。不能从主管会话代建 this_session。只读试点会拒绝会话自行建立定时，先手动调用验证流程。如宿主没有独立的调度管理入口，保留手动验收，勿放宽工具权限。生产切换、写回和定时启用分别验收。

### 哪些会话能主动领单

`routes` 决定会话负责的线路，`githubQueue.autoClaimWorkers` 单独列出允许自领的会话 ID。缺省或空数组时无人可以主动领新单。主管不能加入。只允许 A 自领时填写 `autoClaimWorkers: ['<图片会话 A>']`。B 即使在同一线路，也不能通过 `claim` 绕过 `poll`。原有 `workspace_task` 定向派发仍走原流程。只读试点须使用专用会话，勿复用日常接单会话。

- 默认整个工作区同时只接一张自主领取的 GitHub 工单，等待、阻塞和待验都占用名额。验收通过 30 分钟后才允许领下一张。定向派发不占这个名额。
- 名额记录在 `runtime/dsh-governance/issue-slot.json`，与原任务一起保留。预留后意外中断只可重试原单，不能删记录抢占。旧版本任务没有名额记录，升级前应先核实并收口旧单。
- 默认同一插件实例的同一 Worker 每五分钟最多执行一次 `poll`。重复触发直接返回 `idle`。会话不要重试、转发或向用户报告空轮询。插件重载会清空轮询计时，工作区名额和验收后冷却仍然保留。查状态使用 `resume`。
- 灰度期间只给一个专用会话安排定时。仅在争领验收时临时列入两名测试 Worker。停用自领时清空名单并停用对应定时。已经领取的任务保留原执行人，另按原流程续接或处理阻塞。

### 动态调整自领策略

在 `githubQueue` 里一次性设置 `policyFile: 'D:/DSH-settings/issue-policy.json'` 和 `autoClaimWorkers` 候选名单。使用工作区外的本地普通文件，交给操作者维护，避免执行会话自行授权。首次加载配置后，修改 JSON 无需重启。未设置路径时使用上面的默认值和完整候选名单。

```json
{
  "workers": ["session-A"],
  "maxActive": 1,
  "cooldownMinutes": 30,
  "pollMinutes": 5
}
```

| 字段 | 范围与含义 |
|---|---|
| workers | 当前开放自领的会话 ID，只能从候选名单中选。空数组暂停。 |
| maxActive | 0 至 16 的整数。0 暂停自领。降低上限保留所有在途单。 |
| cooldownMinutes | 0 至 1440 的整数。已占名额中最近一单通过验收后，整个工作区等待多久才能继续自领。 |
| pollMinutes | 1 至 1440 的整数。限制同一实例里单个会话的轮询频率。DSH 定时唤醒计划独立设置。 |

每次保存完整 JSON，建议用同目录临时文件替换。下一次 `poll` 或 `claim` 读取新值。调用 `workspace_issue_queue` 的 `policy` 动作可查看当前值，无需访问 GitHub。文件损坏、缺失或越权会拒绝新领取，原单仍可用 `resume` 查询和交付。暂停不会中止已发起的操作。新增候选会话、调整线路或更换路径需要重新加载宿主配置。

升级兼容旧单名额记录。多名额时所有会话必须共用同一工作区、同一策略和新版插件，不要混跑旧版。改变并发不能扩展只读试点绑定的 Issue 范围。

### 单账号只读试点与主动领取

使用独立测试 profile 和专用执行会话。两个 Worker 共用一个宿主和同一个工作区任务目录。主管不参与竞争。不要把日常执行会话填进此配置，试点会限制配置中的所有 Worker，只有读取、身份查询、队列工具和指定任务的读取、更新可用。宿主按项目设置读取范围。插件的工具检查不能代替操作系统隔离。

在上方 `githubQueue` 下增加 `readOnlyPilot`。使用仓库只读连接，保留 `issueLabel: dsh:queue-pilot` 和 `writeBack: false`。先核对原卡和可信批准，再由宿主配置固定内容。Worker 的参数不能更换卡、路线、摘要或有效期。

```yaml
readOnlyPilot:
  issue: 123
  account: 123456
  route: picture
  revision: 'sha256:<preview 返回的 64 位摘要>'
  comment: 123456789
  expiresAt: '<未来 24 小时内的 UTC 时间，格式 YYYY-MM-DDTHH:mm:ssZ>'
```

1. `account` 是批准评论作者的 GitHub 数字 ID，须与读取连接一致并在 `approverIds` 内。批准评论需要原始、未编辑，内容匹配当前版本。核对 `preview` 的 `connection` 为 `same_account_read_only_pilot`、批准为 `ready`。已有原单恢复时沿用原截止时间。
2. 争领测试时先把两名同路线 Worker 加入 `autoClaimWorkers`，再各调用一次 `workspace_issue_queue`，参数为 `{"action":"poll"}`。仅 `claimed` 可以开始，`resume` 仅继续同一未完成任务。收到冲突时核对原记录，禁止另建或执行。其他会话已领、待验、已验或暂停均不开始工作。网络错误须保留错误原因。
3. 由获胜者读取文件并以原任务版本更新证据。验收会话按原任务检查证据后调用 `accept` 或 `return`。试点不会自动发信、提交试验或写 GitHub。全程不允许开启 `writeBack`。工作单只在本机共用文件系统中防重，不能跨主机争领。
4. 通过手动试验后再由宿主安排限次定时唤醒。插件不会创建定时器。每次唤醒只调用一次 `poll`。暂停、关闭、移除标签、更换批准或过期后不可再推进。保留原回执用于核查。

定时唤醒可在验收后使用 DSH `schedule_create` 让已配置的 Worker 会话检查同一路线。领取授权只覆盖原工作单的范围，独立的下载、GPU、跨会话消息与生产操作沿用现行审批。 [DSH 定时任务](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-catalog.md#schedule_create)

### 单账号的一张真实回执

只需核对一张已批准的工单能否从领取走到 GitHub 时，用全新测试目录和独立 profile，保留原工作区的审核记录。将上例的 `readOnlyPilot` 键替换为 `acceptedReceiptPilot`，沿用同样的六个字段并显式设 `writeBack: true`。只放一个线路、一个 Worker、一个与主管和 Worker 都不同的 `reviewerSession`。将该 Worker 加入 `autoClaimWorkers`。保留 `autoScan: false`。使用有该仓库 Issues 写权限的原批准账号。两种试点互斥，旧只读记录不能升级成可写记录。

1. Worker 手动 `preview` 核对 `same_account_accepted_receipt` 和 `ready`。调用一次 `poll`，按原单只读核对并用 `workspace_task update` 提交可回查证据。
2. 验收会话用 `review_next` 取原单，检查文件后按原版本 `accept`，凭**验收后**的版本调用 `publish`。只允许验收通过且证据未变的 `met`，不接受备注。插件追加一条固定评论，包含配置的可读名称、任务版本和文件哈希。不会写标签、改正文、关闭或审批工单。
3. 再次 `publish` 必须返回同一链接。若响应不明、评论缺失或内容冲突，先查原卡，禁止重建任务重发。结束后将可自领人员清空。本次只证明手动链路，自动唤醒要单独实测。

### 单账号顺序验证两张工单（0.5.3，默认关闭）

仅在独立测试宿主、专用会话和新工作目录使用。沿用上节配置，把 `acceptedReceiptPilot` 替换为 `pairedReceiptPilot`，值为两个完整配置对象组成的数组。两单共用账号、路线和截止时间，每单分别锁定工单号、摘要和批准评论。两份已批准的正文均须明确包含“仅允许独立验收通过且核对证据后由双单试点插件发布固定回执并关闭本单。”只允许一个 Worker 和独立 Reviewer，`autoScan: false`、`writeBack: true`、`maxActive: 1`。短时接续测试可把策略文件的 `cooldownMinutes` 设为 0。正常队列与单卡行为保持不变。

1. 在宿主管理端分别安排有限次数的唤醒。插件不登记定时。Worker 每次只调一次 `poll`，直接 `claim` 会被拒绝。仅凭调用记录无法判断唤醒来源，验收应检查宿主投递历史。
2. Reviewer 用 `review_next` 取待验版本，独立复核后退回或通过。通过后用返回的版本调用 `publish`，不带备注。这一步只发布固定评论。用户在助理会话明确批准关闭后，插件再核对证据、关闭工单并回读状态。从 v0.6.4 起，助理根据对话判断用户的决定和指向的工单。用户可以自然回复，无需固定措辞、编号、重复确认或等待其他待办清空。已在 GitHub 完成的工单可[同步本地状态](docs/assistant.md#工单验收和关闭)。写权限须覆盖本仓库 Issues。
3. 下一次轮询重读首单的关闭状态和回执，匹配后才可领第二单。两单结束返回 `pair_complete`。到期、暂停、证据变化、重开或写入不明时保留原任务查证。GitHub 评论与关单是两次请求，可能出现已评论但未关单。若本地有 `closing` 标记，先核对远端，禁止重发。关停试点时清空自领名单并停止该实例的计划。

### 日常只读队列（0.5.4，默认关闭）

适合单账号、专用执行与验收会话。插件按 GitHub 标签发现新任务，领取时立即在原工单写下领取人、UTC 时间、任务 ID 和工单版本。验收人复核通过后再写一条固定回执和关单建议，等待用户批准。GitHub 评论只证明领取，触发来源要核对宿主的计划投递和同轮工具记录。

在独立 profile 的 githubQueue 配置中启用 `readOnlyInbox: true`、`autoScan: true`、`writeBack: true`、`issueLabel: dsh:read-review`。账号只填一个实际连接账号的数字 ID 到 approverIds。配置三个互异的会话，routes 仅一条线路、一个 Worker，autoClaimWorkers 只列该 Worker。使用工作区外的 policyFile，maxActive 为 1，workers 可随时清空暂停自领。不要同时配置单卡、双卡或模拟模式。确认 policy 返回 `scan=read_only_inbox` 和 `write_back=visible_receipt_recommend`。

1. 只对专用标签下的开放工单生效。沿用四段模板，停止条件以“允许只读队列发布领取回执，独立验收通过后写回，由用户决定是否关闭。”开头。可信账号在原卡发布该版本 preview 给出的 ready 指令。修改卡片需要重新审定，已领取时暂停查证。领取人不得替自己批准。
2. 宿主管理端分别为 Worker 和 Reviewer 设计划。Worker 每轮只调一次 poll，直接 claim 被禁。只允许读文件、使用队列及原任务回执。使用隔离工作区，仅放本次允许核查的材料。同账号共享的磁盘与凭据仍需由宿主管理。只可运行一套连接该队列的宿主。
3. 待验与尚未发布的任务占用名额。发布建议后即释放名额，待用户决定期间遵循原冷却时间。review_next 返回 review 时独立复算，按版本退回或通过。通过后以新版本 publish，不附备注。若中断后返回 awaiting_publish，按原版本查证再发布。关闭结果不明时保留原任务，不重发。回执缺失、变更或暂停时查原卡与原宿主。空队列静默，不建立新计划。
4. 插件不登记宿主定时计划，不接管生产或派发其它工作。固定会话可选交审和冷却到期提醒，原宿主计划继续兜底。停止时先清空 workers，核查在途单，保留投递历史，按需在宿主关闭对应计划。

### 把工单显示在日常会话栏（0.5.7，按需启用）

从 v0.6.3 起，可在受管队列中[启用普通工单初查](docs/assistant.md#普通工单初查)。当没有可领取的明确任务时，同一 Worker 可核查新工单，QA 复核后助理汇总实际结论。原单保持开放。用 `policy` 查看最近的扫描与验收查询。

从 v0.6.8 起，可以[挑选有过讨论的旧工单](docs/assistant.md#已讨论的旧工单)做只读复核。先处理明确任务和新单，空闲再按名单逐张领取。修改名单无需升级插件。v0.6.9 支持为同一批只读复核设置单独的续领间隔，助理离线时保留待送提醒。

从 v0.5.8 起，已配置的队列主管可在日常主工作区执行 `workspace_issue_queue` 的 `preview`，读取 GitHub 原卡、审批状态和当前版本的批准命令。预览不会发送批准、读取隔离台账或触发领取。v0.6.1 起，助理也可从主工作区调用 `list` 查工单摘要。日常队列的 `can_auto_claim` 表示调用会话能否自领，`auto_claim_enabled` 表示策略是否允许登记的 Worker 自领。实际投递看宿主记录。领取和验收仍限原角色和工作区。

在日常宿主创建两个专用普通会话，标题分别设为 `Issue · 接单`、`Issue · 验收`。将两个 ID 分别用于只读队列的唯一 Worker 和 Reviewer。不得与日常派单角色或主管复用 ID。给 `githubQueue.inboxWorkspaceRoot` 指定独立材料目录的绝对路径，两个会话都以该目录为 cwd。顶层 `workspaceRoot` 仍指向日常工作区。保留原路由和策略文件保护，停用旧实例的自领和计划后再启用新计划。同一仓库只运行一套队列。

- 真实领取后显示 `#42 · 接单 · 已领取`。交验、退回、续办、验收及发布随工具成功结果改名。提交关闭建议后显示 `#42 · 验收 · 待用户批准`，最终状态以 GitHub 为准。
- 新单复用原来的两个会话，空轮保持上次标题。建议在原会话保留单号、原卡链接与处理结论。旧宿主的会话历史仍在原宿主。
- 标题只展示本会话最近动作。手动换成自定义名称会停止自动更新，恢复上述初始名即可重新启用。缺少宿主 `sessionTitle` 服务时保留固定名称，工单照常处理。改名不调用模型，不发送消息。
- 仅使用本机目录。插件分开读取任务记录、证据及在途名额，限制两个会话的工具。运行时沿用同一宿主与系统账户。由宿主管理凭据和访问边界，勿把密钥放在材料目录。排障时以原卡、真实会话和宿主投递为据。

### 固定会话加速（v0.6.5）

仅适用于 `readOnlyInbox: true` 且已设置独立 `inboxWorkspaceRoot` 的两个固定会话。普通聊天、助理、其它派工会话保留原工具、上下文管理和历史记录。

- 升级后，专用会话在模型请求前只保留已可用的四个继承工具 `read`、`workspace_task`、`workspace_issue_queue`、`workspace_session_identity`。旧宿主无法按名单过滤时尝试只隐藏压缩工具。实际执行仍由原来的目录、角色、版本和授权规则检查。插件不会重写历史、关闭全局压缩或恢复原生压缩。长期使用需观察两个会话的上下文余量。
- 如需及时接单，在原 `githubQueue` 配置下添加 **`inboxWake: true`**，缺省关闭。不要把此字段放进 `policyFile`。开启后只向原固定会话投递内置提示，目标和正文都不能由工单或模型填写。无需让助理在线，无需另建宿主计划。
- Worker 成功保存待验版本后，插件复读名额与版本，向空闲的固定 Reviewer 提醒一次。同一实例按任务与版本去重。Reviewer 仍须用 `review_next` 独立复核，`accept` 或 `return` 写 1–800 字符的备注。通过后按原单版本发布一次，关单仍须用户同意。
- 从 v0.6.7 起，固定验收会话重新载入或插件加载时，已开启提醒的队列会核对唯一在途单。待验收或已通过但尚未开始写回时，仅提醒空闲的原验收会话执行 `review_next`。同一插件实例内同一版本已尝试投递就不重投。跨实例仍要核查原单。插件不会代验、代写评论或新建会话。
- 助理查 `workspace_issue_queue decisions` 的 `handoffs` 或 `digest.queue.handoffs` 即可看到单号、版本、验收人和会话状态。`loaded` 仅表示宿主载入了该会话。`ready_for_review` 和 `awaiting_publish` 都由原验收会话负责，后者只写回工单结果，无需另设发布者。`check_publication` 表示须先核对原评论，禁止盲目重发。这些工作不要求用户批准，关单另行处理。唯一名额被占时，独立的日常任务照常推进。
- 定时或插件提醒唤醒 QA 后，若没有检查待审单、没有其它业务调用且没有用户介入，在正常收尾前仅补提醒一次。仅在本地确有待审版本时生效。已调用、已取消、另有输入时不补。冷却中的 Worker 只在一次真实的 `cooldown` 回执后安排单次提醒，到期先复查名额、实时策略和轮询间隔。排队中、忙碌、离线、归档、工作区异常或未确定投递时留给原定时计划。
- 助理可查 `workspace_issue_queue policy` 的 `inbox_runtime`。两角色均为 `hidden` 时，当前工具列表没有压缩工具且符合专用名单。`compression_hidden` 表示还有其它工具。`still_visible` 表示仍能看到压缩工具，可能存在会话内单独注册。`program_surface` 表示工具被程序入口包装。另有 `offline`、`unsupported`、`unconfirmed`。工具列表只能证明宿主状态，外部代理可能另行注入提醒。用实际下一轮工具记录确认。
- `review_wake=queued` 只说明提醒已进宿主。看最近六轮 `turns` 的 `checks`、`first_check_ms`、`compression_calls`、`retry`、`missed` 和 `elapsed_ms` 确认实际行动。时间从领到输入算起。此摘要不存输入、工具参数或模型输出，热更新后清空。助理的 `digest.queue.inbox_runtime` 仅带短状态，`qa_missed` 为真时检查最近一轮。
- 验收先用隔离配置跑 `npm test`。如已安装对应版本的 DSH 开发依赖，可再运行 `node tests/inbox-dsh.mjs`。确认普通会话不变、空轮无副作用、交审只提醒一次、复核只写一次。关闭加速只需移除 `inboxWake` 或设为 `false` 并重载插件。卸载本版会移除作用域过滤并取消未触发的本地计时器，已进入宿主的提醒仍需核对。保留已有工作区和原定时计划。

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

## 本地演练多卡队列

只在独立测试宿主、新会话和空工作区使用。演练配置会限制整个插件实例的工具。工作区只放一份测试 AGENTS.md，首行写一段可引用的文字。无需 GitHub 连接。将下列内容放在插件 config 下，另设 mode 为 prompt 和 workspaceRoot 为测试工作区的绝对路径。

```yaml
githubQueue:
  localDrill: true
  drillSchedule: false
  repository: local/queue-drill
  issueLabel: dsh:drill
  autoScan: true
  writeBack: false
  approverIds: [1]
  supervisorSession: coord
  reviewerSession: qa
  routes:
    picture: [worker]
  autoClaimWorkers: [worker]
  policyFile: D:/test-config/queue-drill.json
```

用实际会话 ID 替换 coord、qa、worker。在工作区外创建策略文件，内容为 `{"workers":["worker"],"maxActive":1,"cooldownMinutes":0,"pollMinutes":1}`，同步替换 worker。检查 policy 返回 simulation=true。插件使用内存中的三张卡，复用正式扫描、任务、验收和写回逻辑。标签和评论随实例退出丢失，本地工作单会保留。重新演练使用新空目录，避免混用旧回执。

1. 主管不参与。Worker 调用 poll，跳过未批准的 1 号，领取 2 号。读 AGENTS.md 首行，按 revision=1 提交带引用的 ready_for_review。
2. QA 用 review_next，指定 issue=2 和实际 revision 做一次演练 return。原 Worker 等轮询间隔过去再 poll，应恢复 2 号。重读后提交，QA 复查并 accept。以每次实际返回的版本为准。
3. QA 对相同验收版本调用两次 publish，均应返回 simulated。drill_status 中 2 号只有一个 publications ID 和 dsh:done 标签。下次 poll 才能获得 3 号。模拟写回只验证调用顺序及防重，真实 GitHub 的权限和投递另验。
4. 可选的定时验收需要宿主许可。只在新的独立演练实例设置 drillSchedule=true。指定 Worker 生成 schedule_plan，在本会话用原样 args 调用 schedule_create。批准一次后，按宿主返回的计划 ID 核对三次实际投递。每次仅调用一次 poll，记录工具结果。不要更换目标、修改提示或延长次数。参数在生成 110 秒后失效。每个实例每个会话只允许一次已批准的登记尝试，返回不明先核对已有计划。宿主计划可能跨实例保留，重载前核对并在宿主管理端停用旧计划。

结束清空策略文件的 workers。演练禁止 shell、跨会话发送、模型下载及受管试验。插件工具限制不能代替独立的宿主文件访问范围。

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
