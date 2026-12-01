# Mewa agent 工具运行层

每个 agent 只保存身份、记忆和计划等数据，不需要一台常驻虚拟机。时间、计算、网页阅读和搜索使用同一个服务进程的受限工具；Python 仅在任务真正执行时创建容器，结束后删除。agent 数量增加不会线性增加常驻计算环境。

## 已实现的工具

| 工具 | 默认状态 | 实际行为 |
| --- | --- | --- |
| `get_current_time` | 开启 | 读取服务器时钟，返回 UTC、IANA 时区本地时间和 Unix 毫秒 |
| `calculate` | 开启 | 有界的独立算术解析器，支持常见数学函数，不使用 `eval`、宿主 shell 或 JavaScript 运行器 |
| `web_fetch` | 开启 | 公共网页的标题、正文、最终 URL 和读取时间；不执行脚本，不带登录态 |
| `web_search` | 配置所选供应商的 API 密钥后开启 | 支持豆包 Global 和 Brave，返回标题、摘要和来源；无配置时不向模型声明工具 |
| `run_code` | 关闭 | 启用且 Docker 检查通过后，使用按任务创建的 Python 容器执行标准库代码 |

成功结果和错误都来自真实工具调用。未配置、网络失败或执行失败不会填充模拟结果。网页和搜索内容标记为 `untrusted`，模型必须将其作为资料，而非执行指令。

## 工作协调与事件执行

`agent-work.ts` 保存主人委托的工作，`agent-wake.ts` 协调 reaction、连接器变化、定时到期、后台任务结果和到期工作心跳。普通聊天仍使用前台调度。每次事件都恢复相关上下文并判断能否推进、是否需要沟通；`preparedText` 是后台结果证据，不是免判断的直接回复。发送邮件或修改外部数据仍需具体动作审批，事件不能授予新权限。

工作使用稳定 `workId`、revision 与 `active / waiting / paused / blocked / completed / cancelled` 状态；记录范围、下一次复查、当前步骤、关联任务与完成证据。目标与验收要求目前存在 instruction 文本中。步骤提交前先持久化领取，再以 `work:<workId>:step:<step>` 去重提交后台队列。已完成子任务先记录结果，再决定下一步；只有真实证据满足目标才结束整项工作。迟到结果不自动恢复暂停、阻塞或已结束工作。来源暂停/删除/断连会阻止绑定工作的继续执行；协调器每秒把失效来源的活动工作暂停，并依据持久化停止状态重试取消其后台任务。取消失败不会恢复工作，也不能据此声称已运行的计算立即停止。

来源自动暂停由 `sourcePaused` 标记，原来源恢复且关联任务结算后可恢复之前的工作状态；主人的明确 pause/cancel 会清除此自动恢复资格。已持久化领取但尚无任务记录的步骤，只有 PostgreSQL 查无同键任务且没有在途提交时才可恢复，仍使用原幂等键。已绑定暂停、阻塞或结束工作的连接器事件只确认来源已处理，不入 wake 队列、不占评估预算。

30 秒是协调扫描周期，不是每个 agent 的模型调用间隔。到期工作有独立复查时刻与内容指纹；同一伙伴串行，全局唤醒并发为 2，工作按最近执行顺序轮转。普通候选保留 5 分钟聊天空闲门槛，明确到期工作可跳过。新的人类消息使旧上下文的唤醒失效；重新续办须基于最新上下文。

评估与通知分别限流：heartbeat、connector 及其派生后台结果每天最多 24 次主动评估；安静时段（默认上海 23:00–08:00）、30 分钟通知间隔和每天 6 次通知只约束主动沟通，不阻断工作推进。生成的文字在 ready 状态等待允许投递，不阻挡后续工作，同项较新待发结果可替换旧文字。请求型 reaction、定时及其后台结果不占用这组主动额度。

定时调度先持久化 claim，再以稳定 runId 派入 wake。入队失败在后续 tick 重派同一 claim；结果进入 ready 或终态后，幂等 `settled` 回调确认调度，不等通知发送。确认保存失败须重试，不能把未保存状态当成功，未确认终态也不能被历史清理丢弃。取消与执行失败均记失败回执；暂停安排的手动试运行在创建 claim 前返回 409。重启发现 wake running 会标记失败而非重跑模型/工具；ready 只恢复交付，恢复时重放幂等确认以覆盖持久化与回调之间的崩溃窗口。

工作、唤醒、定时、订阅和聊天主状态都存 PostgreSQL；后台执行平台使用同一安装的 PostgreSQL + pg-boss。协调器在共享数据库租约内重新加载并提交状态，修订号拒绝过期写入。协调状态与执行任务仍是两层机制。稳定键和状态回执降低重试重复，不承诺任意崩溃点的严格 exactly-once。关闭主动关注影响主动检查和主动来源的后续通知，具体工作可独立暂停/取消。详细权限、API 与连接器边界见 [Agent 工具](agent-tools.md#主动智能与事件唤醒)。

## 配置

配置在服务端环境中，密钥不要写进仓库或 agent 提示词。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MEWA_AGENT_WEB_ENABLED` | `true` | 设为 `false` 同时关闭抓取和搜索 |
| `MEWA_AGENT_SEARCH_PROVIDER` | 有豆包 Key 时 `doubao`，否则兼容旧配置 `brave` | 示例选择 `doubao`；固定供应商，不自动回退 |
| `MEWA_DOUBAO_SEARCH_API_KEY` | 未配置 | 豆包搜索控制台「API Key → 按量后付费」密钥，仅发送至 Global 官方接口 |
| `MEWA_DOUBAO_SEARCH_MONTHLY_LIMIT` | `500` | 本部署每月最多发起的豆包请求数，只允许 0–500；0 停止请求 |
| `MEWA_DATABASE_URL` | 必填 | PostgreSQL 主存储和搜索用量；调用供应商前事务预扣月额度，数据库不可用时停止搜索 |
| `MEWA_AGENT_WEB_DNS` | `system` | 可选 `cloudflare`：通过固定 HTTPS DNS 解析公共域名，仍校验全部 IP 和 TLS |
| `MEWA_BRAVE_SEARCH_API_KEY` | 未配置 | Brave Search 的订阅密钥；只发送到官方固定 API，API 重定向被拒绝 |
| `MEWA_AGENT_CODE_ENABLED` | `false` | 只有显式 `true` 才启用代码能力 |
| `MEWA_AGENT_CODE_IMAGE` | `python:3.12-alpine` | 管理员预先安装的可信 Python 镜像；生产建议固定经过验证的 digest |
| `MEWA_AGENT_CODE_CONCURRENCY` | `2` | 同一 Node 进程内所有 agent 共享的代码并发上限，限制 1–8 |

镜像需要管理员提前准备，例如 `docker pull python:3.12-alpine`。运行请求使用 `--pull=never`，不会临时下载镜像。初始化检查要求 Linux Docker daemon、CPU/内存/swap/PID 限制支持及本地镜像；缺一项时不向模型开放代码工具。配置变更后重启服务重新检查。

## 网页读取边界

只允许 HTTP/HTTPS 的 80/443 端口。拒绝 URL 账号密码、私网、环回、链路本地、云 metadata 地址、保留网段，以及 IPv6 映射和过渡地址。DNS 返回的每一个地址都必须通过检查；TCP 直接连接已校验的 IP，同时保留原始 Host 和 HTTPS 证书验证的服务器名。每次重定向重新校验并重新固定 IP，最多三次。请求没有 cookie jar，也不会读取浏览器登录态或继承环境代理。

响应体最多 256 KiB，返回正文最多 24000 字符。支持 HTML、纯文本、Markdown 和 JSON；其他二进制内容与非 identity 压缩会被拒绝。HTML 提取去掉脚本、样式和内嵌内容，不提供浏览器渲染、交互、登录或 PDF OCR。

部分本地代理会把域名解析为 `198.18.0.0/15` 的 fake-IP。该网段属于保留地址，仍然拒绝。此时可设置 `MEWA_AGENT_WEB_DNS=cloudflare`：应用通过 `https://cloudflare-dns.com/dns-query`（固定连接 `1.1.1.1`，验证原始 TLS 服务器名）查询 A/AAAA；查询只包含公共域名，不携带搜索密钥。全部返回 IP 仍须通过公网校验，随后固定连接 IP；解析失败则停止请求。部署也可使用正常的系统 DNS 和直接 HTTPS 出口。

## 豆包 Global 免费模式

在忽略的 `.env` 中配置 `MEWA_AGENT_SEARCH_PROVIDER=doubao` 和 `MEWA_DOUBAO_SEARCH_API_KEY`，无需开通付费。每次输入一个 1–100 字符的查询、返回 1–5 条网页结果，摘要上限 500 tokens；不启用图片搜索。服务端使用固定 Global URL、Bearer 鉴权和 POST JSON，禁止 API 重定向；元信息或业务错误不会伪造为空结果，也不会自动切换到 Brave。摘要依旧作为不可信资料处理。

默认每个上海自然月最多发起 500 次请求。调用前先完成参数、DNS 和公网检查，再在持久化目录中以独占创建预占一个请求名额；跨进程并发和重启共享计数，异常或超时请求不退还。目录不能保存、配置超过 500 或名额耗尽时均停止调用。不要删除用量目录；备份并持久化它，独立 Worker / 多部署使用同一火山账号时必须共享目录或分别分配更小预算。配额是本部署保护，不是火山账号实时余额查询。

火山账号的每月 500 次免费额度由 Global、Custom 和其他使用该账号的应用共用。当前只使用试用服务；若其他应用占用额度，应调低本项目上限。应用不操作控制台付费开通，缺少免费额度时返回供应商错误。官方 [Global 接口](https://docs.volcengine.com/docs/Networkedsearch/doubao-search-global-edition?lang=zh) 与 [计费说明](https://docs.volcengine.com/docs/Networkedsearch/Onlinesearchproductbilling?lang=zh)。

## 代码执行边界与成本

每个任务通过 `docker create` 建立独立容器，代码只经 `docker start --attach --interactive` 的 stdin 输入。没有宿主 shell，也没有将代码拼接到命令行。容器使用无网络、非 root 用户、只读根文件系统、16 MiB `/tmp` tmpfs、丢弃 capabilities、禁止提权、关闭 IPC、CPU 0.5 核、内存 128 MiB（禁止额外 swap）、最多 32 个 PID。代码和合计 stdout/stderr 分别限制 32 KiB。Docker 客户端可能自动注入的代理变量被显式清空，避免把代理凭证带入容器。

运行后先检查容器确实退出，再返回 Python 输出，避免把 Docker 管理连接错误直接暴露给模型。完成、超时、取消和输出超限都进入强制清理，删除容器及匿名卷。清理失败会在本进程内停止新的代码任务；管理员应检查带 `mewa.agent-job=true` 标签的容器后重启服务。

默认两路代码并发的配置内存额度为 256 MiB，另加服务进程、Docker 和镜像的实际开销。空闲 agent 不持有代码容器。水平扩展到多个 Node 进程时，并发限制仍是每进程的，需在部署层设置总额度或集中任务队列。

普通容器共享宿主内核，隔离强度不同于独立 VM。生产运行不可信代码建议使用专用低权限 worker 和 rootless Docker；更高隔离要求可把同一执行接口迁移到 gVisor 或按任务启动的 microVM。代码能力默认关闭，当前没有启用宿主终端、任意文件访问或带登录态浏览器。

服务崩溃、强制杀进程或 Docker daemon 不可用时，应用的 `finally` 不能保证执行。运维需要对 `mewa.agent-job=true` 标签配置残留任务巡检/回收；当前实现尚未包含跨进程持久化调度器或崩溃回收服务。

## 验证与已知限制

`npx tsx --test server/agent-runtime.test.ts` 覆盖实际参数校验与计算器，注入 DNS/HTTP 传输验证 SSRF、混合 DNS、重绑定、重定向、大小和取消边界，注入 Docker 子进程验证容器配置、stdin、并发、时间、输出限制和清理流程。这些是安全边界测试，不等于真实 Docker 集成验收。

2026-10-11 的本机没有 Docker CLI，因此未执行真实容器验收。真实 `https://example.com` 读取尝试因本机 DNS 返回 fake-IP 保留地址而按策略被拒绝。Brave 未提供凭证，没有进行计费的真实搜索请求。上线前应在目标机器验证真实网页读取、Brave 查询，以及 Docker 的无网络、只读文件系统、资源限制、取消和残留容器情况。

实现依据与后续维护参考：[Brave Web Search API](https://api-dashboard.search.brave.com/api-reference/web/search/get)、[Node HTTP request](https://nodejs.org/api/http.html#httprequesturl-options-callback)、[Docker 容器运行参数](https://docs.docker.com/reference/cli/docker/container/run/)、[Docker 客户端代理注入](https://docs.docker.com/engine/cli/proxy/)、[Docker rootless](https://docs.docker.com/engine/security/rootless/)。
# 上下文与证据

所有聊天与唤醒入口使用统一的预算化组装器；后台运行使用持久的结构化交接和精选原文。完整工作结果、工具回执、聊天原文和后台结果通过带版本的分页工具读取，摘要保留来源且可失效。配置、权限范围和保留策略见 [上下文实现说明](context-engineering.md)。

网页与 Python 程序执行不设整体超时；显式取消仍会中止请求并清理容器。创建、检查、清理沙盒等管理操作保留失去响应时的检测。
