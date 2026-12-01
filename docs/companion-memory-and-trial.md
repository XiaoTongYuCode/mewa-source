# Companion workspace, private memory and welcome trial

The Tools & Files tab contains proactive attention, one Google connection entry,
saved files, and actual ongoing work. Empty browser/document/plan surfaces and
internal capability/tool records are hidden. Google connection requests all five
Gmail/Calendar scopes together; external writes still need individual approval.

Private chat retains `read_identity` and `update_memory` in the common tool set.
The companion should read relevant memory, store explicitly shared stable facts,
correct outdated information and remove information when asked to forget.

A separate quiet review runs once per companion per local day, after 04:00 and
at least ten minutes after the last exchange. It uses the existing durable
wake queue and resident coordinator. Disabling proactive notifications does not
disable memory review. The scheduler and model must be enabled. The review uses
only the owner's main direct chat, up to 80 new owner/companion messages / about 20,000 characters
per batch; it initially considers the past seven days. It never reads group
messages, other people's messages or Google content. Credential-bearing messages
are excluded. Its only mutation is `update_memory`; staged changes are discarded
if new chat, deletion, ownership or identity revision invalidates the snapshot.
No chat message is sent. Errors wait for a later day's attempt, and a durable
watermark prevents already-reviewed history from being repeatedly processed.
Manual memory edits/clears and conversational edits advance the watermark so
old messages cannot restore deleted facts. Long batches continue on later days.

Shared experiences are a concise, dated section with source message IDs: useful
attempts, corrections, shared references and unresolved questions. Companion
claims stay attributed (for example, “reported a parsing failure”), not promoted
to verified facts. Later success/correction supersedes stale claims. Work records
remain authoritative for current progress and permission; memory does not
restart cancelled work or turn a passing mood into a permanent user trait.

Historical recall includes the exchange adjacent to a matching message, so a
past failure or shared joke is not separated from its context. Brief follow-ups
use their quoted/recent exchange; work wakes use the bound task's actual topic.
Recall and memory updates do not emit automatic “I'll take a look” messages.
Ordinary and proactive replies share expression guidance: individual judgment,
contextual reactions, room for silence, and no guilt or repeated nudges when the
owner is away. Existing custom Soul/Memory text is preserved; only exact shipped
Soul defaults migrate. Design reference:
[DeepSeek/QQ companionship research](research/deepseek-harness-qq-companionship-2026-10-27.md).

Only newly created phone, email and Google accounts carry the registration-trial
marker. Existing accounts are not retroactively enrolled. An eligible account has
Pro rights from its original registration time until exactly seven days later.
The credit grant is 7/30 of the configured Pro monthly allowance, rounded to two
decimal places (2,333.33 credits with the default 10,000-credit plan). The catalog
snapshot and original expiry are retained. A stable period ID and owner lock
make grant creation idempotent across login, restart and concurrent requests.
Purchased periods and active administrator grants take precedence. There is no
subscription, payment order or automatic charge; the account falls back to its
otherwise applicable tier when the trial ends. Both commerce and metering mode
resolve the same trial entitlement.

Admin account lists, plan filters, details and analytics include the same active
registration trial, including eligible accounts that have not used credits yet.
These views do not create grants. The admin UI labels the entitlement as a
seven-day Pro trial with its original expiry; Plus/Pro totals include purchased,
manually granted and trial rights rather than describing them all as paid users.

Validation uses isolated PostgreSQL schemas and fake model/Google transports.
Tests cover concurrent registration grants, exact expiry, paid/manual precedence,
private memory isolation, stale updates, forgetting and silent scheduler runs.
