# Official messages

The reserved `mewa-official` principal is a human-operated, verified identity with
no login account and no AI runtime. Its avatar uses the existing `/favicon.svg`.
Official conversations, messages, recipient/read receipts and user WebSocket
snapshots use the existing application state and PostgreSQL coordinator.

## Welcome and entitlements

On an authenticated user's first bootstrap, the app asks the existing commerce
service for the committed entitlement. Only a real, enabled `registration:<id>`
Pro trial produces the gift welcome. The existing rule is unchanged: seven days
starting at registration, with Pro monthly credits prorated by 7/30. The message
uses that period's actual dates and rights snapshot, never a duplicated allowance
constant. A failed entitlement request produces no welcome. The welcome and its
receipt commit together; reloads, parallel coordinators and restarts cannot resend
it. Older or otherwise ineligible accounts get an empty official conversation,
without a claim that a gift was granted.

`officialMessages.welcomes` and `officialMessages.sends` live in persisted state
attributes. No separate migration or credit-plan change is required.

## Admin workflow

Open **官方消息** in the existing admin console. It uses the existing protected
admin email session and same-origin checks, under `/api/billing-admin/official`:

- `GET /recipients?search=&page=` searches paginated registered users
- `GET /inbox?search=&page=` returns conversation previews and unread counts
- `GET /conversations/:ownerId?before=` returns paginated message history
- `POST /conversations/:ownerId/read` records read receipts through one message
- `POST /send` sends to selected recipients or the confirmed full audience
- `GET /attachments/:id` reads attachments only from official conversations

Single and multi-select sends share the `selected` audience. `all` sends to a
snapshot of all registered accounts, including accounts awaiting onboarding.
The preview freezes the audience version; if it changes, the server rejects the
send and asks for a fresh confirmation. Each request has a durable ID and a hash
of its normalized content and recipients. All messages and that receipt commit
atomically. Replays return the original result; conflicting reuse is rejected.
The browser retains the request ID on a failed send and blocks simultaneous clicks.

Users send through `/api/messages` using their own authenticated identity.
They cannot send as the official account, change its profile, add it to groups,
read another user's official conversation, or call the admin routes. Admin replies
push to users through existing WebSocket snapshots. The admin inbox refreshes
while visible every three seconds; an open conversation refreshes every 2.5 seconds.

## Local verification

Use a disposable local PostgreSQL database. Do not load production `.env` or use
real accounts. The browser script rejects a non-loopback database URL, creates
and drops its own fresh schema, stubs email delivery in memory, and supplies no
model provider or payment gateway.

```sh
MEWA_TEST_DATABASE_URL=postgresql://127.0.0.1:56473/postgres npm test
npm run build
MEWA_TEST_DATABASE_URL=postgresql://127.0.0.1:56473/postgres \
  node --import tsx scripts/qa-official-messages.ts
```

The script runs real HTTP authentication, commerce, persistence and browser UI
flows using three fictional users. It exercises single, multi-select and full
sends, duplicate clicks, two-way replies, live delivery, mobile layout and welcome
idempotency. `MEWA_QA_OUTPUT` can override the screenshot/output directory.
