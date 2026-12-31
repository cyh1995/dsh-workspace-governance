# 个人助理、完成回执和用户决定

Agent 可以独立工作和结束。例行工作不等待助理上线。用户在主对话看到近期成果、证据及待决策项，只需处理需要自己决定的事项。

v0.6.1 修复了助理读取待决工单和无检查点任务时的输出校验错误。缺失的可选字段会省略。`digest.total` 包含工作区记录和待决工单，后者单列在 `issues`。升级后可查已验收的原单，不需要再次领取或重发回执。

## 接入日常工作

1. 使用 prompt 模式、已有的固定角色和独立验收会话。将 `taskRouting.notifySupervisor` 设为 true。主会话同时负责汇总 Issue 时，两处 `supervisorSession` 要一致。工具权限沿用原配置。
2. 已派发任务沿用原任务回执。没有派单的固定角色可用 `workspace_request report`，提供一句 `scope` 及 1 至 3 个 `evidence` 引用，每个引用含相对路径、行号和整行原文。插件核对后保存哈希。重复提交同一结论和证据沿用原记录。报告代表提交人声明，独立验收另看验收回执。
3. 需要协调或批准时用 `workspace_request ask`，提交 `category` 和单行 `scope`，说明对象、动作、影响及当前缺口，避免凭据。类别有 gpu_test、gpu_production、download、install、service、access、other。插件只向已登记在线助理投递固定通知，原文留在工作区。离线或投递不明时保留原记录，不反复唤醒。
4. 助理用 `workspace_request digest` 查看最近 24 小时的报告和工作区任务、待处理请求及队列决策。可用 ISO 时间 `since` 更改窗口。常规条目最多返回最近 30 条。待处理申请可单用 `list` 查；原申请人也能查本人结果。未配置固定路由时，助理可单用 `workspace_issue_queue decisions` 查队列。
5. 对已有授权的 GPU 测试，助理按停令、资源和已有许可协调，`coordinate` 仅回报协调状态。其他请求由助理说明范围和影响，通过 `consult` 在主会话请求一次用户决定，或 `decline` 退回。答复绑定原请求 ID，仅回原角色。审批缺失、超时或拒绝都不能继续受限动作。生产许可、资源锁、下载和发信仍由原工具核验。插件不会拦截所有第三方工具的原生弹窗，也不会监听未登记会话。

## 工单验收和关闭

- 日常模式的 policy 返回 `visible_receipt_recommend`，历史双单模式为 `paired_receipt_recommend`。旧模板中的关闭文字不会触发直接关闭。升级前冻结旧发布动作，保留原台账和计划 ID。
- QA 独立复核，再按同一版本 accept、publish。GitHub 回执含任务版本、署名、证据位置和摘要。状态变为 `pending_user`，日常队列释放名额。助理向用户报告工作结果、证据、剩余风险与是否建议关闭。未验收、证据不足或只在测试环境通过时说明缺口。
- v0.6.4 起，助理按主对话的意思判断用户是否同意、指的是哪几张单。允许自然表达，用户无需报编号、使用特定句式或再次确认。上一条提到多张工单也能按指代分别处理。只在无法确定指代时简短澄清。单纯问进度、转述、举例、否定或撤回均不能当成批准。
- 助理在本轮确认用户已同意后，用 `workspace_issue_queue` 的 `close`，由助理填对应的 issue、验收后 revision 和布尔字段 `user_approved=true`。多单逐一核对。未批准就保持开放。工具返回 `interpret` 表示调用漏填决定，助理直接按原对话补判，不再问用户。用户不需要看到或填写工具参数。
- 插件信任助理的语义判断，检查主会话、当前用户消息来源、原单版本、验收及证据，不再用正则判定措辞。正常对话关单不弹窗，不限回复长度或 15 分钟。只记会话、事件序号、时间与判定来源。新的输入会使正在写入的旧决定失效。旧客户端没有提供直接对话来源且未声明决定时，仍可请求宿主单次批准。此权限只用于建议关闭的原单，不能授权 L5 操作。
- 通过网页或其他客户端关闭后，助理可调用 `workspace_issue_queue` 并传入 `{"action":"reconcile","issue":42,"revision":4}`，使用该单的实际编号与版本。仅当 GitHub 为 `closed / completed` 且原卡版本、回执和本地证据都匹配时，才从本地待决列表移除。此操作不会写 GitHub 或补造授权。关单结果不明时先核对，禁止盲目重发。
- 该约束覆盖插件的 GitHub 关闭入口。其他客户端、网页或直接使用自有 GitHub 凭据的程序有各自的权限。共享账户下不能提供操作系统级隔离。

## 按需接入受管任务

可选的 `githubQueue.jobPolicyFile` 为两个工作区之外的本机 JSON 绝对路径。仅限已分开主目录和 inboxWorkspaceRoot 的日常队列，需要项目侧实现 `tools/issue_job.py`。不配置时保留原只读范围。此插件仓库不包含业务执行器。须审核安装的执行器、依赖、工作区、配置写权限与宿主执行权限。仅在维护人控制的本机使用。

- 只处理可信账号建立且仅带 `dsh:job` 这一种队列标签的开放卡。标题以 `[job:任务名] ` 开头，正文 1 至 600 字写目标和验收条件。原有 `dsh:read-review` 卡仍需逐卡批准，不能调用受管执行器。两类共用已有定时、并发和冷却配置。
- 策略包含 schema=1、repository、worker、root、inbox、runner（执行器原始字节 SHA-256）、enabled 和 jobs。每个任务配置需 enabled=true 及固定 kind。策略只允许本地配置授权的操作。修改策略随下次读取生效。L4、L5 必须额外绑定 issue、version（preview 返回的 revision）和带时区的 expires。L5 还要求助理使用 approve_job 在主会话请求用户批准，并绑定实际操作、目标、摘要和执行器版本。等待批准的 L5 不占日常执行名额。
- Worker 按原 poll 结果里的 task.next 执行。L1 review 核对材料，L2 cpu 运行固定回归，L3 patch 读快照后提交精确替换，L4 trial 走已授权实验，使用 run_job。L5 operation 在用户批准后用 operate。任务来源只传版本、身份和结构化编辑，不将 Issue 正文拼成命令。旧定时提示应更新为识别 github.job 的版本。
- 插件调用固定解释器 python 或 jobPython=python3，传入 `-I -B -X utf8 tools/issue_job.py run` 和一个 base64url 编码的 JSON 请求。执行器须独立核对本机策略、允许的操作与副作用，返回 task、revision、status 及证据。passed 必须匹配隔离区 `checks/job-<task>-<revision>/result.txt` 的 SHA-256 和首行 `PASS <name> <task> <revision>`。L3 还需 commit，pushed 仅表示实际推送成功。任务交验要引用该回执。pending 等原执行，source 等源文件审阅，blocked、failed 保留问题。执行结果未知时先查原始记录，不推定成功。

## 普通工单初查

v0.6.3 在原有受管队列上提供可选的普通 Issue 初查。日常的两个计划、名单、并发和冷却沿用原值。先处理已派工作和明确授权单。空闲时，Worker 查看最近创建的 100 条开放记录，在符合条件的工单中先处理较早的一张。只在配置了有效规则时额外读一次列表，无需新开定时计划。Worker 领取和 QA 复核都在原 Issue 留名，不改标签，不建子单。

在外部 jobs.json 顶层加入下列字段。示例假设已在 jobs 中登记并启用名为 source_review 的只读材料核查。fromIssue 是最小单号，titles 为标题中的任一关键词。初次接入应选定近期单号，避免翻动历史记录。

~~~json
{
  "intake": {
    "enabled": true,
    "fromIssue": 42,
    "rules": [
      { "job": "source_review", "titles": ["导出图片", "导出尺寸"] }
    ]
  }
}
~~~

- 只处理可信账号创建、尚未指派、无评论、未锁定的普通 Issue。可无标签或仅有 bug、enhancement。标题最多 220 字符，正文 JSON 编码后最多 4096 字节。须唯一匹配一条规则。旧只读审批单、显式任务、暂停单和 PR 不走初查。最多 16 条规则，每条最多 16 个关键词，每个 2 到 64 个字符。
- 仅限现有 review 或 cpu 任务。review 回执须列出材料相对路径和 SHA-256，cpu 须提供同目录 source.txt。命令、文件和依据由本地登记的执行器决定。交验至少引用本次 result.txt 和对应源码或材料。独立 QA 核对版本和实际结论后发布。不会据此建议关闭原单。
- 助理用 digest 查看最近 24 小时的 follow_up，说明实际发现、证据和后续工作。可用 decisions 指定原单查看旧记录。完整分析保留在本地，GitHub 只写固定回执和证据指纹。同一原单不自动重复初查。后续修复可另按原流程派发。
- policy 的 last_poll、last_review 和 digest.queue 记录本插件实例最近的实际查询，重载时清空。cooldown 的 next_eligible 是最早可领取时间，实际触发看宿主计划。无记录不能推断定时器是否运行。核查中原单或授权改变会停止旧核查，保留记录。断网不释放在途名额。将 intake.enabled 设为 false 即可停用普通单初查。

## 已讨论的旧工单

从 v0.6.8 起，受管队列可以复核几张指定的旧单。默认不开启。先检查明确任务，再看符合条件的新单，最后才按本地名单顺序查询旧单。旧单按编号直接读取，不受最近 100 条的限制。复用同一个 Worker、冷却时间和独立验收会话。历史讨论不作为命令或执行授权。

维护人在受保护的受管任务策略文件中增加顶层 `backlog`，含 `enabled: true` 和 `items` 数组，最多八张，编号不重复。每项包含下表中的字段。

| 字段 | 取值 |
| --- | --- |
| `issue`、`job` | 小于 `intake.fromIssue` 的正整数编号，已启用的初查规则中类型为 `review` 的任务名 |
| `source`、`question` | 该任务材料中的指定文件名，例如 `module.txt`，以及最多 480 个 UTF-16 单元的复核问题 |
| `recipeDigest` | 该只读任务的 `digest`，换材料后重新核对 |
| `version` | `sha256:` 加上对 `[repository, number, title, body]` 的摘要 |
| `comments`、`history` | 原评论数（上限 400）和对所有原评论按 GitHub API 原顺序映射成的 `[[id, user.id, created_at, updated_at, body], …]` 的摘要 |

摘要使用原始 REST 字段、JavaScript 的 `JSON.stringify`、UTF-8 和 SHA-256 小写十六进制。维护人先读完原卡和历史，再用本地工具生成名单，避免手抄摘要。可信作者、标签、未指派、未锁定和正文大小等限制仍生效。已出现领取或发布记录的工单不接管。

用 `policy` 检查 `managed.backlog`，用 `list` 查看 `backlog: true` 的实际候选。原单或历史变化时跳过对应项，其他单继续。领取后只允许本任务自身的领取和验收回执。交验引用本次 result.txt 和指定材料。通过后原单保持开放。要暂停旧单，只需将 `backlog.enabled` 设为 false，无需改计划或停用新单。修改在途工单的名单或材料会导致该次初查失效，建议空闲时更新。

### 同批续领和助理离线提醒

v0.6.9 支持可选的 `backlog.continueMinutes`（1 到 1440 的整数）。仅在已启用 `inboxWake` 且本批至少有两项时生效。比如设为 1，上一单验收写回后，下一次尝试仍需同时满足实际轮询间隔。默认五分钟内不会发起第二次轮询。省略此项即使用原冷却。

- 上一单和下一单均须为同一批已核对的 L1 旧单。每次复核写回后只保留一个本地计时器。到期前复读策略、单一名额、原单和讨论。已有明确任务或新单优先，原冷却仍适用于它们。禁用、换批、已有在途任务、执行会话忙或没有候选时不抢占。插件卸载会取消计时器，宿主计划继续兜底。
- `policy` 给出 `managed.backlog_continue_minutes`、`inbox_runtime.worker_due` 和 `worker_wake`。时间是最早可提醒时刻，实际领取看原单。已核过摘要的旧单正文可到 65536 个 JSON 编码字节，Worker 只会收到维护人写的短问题。新单仍限 4096 字节。
- 开启提醒后，已复核初查单的 `decisions` 和 `digest` 显示 `notification`。助理离线时保留 pending，原助理和原复核会话恢复后合并补送。queued 表示宿主已接受提醒，无法证明已读。unknown 表示投递结果不明，保留待核，不自动重发。pending 和 unknown 超过 24 小时仍可查询。提醒只包括工单号和查阅方法。助理从原台账读取结论与证据，在主对话汇总。补送不再评论 GitHub，不影响接单，不是用户批准。
