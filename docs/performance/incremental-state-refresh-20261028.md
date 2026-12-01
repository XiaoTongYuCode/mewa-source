# Incremental committed-state refresh — 2026-10-28

The resident API/worker now refresh committed state through a PostgreSQL
changed-row manifest. A changed revision no longer automatically reloads every
message, account, membership, workspace and operational entry. PostgreSQL still
owns the complete committed state and authorization; this optimization does not
depend on Redis availability.

## Transaction and fallback rules

`database-store.ts` writes `mewa_state_manifests` in the same transaction as the
business rows, revision and outbox. A manifest carries primary keys only, with a
format version and a physical-key normalization proof. It contains neither
message bodies nor copied evidence. Failure to write it rolls back the entire
business transaction.

`readChanges(revision)` first checks the revision with one fresh statement; an
unchanged head needs no transaction round trips. A changed head is reread in
one read-only repeatable-read transaction. It
reads the target revision/attributes, verifies every intervening manifest, then
joins the affected primary keys to their tables. Upserts contain the values at
that same target snapshot; absent keys become deletions. It sends only these
rows through the worker IPC. It never combines a target revision from one
snapshot with membership or message rows from a later snapshot.

Missing history, an unknown format, malformed keys, an explicit full save,
legacy writes without a manifest, or an oversized change set fall back to the
complete loader **inside the same transaction**. The receiving command executor
applies a delta only to its exact base revision. If another refresh or commit
has advanced the base while a read was pending, it reads again; after bounded
delta retries it asks for a full snapshot. Older results cannot regress the
published revision. Requests arriving after a revocation commit cannot reuse a
read that began before that commit.

A normalized full snapshot has an explicit envelope. It lets the bridge rebuild
its physical-row index once, then return to incremental writes. Without that
proof, a legacy snapshot still requires a full normalization save. This prevents
two instances from repeatedly forcing each other into full-read/full-write
fallbacks after a restart or a manifest gap.

## Bounded metadata and reconstruction

The journal retains the latest 256 revisions. Each key set is capped at 4,096
keys and 128 KiB of encoded JSON; larger changes store a small full-reload marker.
Combining revisions obeys the same limits. The application-level encoded-key
budget is therefore at most 32 MiB across the retained window, before PostgreSQL
JSONB, row and index overhead. Pruning the journal never removes business rows;
a slow reader uses the full fallback. The table is derived migration metadata
and is excluded from the business-state migration receipt. These are key-journal
limits, not a 128 KiB cap on row payloads: changed workspace metadata or legacy
inline evidence may be larger. Existing domain limits still apply, and full
fallbacks retain their complete-snapshot memory cost.

Reconstruction copies touched containers and preserves unchanged frozen payload
references. An ordinary message edit or consecutive tail append performs one
array copy and selected replacements, without building or sorting a history
index. A tail append checks new IDs against existing IDs. Reorders, deletions or
non-contiguous positions use the general merge. Entry maps retain their stored
positions, including delete/reinsert ordering; account and workspace maps have
no position column. Full fallback and large reorder costs still exist, so this
change does not claim constant work for every operation.

## Local evidence

The UTF-8 isolated PostgreSQL fixture at port 55488 passed:

- Twelve dedicated reconstruction/manifest tests, including a 10,000-message
  edit/append oracle, reference sharing, map key order, special opaque keys,
  malformed-manifest fallback, retention limits, monotonic revisions, concurrent
  MVCC reads and atomic failure rollback.
- Seventeen existing PostgreSQL store and migration tests. The business and
  evidence migration receipts still pass with the new derived table excluded.
- The bridge/command integration suite, including two bridges alternating full
  and incremental commits without a full-fallback loop, and delayed commit ACKs.
- Twenty-nine async HTTP, private billing/commerce read and query-cache
  integration tests, including cross-instance session revocation and renewed
  authorization after a blocked private read.

For a fixture with 1,000 messages, a one-message edit plus session/member
revocation returned **1,038 bytes of SQL row results**, versus **441,844 bytes**
for the complete logical snapshot. The changed-row query returned one message
row and issued no full-table JSON aggregate. This measures SQL response payloads
for that fixture, not network protocol overhead, production traffic or a final
capacity/latency acceptance result. Earlier container benchmarks used the older
full-refresh implementation and must not be presented as measurements of this
change.

```sh
MEWA_TEST_DATABASE_URL=postgresql://mewa_test@127.0.0.1:55488/mewa_utf8_test \
node --import tsx --test --test-concurrency=1 \
  server/committed-state.test.ts server/state-manifest.test.ts \
  server/database-store.test.ts server/performance-migration.test.ts
```
