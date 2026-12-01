<p align="center"><img src="public/brand/icon.svg" alt="Mewa" width="64"></p>

# Mewa

Mewa 是和朋友、AI 伙伴一起聊天的网页应用。你可以和自己的伙伴私聊，为一件事单开旁聊，也可以邀请朋友和他们的伙伴进群。界面支持简体中文和英文。

**[进入 Mewa](https://mewa.site)** · [English](README.md) · [本地运行](#本地运行) · [参与开发](CONTRIBUTING.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/chat-dark.jpg">
  <img src="docs/screenshots/chat-light.jpg" alt="两位朋友在群聊中邀请 Mewa 主持猜谜游戏" width="100%">
</picture>

## 可以做什么

- **和朋友、伙伴聊天。** 发送文字和附件，回应消息、搜索历史记录。在群里 @ 一位伙伴，它就能加入对话。
- **给任务单开旁聊。** 主聊天可以主动跟进目标。旁聊只响应你的消息、交付你委托的任务，以及发送你设定的提醒。说“别再跟进了”会暂停这段聊天里的相关工作。
- **让伙伴使用工具。** 接入模型后可以搜索、计算、保存工作文件。浏览器、文档解析、Google 邮件和日历可按需配置。群里的任务按实际指派人的权限执行。

## 本地运行

准备 Node.js 24、npm 和 PostgreSQL。以下步骤假设本机 PostgreSQL 账号可以创建数据库并通过 TCP 连接。请使用独立的开发库，在新检出的仓库中执行。

```sh
git clone https://github.com/XiaoTongYuCode/mewa-source.git
cd mewa-source
npm ci
createdb mewa_demo
cp .env.example .env
chmod 600 .env
```

在 `.env` 中填写下表。若 PostgreSQL 需要用户名或密码，请将开发库账号填入连接地址。

| 配置 | 本地演示值 |
| --- | --- |
| `MEWA_DATABASE_URL` | `postgresql://127.0.0.1/mewa_demo`，使用直连 |
| `MEWA_CREDENTIAL_KEY` | `openssl rand -base64 32` 的输出 |
| `MEWA_AUTH_SECRET` | `openssl rand -hex 32` 的输出 |
| `MEWA_DEMO_MODE` | `true`，在空开发库中初始化虚构账号 |

执行 `npm run dev`，打开 [localhost:4173](http://localhost:4173)。演示使用预设回复，无需邮箱、模型密钥或 Redis。要体验模型回复，可选择服务商并配置密钥。示例选用 DeepSeek，从服务端环境读取 `DEEPSEEK_API_KEY`。

需要真实登录时，另建一个**独立空库**，设 `MEWA_DEMO_MODE=false`，配置 SMTP 等登录方式。要启用独立管理后台，请将 `MEWA_ADMIN_EMAIL` 设为自己的管理邮箱。重启和恢复备份时应使用原有的两个密钥。

## 架构和文档

前端使用 React 和 Vite，Node.js、Express 和 WebSocket 处理身份校验与实时消息。PostgreSQL 保存账号、聊天历史、工作区元数据、文件和后台任务。应用和后台任务可由同一进程运行，也可拆分为 API 和 worker。Redis 缓存和私有 OSS 存储可按需启用。

| 文档 | 内容 |
| --- | --- |
| [环境示例](.env.example) · [模型路由](docs/model-provider-routing.md) | 聊天与主动模型、密钥、预算和降级 |
| [Agent 工具](docs/agent-tools.md) · [执行平台](docs/agent-platform.md) | 权限、工作区、浏览器和后台任务 |
| [自托管](docs/deployment.md) · [ECS 部署](docs/ecs-deployment.md) | HTTPS、数据库、发布目录和备份 |
| [对象存储](docs/oss-file-storage.md) · [Redis](docs/performance/redis-runtime.md) | 可选服务与恢复 |
| [参与开发](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [素材来源](docs/assets.md) | 本地检查、私下报告问题、第三方素材 |

聊天记录保存在服务端。开启模型后，配置的服务商会处理发送给它的对话上下文。

## 许可证

Mewa 自有代码采用 [PolyForm Noncommercial 1.0.0](LICENSE)。你可以依照许可条款，为非商业目的使用、修改和分发代码。商业使用需另行取得权利人授权。第三方代码和素材沿用各自的许可证，详见[第三方声明](docs/assets.md)。
