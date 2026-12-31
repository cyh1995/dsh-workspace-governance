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
