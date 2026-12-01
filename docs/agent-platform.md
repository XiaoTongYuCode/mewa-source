# Mewa 共享 Agent 执行平台

本模块实现 Playwright 浏览器、Google Gmail/Calendar、Docling PDF/Office、PostgreSQL + pg-boss 后台任务。Agent 身份和任务是持久数据，执行资源只在任务运行时使用；没有每个 Agent 一台常驻 VM。

## 运行结构

```mermaid
flowchart LR
  UI[主人私聊或群聊 / 工具面板] --> API[Mewa 聊天协调服务]
  API --> PG[(PostgreSQL)]
  PG --> Q[pg-boss 队列]
  Q --> AG[主任务 1 / 子任务 2]
  AG --> MODEL[模型 / 公开只读工具]
  Q --> DOC[共享 Docling 解析槽 1]
  API --> BROWSER[Playwright 浏览器槽 2]
  API --> GOOGLE[Google OAuth / 官方 API]
  AG --> PG
  PG --> API
```

账号、登录会话、聊天、成员关系、个人设定、伙伴工作区，以及执行平台的任务、预算、父子关系、输出、浏览器状态、Google 凭据/审批和文档缓存都存 PostgreSQL。私有附件与头像的元数据和字节默认也存 PostgreSQL。协调服务在共享数据库租约内重新加载状态、执行变更并事务提交，版本检查拒绝过期写入；运行时没有本地 JSON 回退。独立 Worker 通过 PostgreSQL 处理任务。主服务以确定性消息 ID 将任务结果写入聊天，提交成功后再确认交付；崩溃重放不重复发出同一结果。

后台主任务队列每个 Worker 并发 3，子任务队列每个 Worker 并发 2；账户根任务跨 Worker 并发受套餐约束（Free 0 / Plus 1 / Pro 3）。主任务等待子任务时不进行模型请求；同一任务最多两个子任务，不能继续向下委派。默认每个主人最多 5 个未完成根任务。关闭页面不会停止后台任务。取消、总截止时间、跨实例并发和预算由数据库约束；每个执行任务还持有会话锁防止重复执行。

## 本地配置

需要 Node.js 24+、PostgreSQL 17+（当前本地配置为 18.3）、Chromium 或可兼容的 Google Chrome，以及可用的 Docling 服务。

```sh
npm ci
npx playwright install chromium
# 单独生成并妥善保存，不要把输出提交进仓库
openssl rand -base64 32
```

在私有 `.env` 配置：

```dotenv
MEWA_DATABASE_URL=postgresql://mewa:YOUR_PASSWORD@127.0.0.1:5432/mewa
MEWA_CREDENTIAL_KEY=YOUR_BASE64_32_BYTE_KEY
MEWA_AGENT_EMBEDDED_WORKER=true
MEWA_BROWSER_ENABLED=true
MEWA_BROWSER_MAX_SESSIONS=2
MEWA_DOCLING_URL=http://127.0.0.1:8080
MEWA_DOCLING_API_KEY=YOUR_RANDOM_SERVICE_KEY_AT_LEAST_24_CHARACTERS
MEWA_GOOGLE_CLIENT_ID=YOUR_WEB_APPLICATION_CLIENT_ID
MEWA_GOOGLE_CLIENT_SECRET=YOUR_WEB_APPLICATION_CLIENT_SECRET
MEWA_GOOGLE_REDIRECT_URI=http://localhost:4173/api/agent-platform/google/callback
MEWA_TASK_TOKEN_BUDGET=120000
MEWA_TASK_OUTPUT_MAX_TOKENS=4096
MEWA_TASK_TIMEOUT_SECONDS=600
```

还需要原有 `MEWA_AI_BASE_URL` / `MEWA_AI_API_KEY` / `MEWA_AI_MODEL` 和正式账号登录配置。以上回调用于 `npm run dev` 的前端来源地址；生产环境应改成实际 HTTPS 来源地址，且必须与 Google 控制台登记完全一致。体验模式不开放个人应用或后台任务。`MEWA_DATABASE_URL` 是应用运行时必填配置；使用直连或会话连接，不使用事务池连接，以保留协调租约的会话锁。缺少数据库或有效加密密钥时启动失败，不切回本地文件，也不明文保存凭据。

后台任务每轮输出默认上限为 4096 token，由 `MEWA_TASK_OUTPUT_MAX_TOKENS` 调整，且不超过模型的 `MEWA_AI_OUTPUT_MAX_TOKENS`。它不改变普通聊天的输出配置。父子任务在每轮请求前共享预扣输入字节数和输出上限，给子任务工具调用及父任务汇总留出预算；未确认的模型消耗不会退款。

后台模型使用持久交接包与精选来源原文，不自动继承完整聊天或实时附件。主人群聊任务保留来源群聊；其他成员资料保留 participant 身份，不授予操作权限。它的工具权限只说明本次后台能做什么，不代表前台或其他运行的操作是否发生。

`MEWA_CREDENTIAL_KEY` 是独立的 AES-256-GCM 密钥，Google token 和浏览器登录状态按 owner/用途绑定密文。数据库备份必须配套保存密钥；当前未实现在线密钥轮换，不能直接换值后期望旧凭据可读。

生产部署使用独立 API 和完整应用 Worker，分别运行 `server/api.ts` 和 `npm run worker:app`。后者由 PostgreSQL 领导锁保证一个执行实例，处理回复、调度、模型/文档队列和浏览器任务；两者使用相同数据库、密钥和模型配置。旧 `npm run worker` 只启动模型/文档队列，不能替代完整应用 Worker。短状态命令使用共享租约，外部 I/O 不占用它；当前不承诺高吞吐。Vercel Function 中关闭浏览器池，文档解析配置外部 HTTPS Docling；其运行边界见 [Vercel 部署](vercel-deployment.md)。不同安装使用独立数据库或 schema。

从旧版迁移时先停止旧 JSON 写入进程，再执行 `node --env-file-if-exists=.env --import tsx scripts/import-database.ts .data/accounts.json`，将实际旧文件路径替换到命令中。目标 PostgreSQL 账号/聊天库必须为空；该显式操作原子迁移主状态与旁边的附件/头像目录，保留原 ID 和所有源文件。它不是运行时自动导入，也不会覆盖已存在的 PostgreSQL 数据。

## Docker Compose

```sh
docker compose --env-file .env.production \
  -f compose.yaml -f compose.agent-platform.yaml up -d --build
```

`deploy/production.env.example` 列出部署变量。额外填写 `MEWA_POSTGRES_PASSWORD`（建议 `openssl rand -hex 24`，须 URL 安全）、`MEWA_CREDENTIAL_KEY`、`MEWA_DOCLING_API_KEY` 和 Google OAuth 配置。叠加文件增加私有 PostgreSQL 与 Docling；Google 重定向地址必须与云控制台登记完全一致。Docling 的模型在构建时下载，运行只连接内部文档网络，不能访问互联网；不开放数据库/解析服务宿主端口。

浏览器镜像安装与 lockfile 一致的 Playwright Chromium，非 root、启用 Chromium sandbox，采用 [Playwright 官方 seccomp 配置](https://github.com/microsoft/playwright/blob/main/utils/docker/seccomp_profile.json)（Apache-2.0；本地副本 `deploy/chromium-seccomp.json`）允许所需用户命名空间。宿主内核须允许非特权 user namespace；如不支持应修复宿主配置，不能以 `--no-sandbox` 绕过。独立 Chromium 进程隔离浏览器会话；不声称它提供每租户 VM 级别隔离。

此完整 Compose 叠加配置的内存上限为 API 512 MiB、Worker 2 GiB、Docling 3 GiB、PostgreSQL 512 MiB，面向更大的主机。小型 ECS 使用 [独立部署手册](ecs-deployment.md) 中的限制与测量。这是共享服务容量上限，不是每个 Agent 的保留配额或实测成本。浏览器闲置关闭，Docling 同时解析一个文件；实际成本需根据真实并发和文件类型测量。

## 工具和操作

- 浏览器：`browser_open/snapshot/click/fill/scroll/screenshot/download/close`。工具只能操作本次 DOM snapshot 产生的引用，不接收任意脚本。全部浏览器 HTTP(S) 经验证 DNS 并固定连接地址的代理；页面重定向和子资源同样受约束。禁止私网、云元数据、WebSocket、Service Worker 等绕过。人工接管暂停 Agent 操作，恢复后才交还。保存登录态默认关闭，需用户显式选择。
- Google：搜索/读取邮件及附件、查询日程/忙闲、准备邮件发送或日程新增/修改。OAuth 增量获取写权限；Agent 只能生成待确认的不可变提案，用户看到收件人/正文/事件后批准。连接换账号后旧提案失效；日程修改带 ETag，发送响应不确定则进入 `uncertain`，禁止盲目重试。详见 [Google 接入](google-connector.md)。
- 文档：`parse_document/read_document/search_document/read_spreadsheet`。用户在当前任务聊天上传后解析，按 owner + 内容指纹 + 格式 + OCR 模式缓存；每次读取重新校验原附件仍可见。PDF/DOCX/XLSX/PPTX 走真实 Docling 服务；扫描页按需 OCR，Excel 可读实际单元格值、公式和已保存缓存值，**不会重新计算公式**。详见 [文档解析](document-parser.md)。
- 后台：`start_background_task/list_background_tasks/get_background_task/cancel_background_task`。后台根任务可调用 `delegate_tasks` 一次分派至多两个子任务。工具页也可以手动创建、查看和取消。后台仅开放公开网页、时间和计算，不自动继承 Gmail、浏览器登录态、文档文件、记忆修改或代码执行权限。

所有根/子模型请求共同预扣 token 预算：输入按 UTF-8 字节数加工具定义及固定开销保守计量，再加完整 `max_tokens`。这是成本安全上界估算，不是供应商计费实测；没有可靠 usage 或请求失败也不退款。超过预算时后续请求被数据库拒绝。进程重启重试同样扣预算，不因为崩溃重置。总截止时间从创建根任务开始，包括排队和子任务时间。

当前仍未提供：Google watch/PubSub 事件触发、邮件附件发送、日历删除、桌面远程控制、跨租户 VM 安全边界、任意插件安装、无限层 Agent 委派和持续目标循环。Google 客户端凭据、实际账号授权和公开应用权限审核必须在部署环境完成；代码实现不能代替这些配置。

## 验证

```sh
npm run typecheck
npm test
# 使用专门的测试数据库，禁止指向生产数据库
MEWA_TEST_DATABASE_URL=postgresql://... MEWA_TEST_BROWSER=true npm run test:platform
npm run build
```

测试对 Google 使用固定协议替身，不会向真人发送邮件；数据库与浏览器集成需要真实 PostgreSQL/Chrome。数据库测试会创建测试表和随机 owner，并清理自身数据；主服务集成用临时 schema。`agent-platform.test.ts` 验证真实身份登录→任务API→pg-boss→模型HTTP接口→聊天交付，以及提交后未确认时重启去重。没有数据库时这类测试会明确 skip，不能把 skip 算作已验收。

### PostgreSQL 主存储迁移前的本地验收记录（2026-10-11 至 2026-10-12）

以下是此前执行平台的历史验收。当时账号/聊天主状态仍写本地 JSON；这些结果不代表新 PostgreSQL 主存储适配、Vercel 部署或云端完整链路已通过验收。

- 已配置独立平台数据库与应用角色、凭据加密密钥、嵌入式 pg-boss Worker、两个共享浏览器槽和本地 Docling 服务。Google OAuth 账号已连接；私人配置、账号资料、令牌和运行产物均不进入仓库。原有聊天 JSON 仍由一个主服务写入。
- 提交前常规 TypeScript/Node 测试为 **196 项通过、7 项环境依赖测试跳过**；随后使用独立临时 PostgreSQL 数据库和真实 Chromium 运行平台测试，**23/23 通过，无跳过**。这些平台测试中的 Google HTTP 使用协议替身，不能视为真实 Google 写入验收。
- 真实 pg-boss 验证排队后重启、执行中中断后恢复、原子共享预算、最多两个子任务、取消、owner 隔离和聊天投递去重。真实模型及 Chrome 页面还完成了 `delegate_tasks → 两个 calculate 子任务 → 主任务汇总`，结果为 84 和 135，父子任务均完成。后台单轮输出默认 4096 token，输入不再混入前台聊天历史。
- 官方 Chromium 的操作、下载、隔离、取消、接管及加密状态恢复集成通过；Mewa 真实对话成功打开 Example Domain 并显示预览。开发机的 fake-IP DNS 保留地址仍按策略拒绝；显式 `cloudflare-doh` 配置只改变 Mewa 浏览器解析方式，保留公网地址校验和连接地址固定。
- Docling 2.137.0 已在本地持久运行，使用 Python 3.12、离线 CPU 模型与 Tesseract 5.5.2（英文、简体中文）。提交前 Python **11/11 测试通过**，覆盖真实 DOCX/XLSX/PPTX、扫描 PDF OCR、HTTP 子进程、取消与限额。真实服务扫描件提取 1 页、5 个片段，中英文及页码正确；未认证请求返回 401，并发超限返回 503，重启后恢复健康。
- Google 真实账号完成三项只读验收：空结果邮件搜索、账号资料匹配和一分钟日历忙闲查询；凭据加密与已授予权限检查通过。没有读取邮件正文或日历事件内容，没有发送邮件、修改日程或触发 token refresh；这些操作不在本轮真实账号验收范围内。OAuth 应用保留 External/Testing 状态。
- CUA 真实界面完成后台提交→排队→完成→聊天回传→刷新保留，并确认 Google 已连接；邮件 Agent 对话的完整工具调用链路未完成验收。提交前 Chrome 还验证搜索 Example Domain 返回一条结果，按 Enter 关闭搜索浮层并定位消息，身份卡片显示正常。桌面及 390px 手机宽度此前验收无横向溢出。Chrome 扩展的文件访问权限限制阻止了扫描 PDF 的界面上传，因此文档 UI 上传链路未完成验收；HTTP/OCR 验收已独立通过。
- Compose/YAML/seccomp 已静态验证；本机没有 Docker，未完成容器构建/运行验收，也未部署到生产环境。
