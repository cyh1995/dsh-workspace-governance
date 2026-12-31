# 工程交付队列

适用场景是已经有候选提交、明确的发布授权和一个可以独立核对的静态页面。一次配置一份交付。默认关闭。

| 谁 | 何时接手 | 做什么 |
| --- | --- | --- |
| 原接单和验收会话 | 日常领单 | 照常完成只读核查，向来源单写入已复核的回执 |
| 专用工程会话 | 插件读到指定回执 | `workspace_engineering run` 调用锁定的本地脚本预检 |
| 原独立验收会话 | 预检完成 | `review` 核对候选提交、原页面摘要、现场基线、测试结果和 HTTP 证据。带原 digest 调用 `accept` 或 `return` |
| 专用工程会话 | 独立验收通过 | `run` 仅发布所验版本，并核对远端提交和现场页面 |
| 原独立验收会话 | 配置了页面回读 | `check_live` 由插件独立读取现场磁盘和本机服务，逐段比对 |
| 专用工程会话 | 完成、退回或执行异常 | 固定评论写回目标单，助理可从 `status`、`decisions.engineering` 或 `digest.queue.engineering` 查询。用户决定关单 |

## 接入

日常实例已启用独立只读收件箱、受管作业、写回和 `inboxWake` 时，在 `githubQueue` 下添加 `engineering` 对象。使用有独立会话 ID 的普通本地会话，目录为日常工作区。不要把它同时配进普通派单路由或收件箱。它只能使用工程工具和身份查询。收件箱验收会话只多出工程验收能力。固定接单会话的工具集不变。

| 字段 | 含义 |
| --- | --- |
| `session` | 专用工程会话 ID |
| `reviewIssue`、`reviewVersion`、可选 `comment` | 来源单、版本和指定的复核评论数字 ID。预登记时可省略评论，插件仍检查原认领、验收记录、评论作者、原文、版本和证据 |
| `issue`、`version` | 目标单及版本。两个版本均为 `sha256:` 加上 `JSON.stringify([小写仓库名, 工单数字编号, 标题, 正文])` 的 UTF-8 SHA256 |
| `approvalRef`、`expiresAt` | 本机维护者根据用户的实际授权填写来源与截止时间。引用仅供核对。上游已复核不能授予发布权 |
| `commit`、`page`、`artifact`、`previous` | 40 位候选提交、相对 HTML 路径、LF 版新旧文件 SHA256 |
| `runner`、`port`、`tests` | 经审核脚本的原始字节 SHA256、本机服务端口、预期通过的测试数 |
| 可选 `readback` | 一到四对首尾标记，如 `[["<style>", "</style>"], ["<main>", "</main>"]]`。对本机根路径下的同名页面执行 GET，拒绝重定向及超过 1 MiB 的响应。仅核对代码，不能验证桌面行为 |

部署脚本放在日常工作区 `runtime/dsh-governance/engineering/<runner>.py`。只接受已审核的本机工具。**脚本拥有宿主策略允许的执行能力，必须自行限定目标仓库、路径、停令、测试、回读、回退和授权边界**。不可从工单或模型下载、拼接、选择脚本。保留本机配置与工具目录的访问控制。

插件只传 `prepare <port> -` 或 `publish <port> <base>`。两次均需重新核对目标与停令。标准输出为一个 JSON 对象，包含 `commit, artifact, page, previous, tests, port, http` 和现场基线 `base`。预检成功返回 `status=prepared` 和 `http=true`。发布成功另需 `status=published`、新提交 `field` 及 `remote=true`。异常返回 `status=blocked` 和不含敏感信息的短错误码 `reason`。

## 恢复与核对

任务 ID 由仓库、目标单、候选提交确定。日常工作区和独立收件箱分别保存执行记录和验收记录，路径均为 `runtime/dsh-governance/engineering/<task_id>.json`。插件在启动、回执写入和会话恢复时检查，并每分钟检查一次。仅在当前负责人空闲时唤醒，同一阶段每次加载最多提醒三次，间隔至少五分钟。助理离线不影响执行。

看到 `queued` 只能确认已排入收件箱。查 `next`、`live`、`field` 和 `report` 确认实际进度。发布期间断电、执行结果不明或回读异常时，先核对原记录、现场和远端。已尝试写回但应答丢失时，只核对原评论。禁止通过删记录、重复发布或换会话处理。

去掉 `githubQueue.engineering` 并按宿主正常方式重载即可退出。保留工程会话和两份记录。

## 0.7.1 按需接入和本机服务恢复

在 `githubQueue.engineering` 内设置 `hostSession: true`，由 DSH 自己创建或找回配置中指定 ID 的普通会话，并挂到已登记的日常工作区，标题为 `#工单号 · 工程`。宿主需要提供 sessionController、workspaceRegistry 和命名能力。缺少服务时，先看 `wake`。不会寻找登录信息、访问管理端口、恢复归档会话或占用其他会话。只有 `session_ready=true` 才表示身份和目录已匹配。未开启时沿用已有会话。

启用 `readback` 后可设置 `waitForPage: true`。服务离线时，预检、发布前和 QA 回读分别保留当前步骤，由本机定时检查继续。脚本若在首次写入前遇到临时断线，可返回 `status=waiting_service`、原 `phase` 和 `mutated=false`。已经写入或无法判断是否写入时禁止返回这个结果。此时核对现场和原记录，不自动重发。

### 在其他任务中复用

可单独配置 `githubQueue.localWeb`，包含 `port`、`page`（根路径下的 HTML 文件名）、`runner`（已审核脚本的 SHA256）。脚本安装到日常工作区 `runtime/dsh-governance/services/<runner>.py`。宿主调用的参数只有 `status` 和 `ensure`。脚本必须自行限制为已授权的非 GPU 本机服务，核实端口、停令和身份，处理并发，在启动后回读页面。标准输出返回包含 `port` 与 `status` 的单个 JSON 对象，状态可取 ready、offline、started 或 blocked，受阻可加短错误码 reason。

日常助理和已登记的普通执行角色可以用 `workspace_local_web`。只查询用 status，任务确实需要页面时用 ensure。收件箱和只读回执角色不获得启动能力。工具不接受命令、网址或端口参数。移除 localWeb 即可停用，若工程计划引用了它，同时移除对应的 serviceRunner。

工程任务需要自动恢复网页时，将 `engineering.serviceRunner` 设为同一 runner，且页面、端口必须一致。仅在有待办、服务离线时唤醒工程会话。工程会话核对授权与证据后尝试一次，成功后接着做原步骤。若被阻止，`service_restore` 显示原因。服务恢复后自动继续。实际已启动的任务可查 `web=started`。定时检查本身不运行启动脚本，不保持网页常驻。

## 0.7.2 发布前基线变化

在 `githubQueue` 下设置 `engineeringHeadRetries: 2`，与 `engineering` 同级。默认 0，支持 0 到 2 的整数。仅在核实锁定的脚本只会在**首次写入之前**返回 `status=blocked` 和 `reason=head_changed_since_qa` 时启用。不要将推送失败、页面差异或不确定的执行结果归入此类。

如果预检后的提交发生变化，旧验收只对旧基线有效。插件在原轮已收到 QA 接受票并写回阻断回执后，为同一交付另建一轮。执行前重新核对来源、权限、目标单和历史回执的作者、原文与编辑状态。新一轮从预检开始，重新取证和验收，即使现场又切回旧版本，也不能复用旧票。原记录、会话及授权期限不变。新文件名是上一轮文件名主干与回执编号组成的 JSON 数组的 SHA256 加 `.json`，两个工作区使用相同文件名。

看 `status` 中的 `attempt`、`previous_report`、`base` 和 `next`。首次为第 1 轮，最多共 3 轮。保留该设置直到交付结束。若仍有冲突，先协调该分支上的其他提交。禁止删记录重发。编辑过的旧回执、待核实写回、QA 退回及写入后的异常都不会触发新发布。
