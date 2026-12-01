# Browser execution providers

`MEWA_BROWSER_PROVIDER=local` (default) preserves the original persistent
Playwright implementation below. `browserbase` runs a whole task within one
remote session and one CDP connection, including on Vercel Functions. Neither
provider grants one user access to another user's browser.

## Browserbase Sessions

Set `MEWA_BROWSER_ENABLED=true`, `MEWA_BROWSER_PROVIDER=browserbase`,
`BROWSERBASE_API_KEY`, and `BROWSERBASE_PROJECT_ID` on the server. The API origin
is fixed to `https://api.browserbase.com/v1`; credentials and CDP URLs are never
returned to the UI/model or saved in the database. `MEWA_BROWSERBASE_REGION`
defaults to `ap-southeast-1`. Sessions use `keepAlive: false`, so this path does
not require paid Keep Alive. Account quotas and session limits still apply.
There is no automatic fallback to local Chromium.

The foreground model submits one `browser_task` with a starting URL and the
complete instruction. Its worker runs a scoped model/tool loop with one CDP
connection: read, fill, click, navigate, screenshot and download all happen
within that task. Calling `browser_open` again navigates the same page. Live
references remain in invocation memory, are invalidated before an action, and
are checked against the live DOM. A session-specific PostgreSQL lock covers
the whole task, including model calls, without holding the global app lock.

Success, failure, cancellation and worker shutdown release the session and
close the connection in a `finally` path. A lost connection is never reconnected.
There are no persistent Contexts, login-state restore or cross-turn page reuse.
The result notification only exposes evidence-reading tools, not browser tools.
The next explicit user request starts with a fresh page and session.

The provider hard lifetime defaults to 900 seconds (`MEWA_BROWSER_LIFETIME_SECONDS`,
60–7200, subject to plan limits). A managed task is also bounded by its invocation
budget, reserving 25 seconds for cleanup; with less than 30 seconds left it stays
queued for a later invocation. The local provider's `MEWA_BROWSER_IDLE_SECONDS`
does not apply to Browserbase. Maintenance releases abandoned sessions once their
task lock is gone; the provider timeout bounds orphaned sessions if the process
or network dies. Failed releases retain a closing record and capacity reservation
for reconciliation. Global capacity defaults to 2 sessions, one per owner,
shared with local reservations.

Remote page snapshots collect visible references in one bounded evaluation per
frame (150 candidates, 100 references total), avoiding a CDP round trip for every
element. Detached child frames are skipped during collection; main-page and
transport failures still fail the snapshot. DOM fingerprints still invalidate
changed references before actions.
The initial page text and full-result reference are handed to the child model;
reading the already opened page does not require another navigation. Model and
tool execution share `MEWA_AI_TIMEOUT_MS`; a model deadline remains a distinct
`BROWSER_TASK_TIMEOUT` result with partial evidence instead of a generic failure.

The existing configured model drives the browser; proxy usage, recordings, logs,
provider models and persistent Contexts are not enabled. The owner UI displays
cached screenshots during execution, with no Live View, human controls or shared
control. Inert screenshots and copied downloads remain owner-only for seven days
after completion; they cannot reopen a browser. Downloads use the provider API,
are capped at 10 MiB while streaming, copied to PostgreSQL, then deleted from
provider storage when possible. Task evidence includes partial results on failure.

Network policy: model URLs and intercepted requests must be public HTTP(S) on
ports 80/443; literal private targets, credentials, and non-public DNS answers
are rejected. WebSockets, popups and dialogs are blocked; the controller bypasses
Service Workers. Browserbase infrastructure does **not** inherit the local
forward proxy or its IP-pinning guarantee: provider-side DNS/network isolation
is a separate trust boundary. The local provider retains its original pinned
egress implementation below.

## Browser execution outside the coordinator lock

In the managed PostgreSQL runtime, both providers use a durable browser outbox.
Browserbase queues a whole `browser_task`; the local provider retains its
per-operation continuation flow. Tools return `pending` and an operation ID.
After the current reply settles, the managed runner executes the claimed work
outside the global application-state lock. It then reacquires that lock to save
the full evidence artifact and enqueue an owner-scoped result notification.
`read_tool_result` provides the complete result. Browserbase result delivery
cannot launch another browser task; local continuations can advance the original
persistent session without granting other private write capabilities.

Authorization is rechecked against the same owner, Agent, private chat, latest
owner message, and original message version before execution/delivery. New,
edited, or deleted requests invalidate queued work. One operation per model run
is deduplicated; local continuations are bounded to 32 operations / 15 minutes.
A Browserbase task has at most 32 browser steps and the model's tool-step limit.
An executor crash after claiming work yields an uncertain result, never automatic
replay of clicks/submissions. Old cloud pages cannot be resumed. Completed result
delivery is idempotent. Inputs, including task handoff context, are encrypted
while queued and erased on completion; delivered records expire after seven days.
Local operations retain their 75-second deadline. Unfinished queues run on later
requests or configured maintenance; this does not install a scheduler.

Local owner-control routes authenticate under the coordinator and detach browser
I/O before releasing their HTTP response. Global state is never refreshed while
its model callbacks are active. Foreground chat generation and state settlement
still use the global coordinator; browser task model calls and independent
workers run outside it. Local sessions still require their original process.

## Local Playwright provider

Mewa starts one sandboxed Chromium **process per active session**, not one VM per
Agent. PostgreSQL keeps session ownership, encrypted opt-in login state, leases,
and bounded private downloads. Idle Agents consume no browser processes.

## Configuration

The Agent Platform requires `MEWA_DATABASE_URL` and `MEWA_CREDENTIAL_KEY` (32 random
bytes encoded as base64). Install the browser once on the execution host:

```sh
npx playwright install --with-deps chromium
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEWA_BROWSER_ENABLED` | false | Explicitly enable browser tools |
| `MEWA_BROWSER_MAX_SESSIONS` | 2 | Global PostgreSQL-accounted execution slots, 1–16 |
| `MEWA_BROWSER_EXECUTABLE_PATH` | Playwright Chromium | Optional browser executable path |
| `MEWA_BROWSER_DNS_MODE` | system | `system` or explicit `cloudflare-doh` for environments with fake-IP DNS |
| `MEWA_BROWSER_DNS_SERVERS` | system DNS | Optional comma-separated literal resolver IPs; only valid with `system` mode |
| `MEWA_BROWSER_IDLE_SECONDS` | 300 | Idle release deadline, 30–3600 seconds |
| `MEWA_BROWSER_LIFETIME_SECONDS` | 1800 | Absolute session lifetime, 60–7200 seconds |

Account session limits are Free 0 / Plus 1 / Pro 2. Capacity reservation is serialized
by a PostgreSQL advisory transaction lock, including while a browser is launching.
Leases renew every 15 seconds and expire after 90 seconds; an expired local lease
rejects operations and cannot be revived by a late heartbeat. Losing PostgreSQL closes
live resources. Explicit close, operation cancellation, idle timeout, absolute
timeout, browser disconnect, and server shutdown release processes and the proxy.

## Tools and owner UI

Tools: `browser_open`, `browser_snapshot`, `browser_click`, `browser_fill`,
`browser_scroll`, `browser_screenshot`, `browser_download`, `browser_close`.
Read-only delegated tasks receive no browser tools. Every tool checks both owner
and Agent identity. Tool results contain owner-authenticated URLs, never embedded
image data or server filesystem paths.

The snapshot returns visible text plus at most 100 element references from up to
12 frames. Click/fill/download accept only these references; arbitrary JavaScript,
selectors, file paths, browser flags, and transport credentials are not tool inputs.
References expire after a new snapshot/action, navigation, detachment, or changes
to the referenced element. Input values, cookies, and saved storage state are not
returned in snapshots. Treat page text as untrusted content, never authorization.

Owner-authenticated HTTP API under `/api/agent-platform/browser`:

| Method / path | Behavior |
| --- | --- |
| `GET /` | Last 30 owner sessions; `activeHere` identifies this execution process |
| `GET /:sessionId/screenshot` | PNG viewport, `Cache-Control: no-store` |
| `POST /:sessionId/actions` | Human control described below |
| `GET /downloads/:downloadId` | Owner-only attachment response |

Human actions accept JSON:

```json
{ "action": "takeover" }
{ "action": "click", "x": 420, "y": 260 }
{ "action": "type", "text": "text supplied by the user" }
{ "action": "key", "key": "Enter" }
{ "action": "scroll", "deltaY": 600 }
{ "action": "navigate", "url": "https://example.com" }
{ "action": "persist", "enabled": true }
{ "action": "resume" }
{ "action": "close" }
```

The viewport is 1280×800. Scale click coordinates when displaying a smaller
preview. `takeover` pauses Agent tools, including Agent close; human click/type/
key/scroll/navigation require takeover first. `resume` explicitly returns control.
Actions serialize with existing operations; busy sessions return HTTP 409. The
user can enter credentials or complete supported login/challenge screens directly
through this surface. The implementation does not solve or bypass challenges.

Login persistence defaults **off**, including for sessions restored from an older
state. Only the owner HTTP action can enable it. Cookies, local storage and
IndexedDB are sealed using an owner+Agent+session-bound credential cipher.
Disabling persistence deletes that session's stored ciphertext. Agent
`browser_open({url,restoreSessionId})` may restore an explicitly saved state only
for the same owner and Agent. Session storage is not included by Playwright's
storage-state API. Never expose the ciphertext in list/tool results.

Downloads must originate from a clicked page element, are limited to 10 MiB,
stored in PostgreSQL `bytea`, returned as attachments, and expire after seven days.
Chromium temporary downloads are deleted after ingestion and when closing the
context. Expired rows are removed periodically. Whole-session network traffic is
capped at 128 MiB counted across proxy sockets (both directions, conservatively).

## Network and process isolation

Every session gets a unique, authenticated, loopback-only forward proxy. Both HTTP
and HTTPS CONNECT revalidate all DNS answers and connect to an already validated
literal public IP; redirects and child resources pass through the same policy.
Private, loopback, link-local, metadata, transition, reserved, and mixed
public/private DNS answers are rejected. Only HTTP/HTTPS on ports 80/443 are
allowed. Proxy credentials never reach origin servers or model output.

Chromium's loopback proxy bypass is disabled, direct host resolution is disabled,
QUIC is disabled, non-proxied WebRTC UDP is disabled, Service Workers are blocked,
WebSocket routes are closed, and popup windows are closed. Context routing adds a
second URL-policy check for all frame/resource requests. There is no unsafe direct
connection fallback. Chromium inherits only an allowlist of OS environment values,
not database, OAuth, or application encryption credentials. Development VPN/proxy DNS answers in `198.18.0.0/15` are
deliberately rejected; configure a genuine public DNS/outbound route for this
worker instead of disabling validation.

For a host whose VPN returns fake IPs even from explicitly selected UDP resolvers,
set `MEWA_BROWSER_DNS_MODE=cloudflare-doh`. Mewa connects directly to `1.1.1.1:443`
and verifies the TLS certificate for `cloudflare-dns.com`; it does not consult
system DNS or environment proxies for this request. Both A and AAAA results are
queried under a four-second deadline, and all returned addresses still pass the
same public-network policy before a connection is pinned to one literal IP.
Redirects, malformed/truncated responses, partial lookup failures and timeouts
fail closed. There is no automatic fallback to system DNS or an upstream proxy.
This changes only Mewa's browser DNS resolution, not the host's network settings.

BrowserContext is a storage boundary, not an OS security boundary. Separate
Chromium processes use Chromium's sandbox (`chromiumSandbox: true`); startup fails
when that sandbox cannot run. Production hosts should run the app/worker as an
unprivileged user with no cloud metadata access and with OS/container CPU/memory
quotas. Additional execution hosts can each handle several active processes;
there is still no need for a VM per saved Agent.

Browser objects live in the execution process; PostgreSQL keeps durable metadata
and saved state, not a serializable live DOM. Route a live session's UI and tools
to the same server instance (sticky routing), or use a dedicated browser service
before horizontally scaling the HTTP layer. Restarted sessions are recreated
from opt-in state using a new session, rather than pretending a closed tab survived.

## Verification

```sh
npx tsx --test server/browser-worker.test.ts
MEWA_TEST_DATABASE_URL=postgresql://... MEWA_TEST_BROWSER=true \
  npx tsx --test server/browser-worker.test.ts
```

The integration suite uses real PostgreSQL and real Chromium with deterministic
public-site fixture responses to test input/click/download, stale references,
owner/Agent isolation, independent browser processes, capacity limits, takeover,
encrypted opt-in storage/restore, cancellation and cleanup. The proxy tests use
real sockets to verify authentication and private-target rejection. Fixture
rendering is not evidence that a deployment's external Internet route works.

Official API references: [network/proxy routing](https://playwright.dev/docs/network),
[BrowserContext and storage state](https://playwright.dev/docs/api/class-browsercontext),
[Chromium sandbox launch option](https://playwright.dev/docs/api/class-browsertype),
[download streams and cleanup](https://playwright.dev/docs/api/class-download).

Browserbase references: [Sessions API](https://docs.browserbase.com/reference/api/create-a-session), [Keep Alive](https://docs.browserbase.com/platform/browser/long-sessions/keep-alive), [downloads](https://docs.browserbase.com/platform/browser/files/downloads).

## Browserbase adapter regression coverage

```sh
MEWA_TEST_DATABASE_URL=postgresql://... MEWA_TEST_BROWSER=true \
  npx tsx --test server/browserbase-client.test.ts server/browserbase-worker.test.ts \
  server/browser-operation-queue.test.ts server/browser-continuation.test.ts
```

The remote adapter test uses real Chromium over CDP and real PostgreSQL with a
fixture provider API. It verifies that navigation, fill/click and actual downloads
reuse exactly one CDP connection; a second task receives a fresh session; old IDs
and escaped tool callbacks cannot resume a page. It checks owner isolation,
stale references, cached evidence, automatic release on success/failure,
cancellation, disconnected browsers and shutdown. The outbox test holds a browser
operation while another real HTTP coordinator commits a message, and checks
uncertain-write recovery. The complete chat test covers one queued task, its
internal model/tool loop, full evidence delivery, no continuation browser tools
and idempotent delivery. These tests do not establish live Browserbase account
access or Vercel production connectivity.
