# Storage and command verification — 2026-10-28

This records local implementation evidence from the performance branch. No production database or deployment was changed by these checks. The separately documented production-copy rehearsal uses a read-only export. These samples do not establish ECS capacity, the 30-minute constrained steady-state gate, or the two-hour soak gate.

## Completed behavior

- State writes use revision CAS and one PostgreSQL transaction for changed rows, immutable tool bodies, file references, and the state outbox. Failed commits leave the published state and projection baseline unchanged.
- The async coordinator uses short synchronous commands followed by asynchronous persistence. HTTP success and durable notifications follow the PostgreSQL acknowledgement. Provider/network work does not retain the application-state lease.
- Published state is immutable. Immer **11.2.9**, pinned exactly, copies changed branches; unchanged rows retain identity. Draft-bearing DTOs are materialized and checked for cloneability before persistence. Drafts are revoked before database I/O. See Immer's [current contract](https://immerjs.github.io/immer/current/) and [API](https://immerjs.github.io/immer/api/).
- An independent reader pool serves committed metadata and scoped tool-body pages. Read publication is monotonic. A freshness request never reuses an MVCC read that began before that request; arrivals during a read coalesce into the following read, preserving cross-instance revocation semantics.
- Tool migration is an explicit startup operation, not a side effect of `load`. It processes 16 rows per batch inside one transaction, reads every copied body back, and checks SHA-256 and lengths before removing the old inline text. Runtime snapshots contain metadata only. Unicode pagination retains code-point offsets; scope, source withdrawal, version, and retention are rechecked after I/O.
- PostgreSQL uploads have durable reservations. Business commits validate references under row locks and record foreign keys for live message attachments, avatars, workspace files, and artifacts. A missing/expired upload cannot become an acknowledged broken link. Bounded garbage collection uses durable references and reservation/claim state, with retries after process or delete failures.
- Background recovery requires a separate PostgreSQL leadership lock. Losing that connection stops old-owner admission and effects; a follower can still serve independent HTTP commands.

## Short HTTP samples

The generator runs in a separate worker thread at 20 fixed arrivals/second, concurrency capped at 16, with four synthetic users. The mix is equally split between ideas, work overview, status, health, and human-only messages. Redis was disabled and model calls remained zero. Each acknowledged message was read back from PostgreSQL. All 762 tool bodies were verified by count, byte sum, and aggregate body hash after each run.

| Fixture / phase | Ideas P95 | Work P95 | Status P95 | Message P95 | Event-loop P99 | Failures / drops |
|---|---:|---:|---:|---:|---:|---:|
| 14 MiB, normal | 3.92 ms | 3.66 ms | 3.33 ms | 15.91 ms | 11.62 ms | 0 / 0 |
| 14 MiB, PG message write +100 ms | 3.84 ms | 3.40 ms | 3.52 ms | 116.86 ms | 11.63 ms | 0 / 0 |
| 140 MiB, normal | 3.95 ms | 3.47 ms | 3.53 ms | 19.33 ms | 11.49 ms | 0 / 0 |
| 140 MiB, PG message write +100 ms | 3.26 ms | 2.23 ms | 5.67 ms | 119.65 ms | 13.16 ms | 0 / 0 |

The 14 MiB sample ran 15 seconds per phase after copy-on-write and file-reference integration. The 140 MiB sample ran five seconds per phase after body separation and independent MVCC reads, before copy-on-write. Neither loaded the later read-batching revocation correction; that correction has deterministic regression coverage. Full P50/P95/P99, throughput, failure, and operation metrics are in [14 MiB JSON](results/http-14m-cow.json) and [140 MiB JSON](results/http-140m-async-body-mvcc.json). RSS includes the same-process synthetic fixture/import/migration high-water mark and is not a production steady-state memory measurement.

```sh
MEWA_TEST_DATABASE_URL=postgresql://... \
MEWA_PERF_COORDINATOR=async MEWA_PERF_EVIDENCE_MIB=14 \
MEWA_PERF_DURATION_SECONDS=15 \
npx tsx scripts/benchmark-ecs-requests.ts
```

The script requires an explicit test database, creates a disposable schema and loopback server, and never accepts a production target URL. A longer duration alone does not certify all deployment/fault/role-isolation acceptance gates.

The initial long-run attempt with four users was invalid for a four-message-write/second target: it exceeded the existing 30-message/minute/actor limit and received HTTP 429 after each actor's allowance was consumed. No lost database write was demonstrated. The generator now defaults to **16 users**, emits status/error-code progress every 30 seconds, and omits the duplicate phase when the artificial delay is zero. Runtime metrics also distinguish client errors and rate limits from server errors. A 35-second smoke test of the corrected generator completed 700 requests and 140 acknowledged, individually verified message writes with zero failures, rate limits, or admission drops. This validates the generator correction, not a long-duration acceptance gate.

The corrected long-run workload then exposed a second issue: maintenance acquired a command lease for each unchanged paused goal. With 320 goals this produced about 322 leases/second despite only four message writes/second. Maintenance now reads committed state once, skips unchanged sources, not-yet-due schedules, idle wake queues, and result retries still in backoff, then revalidates selected mutations inside their command. Active draining also refreshes committed state, so independent-instance revocations remain visible. In a subsequent **140 MiB + Redis, 16-user, 35-second** sample, 700 requests and 140 durable messages succeeded; the lease count was **142** (initialization/leadership plus actual messages), state saves **141**, event-loop P99 **12.66 ms**, and message P95 **22.05 ms**. This short local sample is not a replacement for the pending long-duration gate.

## Ten-thousand-message CPU sample

The CPU-only fixture has 10,000 messages and a 9,068,081-byte snapshot. Twenty commands each change one message. The baseline uses native `structuredClone` plus full projection encoding, matching the pre-COW algorithm; it does not include the new draft-normalization helper's overhead.

| Path | Total P50 | Total P95 | Capture/diff P50 |
|---|---:|---:|---:|
| Full mutable clone + encode | 19.86 ms | 31.48 ms | 12.94 ms |
| Copy-on-write + immutable row reuse | 5.36 ms | 8.07 ms | 4.27 ms |

Each command reused 9,999 encoded message rows; the delta was 800 bytes. [Raw JSON](results/state-commands-10k.json). Reproduce with `npx tsx scripts/benchmark-state-commands.ts`.

## Separate API and worker process sample (core only)

The first `scripts/benchmark-ecs-processes.ts` sample used two actual OS processes running **Node 24.22.1**, a freshly compiled state worker, **PostgreSQL 17.11** in the local 768 MiB test container, and the isolated Redis namespace. It instantiated the core coordinator **without `createAgentPlatform` and `createManagedRunner`**, so its memory/connection counts are not acceptance evidence for the complete resident process assembly. A subsequent harness revision includes both components and uses an explicit child-environment whitelist.

The parent generates and inserts evidence one **2 MiB** row at a time; neither measured server process constructs the body fixture. After the load, every body is read back in full, one row at a time, and checked against its original SHA-256. Each acknowledged message is also checked by its exact durable ID. The script requires a loopback test database and collects independent process RSS, event-loop windows, and established TCP connections to the test PostgreSQL listener.

The **1,400 MiB** (1,468,006,400-byte), 700-body fixture completed a 35-second, 16-user, 20-request/second run with **700 successful requests, 140 durable message acknowledgements, zero failed requests, zero admission drops, and zero model requests**. All 700 body hashes matched. Both child processes exited with code 0 and the disposable schema was removed.

| Process | Peak RSS | End RSS | Maximum PG connections | Additional command leases during load |
|---|---:|---:|---:|---:|
| API | 314.44 MiB | 229.30 MiB | 5 | 140 |
| Worker | 283.69 MiB | 192.41 MiB | 7 | 0 |

HTTP P95 was 10.99 ms for ideas, 4.41 ms for work, 2.55 ms for status, and 93.77 ms for messages. The **maximum of the one-second event-loop P99 windows** was 48.63 ms for API and 49.64 ms for worker; those numbers are not a whole-run P99. The connection counts are process-owned established sockets. Docker NAT rewrites backend source ports, so the report does not claim per-process PostgreSQL backend-state attribution where it could not be matched.

This is a short local core-only resource and body-growth check, with different runtime/database conditions from the earlier same-process samples; it is not a controlled latency comparison or an ECS capacity result. Full evidence, compiled-worker SHA-256, samples, and cleanup results are in [core-only process JSON](results/process-100x-core-only.json). Startup-failure cleanup was separately exercised with invalid reader-pool configuration and left no child process behind. The full-platform 30-minute steady-state and two-hour acceptance gates remain pending.

```sh
MEWA_TEST_DATABASE_URL=postgresql://... \
MEWA_TEST_REDIS_URL=redis://127.0.0.1:56379 \
MEWA_PERF_EVIDENCE_MIB=1400 MEWA_PERF_DURATION_SECONDS=35 \
/path/to/node24 --import tsx scripts/benchmark-ecs-processes.ts
```

## Full platform process sample

The corrected harness assembles `createAgentPlatform`, the async coordinator, and the worker's `createManagedRunner`, matching the resident entrypoint. It supplies a generated credential key and a dedicated pg-boss schema. Child processes receive only a PATH/temp/locale/timezone/pool-size whitelist and generated test configuration; inherited provider and production application settings are excluded. Browser, code, web, payments, and actual model I/O are disabled, while the platform, billing, document, browser-operation, and task-queue repositories initialize normally.

The corrected **1,400 MiB / 35-second** run on Node 24.22.1 and PostgreSQL 17.11 again completed **700 requests, 140 individually verified durable message acknowledgements, zero failures/drops/model requests, and full SHA-256 readback of all 700 bodies**. This supersedes the core-only resource numbers above for the tested assembly.

| Process | Peak RSS | End RSS | Maximum PG connections | Additional command leases during load |
|---|---:|---:|---:|---:|
| API with platform | 376.06 MiB | 283.09 MiB | 11 | 140 |
| Worker with platform and managed runner | 407.45 MiB | 259.00 MiB | 10 | 0 |

HTTP P95 was **3.83 ms ideas, 3.16 ms work, 4.89 ms status, and 52.68 ms messages**. Maximum one-second event-loop P99 windows were **19.81 ms API and 24.82 ms worker**. Both children exited with code 0; both application and job schemas were dropped and their absence was verified through PostgreSQL's catalog. The initialization-failure experiment also closes an already-created platform before removing its schemas. The repository keeps an [aggregate JSON summary](results/process-100x.json); raw one-second samples remain at the local report path recorded there. The compiled-worker SHA-256 was `4da05e95de638a4ec31a37b5f92dd0d329ae5d761398bdfcfd7835bb2717dd2a`.

For longer runs, each 30-second progress event includes cumulative HTTP and scheduled-arrival latency P50/P95/P99, status/error counts, and the latest per-role RSS, PostgreSQL socket count, event-loop window, and command counters. Those intermediate acknowledgements are counters only. Every acknowledged ID and the complete tool evidence are verified after the full load, so an interrupted or intermediate snapshot is not equivalent to final durability acceptance. SIGINT/SIGTERM request cleanup of both processes and schemas.

These are local, synthetic, short-duration measurements with no provider/browser execution. They establish the tested data-growth and idle-maintenance behavior, not production capacity or the pending longer acceptance gates.

## Correctness coverage and remaining limits

The combined storage/command/projection/bridge/compiled-worker/body/file/clone regression run passed **60/60** tests against the disposable PostgreSQL instance, including lost acknowledgements, failed CAS, rollback, late effects, concurrent readers, source withdrawal during reads, migration rollback, retention rollback, upload expiry, and FK deletion races. A separate cross-domain COW run passed **57/57**, covering authentication, connector/webhook transactions, wake claims, scheduled work, and generated-file I/O.

The async coordinator regression passed **8/8**, including a shutdown fault injected into a pool's `end()`: HTTP, the other pools, and the state worker still close, and the reported aggregate contains only fixed component labels. Initialization failure cleanup also attempts every allocated resource. Performance metric tests passed **2/2**, including separate 400/429/503 accounting. Type checking passed after these changes.

After maintenance filtering, the source/cancellation/restart/workspace/wake/async-coordinator regression passed **76/76**; the final wake selection refactor passed **38/38**. A real-PG counter test performs ten maintenance rounds over 320 unchanged goals with **zero command leases and ten committed reads**, then withdraws a source through another store instance and observes exactly one lease for the correct pause. Daily-memory review also gained an async completion command with fresh scope, source-text, cursor, and identity-version validation; concurrent duplicate completions coalesce. Its legacy and command regressions passed **11/11**.

The application still has a global **write** command queue and short cross-instance CAS lease. Removing it safely requires per-aggregate transaction repositories; owner-only locks are insufficient for group chats and cross-owner invitations. Array shallow copies, validation, and projection key enumeration remain linear. Independent-instance state adoption still loads committed metadata, although tool bodies are excluded. Normal reads and external I/O no longer occupy the write queue.

These samples cover four message writes/second. An artificial 100 ms delay per serialized write necessarily limits that path to roughly ten writes/second before other costs; no larger user-capacity claim follows. Suggested investigation thresholds are sustained command-queue P95 above 20 ms, state-save P95 above 50 ms, event-loop P99 above 50 ms, or significant CPU spent adopting other instances' revisions. These are prompts for a new capacity experiment, not measured production limits.

Older deployed binaries cannot read metadata-only evidence. Rollback must stop new-version writers, restore inline bodies under the application lease, verify complete evidence/provenance, then start the older build. The same verified rollback transaction clears derived file-reference rows (not files or business rows), because an old binary does not update them and their FK would otherwise block later blob deletion. The new-version compatibility loader can reconstruct inline bodies, but that does not make an arbitrary old binary safe to roll back directly.

## Full business-state migration receipts

`scripts/migrate-performance-storage.ts` captures both the complete tool-evidence
audit and `auditBusinessState()` inside the **same repeatable-read transaction**
as the migration and its before/after comparisons. The business audit discovers every ordinary
`mewa_*` table in the connection's current schema. It includes all columns and
rows, including IDs, ownership/membership links, message payloads, goals/tasks,
accounts, reservations, usage receipts and credit ledger entries. It does not
include other schemas or queue tables with different names.

Only these storage changes are normalized:

- Omit the derived tables `mewa_state_outbox`, `mewa_tool_result_bodies`,
  `mewa_file_references`, `mewa_schema_migrations`, and `mewa_state_manifests`.
- Omit `mewa_state_revision.revision` and `updated_at`; retain `attributes` and
  all other columns.
- Omit `mewa_messages.created_at` and `search_text` only when PostgreSQL marks
  them as generated columns. The original message payload and text remain.
- In `mewa_state_entries` rows for `agentResultArtifacts`, remove only the
  payload's `text`, `body`, `length`, `legacySourceIds`, and
  `legacySourceInvalid`. The separate evidence audit verifies complete body
  bytes, SHA-256, Unicode lengths, and retained provenance.

Each normalized row is encoded as PostgreSQL JSONB text and hashed with the
built-in [PostgreSQL SHA-256 function](https://www.postgresql.org/docs/17/functions-binarystring.html).
This preserves bigint and numeric precision without parsing money or IDs as
JavaScript numbers. Transaction-local UTC, ISO date/interval formatting, hex
bytea and float formatting make serialization consistent. PostgreSQL sorts the
row hashes; a `DECLARE` cursor returns **16 hashes per FETCH**. `work_mem` is
4 MiB, so a larger sort may spill to PostgreSQL temporary storage. Node retains
only the current hash batch and one summary per table; no whole-table JSON
aggregation or unbounded row/hash array is used.

The receipt contains `before` and `after`, each with `evidence` and `business`.
The business receipt records the versioned audit format, sorted table set,
per-table row count and SHA-256, total row count, and aggregate SHA-256. Any
table-set, count or logical-content difference fails the command and produces
only a fixed error summary. No row values, messages, credentials or driver
details are printed. Successful migration/rollback also requires the requested
external/inline storage layout to have been reached.

Use an existing protected environment for `MEWA_DATABASE_URL`; do not put its
credential-bearing value in shell history or the receipt:

```sh
node --import tsx scripts/migrate-performance-storage.ts audit
node --import tsx scripts/migrate-performance-storage.ts migrate
node --import tsx scripts/migrate-performance-storage.ts install-search-index
node --import tsx scripts/migrate-performance-storage.ts restore-inline
```

For mutation modes, take a verified backup, stop new writes and task claims,
drain any already executed external actions into durable results, and stop API,
worker, independent payment/maintenance jobs and administrator writes before the
before/after window. The application writer lease does **not** serialize all
billing or platform writers. A live `audit` is a consistent snapshot receipt;
separate receipts can legitimately differ if business traffic continues. The
exported function requires a caller-owned repeatable-read transaction, or a
writer transaction with the same all-writers-stopped precondition.

All mutating modes hold the application lease and lock the state revision row.
The before audits, body migration/search-index installation/inline restoration,
after audits and comparisons run in one repeatable-read transaction. A mismatch
rolls back the operation's business rows, body rows, metadata, revision/outbox
and transactional index changes together. Schema initialization and lease
acquisition happen before this transaction; the read-only `audit` mode performs
no schema initialization. A success receipt is printed only after PostgreSQL
acknowledges COMMIT and connection cleanup completes. A lost commit acknowledgement
requires a fresh audit to determine the outcome. Before starting an older binary,
`restore-inline` must pass both evidence and business-state comparisons.

`restore-inline` also clears `mewa_file_references` in that transaction, even
when no external body exists. It retains the table, constraint, blob rows and
business references. This is required for the previous file store's deletion
predicates, which check business rows but cannot maintain the new FK index.
Reference cleanup is not performed by `audit` or ordinary runtime reads.
Current-runtime startup holds the state lease and fully reconstructs references
before enabling file collection; it uses current business rows, including any
updates made while the older binary ran. The CLI's store initialization does
not enable reference reconciliation, so its cleanup does not repopulate them.

Three additional small PostgreSQL regressions passed: verified rollback permits
the old attachment/avatar DELETE predicates and legacy INSERT column list;
zero-evidence and repeated rollback remain valid; a reference-clear trigger that
mutates business data makes the actual CLI roll back both references and body
layout, revision and outbox. Actual API initialization after simulated old writes
rebuilds the correct reference and protects the blob from collection. These
tests do not relax the business-hash comparison or modify the running benchmark
image.

Local PostgreSQL verification passed **4/4 migration tests**, including body and
search migration plus inline rollback over 33 evidence/message rows and real
ledger records. The new checks detect message, membership, ledger, attributes,
table-set and exact large-number changes, and preserve one repeatable-read
snapshot across a concurrent writer. An injected migration trigger that changed
a message caused the actual CLI to exit 1 with empty stdout and a redacted error,
even though all evidence hashes still matched. Independent readback verified that
the message, inline evidence, body count, revision and outbox count remained
unchanged after rollback. All mutating CLI modes also produced successful receipts
matching committed readback, and a repeated no-op migration left the revision
unchanged. These are disposable local tests; no production migration was performed.
