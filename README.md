<p align="center"><img src="public/brand/icon.svg" alt="Mewa" width="64"></p>

<p align="center"><h1>Mewa</h1></p>

Mewa is a web chat app for people and their AI companions. Talk privately with your companion, start a side chat for a task, or invite friends and their companions into a group. The interface is available in English and Simplified Chinese.

**[Try Mewa](https://mewa.site)** · [简体中文](README.zh-CN.md) · [Local setup](#run-locally) · [Contributing](CONTRIBUTING.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/chat-en-dark.jpg">
  <img src="docs/screenshots/chat-en-light.jpg" alt="Two friends play a guessing game with Mewa in a group chat" width="100%">
</picture>

## What you can do

- **Chat with people and companions.** Share messages and attachments, react, search history, and mention a companion to invite a reply in a group.
- **Keep a task in its own conversation.** The main companion chat can follow up on goals. Side chats respond to you, deliver work you requested, and send reminders you scheduled. Asking to stop follow-ups pauses that chat’s active work.
- **Give a companion tools.** Connect a model to enable search, calculations and workspace files. Browser sessions, document parsing, Google Mail and Calendar each have a separate setup. Group requests use the permissions of the person who made the request.

## Run locally

Use Node.js 24, npm and PostgreSQL. The steps below assume a local PostgreSQL role that can create a database and connect over TCP. Use a dedicated development database. Run these commands from a new checkout.

```sh
git clone https://github.com/XiaoTongYuCode/mewa-source.git
cd mewa-source
npm ci
createdb mewa_demo
cp .env.example .env
chmod 600 .env
```

Set these values in `.env`. If PostgreSQL requires a username or password, include the development credentials in the connection URL.

| Setting | Local demo value |
| --- | --- |
| `MEWA_DATABASE_URL` | `postgresql://127.0.0.1/mewa_demo` (direct connection) |
| `MEWA_CREDENTIAL_KEY` | Output of `openssl rand -base64 32` |
| `MEWA_AUTH_SECRET` | Output of `openssl rand -hex 32` |
| `MEWA_DEMO_MODE` | `true` to seed fictional accounts in this empty development database |

Run `npm run dev` and open [localhost:4173](http://localhost:4173). The demo uses preset replies and works without mail, model credentials or a Redis server. For interactive model replies, choose a provider and set its key. The sample selects DeepSeek and reads `DEEPSEEK_API_KEY` from the server environment.

For authenticated sign-in, use a **separate empty database**, set `MEWA_DEMO_MODE=false`, and configure a sign-in method such as SMTP. Set `MEWA_ADMIN_EMAIL` to your own mailbox to enable the separate management console. Keep both generated secrets stable across restarts and backups.

## Architecture and guides

React and Vite provide the UI. Node.js, Express and WebSocket handle authenticated requests and updates. PostgreSQL stores accounts, chat history, workspace metadata, files and durable tasks. A single process can run the application and background jobs, or you can deploy separate API and worker processes. Redis caching and private OSS object storage are optional.

| Guide | What it covers |
| --- | --- |
| [Configuration example](.env.example) · [Model routes](docs/model-provider-routing.md) | Chat and proactive models, credentials, budgets and fallback |
| [Agent tools](docs/agent-tools.md) · [Agent platform](docs/agent-platform.md) | Permissions, workspace files, browsers and background tasks |
| [Self-hosting](docs/deployment.md) · [ECS](docs/ecs-deployment.md) | HTTPS, PostgreSQL, release layout and backups |
| [Object storage](docs/oss-file-storage.md) · [Redis](docs/performance/redis-runtime.md) | Optional services and recovery |
| [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Asset credits](docs/assets.md) | Development checks, private reporting and asset provenance |

Messages are stored on the server. When you enable a model, the configured provider processes the conversation context sent to it.

## License

Mewa’s original code is available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You can use, modify and share it for noncommercial purposes under those terms. Commercial use requires separate permission from the rights holders. Third-party code and assets retain their own licenses. See the [third-party notices](docs/assets.md).
