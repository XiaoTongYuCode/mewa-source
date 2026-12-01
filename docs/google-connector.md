# Google 邮件与日历连接器

Mewa 使用原生 Google OAuth 2.0 和官方 Gmail / Calendar REST API。连接按 Mewa 用户保存到 PostgreSQL，Agent 不需要单独的虚拟机或 Google API SDK。此模块包含真实 OAuth、Token 刷新、邮件/日历读取以及用户确认后执行的写操作；没有预置邮箱、虚构邮件或日程。

登录页只显示“使用 Google 继续”按钮，仅请求 `openid email profile`，不申请邮件或日历权限，也不保存 Google API 凭据。首次需要读取邮件、日历或忙闲时，伙伴可以提出授权请求；缺少权限的读取工具也会自动提出请求。主人所在的任务聊天中显示相应授权按钮，仅本人可处理，由用户主动点击后跳转 Google 同意页；拒绝授权不影响普通聊天。授权成功回到原任务聊天，点击继续后恢复刚才的任务。“连接 Google”统一申请邮件读取、发送及日历读取、修改和忙闲权限，写操作仍需逐次确认。

该流程复用下面已登记的回调 URI，无需增加新的客户端密钥或回调地址。服务端通过 Google JWKS 和 `jose` 验证 RS256 ID token 的签名、issuer、audience、有效期、nonce 和邮箱验证状态。临时登录 state 使用独立数据库表，绑定浏览器 HttpOnly Cookie，包含加密的 PKCE verifier 和 nonce，十分钟有效且只能消费一次。仅在本地账号保存成功后建立 Mewa 会话；登录不调用 Gmail API，不依赖离线 refresh token，也不会覆盖已有邮箱授权。

Google `sub` 作为稳定账号标识。新的账号进入原有昵称/伙伴引导；已有 Gmail 或 Google Workspace 同邮箱账号可关联并保留聊天记录。Google 不持续控制的第三方邮箱不能仅靠同名邮箱自动合并；已有账号须先证明原账号身份。已绑定不同 Google 身份的账号和登录期间的账号切换会被拒绝。工具连接仍可授权不同邮箱；连接邮箱本身不会自动成为 Mewa 登录身份。

## 部署配置

```dotenv
MEWA_GOOGLE_CLIENT_ID=your-web-application-client-id
MEWA_GOOGLE_CLIENT_SECRET=your-client-secret
MEWA_GOOGLE_REDIRECT_URI=https://your-mewa.example/api/agent-platform/google/callback
```

同时启用 Mewa PostgreSQL 平台、正式用户认证，并设置平台使用的 `MEWA_CREDENTIAL_KEY`（32 字节随机密钥的 base64）。这些配置保存在部署环境，不能提交到仓库。加密密钥丢失会使已连接账号凭据无法恢复，需要重新授权。Google Cloud 项目需要启用 Gmail API、Google Calendar API，创建 Web application OAuth Client，在授权回调 URI 中填写上面完全一致的地址。

回调必须是 HTTPS；开发仅允许 `http://localhost`、`http://127.0.0.1` 或 IPv6 loopback。路径固定为 `/api/agent-platform/google/callback`，禁止查询参数、fragment、userinfo。OAuth 未配置或回调非法时能力显示不可用，不向模型宣称工具已经可用。

OAuth 使用十分钟有效的一次性随机 state，按当前登录用户绑定；数据库只保存 state 哈希。PKCE 使用 S256，verifier 和 OAuth 凭据经平台 AES-GCM 加密，并绑定用户与用途。回调必须携带原 Mewa 登录态。成功后跳转 `/?google=connected`，不能把 token 发往客户端。Token 刷新使用 PostgreSQL 行锁避免并发重复刷新。

## 权限

侧栏和聊天授权卡统一使用一个“连接 Google”按钮，明确说明后一次申请以下能力，并保留已有权限。兼容旧客户端的单能力请求：

- `mail.read`：`https://www.googleapis.com/auth/gmail.readonly`
- `calendar.read`：`https://www.googleapis.com/auth/calendar.events.readonly`
- `calendar.freebusy`：`https://www.googleapis.com/auth/calendar.freebusy`

在连接时显式选择邮件或日历写入能力，分别请求：

- `mail.write`：`https://www.googleapis.com/auth/gmail.compose`，创建并发送邮件草稿。
- `calendar.write`：`https://www.googleapis.com/auth/calendar.events`，创建及修改日程。

Mewa 逐项检查 Google 实际授予的 scope，使用验证后的 Google 身份确认连接邮箱，因此仅授权 Calendar 不需要附带 Gmail 权限。此版本一个 Mewa 用户连接一个 Google 账号。重新授权会轮换连接标识，旧连接上准备的写操作不能发到新账号。

基本身份 scope 不属于敏感或受限权限；延后授权可以避免登录时申请这些权限。`gmail.readonly` 和 `gmail.compose` 仍属于 Google 受限权限，未验证应用在用户授权邮件时仍可能显示警告。对外发布邮件能力前应按实际权限和数据处理方式完成 Google 要求的应用验证或安全评估。参考 [Gmail scope 分类](https://developers.google.com/workspace/gmail/api/auth/scopes) 和 [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth)。

## 模型工具

| 工具 | 参数和行为 |
| --- | --- |
| `google_request_authorization` | `capability`、`reason`；提出主人当前聊天中的授权请求，不访问邮件/日历，不自动跳转。后台只读任务不能提出新授权。 |
| `google_mail_search` | `query?`、`limit?`（1–50）、`pageToken?`；返回邮件 ID 及下一页游标。 |
| `google_mail_read` | `messageId`；返回邮件头、正文和附件列表。正文最多 24,000 字符，MIME 解析限制深度和节点数。 |
| `google_mail_attachment` | `messageId`、`attachmentId`；附件最多 1 MiB，文本内容最多 24,000 字符，其余提供认证下载链接。 |
| `google_calendar_events` | `calendarId?`（默认 primary）、`timeMin`、`timeMax`、`limit?`（1–50）、`pageToken?`。时间须带时区，查询范围不超过 366 天。 |
| `google_calendar_freebusy` | `calendarIds?`（最多 20，默认 primary）、`timeMin`、`timeMax`。 |
| `google_action_status` | `proposalId`；只可读取本 Agent、当前用户创建的操作。 |
| `google_mail_prepare` | `to[]`、`subject`、`body`，可选 `cc[]`、`bcc[]`、`replyToMessageId`；准备纯文本邮件，最多 25 个收件人，不发送。回复使用原 Message-ID 和 thread ID。 |
| `google_calendar_prepare` | `action=create/update`、`summary`、`start`、`end`；可选 `calendarId`、`description`、`location`、`attendees[]`、`sendUpdates=none/all`，修改另需 `eventId`。 |

日程时间可使用 `{dateTime:"2026-10-11T09:00:00+08:00"}` 或全天 `{date:"2026-10-11"}`；全天 end 为不包含的结束日期。未提供的说明、地点、参加人在修改时保留。明确提供空字符串或空参加人数组才会清空对应字段。`sendUpdates=all` 会向参加人发送更新/邀请，在待确认内容里明确显示，默认 `none`。

后台 `readOnly` 任务不获得两个 prepare 工具，运行时也会拒绝调用；任何模型工具都无法批准或执行写操作。工具上下文的 ownerId 由平台校验后的 Agent 归属提供，不能采用模型参数。所有外部请求只发送到固定 Google origin，禁止重定向；超时为 20 秒，单个 HTTP 返回最大 2 MiB。服务端异常、Google 错误响应和凭据不会原样进入工具输出。

## 用户接口

所有接口位于 `/api/agent-platform/google`，必须注册在应用认证和同源变更防护之后。用户身份来自 `auth.actor(req).id`，请求不能指定其他 ownerId。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /status` | `{configured, connected, email?, scopes, capabilities}`，不返回凭据。 |
| `POST /connect` | `{all: true}` → `{authorizationUrl, scopes, expiresInSeconds}`；用户跳转到 Google 一次授权邮件与日历，旧 `{capability}` 请求仍兼容。 |
| `GET /authorization-requests?conversationId=...` | 当前用户与自有伙伴私聊中的有效授权请求。 |
| `POST /authorization-requests/:id/connect` | 用户点击授权请求后创建对应能力的 OAuth URL。 |
| `POST /authorization-requests/:id/reject` | 拒绝授权请求，不影响聊天或已有授权。 |
| `GET /callback` | 一次性 OAuth 回调；绑定已登录用户，成功返回 303。 |
| `POST /revoke` | 删除本地凭据、OAuth state、拒绝未执行操作，然后尽力撤销 Google token；返回 `{disconnected, remoteRevoked}`。 |
| `GET /proposals?limit=20` | 当前用户最近的操作，最多 50 条，返回 `{proposals}`。 |
| `GET /proposals/:id` | `{proposal}`。 |
| `POST /proposals/:id/approve` | 批准数据库中不可变的 payload 并执行一次，返回 `{proposal}`；忽略请求体里的新邮件/日程参数。 |
| `POST /proposals/:id/reject` | 拒绝尚未开始的操作，返回 `{proposal}`。 |
| `GET /messages/:messageId/attachments/:attachmentId` | 当前用户邮件附件下载，强制 attachment、octet-stream 与 nosniff。 |

另有两个匿名登录入口：`GET /api/auth/google/status` 返回 `{enabled, scopes}`；`POST /api/auth/google/start` 接收 `{}`，返回基本身份授权 URL 并设置一次性浏览器 Cookie，不接受扩展权限参数。登录成功回到 `/?google=login`，失败只带固定错误码 `/?google_login_error=...`。它们在账号门禁之前注册，仍受同源 JSON 变更防护和登录频率限制。普通工具路由保持登录及 owner 检查。

Proposal 包含 `id, agentId, kind, status, payload, result, createdAt, expiresAt`。UI 应显示 payload 中完整收件人、主题、正文，或日历、修改前后事件、邀请发送选项；邮件内部 RFC822 raw 不下发。用户批准的是已保存内容，编辑内容需要重新准备新 proposal。

## 写操作持久化与重复防护

操作状态为 `pending → approved → executing → completed/failed/uncertain`，以及 `rejected/expired`。待确认操作三十分钟后失效。执行时原子抢占 `approved` 行，并绑定原连接 ID；并发批准和重复按钮点击不会重复执行同一 proposal。

邮件在批准后创建草稿，持久化 draft ID，再发送该草稿；RFC Message-ID 在准备时固定。日程创建使用提前生成的固定 event ID，修改使用准备时读取的 ETag 和 `If-Match`，避免无声覆盖期间发生的更新。

Google 请求超时、网络断开、5xx、无效成功响应，或进程在执行中中断，可能意味着外部操作已经生效。这些操作标记为 `uncertain`，**不会自动重发**。读取状态时将超过两分钟仍在 executing 的操作转为 uncertain。应在 Gmail 中按 Message-ID（`rfc822msgid:`）或草稿、在 Google Calendar 按事件 ID 检查实际结果。创建草稿后发送失败可能留下草稿。这里没有声称邮件具备跨服务 exactly-once 保证。

撤销连接首先删除本地凭据，即使 Google 无法访问也停止后续使用；远程撤销未确认会在返回结果说明，用户可在 [Google 第三方连接](https://myaccount.google.com/connections) 中移除授权。已经送出的请求不能靠撤销连接收回。

## 验证

```sh
node --import tsx --test server/google-connector.test.ts
MEWA_TEST_DATABASE_URL=postgresql://... node --import tsx --test server/google-connector.test.ts
```

第一条无需数据库，验证配置与后台权限。第二条额外使用真实 PostgreSQL 验证 state/PKCE、加密持久化、所有者隔离、读 API 合约、不可变审批、并发批准、结果不确定处理、固定日程 ID、ETag 冲突、过期/拒绝/断线恢复、刷新行锁和撤销。**Google HTTP 是协议替身，不代表已通过真实 Google 账号验收**；真实授权和真实发信需要部署者自行提供 OAuth 应用并由用户完成授权。

当前范围不含 Google Pub/Sub 邮件变更订阅、Calendar watch Webhook、多账号选择、邮件附件发送、删除日程。可用平台后台任务轮询已有读取工具；这些未实现能力不能在 UI 标为已可用。

## 官方依据

- [Google Web Server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)：离线授权、scope、state、授权码交换、刷新和撤销。
- [Gmail drafts.send](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/send)：草稿发送和所需 scope。
- [Calendar events.insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)：客户端 event ID 和邀请通知选项。
- [Calendar events.patch](https://developers.google.com/workspace/calendar/api/v3/reference/events/patch)：部分更新语义，未指定字段保留，数组字段替换。
- [Calendar freebusy.query](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query)：忙闲查询。
