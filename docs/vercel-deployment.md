# Vercel 适配器参考（历史主站方案）

自 2026-10-13 迁移后，生产主站 `mewa.site` 的前端、API、WebSocket 和后台任务由 ECS 主程序提供。后续主程序发布直接使用 SSH 密码连接，按 [ECS 生产部署手册](ecs-deployment.md) 执行。

当前 Vercel 只承载 `services/ecs-bridge` 转发桥与独立的 `services/google-proxy` Google 代理。下文是此前主站 Function 方案的配置和历史验收记录，不代表当前生产架构；不要据此将主站重新发布到 Vercel。

部署入口是 [`api/index.ts`](../api/index.ts)：Vercel 托管 Vite 静态页面，Node.js Function 导出 Mewa 的 HTTP Server，并承接 `/api/*` 和 `/ws`。账号、会话、消息、伙伴工作区和私有文件使用 PostgreSQL；函数临时磁盘不保存业务数据。所有密钥仅放在项目的服务端环境变量，不能使用 `VITE_` 前缀。

`vercel.json` 显式声明 `app`（Vite 页面）、`backend`（HTTP API / WebSocket）和 `maintenance`（鉴权 Cron），避免 CLI 自动部署仓库中的 Docling Python 服务。Services 模式不会自动构建根 `api/`，所以两个 API 入口单独作为服务声明。公开 `/api/cron` 指向维护服务，其他 `/api/*` 和 `/ws` 指向后端，其余页面指向 Vite。Services 目前是公测；Docling 仍需独立 HTTPS 服务。

当前 Function 地域设为 `sin1`（新加坡），与新加坡数据库靠近；静态页面仍由全球 CDN 分发。若数据库改到其他地域，应同步调整 Function 地域。

## 必填配置

| 配置 | 要求 |
| --- | --- |
| `MEWA_DATABASE_URL` | Vercel 可连接的 PostgreSQL，当前会话级协调锁要求直连 / unpooled URL；不能使用事务池 URL，Function 地域应靠近数据库 |
| `MEWA_AUTH_SECRET` | 独立随机值，至少 32 字符；同一部署环境更新时保持原值 |
| `MEWA_CREDENTIAL_KEY` | 32 字节随机值的 Base64，保护 Google 等凭据；更新时保持原值 |
| `MEWA_DEMO_MODE` | `false` |
| `MEWA_BROWSER_ENABLED` | 默认 `false`；使用 Browserbase 时可以设为 `true` |
| `MEWA_BROWSER_PROVIDER` | Vercel 启用浏览器时必须为 `browserbase`；`local` 仅用于常驻 Node 服务 |
| `BROWSERBASE_API_KEY` / `BROWSERBASE_PROJECT_ID` | Browserbase 服务端凭据与项目；单任务单连接，keepAlive=false，不依赖付费 Keep Alive |
| `MEWA_AI_BASE_URL`、`MEWA_AI_API_KEY`、`MEWA_AI_MODEL` | 真实模型回复需要三项一起配置 |
| `SMTP_*` | 邮箱验证码登录需要可达的 SMTP 服务 |
| `MEWA_PUBLIC_URL` | 当前部署的 HTTPS 来源；注册 Google 登录还需匹配该来源的 OAuth 回调 |
| `CRON_SECRET` | 调用维护端点的独立随机值，至少 32 字符 |

不要上传本机 `.env`，也不要复制 `localhost` 数据库或 `127.0.0.1` Docling 地址。预览和生产分别配置，预览使用独立的空数据库，避免把真实账号和聊天复制进预览。`.vercelignore` 排除了配置、用户数据、备份、密钥和本地验收截图。

## 执行和定时任务

运行时自动使用 `MEWA_SERVERLESS=true`，关闭永久轮询 worker。请求完成后通过 `@vercel/functions.waitUntil` 保持执行上下文，继续处理已持久化的回复和有限批量的 PostgreSQL 任务；浏览器操作先登记到 PostgreSQL outbox，释放全局协调锁后执行，再重新加锁回填结果和唤醒伙伴；其他独立队列任务同样在锁外执行。聊天模型和应用快照提交仍在协调锁内，不能据此认定所有模型等待已并行化。协调服务使用串行写入，优先保证账号和聊天数据一致性，这个初版不承诺高吞吐。

`api/cron.ts` 提供 `GET /api/cron`，要求 `Authorization: Bearer <CRON_SECRET>`。它在独立数据库锁下推进已到期安排、队列与未送达结果。默认没有自动配置 Cron：**只靠请求触发时，网站无人访问的期间，提醒不能保证准时执行**。启用定时安排前必须配置调度器并实测：

- Pro / Enterprise 可在 `vercel.json` 配置每分钟调用 `/api/cron`。
- Hobby 的平台 Cron 最多每天一次，不适合分钟级提醒；可用独立调度器调用维护端点。
- Vercel Cron 只调用生产部署。预览部署需要手动调用维护端点，验证后才能认定后台任务链路可用。

当前配置每次 Function 最长 300 秒；运行时保留提交和释放锁的时间。中断的队列工作保留在 PostgreSQL，不会重置已经消耗的 token 预算。超出函数生命周期的任务仍需要更长时限的套餐、Workflow 或独立执行服务。

## 功能边界

| 能力 | Vercel 配置 |
| --- | --- |
| 登录、聊天、工作区、私有附件 | PostgreSQL；部署后需验证登录、隔离、刷新和再次部署后保留 |
| AI 回复、网页搜索 | 模型和搜索提供商密钥可用时启用；需要真实请求验证 |
| WebSocket | 原生 Functions WebSocket 公测；有时长上限，客户端重连后从 PostgreSQL 重新加载 |
| 后台任务 | 请求触发的有限批量执行；无人访问时由已配置的 Cron / 外部调度器推进 |
| 定时提醒 | 调度器配置并验证之前，不保证闲置期间准时运行 |
| Google 登录、Gmail、日历 | 可从 Vercel 出网，但必须配置 Google 项目和回调并实测授权 |
| PDF、Office 和 OCR | 需要外部 HTTPS Docling 服务；未配置时不能解析 |
| 浏览器操作、截图和下载 | 可配置 Browserbase Sessions；任务内复用一次连接，结束自动关闭；仅本人只读预览，无人工接管或共享控制 |

不能把 `/api/health` 的成功当作模型、SMTP、Google 或 Docling 的成功。部署验收至少覆盖认证边界、真实登录、消息持久化、两个账号隔离、模型回复、附件下载和 WebSocket 重连；后台任务需要额外验证真实队列执行及送达。

官方依据：[WebSocket](https://vercel.com/docs/functions/websockets)、[Functions 限制](https://vercel.com/docs/functions/limitations)、[waitUntil](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)、[Cron 使用限制](https://vercel.com/docs/cron-jobs/usage-and-pricing)。

## 2026-10-13 生产验收

生产站点为 [mewa.site](https://mewa.site)。Cloudflare 保留权威 DNS，根域使用 Vercel 为该项目返回的 CNAME，关闭代理；Vercel 已确认域名归属、DNS 配置和 HTTPS。前端、API 与维护入口分别声明为 Services，页面根路径 `/` 使用显式规则，避免通配规则漏掉首页。API Function 位于 `sin1`，生产和预览各有独立的 Neon PostgreSQL 库，并使用直连 URL 与 `sslmode=verify-full`。

云端实际验收通过：首页和健康接口 200、匿名业务访问 401、未授权维护访问 401；两个隔离的 QA 账号完成会话和入门流程；真实模型调用 `write_file` 并产生回复；工作区、私有附件和头像按主人鉴权；WebSocket 返回当前账号快照，注销后关闭连接。重新部署后，原会话、账号、消息、工作区文件、附件和头像均保留。QA 验证使用数据库中注入的专用验证码挑战，没有向真实邮箱发送邮件；测试账号和文件已清理。

合并最新 main 的伙伴状态功能后，完整测试为 517 项通过、0 项失败、1 项因缺少 Chromium 跳过，包含真实 PostgreSQL 测试。生产构建包括编译后的 PostgreSQL Worker。文件初始化在运行入口就绪前完成，`waitUntil` 覆盖后台处理和数据库租约释放的完整调用生命周期。

Google 登录的三个生产环境变量已补齐，已有 OAuth 客户端保留本地回调，同时注册 `https://mewa.site/api/agent-platform/google/callback`。线上按钮、Google 账号选择、回调和登录会话均已实际通过，首次登录成功进入账号资料页。基本登录只请求 `openid email profile`，没有授权读取邮件或日历。

Google 项目仍为 External / Testing；基本身份登录属于 Google 的例外，不要求测试用户名单。Gmail、日历等额外权限不属于这个例外，目前没有完成公开发布和对应权限的云端验收。依据：[Google OAuth audience](https://support.google.com/cloud/answer/15549945?hl=en)、[OAuth app state overview](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)。

网络工具已通过真实生产调用：模型调用一次豆包 `web_search` 和一次 `web_fetch`，两项工具均完成，共享 PostgreSQL 搜索额度新增一次预留。供应商设为 `doubao`，月额度 500，网页 DNS 为 `cloudflare`。此次专用测试账号和挑战已清理；保留真实 Google 登录账号。

## 生产配置核对与当前完整性

逐项核对本机提供的 34 项配置、生产环境变量清单及代码默认值，没有意外漏项。生产 Secret 不能回读，核对提交源与本地是否相同，并用真实模型、搜索与 Google 登录请求验证对应密钥；SMTP 仅确认配置已提交，未发送真实邮件。

| 配置组 | 当前生产状态 |
| --- | --- |
| 模型 | DeepSeek、120000 ms、16384 输出 token；空 reasoning effort 使用默认值；真实调用通过 |
| 搜索和网页 | 豆包密钥、供应商、500 次月额度、Cloudflare DNS 已配置；搜索和网页读取通过 |
| SMTP | 163 SMTP、SSL 465、用户名、密码、发件人完整；实际投递未验证 |
| Google | 登录配置和公网回调完整，真实登录通过；邮件 / 日历授权另行验收 |
| 数据与密钥 | 独立生产 PostgreSQL；认证和凭据加密使用独立生产密钥，更新部署保持稳定 |
| 浏览器 | 关闭；未接入常驻浏览器服务，本地会话数和浏览器 DNS 配置当前不生效 |
| Docling | 未部署外部 HTTPS 服务；本机 `127.0.0.1` 地址不能直接复制到 Vercel |
| 任务 | token 预算 120000；时限从本机 600 秒调整为 240 秒，Function 上限 300 秒；使用请求内有限执行 |
| 代码执行 | 关闭；未接入 Docker / 沙箱执行服务 |
| 定时安排 | 关闭；未配置无人访问时推进任务的调度器 |
| 其他默认值 | 网页工具默认启用，超时 12000 ms，最多 12 步工具调用；上下文和子任务输出限额使用代码默认值 |

**当前是核心功能加联网和 Google 登录的部署，尚不是完整版。** 要覆盖完整功能，还需要接入浏览器、代码执行、Docling 和定时调度服务，并验证邮件 / 日历授权及更长任务的执行方案。

## 附件上限与清理

聊天附件限制为每个文件 3 MiB、每位用户总计 100 MiB 或 1000 个附件。上传达到上限时，聊天输入区显示已用空间、数量上限和“清理”按钮，待发送的文字、附件及引用保持不变。

用户点击“清理”后，从最旧的本人上传附件开始删除整份文件，释放至少 50% 当前已用空间；若数量已满，也清理至少 50% 附件数量。因为按完整文件清理，实际释放量可能超过 50%。历史消息保留原文字，附件位置显示“附件已清理”；头像和其他用户上传的附件保留。

`GET /api/attachments/storage` 返回当前账号用量。`POST /api/attachments/cleanup` 使用 `requestId` 保存清理批次：先持久化清理标记，再批量删除 PostgreSQL 文件字节。失败重试或刷新页面会继续未完成的批次，已完成请求不会再次删除一半附件。接口使用登录身份确定所属用户，不接受调用方伪造的用户身份或文件列表。
