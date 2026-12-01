# Mewa 受控内测部署

生产主站 `mewa.site` 的主程序已部署在 ECS，日常发布直接使用 SSH 密码连接，按 [ECS 生产部署手册](ecs-deployment.md) 执行。Vercel 仅承载转发桥和 Google 代理。本文保留通用主机安装配置；实际生产发布以 ECS 手册为准。

这份配置面向 Linux 主机上的受控内测：Node.js 24、Caddy HTTPS 入口和 PostgreSQL。账号、登录会话、聊天、成员关系、工作区与待回复队列存 PostgreSQL 表；私有附件与头像的元数据和字节默认也存 PostgreSQL。运行时必须配置数据库，不回退到本地 JSON。当前协调服务通过共享数据库租约串行执行变更；启用交互浏览器时仍使用一个常驻协调主机。Vercel 的配置与功能边界见 [Vercel 部署](vercel-deployment.md)，历史验证范围见 [验证说明](verification.md)。

## 文件和运行边界

| 文件 | 用途 |
| --- | --- |
| [Dockerfile](../Dockerfile) | `runtime` 构建应用；`proxy` 构建非 root Caddy |
| [compose.yaml](../compose.yaml) | 应用、Caddy 和专用 bridge 网络；业务数据使用配置的 PostgreSQL |
| [.dockerignore](../.dockerignore) | 构建输入白名单，排除环境文件、用户数据与测试产物 |
| [deploy/production.env.example](../deploy/production.env.example) | 无密钥的运行配置模板 |
| [deploy/Caddyfile](../deploy/Caddyfile) | 容器 HTTPS / WebSocket 反代 |
| [deploy/mewa-ecs.service](../deploy/mewa-ecs.service) / [deploy/mewa-worker.service](../deploy/mewa-worker.service) | 同机 API / Worker systemd 服务模板 |
| [deploy/Caddyfile.host.example](../deploy/Caddyfile.host.example) | 可选同机 Caddy 配置 |

应用以 UID 1000（`node`）运行；Caddy 也以 UID 1000 运行，在容器内监听 8080 / 8443，宿主仅映射 80 / 443。应用没有宿主端口映射。应用使用只读镜像和临时目录，业务数据由 PostgreSQL 持久化；Caddy 另需持久化 `/data` 中的证书及 `/config` 配置。使用已有卷或 bind mount 时需由管理员先修正所属用户，不要改成 `0777`。

镜像不包含 `.env`、SMTP 密码、模型密钥或本机数据；配置在运行时注入。`tsx` 是运行依赖，生产镜像使用 `npm ci --omit=dev`。基础镜像使用 `node:24-bookworm-slim` 和 `caddy:2-alpine`；发布时记录构建得到的镜像 ID / digest，保留上一版应用及代理镜像，不依赖可变化的 `local` 标签回滚。

## 首次部署

需要一台装有 Docker Engine 与 Compose v2 的主机、指向该主机的域名、应用可连接的 PostgreSQL，以及可用的 SMTP 配置。受控内测可从 2 vCPU / 2 GiB RAM 起步并观察内存、数据库、磁盘和队列；这不是容量承诺，也不包含 Docling 和交互浏览器的完整负载。开放入站 TCP 80 / 443，HTTP/3 可开放 UDP 443；不要开放应用 8787 端口。服务器需要访问数据库、SMTP、模型服务和证书颁发服务。

在部署主机的项目根目录操作，先确认没有已存在的生产配置，再复制模板：

```sh
umask 077
cp -n deploy/production.env.example .env.production
chmod 600 .env.production
```

编辑 `.env.production`：

- `MEWA_DOMAIN` 填单一公网域名，例如 `chat.example.com`，不带 `https://`、路径或结尾斜线。Compose 自动设置相同来源的 `MEWA_PUBLIC_URL`。
- `MEWA_AUTH_SECRET` 填独立随机值，至少 32 个字符，可用 `openssl rand -hex 32` 生成。已有账号环境须保留原值；更换它会使登录会话和待验证验证码失效。
- `MEWA_DATABASE_URL` 填 PostgreSQL 直连或会话连接 URL；当前协调租约要求保留数据库会话，不能使用事务池连接。普通 Compose 使用配置的数据库；叠加 Agent 平台文件可启动私有 PostgreSQL。
- `MEWA_CREDENTIAL_KEY` 填用 `openssl rand -base64 32` 生成的独立密钥，用于 Google 等凭据加密。已有环境须保留原值，与数据库备份分别保管。
- 填写 `SMTP_HOST`、`SMTP_USERNAME`、`SMTP_PASSWORD`、`SMTP_FROM_EMAIL`；465 通常使用 `SMTP_USE_SSL=true` / `SMTP_USE_TLS=false`，其他服务商按其配置填写。发件人显示名建议 Mewa。生产账号与本机开发账号分开管理。
- OpenAI 配置：填写 `OPENAI_API_KEY`，聊天使用 `MEWA_AI_PROVIDER=openai`、`MEWA_AI_MODEL=gpt-6.1-terra`；主动检查使用 `MEWA_PROACTIVE_AI_PROVIDER=openai`、`MEWA_PROACTIVE_AI_MODEL=gpt-6-luna`。OpenAI 预设默认使用官方 Responses 接口。所有密钥只保存在服务端，不能使用 `VITE_*` 前缀。
- 两组配置各自支持 `BASE_URL`、`API_KEY`、`PROTOCOL`、`AUTH_MODE`、`TIMEOUT_MS`、`OUTPUT_MAX_TOKENS`、上下文预算和 `REASONING_EFFORT`。主动配置全部缺省则沿用聊天；只设置主动模型则继承聊天连接；设置主动厂商、地址或认证模式会建立独立连接，必须同时配置模型和凭据。厂商密钥只自动用于官方地址，自定义网关需提供该组专用密钥。原有 DeepSeek/Chat Completions 显式配置继续生效。修改环境后需重启 API 和 worker/combined 服务；示例文件不会覆盖现有部署。
- `MEWA_IMAGE_TAG` 使用本次发布的不可重复标签，如提交短 SHA。保留每次发布对应的源代码、依赖锁文件和镜像。
- 默认专用网段为 `172.30.24.0/24`。若与主机 / VPN / Docker 网络冲突，**一起修改** `MEWA_SUBNET`、`MEWA_CADDY_IP`、`MEWA_APP_IP`，确保两个 IP 属于新网段且未占用。

所有 Compose 命令都显式指定 `--env-file .env.production`，避免隐式加载开发 `.env`。不要把 `docker compose config` 的完整展开结果发到日志或工单，里面可能含有密钥；用 `--quiet` 验证即可。

```sh
docker compose --env-file .env.production config --quiet
docker compose --env-file .env.production build --pull
docker compose --env-file .env.production up -d
docker compose --env-file .env.production ps
```

首次启动会在 PostgreSQL 的空应用库中创建正式账号状态，不导入演示用户或 QA 聊天。`MEWA_DEMO_MODE=false` 由 Compose 固定。没有数据库配置或数据库连接失败时启动失败；`MEWA_DATA_FILE` 不再选择运行时存储。旧安装迁移需执行下面的显式导入步骤，不能通过复制 JSON 启动。

Caddy 使用公网域名申请并续期证书，HTTP 跳转 HTTPS；DNS、80 / 443 可达性和证书签发限制需要在部署环境确认。其反代会处理 WebSocket 升级，页面、`/api` 和 `/ws` 使用同一域名。[Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)、[反向代理说明](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)。

## PostgreSQL 主存储与旧安装迁移

账号、聊天、成员关系和工作区分别存实体表；登录会话、验证码、待回复任务等辅助状态按记录存储。扩展字段使用 PostgreSQL JSONB，附件与头像字节使用 `bytea`；业务数据不依赖函数临时磁盘或本地 JSON。文件 API 仍按当前账号和聊天成员鉴权。每个附件最多 3 MiB，默认每个账号 100 MiB / 1000 个附件；数据库事务和主人锁在多个实例间共同执行额度限制。

协调服务先取得 PostgreSQL 会话租约，再重新加载共享状态、执行变更并事务提交；修订号检查阻止旧快照覆盖新数据。这为当前协调器提供一致性，不能当作已经验证的高并发容量。交互浏览器仍要求一个常驻主机；Vercel 关闭浏览器池，需要文档解析时配置外部 HTTPS Docling。

旧安装迁移按以下顺序操作：

1. 停止旧版 JSON 写入进程，备份旧账号文件、其相邻附件/头像目录和原认证/凭据密钥。
2. 配置目标 `MEWA_DATABASE_URL`，确认其中尚无 Mewa 账号/聊天主状态。已有 Agent 平台表可以保留；不要指向另一安装的数据库。
3. 在项目根目录显式导入，参数使用实际旧账号文件路径：

   ```sh
   node --env-file-if-exists=.env --import tsx scripts/import-database.ts .data/accounts.json
   ```

4. 导入程序取得协调租约，在同一事务中保存主状态和 `${旧账号文件}.attachments` / `${旧账号文件}.avatars` 的字节与元数据，保留原 ID；已存在的 PostgreSQL 主状态或相同文件 ID 的不同内容会阻止导入。所有源文件保持原样，不自动删除。
5. 启动新版，验证原账号、聊天、工作区与附件可读，再保留一份 PostgreSQL 备份。运行时不会自动读取旧 JSON，重复导入也不会覆盖已有库。

上述导入覆盖旧本地附件目录。若历史附件在 OSS，须先将对应原始 `.bin` / `.json` 取回匹配目录并核验，或单独编写受控迁移；不能把只迁移账号记录视为文件也已迁移。

## 可信代理与限流

Compose 将应用的 `MEWA_TRUST_PROXY` 固定为 Caddy 的单一容器 IP，默认 `172.30.24.2`。Caddy 接收公网连接，覆盖不可信的转发头；应用只在直接连接来自这个 IP 时读取转发 IP。程序会拒绝布尔值、数字跳数、多个地址和 `/0` 配置，但仍接受其他合法 CIDR；运维必须限定实际可信代理范围，不能选择过大的公网或私网段。此 Compose 无需信任整个网段。未配置时不信任转发头。[Express 代理信任说明](https://expressjs.com/en/guide/behind-proxies/)。

该配置假定 **浏览器 → Caddy → Mewa**，没有 CDN / 负载均衡器。若再增加一层代理，需要单独设置 Caddy 的精确可信来源、校验真实客户端 IP 和防火墙，不能直接信任传入的 `X-Forwarded-For`。不要把其他应用加入此 Compose 网络，也不要为 Mewa 添加公网端口映射。

`/api/health` 是不访问数据库的进程存活检查；`/api/ready` 额外执行有时限的 PostgreSQL 探针，Docker 健康检查使用后者。二者都不证明 SMTP、模型额度或真实邮件到达。Docker 将连续失败标为 `unhealthy`，**不会仅因为 unhealthy 自动重启**；需配合监控告警。进程退出由 `restart: unless-stopped` 重启。

## 部署后的放行检查

以下必须在目标环境验证，本地测试和镜像构建不能代替：

1. API 的 `/api/health` 和 `/api/ready` 返回 200；在 Worker 容器内检查 8788 的两个端点，确认至少一个 Worker 的 `backgroundLeader` 为 true。HTTP 自动跳转 HTTPS，浏览器证书有效；匿名访问 `/api/bootstrap` 返回 401。
2. 邮箱验证码注册、完成引导、刷新仍登录。检查 `mewa_session` 为 `HttpOnly`、`Secure`、`SameSite=Lax`；退出后旧会话不可用。
3. 两个账号验证数据隔离、聊天、表情及群成员权限；WebSocket 正常连接，应用重启后可重连。故意发送其他来源的写请求应被拒绝。
4. 使用一个自有测试邮箱检查真实收码；使用一条普通消息检查模型完整回复。模型 / SMTP 不可用时有可理解的提示，不泄漏原始异常。
5. 上传、下载一个非敏感附件，重启后仍可读；删除对应消息后下载失效。检查数据库与备份权限。
6. 在反代后核对邮箱发送的 IP 限流；不同客户端不能全部被误认成 Caddy，也不能靠伪造转发头跳过限制。不要用批量真实邮件做这个检查。
7. 完成一次当前部署数据的备份恢复演练，设置磁盘余量、进程退出、HTTP 5xx / unhealthy 告警，以及 SMTP / 模型额度观察。

应用和 Caddy 日志有大小 / 文件数限制。默认不启用 Caddy 请求访问日志，因为完整 URL 可能含邮箱搜索参数；若增加日志，先处理个人信息与保留周期。应用没有自动磁盘告警或备份调度，需要运维配置。

## 更新、回滚与备份

使用 PostgreSQL 的一致性备份或受控 `pg_dump` 备份应用表、执行平台表和 `mewa_files`；默认文件字节已在数据库内，不再单独备份 JSON / 本地附件目录。使用新的日期 / 发布编号文件名，核对备份成功并完成恢复演练。备份含私人聊天、会话和文件，不能放入 `public`、仓库或公开目录。

另在受控位置备份原 `MEWA_AUTH_SECRET`、`MEWA_CREDENTIAL_KEY`、SMTP / 模型配置；密钥与数据包分开保存。`caddy_data` 中有证书和私钥，`caddy_config` 中有配置，也应按私密资料管理。使用 Compose 私有 PostgreSQL 时，其命名卷必须持久保留；仅备份应用容器的 `/data` 不能备份当前账号和聊天。

发布新版前先构建镜像并保留上一版标签；停止 `mewa` 和 `mewa-worker` 并完成备份。首次升级到异步协调器需先按 [存储迁移顺序](ecs-deployment.md#storage-migration-and-rollback-order) 运行新镜像的迁移 CLI 并留存校验回执，再执行 `docker compose --env-file .env.production up -d --no-deps mewa mewa-worker`。使用叠加文件的部署必须保留相同文件列表。回滚旧镜像前必须完成 `restore-inline`，并恢复对应版本的 Compose 文件，避免新 Worker 命令引用旧镜像不存在的入口。Caddy 配置更改后用 `docker compose --env-file .env.production up -d --force-recreate caddy` 使配置生效，客户端应能重连。不要使用 `docker compose down -v`，它会删除持久卷。

恢复时先停止协调服务和 Worker，保留当前数据库，**把备份还原到新的隔离数据库**并修改连接配置；注入备份时期相同的认证 secret 与凭据加密密钥。在隔离环境确认原会话、消息、附件和新写入后才切换流量。若版本改动涉及数据结构，回滚需使用匹配版本的数据备份，不能只换旧镜像。迁移前的本地隔离恢复演练范围见 [验证说明](verification.md)，不能代替新 PostgreSQL 部署的恢复验收。

## 可选：同机 systemd + Caddy

不使用 Docker 时，按 [ECS 手册](ecs-deployment.md) 使用 Node.js 24 和 `/opt/mewa/releases/<commit>`，由 `/opt/mewa/current` 指向当前版本。构建使用 `npm ci && npm run build`，再运行 `npm prune --omit=dev`。创建专用 `mewa` 用户，配置受保护的 `/etc/mewa/mewa.env`，将 [API 模板](../deploy/mewa-ecs.service) 安装为 `mewa.service`，同时安装 [Worker 模板](../deploy/mewa-worker.service)。确认模板的 `/usr/bin/node` 是实际 Node 24 路径。

服务模板不创建业务数据目录，账号和文件使用 `/etc/mewa/mewa.env` 中配置的 PostgreSQL；应用监听 `127.0.0.1:8787`。同机 Caddy 使用 [配置示例](../deploy/Caddyfile.host.example)，将域名改为实际值，环境文件设置相同 `MEWA_PUBLIC_URL=https://你的域名`。只有这种受控同机反代才使用 `MEWA_TRUST_PROXY=loopback`；不要将环境文件中的 `HOST` 改为公网监听。

使用系统发行版的 Caddy 服务管理 80 / 443 和证书目录。启用静态资源直出前，按 ECS 手册为当前版本和新版本准备 `/opt/mewa/static`。更新时停止 API 和 Worker、备份 PostgreSQL，按迁移顺序切换两个服务；模型、浏览器和调度由持有领导锁的 Worker 执行。

## PostgreSQL 主存储迁移前的配置验证记录

以下 2026-10-10 记录验证的是当时 JSON 主存储和数据卷部署。它是历史证据，不能据此认定新的 PostgreSQL 运行入口、文件存储或 Vercel 已通过云端验收。

2026-10-10：本轮只使用隔离测试配置和示例环境文件，未向容器或 CI 注入本机 `.env`、未发送邮件、未停止现有 4173 / 8787 服务。已通过：

- `runtime` 与 `proxy` 镜像构建，应用在 Node 24 容器内完成 TypeScript 检查和生产构建。
- `MEWA_ENV_FILE=deploy/production.env.example docker compose --env-file deploy/production.env.example config --quiet`，没有输出展开后的环境配置。
- 代理配置与转发 IP 的 2 项测试，包括非可信来源伪造 `X-Forwarded-For` 时不被采纳。
- Caddy 在 `--network none --read-only --cap-drop ALL --security-opt no-new-privileges` 下完成配置验证。镜像移除了官方 Caddy 二进制的低端口 capability，使非 root / 无 capability 的执行方式可用。
- [容器检查脚本](../scripts/smoke-container.sh)：生产页面 / 静态资源、匿名认证边界、WebSocket / 来源校验、无 SMTP 时的失败处理、非 root 和密钥文件排除，以及替换容器后的持久卷保留。

真实域名、公网 HTTPS 签发、目标主机网络 / 持久卷、实际 SMTP / 模型和公网端到端验证仍需实际部署后完成。这些本地结果不代表已部署或已通过生产放行。

## 可选 Agent 执行服务

使用 `compose.agent-platform.yaml` 叠加部署私有 PostgreSQL、Docling 和 Chromium 执行环境；数据库同时保存账号、聊天、工作区与执行任务。Compose 包含独立 API 和完整应用 Worker；手动启动完整 Worker 使用 `npm run worker:app`，旧 `npm run worker` 只处理执行队列，不能替代回复和调度服务。密钥、Google OAuth 回调、资源限制及完整启动命令见 [Agent 平台部署](agent-platform.md)。


### 当前发布暂停

按本次仅合并、不部署的要求，仓库根目录及 `services/ecs-bridge/vercel.json` 均关闭 `main` 和 `codex/billing-usage` 的 Git 自动部署。GitHub Actions 仍执行测试和容器检查，不执行发布。待明确授权发布后再恢复这两个分支的自动部署配置，或按指定版本手动发布；现有线上部署不受此配置变更影响。

模型降级及受限网络转发配置见 [模型路由说明](model-provider-routing.md)。

## 自托管管理邮箱

管理验证码发往服务端 `MEWA_ADMIN_EMAIL` 指定的邮箱，留空时停用管理入口。升级旧实例前，请将此值设为运营者控制的原管理邮箱。改用另一邮箱会使旧验证码及管理员会话失效。另请按自己的域名和运营主体设置 OAuth、站点条款、隐私说明及用户联系方式。
