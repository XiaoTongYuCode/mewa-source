# ECS main application with Vercel API relays

Mewa serves the built frontend, HTTP API and WebSocket connections from Node.js.
Deploy one combined service, or separate API and worker units sharing PostgreSQL.
The hosted site uses the combined layout. The service table below also describes
the split layout for self-hosters. Browserbase and the Vercel relays are optional.

## Access and release layout

Keep hostnames, instance identifiers, login details and the verified SSH host key
in the operator's private inventory. Use the SSH account and authentication
method provisioned for your host.

The resident coordinator has no total execution deadline. It exits with status 1
after a state-worker failure or unsafe background shutdown. A serverless host may
still supply its own invocation boundary; durable tasks resume in a later invocation. The existing
`Restart=on-failure` policy restarts it after five seconds, loading committed
PostgreSQL state and releasing the old session's advisory locks. It does not
reuse a poisoned in-memory snapshot or wait indefinitely for a stuck drain.
Journal entries record a fixed failure reason without request bodies or secrets.
Cancelled public page/asset transfers run outside the state lease; a cancelled
mutation retains its lease until its handler completes or the process exits.

- Active application: `/opt/mewa/current` -> `/opt/mewa/releases/<commit>`;
  systemd service `mewa.service`, running as the unprivileged `mewa` user.
- Vercel hosts only the `services/ecs-bridge` forwarding project and the separate
  `services/google-proxy` relay. A successful Vercel deployment does not publish
  the main application or its frontend to ECS.
- Connect using the host alias configured in your local SSH client, for example
  `ssh -o StrictHostKeyChecking=yes mewa-production`.

Follow
the release procedure below: verify the source/build hashes, take a backup, wait
for active work to finish, switch releases, and verify the running ECS process
and public site. Preserve the prior release for rollback.

## Service boundaries

| Component | Location | Limits and persistence |
| --- | --- | --- |
| Mewa API | `mewa.service`, `127.0.0.1:8787` | Non-root `mewa`, 512 MiB, PostgreSQL state/files; no background executor |
| Mewa worker | `mewa-worker.service`, liveness only `127.0.0.1:8788` | Non-root `mewa`, 512 MiB; exclusive worker leadership, short state commands |
| Redis (optional) | Dedicated private endpoint | Bounded query DTOs and transient progress; durable writes remain PostgreSQL |
| PostgreSQL | Existing local PostgreSQL 17 | Dedicated `mewa` role/database; no public DB listener needed |
| HTTPS and WebSocket | Existing Caddy, separate imported site file | Reload after validation; preserve other site blocks |
| Browserbase | Sessions API, Singapore | One concurrent task, one CDP connection, `keepAlive=false`, close on completion/cancel |
| Local browser fallback | Existing Chromium executable | Explicit `MEWA_BROWSER_PROVIDER=local`; retain Chromium sandbox |
| Docling | Private container, `127.0.0.1:8081` | One worker/conversion, 640 MiB RAM, 1536 MiB RAM+swap, 0.75 CPU |
| Python execution | Restricted local broker plus disposable Docker containers | 128 MiB, 0.5 CPU, no network, read-only filesystem, non-root |
| Google relay | `services/google-proxy`, separate Vercel project | Authenticated fixed Google endpoint allowlist; 2 MiB bodies; no automatic write retries |

Confirm the cloud account and instance from your private inventory before operating on the host.

## Install and configure

1. Build with Node 24: `npm ci && npm run build`. Package the complete application,
   `dist`, and the generated `server/postgres-state-worker.mjs`. Install Linux
   dependencies on the target; do not copy macOS `node_modules`.
2. Create a dedicated unprivileged `mewa` user. Store releases under
   `/opt/mewa/releases/<release>`, with `/opt/mewa/current` pointing to the active
   release. Writable application state belongs under `/var/lib/mewa`.
3. Create a dedicated PostgreSQL role and database. Use a direct URL in
   `MEWA_DATABASE_URL`, not a transaction pooler: state and job coordination use
   session advisory locks. Require `SHOW server_encoding` to return `UTF8`:
   tool-result pagination uses Unicode character offsets. For disposable local
   databases, use `CREATE DATABASE <name> TEMPLATE template0 ENCODING 'UTF8'`
   explicitly; a `SQL_ASCII` template can otherwise silently create a database
   whose substring operations split multibyte text. Add only the required local
   database/user HBA rule.
4. Install `deploy/mewa-ecs.service` as `mewa.service` and
   `deploy/mewa-worker.service` as `mewa-worker.service`. Put secrets in `/etc/mewa/mewa.env`
   (`root:mewa`, mode 0640; directory 0750). Required settings include:

   ```dotenv
   NODE_ENV=production
   HOST=127.0.0.1
   PORT=8787
   MEWA_PUBLIC_URL=https://mewa.site
   MEWA_SERVERLESS=false
   MEWA_WORKER_PORT=8788
   MEWA_SCHEDULER_ENABLED=true
   MEWA_DATABASE_URL=<private direct PostgreSQL URL>
   MEWA_AUTH_SECRET=<stable random secret>
   MEWA_CREDENTIAL_KEY=<stable 32-byte base64 key>
   MEWA_FILE_STORE_BACKEND=postgres
   MEWA_AGENT_WEB_DNS=system
   MEWA_BROWSER_ENABLED=true
   MEWA_BROWSER_PROVIDER=browserbase
   MEWA_BROWSER_MAX_SESSIONS=1
   BROWSERBASE_API_KEY=<private>
   BROWSERBASE_PROJECT_ID=<project ID>
   MEWA_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-browser
   MEWA_DOCLING_URL=http://127.0.0.1:8081
   MEWA_DOCLING_API_KEY=<private shared worker secret>
   MEWA_GOOGLE_PROXY_URL=https://google-proxy.mewa.site/api/proxy
   MEWA_GOOGLE_PROXY_SECRET=<private shared relay secret>
   MEWA_GOOGLE_REDIRECT_URI=https://mewa.site/api/agent-platform/google/callback
   MEWA_AGENT_CODE_ENABLED=true
   MEWA_AGENT_CODE_CONCURRENCY=1
   ```

   For phone sign-in, also set `MEWA_ALIYUN_SMS_ACCESS_KEY_ID`,
   `MEWA_ALIYUN_SMS_ACCESS_KEY_SECRET`, `MEWA_ALIYUN_SMS_SIGN_NAME`, and
   `MEWA_ALIYUN_SMS_TEMPLATE_CODE` in this server environment. Use the dedicated
   SMS RAM key described in [SMS authentication](sms-auth.md); do not reuse OSS
   credentials or copy the entire development `.env` onto the server.

   Also supply the existing AI, SMTP and Google client settings. Keep identity-only
   Google login; request Gmail/Calendar capabilities individually in the private
   companion chat. Browser login/consent remains on Google's own website.
5. Add an independent Caddy site for the Mewa hostname and reverse proxy to port
   8787. Validate the complete existing Caddyfile before a reload. Enable Mewa
   only after health, persistence and background-job checks succeed.

## Separate API and worker processes

The service entries `server/api.ts` and `server/background-worker.ts` select their
roles explicitly, even if a shared environment file contains an old role value.
Both use the asynchronous state coordinator. `server/index.ts` retains the
`combined` default for local development. The older `server/agent-worker.ts` runs
only the task queue; it does not replace the full application worker.

Only a worker holding the PostgreSQL `mewa-background-leadership` advisory lock
may recover or execute replies, schedules and wakeups. This lock is separate
from short mutation locks, so model, browser and document I/O does not hold up
API commits. Standby workers take over after the leader releases its session.
Losing that session stops the former leader. `SIGTERM` aborts execution, drains
completion handling, closes Redis connections and releases leadership. API
processes never start background or commerce maintenance. Explicit payment HTTP
requests retain their existing transactional behavior.

API and worker must use the same direct PostgreSQL database and, when enabled,
the same dedicated Redis namespace. Every committed transaction writes its
invalidation event in the PostgreSQL outbox. Workers retry delivery independently
of execution leadership. Pub/Sub triggers an API refresh; the two-second
committed-state refresh for connected sockets recovers missed notifications and
continues while Redis is unavailable.

Worker presentation state (streaming drafts, avatar phases and activity) uses a
512 KiB bounded Redis snapshot, a 15-second TTL and a five-second heartbeat.
Each leadership term gets a PostgreSQL sequence generation; Redis rejects older
generations or sequences. API subscribers recover the latest snapshot on connect
and periodically, and clear expired state. The API validates fields and current
viewer permissions before emitting a WebSocket DTO. Redis loss can temporarily
remove live progress; committed messages and writes remain available. See
[Redis runtime](performance/redis-runtime.md) for ACL, eviction and timeout settings.

The 2026-10-28 read-only ECS inventory found no `redis-server` binary. Use
`deploy/mewa-redis-container.service` for this host deployment: Docker 26.1.3
and systemd 239 run a dedicated Redis 8 image, pinned through
`/etc/mewa/redis/container.env`, on host loopback **127.0.0.1:6381**. It has a
128 MiB memory ceiling and no persistence; config and ACL hashes are read-only
mounts, while the private runtime URL remains only in the host API/worker env.
The unit refuses existing same-name containers and stops only its own CID.
See the [concrete preparation and verification steps](performance/redis-runtime.md#container-service-for-host-api-and-worker).
The native binary unit remains an alternative after installation and validation:
`maxmemory-clients` requires Redis 7.0 and the generated `CLIENT SETINFO` ACL requires 7.2, which is
also the client library's supported-version floor. The host unit needs an exact
binary/version check and isolated config/ACL validation before installation;
see the [version requirements and deployment choices](performance/redis-runtime.md#dedicated-local-deployment-templates).

At deployment, stop the previous combined process before starting the new pair;
do not run an old combined coordinator beside the new worker. Install both unit
files, reload systemd, and start both `mewa.service` and `mewa-worker.service`.
Check `/api/health` on 8787 and 8788, including `role` and `backgroundLeader`,
and require `/api/ready` to return 200 on both. Liveness does not contact
PostgreSQL; readiness includes a bounded PostgreSQL probe. Redis is optional and
its outage alone does not make the service unready. At least one worker must
report `backgroundLeader: true`; a ready standby is not an active executor. Verify
a private chat's streaming progress and durable reply, worker restart recovery,
owner isolation and a Redis outage. Rollback stops both new processes and switches
both services to the same previous release, or restores the previous combined
unit if that release predates the separate entry points. Retain the database and
follow the storage migration and rollback order below.

### Capacity gate before the first split-role release

The first API/worker cutover requires a host-wide capacity decision, even with
only one worker. The 2026-10-28 read-only inventory reported 1,915,900 KiB of
physical memory (about 1,871 MiB) and 568,444 KiB available (about 555 MiB) at
that instant. The host templates allow API 512 MiB + worker 512 MiB + Redis
128 MiB + Docling 640 MiB = **1,792 MiB**, leaving only about **79 MiB** if those
four services approach their limits, before PostgreSQL, the OS, Caddy, Docker,
Python execution and other existing services are counted.

These limits are ceilings, not reserved or measured simultaneous resident
memory; their sum alone does not predict an OOM at startup. Conversely, the
point-in-time available-memory reading is not a sustainable allowance for the
new worker and Redis. Neither successful startup nor isolated synthetic tests,
including a two-hour run with separate container limits, proves capacity on
this shared 2 GiB host. Document parsing and the other co-resident workloads
must be included, together with memory pressure, swap, OOM events, latency and
PostgreSQL connection headroom.

**Do not approve the full local-service cutover on the current host from the
existing evidence.** Before switching, either change the reviewed hardware or
service placement and validate that environment, or obtain acceptance evidence
from an equivalent shared host with all required services and representative
overlapping workload peaks. Preserve operational headroom; a passing isolated
API/worker benchmark does not waive this gate. No particular larger memory size
is guaranteed sufficient, and this runbook does not authorize resizing the
instance or changing service limits. Additional replicas require another budget.

The full Compose overlay's worker and Docling limits target a larger host.
Compose defines separate `mewa` and `mewa-worker` services and never exposes the
worker's liveness port publicly.

### Resource-constrained combined rollout

On 2026-10-29 the operator requested stopping further tests and deploying with
post-release verification. The fresh host inventory still showed 991 MiB of
swap in use and active swap-in/I/O wait. For this rollout use
`deploy/mewa-combined-ecs.service` as `mewa.service`, keeping one 512 MiB Node
process, and **do not enable `mewa-worker.service`**. The explicit `combined`
role still uses the new asynchronous coordinator, incremental persistence,
Redis cache/outbox, and the unique background leadership lock. The platform pool
is explicitly four, giving a maximum budget of 14 database connections including
leadership and Redis outbox. Existing Docling and other applications stay in place.

This is a functional staged release without API/worker resource isolation; it
does not waive or satisfy the split-role host-capacity gate. Deploy the dedicated
Redis only on its private loopback endpoint, verify actual memory, swap pressure,
readiness and the sole leader after cutover, and keep the verified inline-storage
rollback available. Do not lower the application memory ceiling or stop another
application to make the split-role templates fit. Later split-role enablement
still requires a separate capacity decision.

## Docling on a small ECS

Build `services/docling/Dockerfile` for `linux/amd64` on a build machine. Its CPU
PyTorch dependencies and prefetched models are needed; do not build them on the
shared 2 GiB production host. Load the image into Docker and use
`deploy/compose.docling-ecs.yaml`. The API key in `/etc/mewa/docling.env` must be
the same value as in the application environment. **Docker `--env-file` retains
literal quotes, unlike systemd EnvironmentFile. Write the Docker value without
surrounding quotes.** Set `DOCLING_TIMEOUT_SECONDS=240`, `OMP_NUM_THREADS=1`.
The application cancels its request after 210 seconds; worker cancellation also
terminates the child conversion process.

Single concurrency is enforced by the HTTP worker, independent of application
requests. A second conversion receives 503/Retry-After. Each conversion runs in a
child process, which is killed on cancellation/timeout. Input remains limited to
3 MiB and 40 PDF pages; accepted formats are PDF/DOCX/XLSX/PPTX. Large or complex
documents can still exceed the resource limit and fail cleanly.

2026-10-13 measurements on the 2 vCPU / 1870 MiB host:

| Fixture | Result | Duration | Peak RAM + swap |
| --- | --- | --- | --- |
| DOCX with a table | Text/table extracted | 18.11 s | 549 MiB |
| XLSX with saved value and formula | Correct saved value/formula; no recalculation | 11.74 s | 575 MiB |
| PPTX | Text and slide provenance | 10.74 s | 560 MiB |
| One-page text PDF | Correct text | 38.36 s | 1001 MiB |
| One-page scanned PDF | OCR text extracted | 66.92 s | 994 MiB |

RAM stayed capped at 640 MiB. The first PDF attempt with inherited swappiness 0
was OOM-killed inside the container. Setting **only this container's** swappiness
to 60 allowed the PDF/OCR conversions to finish, without changing the host-wide
setting. Existing CornAgent health remained HTTP 200. These are small-fixture
measurements, not a guarantee for every document; disk expansion does not increase
RAM or parsing throughput.

## Restricted Python broker

Install `sandbox-broker.py` as root-owned `/opt/mewa/sandbox-broker.py`, and
`sandbox-client.py` as root-owned executable `/opt/mewa/bin/docker`. Install
`mewa-sandbox.service`; pre-load `python:3.12-alpine`. Mewa's PATH must put
`/opt/mewa/bin` first. Do not add the Mewa user to the Docker group or expose the
Docker socket to the application.

The broker authenticates the Unix-socket peer UID and permits only the exact
create/start/inspect/remove protocol used by `agent-runtime.ts`, with fixed image,
resource, network and filesystem restrictions. Live checks returned UID 65534,
no host secret file access, no network access, and removed both test containers.

## OpenAI relay and model failover

The same dedicated `mewa-google-proxy` project also serves `/api/openai`.
It streams only official OpenAI `/v1/responses` or `/v1/chat/completions`
requests, authenticated by a separate `MEWA_OPENAI_PROXY_SECRET` (32+ characters).
The OpenAI API key remains on Mewa; the relay receives it per request, forwards it
only to the fixed official API and never logs it. No API key is saved in Vercel.
Set `MEWA_OPENAI_PROXY_URL=https://google-proxy.mewa.site/api/openai` and the same
relay secret on ECS. Keep `MEWA_AI_BASE_URL=https://api.openai.com/v1`; changing
that URL to the relay is not supported. `/api/proxy` continues to serve Google.

The OpenAI route streams without buffering, propagates cancellation, accepts up
to 4 MiB request bodies, and has a 300-second function limit (290-second upstream
limit). Oversized requests fail with 413 and do not trigger model failover.
Mewa's streaming inactivity timeout still applies independently.

See [model provider routing](model-provider-routing.md) for the two model roles,
DeepSeek failover, recovery, and environment settings. Deploying the relay alone
does not update ECS code or switch the production models.

## Google relay deployment

Deploy **only** `services/google-proxy` to its dedicated Vercel project. Explicitly
set `VERCEL_PROJECT_ID` and `VERCEL_ORG_ID`; use a clean staging directory outside
this monorepo to avoid linking the main application accidentally. Set the same
`MEWA_GOOGLE_PROXY_SECRET` in the relay and ECS environments. A custom domain is
needed where the ECS cannot resolve/reach `*.vercel.app` reliably.

The transport covers token exchange/refresh/revocation, userinfo, Google JWT keys,
Gmail reads/attachments/drafts/send, and Calendar reads/freebusy/create/update.
It never becomes a general URL proxy, forwards no browser cookies, and never
falls back to direct Google traffic when configured. Check actual OAuth consent
and an authorized account separately from connectivity probes.

## Migration, backups and rollback

Use an acceptance database cloned from production first; disposable QA users and
messages must never be copied into the final production database. Take a fresh
production dump at cutover. Pause old writes before copying, and keep the old
database read-only afterward so cached Vercel instances cannot create divergent
history. Verify account/message counts before enabling the ECS database.

`services/ecs-bridge` is an optional thin Vercel external rewrite deployment for
old aliases/DNS caches during the transition. It has no application code or DB
writer. Direct ECS DNS remains the normal path for the resident application and
WebSocket. Keep the old deployment ID and DNS values in the ignored access note.
Build its `.vercel/output/config.json` with `node build.mjs` and deploy with
`vercel deploy --prebuilt --prod` using the explicit main project/team IDs. This
Build Output API route also forwards `/`; an empty static deployment with ordinary
rewrites did not reliably forward the root. WebSocket Origin validation accepts
the exact configured `MEWA_PUBLIC_URL` when a proxy rewrites the upstream Host,
while still requiring a valid session and rejecting foreign origins.
The main Vercel project's root is now `services/ecs-bridge`, with framework
`null` and build command `node build.mjs`, so a future Git deployment cannot
silently restore the retired serverless application. Commit this directory with
the application changes before relying on Git-triggered builds. The dedicated
Google proxy project is deployed independently.

Install `deploy/mewa-backup.sh` as root-owned `/opt/mewa/bin/backup` and install
the matching systemd service/timer. The timer runs daily around 04:30 host time,
keeps seven days of dedicated Mewa dumps under `/var/backups/mewa/daily`, and uses
low CPU/I/O priority. Backups are mode 0600 in a mode 0700 directory. The first
backup was restored into a disposable database and account/message/file counts
matched production; the restore database was removed afterward. These are local
backups, not an off-host disaster recovery copy.

Preserve `/etc/mewa` secrets alongside protected database backups: a new
credential key cannot decrypt existing connector credentials. If the previous
auth secret cannot be exported, users must sign in again after migration. Do not
claim connector migration succeeded when credentials were not tested.

Before rollback, stop new writes and reconcile any ECS writes into the database
the old deployment will use. Never simply point DNS to an old writable snapshot.
Validate backups by restoring into a separate database, not over production.

Acceptance must distinguish live tests from automated contracts: health/frontend,
login, owner isolation, files/avatars, chat/group behavior and WebSocket, real
model/tool calls, background and scheduled jobs after restart, Browserbase closure,
local fallback, document parsing/reading, and authorized Google operations.

## Acceptance snapshot — 2026-10-13

| Area | Evidence and remaining boundary |
| --- | --- |
| Migration | 2 accounts, 4 conversations, 23 messages and 1 file copied at cutover; subsequent writes use the ECS database. QA records stayed in the separate acceptance database. |
| Frontend, API, chat | HTTPS health and frontend return 200. Signed-in Chrome WebSocket returns 101. Group empty state lists the other members, excluding the viewer, with no icon above the heading. Group avatars keep portrait photos square in both the header and sidebar, including 4/5/7-member groups. Zero-read receipts display plain Delivered text; partial reads display the count without an icon; fully read messages show the double check plus Read, without a numeric count. Keyboard-accessible group receipt details remain. Desktop/mobile and dark mode checked. |
| Authentication | Real basic Google login with the designated account succeeded. One SMTP login-code request was accepted, but a Gmail search including spam/trash still found no matching message after more than 20 minutes. Code receipt and code-based login remain unverified; SMTP acceptance is not delivery proof. |
| Ownership/persistence | Private workspace persists across restart; foreign workspace returns 403 and foreign attachment access 404; attachment bytes survive reload. |
| Models/search/code | Real model reply, search and web fetch succeeded. Restricted Python returned the expected calculation, non-root UID, no network and no host secret access. |
| Background/schedules | Background calculation completed and delivered once. A scheduled job executed after service restart without a browser request to trigger it. |
| Browserbase | One task navigated Example Domain to IANA in one CDP connection. The remote session subsequently reported COMPLETED with keepAlive=false; old pages cannot be resumed. |
| Local browser | Configured fallback launched successfully as the non-root application user with Chromium sandbox enabled. It remains an explicit provider choice. |
| Documents | Direct PDF, scanned PDF, DOCX, XLSX and PPTX conversion passed; application upload/job/read passed for XLSX and scanned PDF. A simultaneous request returned 503; cancelling conversion removed its child process and released the slot. |
| Google relay | Real login exercised token/userinfo/JWKS through the relay. The authorized `from:me newer_than:1d` search returned one match. After separate write approval, Mewa sent the single self-addressed test message and read only that message; the user independently confirmed receipt. Calendar create/read/update passed with no attendees or invitations. A deliberately expired in-memory token exercised the normal refresh path followed by a successful freebusy request. |
| Google test cleanup | The test event's end changed from 10:05 to 10:06 Beijing time. The event was then deleted through Google Calendar; reopening its exact link returned “Could not find the requested event” and October 14 showed no events. Mewa currently exposes create/update, not a Calendar delete tool. The test mail was retained. |
| Google boundaries | Revocation, attachment and draft endpoint contracts are tested, but those operations were not exercised against the real account. Continuous connector watches require an explicit monitoring request in the owner's private chat; none was started for this acceptance. Google still displays an unverified test-app notice, so this does not establish public-user OAuth readiness. |
| Backups/services | Daily backup is enabled and its restore check passed. Mewa, broker, Caddy and CornAgent are active; CornAgent still returns 200 and SearXNG remained running. |

The publication suite passed 550 tests, including PostgreSQL integration checks
and the public-origin WebSocket regression; two opt-in real-Chromium tests were
skipped in that run, then both passed in a separate real-Chromium/PostgreSQL run
(all five browser tests passed). The separate live Browserbase checks are above. Publication also
checks the three broker security-boundary tests, the production build and the
production dependency audit. The invocation-deadline regression explicitly verifies
that its first attempt reached the provider and waits for the durable retry to
become eligible, rather than relying on a single 2.1-second sleep. No all-features
acceptance claim is made while the SMTP delivery and Google boundaries above remain.

This deploys existing Mewa capabilities. Desktop control, arbitrary MCP servers,
voice and user-authored skills are not added by moving the application to ECS.

## Publishing a reproducible release

Commit and push the complete source before activating a release. Export that Git
commit to `/opt/mewa/releases/<commit>`, then add the production `dist` and generated
state worker from a passing local build. Install Linux dependencies from the
committed lockfile, or reuse the existing Linux installation only after verifying
that its lockfile hash matches. Never ship local environment files or credentials.

Store a `release.json` with the commit and build hashes alongside a complete
source SHA-256 manifest. Verify every exported source file on the ECS and take a
database backup. Before switching releases, run the new release's
`scripts/prepare-static-assets.mjs` once for the current release and once for the
new release, with `/opt/mewa/static` as the destination. It atomically adds hashed
assets, reuses equal bytes and refuses to overwrite a conflicting hash. Caddy
serves `/assets` from this stable directory, preserving older open tabs:

```sh
node /opt/mewa/releases/<new-commit>/scripts/prepare-static-assets.mjs /opt/mewa/current /opt/mewa/static
node /opt/mewa/releases/<new-commit>/scripts/prepare-static-assets.mjs /opt/mewa/releases/<new-commit> /opt/mewa/static
```

Before the first asynchronous-coordinator release, satisfy the
[shared-host capacity gate](#capacity-gate-before-the-first-split-role-release),
then perform the storage migration below while all writers are stopped.
Startup can migrate legacy inline evidence;
starting the new binary first would bypass the explicit before/after acceptance
receipt. After the migration passes, switch `/opt/mewa/current`, install both new
unit files, reload systemd, and start `mewa.service` and `mewa-worker.service`.
Require readiness on both processes and verify HTTPS, authentication,
WebSocket, the current process working directory and existing-service health.
Retain the previous release and older hashed frontend assets for rollback and
clients already holding the previous HTML.

### Storage migration and rollback order

Rehearse this sequence on an acceptance database restored from the latest backup.
Use the new release's built worker and Linux dependencies, without starting its
API or worker. Save the previous release path and installed unit definitions in
the protected release record. Stop incoming writes, drain active external work,
stop the old combined service (or both API and worker), and stop independent
payment/maintenance jobs and administrator writes. Take the final backup after
this barrier; the application's state lease does not block every business writer.

Run `audit`, `migrate`, and `install-search-index` in that order with the new
release's migration CLI. Keep each JSON receipt in the protected release record
and require exit 0 and `verified: true`. Each mutation performs complete evidence
and logical business-state comparisons in one repeatable-read transaction;
a mismatch rolls back its changes. The search migration creates the PostgreSQL
`pg_trgm` extension if absent, so verify the database role has the required
database CREATE privilege, or have the database administrator preinstall that
extension in the acceptance and production databases before this step.

Use systemd to load the existing private environment, rather than printing or
copying the database URL into command arguments. For example, run this from a
protected operator shell for each mode (replace `VERIFIED_COMMIT`):

```sh
umask 077
systemd-run --quiet --wait --pipe --collect \
  --property=User=mewa --property=Group=mewa \
  --property=WorkingDirectory=/opt/mewa/releases/VERIFIED_COMMIT \
  --property=EnvironmentFile=/etc/mewa/mewa.env \
  /usr/bin/node --import tsx scripts/migrate-performance-storage.ts audit
```

Change the final argument to `migrate` and then `install-search-index`; store
their stdout as separate receipts. Do not use the read-only `audit` on an empty
uninitialized database: it intentionally does not create the schema. For Compose,
stop both application services and run the same new image with
`docker compose ... run --rm --no-deps mewa node --import tsx
scripts/migrate-performance-storage.ts MODE`, retaining the same protected
environment and Compose overlays. PostgreSQL must stay running.

For rollback, stop both new processes and all other writers first. While the new
release and its dependencies remain available, run its CLI with `restore-inline`
and require the verified receipt before switching to an older binary. Older
releases cannot read metadata-only evidence. This rollback mode also clears the
derived `mewa_file_references` rows in that same verified transaction, including
when there are no external tool bodies. Keep the table and its FK: old binaries
do not maintain these rows, so retaining stale references would reject their
otherwise valid attachment/avatar deletions. A later new-runtime startup rebuilds
the index from current committed messages, avatars and workspaces before file
collection, including changes made by the old binary. A failed receipt rolls
back this cleanup together with the body restoration; never clear references
while either new process is running.

Keep additive tables/indexes and all committed business writes; do not replace
the database with the pre-release dump. If the prior release has only
`server/index.ts`, restore its saved combined
`mewa.service`, disable/stop the new `mewa-worker.service`, reload systemd, and
start only the old combined service. Restarting the new units against that old
release would fail because `server/api.ts` and `server/background-worker.ts` did
not exist. A prior release that already supports split roles uses both matching
units. Recheck that release's health contract, authentication, persisted messages
and execution after either rollback; an old binary may not have `/api/ready`.
Detailed receipt coverage is in
[storage verification](performance/storage-verification-20261028.md#full-business-state-migration-receipts).

### PostgreSQL connection budget

Keep the existing PostgreSQL cap of 40; do not increase it to mask oversized
per-process pools. Default split-role ceilings are:

| Pool | API | Worker | Configuration |
| --- | ---: | ---: | --- |
| State bridge | 2 | 2 | `MEWA_STATE_POOL_MAX`, minimum 2 for lease plus transaction |
| Committed reads, message pages and result bodies (shared) | 2 | 2 | `MEWA_READ_POOL_MAX` |
| Files and avatars (shared) | 2 | 2 | `MEWA_FILE_POOL_MAX` |
| Platform, billing, browser and document queries (shared) | 4 | 4 | `MEWA_PLATFORM_POOL_MAX`, minimum 4 |
| pg-boss's separate queue pool | 2 | 2 | Bounded managed runtime |
| Worker leadership | 0 | 1 | Dedicated session, lazy acquisition |
| Outbox dispatcher | 0 | 1 | Enabled only with Redis |
| **Maximum** | **12** | **14** | **26 across the pair** |

Reserve the remaining 14 slots for PostgreSQL's reserved connections, operations,
migrations, backups and any other applications. A third worker adds up to 14 and
exhausts this budget; replicas require a revised budget. The platform minimum of
four covers one parent task and two child session locks while preserving one
query connection. The default local combined role uses eight platform connections
unless configured; this is separate from the split production budget.

`scripts/benchmark-database-connections.ts` creates and removes a disposable
loopback test database so its `pg_stat_activity` counts exclude other tests. On
2026-10-28, on the local PostgreSQL 18 test server with a 60-connection cap, two
roles and Redis disabled, 24 concurrent message writes,
24 reads and 12 bounded platform queries per role completed with 15 idle startup
connections, 21 peak connections and nine active at peak; 21 were idle afterward.
This synthetic run did not saturate file/message-page pools or the optional
outbox, so the capacity bound remains 26. Repeat idle and active measurements on
the acceptance host; keep production observations distinct from these local data.

```sh
MEWA_TEST_DATABASE_URL=postgresql://mewa_test@127.0.0.1:55487/postgres \
node --import tsx scripts/benchmark-database-connections.ts
```

The main Vercel project deploys only the bridge from the same Git push; this does
not replace the ECS release steps above. Deploy the Google relay separately when
its code or configuration changes, using the committed `services/google-proxy`
subtree with the commit recorded in deployment metadata. Verify the ECS release,
any changed Vercel service, GitHub CI, remote main parity and a clean
tracked/untracked worktree. Ignored local credentials, private access notes and
QA evidence stay on the operator's
machine and are deliberately excluded from Git and release archives.


## Agent tool repair — 2026-10-13 evening

The resident application's code switch must remain `MEWA_AGENT_CODE_ENABLED=true`
with `MEWA_AGENT_CODE_CONCURRENCY=1`. A running sandbox broker alone does not
advertise `run_code`; the application reads this switch at startup. After changing
it, restart only `mewa` and verify an actual private-chat Python call. The generic
Compose template intentionally disables code until its sandbox has been installed;
do not replace the ECS environment with that template during a release.

The production private-chat check executed `print(sum(range(1, 101)))` successfully
with stdout `5050` and exit code 0. Browserbase navigated from the public About page
to Privacy in one task and closed its session. No provider switch was required.
Earlier browser submissions had only generic failure records; their exact cause
could not be recovered, so provider availability alone is not treated as a diagnosis.
Browser argument validation now returns its error code and explanation to the model
before creating any job, allowing a corrected request without replaying side effects.

Browser children receive only the delegated browser instruction as their current
request. The owner's complete original request remains available through
`read_task_context` to check authorization. Code and browser submission receipts,
including short results, are retained for later result delivery. A completion
review must not infer failure of a foreground operation from the narrower tools
available during its own read-only run.

Model replies containing internal DSML tool-call markers are not executable calls
and are not delivered as chat text. One bounded protocol-repair turn is allowed;
only validated Chat Completions tool calls can execute, and repeated malformed
output fails without running an action.

## Mobile navigation and conversational replies — 2026-10-13

Mobile list pages share the bottom navigation; conversations use the header's
back button and have no bottom navigation. Companion replies render blank-line
paragraphs as separate bubbles while keeping one stored message for copying,
replies, reactions and read receipts. Tool requests publish one durable opener
before execution, with the same message ID retained across retries. Existing
customized companion identities are preserved when shipped defaults migrate.

Avatar uploads now require the production `sharp` dependency. Both onboarding
and profile edits normalize decoded images to 512×512 WebP, remove metadata,
keep only the first animation frame and enforce a 256 KiB output limit. Existing
stored avatars remain readable; normalization applies to new uploads.

When the lockfile changes, install Linux production dependencies into the new
release before switching the live symlink. Never reuse a macOS `node_modules`
directory or mutate the running release's dependencies. Validate the actual
avatar pipeline on the ECS, including a decode, re-encode and metadata check,
before restarting both `mewa.service` and `mewa-worker.service` on that release.

## Live reply pacing and presence

New companion message paragraphs share one per-conversation display queue. The
first available paragraph appears immediately; subsequent paragraphs wait at
least 500 ms after the previous bubble is committed and presented. Openers and
simultaneous companion replies use the same queue. The server persists complete
messages once, preserving copy/reply/reaction/receipt identity and crash recovery.
Reopening a conversation, loading history or catching up after disconnection
shows stored content immediately; corrections and deletions cancel queued tails.

Chat Completions now uses SSE transport. When public body content starts, the
chat shows the existing loading bubble; closed paragraphs are delivered while
the model is still generating. Temporary paragraphs keep the final message ID
and timestamp, and do not enter PostgreSQL, model history, read receipts or
message actions. Only a validated final reply becomes durable. Reasoning and
tool deltas remain private; cancellation, interrupted streams and invalid
protocol output retract temporary body content. A JSON response fallback is
accepted but cannot provide incremental delivery.

Conversational prompts allow short chat bubbles without a final full stop while
preserving meaningful punctuation, code and quoted text. Only known shipped
identity templates migrate; personalized settings remain unchanged.

A work item marked `blocked` is durable task state, not a permanent health status.
Its presence headline expires after 60 seconds, like a failed run; the record
remains available in work details. Live work and actual pending approvals still
have their own presence. This prevents an old verification task from keeping a
healthy companion labeled as having trouble indefinitely.

Long research and code execution have no total duration limit. Only model-response
inactivity triggers model retries; each received chunk renews that timer. Python
execution uses an unbounded broker attach and is terminated on explicit cancellation.
Queue workers renew their crash-recovery claims while running, preserving recovery
after process loss without expiring healthy long jobs.

## Admin current-period usage reset

The protected admin console's “重置” page lists every account's effective current
credit period. Holding “Hold to Rest” for five seconds submits one idempotent
batch. A release, pointer cancellation, blur, hidden tab or Escape cancels an
unfinished gesture. The server binds the batch to the displayed account cohort,
credit periods and reset generation; stale previews require a refresh.

A reset restores spent credits in current periods only. It retains historical
usage events, debit entries, order/service dates and active reservations. Later
settlements charge normally. Each adjustment writes a `reset` ledger entry and
an audit record; `reset_total_micro` preserves lifetime period consumption for
refund eligibility. A used order remains ineligible for an unused-order refund.
Retries of the same request return the original receipt without clearing later
charges. All accounts update in one transaction under the existing billing locks.

Deployment acceptance must use disposable accounts/database for the write path;
do not reset production accounts merely to verify the button. After a real reset
has occurred, an application rollback must retain the `reset_total_micro` refund
check. Reverting to older refund logic could mistake restored credits for an
unused order. Preserve the additive schema and audit history when rolling back.
