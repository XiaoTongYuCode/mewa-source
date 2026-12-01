# Next storage increment: changed-row projection and committed refresh

This design began as a read-only review of the runtime under the October 28 long tests. Implementation subsequently started in source; the already-running processes and fixed container image retain their separate version boundaries. The global revision/CAS and short mutation lease remain until independent aggregate concurrency control is implemented and tested.

## First implementation evidence

The executor now supplies trusted Immer patches to selected-row projection. Core array changes select affected indices, account/workspace changes select keys, and friendship changes select actors. Operational arrays and entry maps reconcile the affected collection to preserve positional fallback and ordinal map semantics. Unknown/root-replacement patches retain full capture. The normal selected path validates affected core rows plus root/container shapes and checks collisions against the accepted revision index; it does not run the old full-core-array validation pass.

The bridge advances its private index only after ACK, or from a committed read with a matching base. A reader that publishes a newer revision before the writer ACK cannot have its index regressed. A normalized full-read envelope carries durable format proof, allowing one full capture to restore incremental writes without full-save ping-pong. A legacy read without proof still requires explicit write normalization.

Projection tests include 100 deterministic mixed mutations compared with the full-capture oracle, array edits/reorders/deletions/ID changes, optional-section removal, positional-to-stable key transitions, opaque map keys, and invalid/duplicate IDs. A guarded array test throws if selected projection visits an unaffected message. Real PostgreSQL bridge regressions cover failed-plan retry, delayed ACK after a newer committed read, and two instances alternating after a full fallback. Publication regressions reset history after intervening unknown/full refreshes and reject applying a delta to a mismatched published base.

The [1k/10k CPU sample](results/projection-patches-1k-10k.json), Node 24.22.1 with ten alternating edits/appends, measured selected projection P50 0.020/0.048 ms versus full capture+diff 0.610/6.677 ms. Maximum wire size was 819 bytes. Immer produce+patches+freeze remained 0.137/0.774 ms P50. A [subsequent 1k/10k/100k sample](results/projection-patches-1k-10k-100k.json), run only after the older two-hour load ended, measured 100k selected projection P50/P95 0.041/0.045 ms versus full capture+diff 62.62/65.15 ms. Immer produce+patches+freeze still cost 7.66/7.93 ms at 100k. These are CPU samples, not HTTP or resource acceptance; the next constrained-runtime test remains separate verification work.

A separate [twenty-iteration freezing comparison](results/immer-freeze-comparison.json) retained the same explicit synchronous deep freeze in both modes. At 100k messages, disabling only the executor instance's Immer automatic freeze reduced produce+patches+freeze P50/P95 from 7.54/7.86 ms to 5.07/5.33 ms. That precise change is now applied: initial and refreshed state are still frozen, and drafts are explicitly deep-frozen before any awaited persistence or publication. The full commands/projection/bridge PostgreSQL run passed 39/39, including newly inserted plain-object references, asynchronous escape attempts, readonly snapshots, failures, stale readers, delayed ACK and independent result DTOs. Other Immer instances and global settings remain unchanged.

The actual message route also changes the `requests` idempotency map; the message-only microbenchmark above does not measure that aggregate. A subsequent limited fast path compares old/new object-key sequences and, only for a stable prefix plus nonnumeric tail additions, projects changed request keys at their unchanged dense ordinals. Whole-map replacements, deletes, numeric additions and reorder use the existing collection reconciliation. This still enumerates keys and retains Immer object-copy cost; it avoids fetching/encoding/diffing all unchanged request payloads. A fixed-root collection reference check also catches delete/reinsert of the identical value, which can change insertion order without any Immer patch. Authentication and operational entry maps receive that safety check too.

The message route now skips scanning historical sender IDs when `allPendingJobs + plannedReplies <= 10`, because the owner's pending jobs cannot exceed all jobs. Global and per-owner admission thresholds remain unchanged. Three new projection differential tests cover guarded unchanged payload access, numeric/deletion/replacement/order fallbacks and genuine no-patch reorder; the delayed-ACK PostgreSQL test now includes request-map appends across local and external revisions. Commands/projection/bridge pass 42/42, and a real authenticated HTTP regression covers eight owner/global/human/agent queue boundary cases. These source changes postdate the running `88d38ad5…` container image; its result cannot validate their HTTP performance.

## Current cost and intended order

`state-commands.ts` already uses immutable Immer drafts, and PostgreSQL already writes changed rows. However, `postgres-state-bridge.ts:prepareSave` captures every row; `database-projection.ts` validates, projects, constructs all maps and compares all keys. `database-store.ts:loadIfChanged` reloads all metadata after a different revision. `MessageHistoryPublisher.record` then compares every message, including JSON encoding after a fresh reload destroys structural sharing.

The bounded next sequence is:

1. Carry trusted command patches into changed-row projection; retain a full-projection oracle and compatibility fallback.
2. Write a durable changed-key manifest in the same PostgreSQL transaction, and read changes from one MVCC snapshot.
3. Preserve unchanged objects during refresh and pass confirmed message changes to history publication.
4. Move aggregate queries/writes behind repositories and bound historical state retained by the process. This is necessary to remove the remaining whole-array/container work and eventually replace global revision serialization.

The first increment does **not** make message append O(1). In installed Immer 11.2.9, `src/plugins/patches.ts:generateArrayPatches` visits the base array, and copy-on-write still copies modified array containers. Domain `find`/`some` scans also remain. It eliminates repeated projection, encoding and diff work across unrelated collections; measure the remaining slope before claiming a complexity improvement.

## Command-to-projection contract

Add a trusted internal commit description, produced only by the synchronous executor:

```ts
type StateCommit = {
  baseRevision: number | null;
  nextRevision: number;
  base: Readonly<Database>;
  next: Readonly<Database>;
  patches: readonly Patch[];
};
```

`StateCommandAdapter.persist` accepts this description and body writes. Enable Immer patches once, collect them while the draft is alive, materialize the result DTO before revocation as today, and construct storage rows from finalized `next`. Never send draft proxies or trust client-supplied patches. Marking dirty without a data change may still advance revision; it must generate a manifest receipt even when no durable row changes.

`database-projection.ts` should expose a change planner and reusable row encoders. The planner resolves patch paths against both `base` and `next`; it does not replay raw index paths onto a concurrently newer snapshot. A revision-scoped storage index validates changed identifiers and collisions. Updating that index is staged and becomes authoritative only after a successful PostgreSQL acknowledgement. Failure discards it; ambiguous worker failure still invalidates the coordinator.

| Patch scope | Required affected storage rows |
| --- | --- |
| Principal or message child edit | The old/new stable IDs; one row if ID unchanged |
| Conversation child edit | Conversation row; member rows only when membership/order changes |
| Account key/value | Old/new login key and unique account ID constraint |
| Workspace agent entry | That agent's workspace row |
| Auth/session/limit/map entry | Exact collection/key; opaque keys remain data, including `__proto__` |
| Operational stable-ID array | Old/new IDs and positions for affected indices |
| Friend list | That actor's old/new edges and positions |
| Root attribute | Recompute attributes from the final root, without walking unrelated row collections |

Appending a stable array element only creates its new row. Removing, splicing, reordering or replacing an array can change positions for a suffix or the whole collection; those rows must be updated. Map removal changes current ordinal positions of later entries; until the storage format explicitly removes that ordering requirement, reconcile the affected map collection. Whole-root replacement, unknown patch path, incompatible key format, or an untrusted/mutable caller uses the existing full projection. Optional-section add/remove must update attributes as well as remove or create its rows.

Operational arrays currently fall back to `position:<n>` when not every item has a unique nonempty ID. A transition between positional and stable keys requires collection reconciliation; incremental code cannot assume every operational array is normalized. Add an explicit durable storage-format marker during the existing startup full save. A read must not silently normalize legacy keys.

Do not clone all projection maps for each commit: that would retain the main linear cost. A bridge-private revision index can stage only changed keys, updating in place after ACK because commands serialize and the index never escapes. Read refresh must either advance it from a validated manifest or invalidate it. This sidecar is an optimization, never the source of truth.

## Atomic revision manifest

Use a dedicated journal, not Redis Pub/Sub and not outbox delivery state:

```ts
type CommittedRowChanges = {
  fromRevision: number;
  toRevision: number;
  formatVersion: number;
  attributes: JsonRecord;
  tables: { [K in DatabaseTable]: {
    upserts: DatabaseRows[K][];
    deletes: Readonly<Record<string, string>>[];
  }};
};
```

Persist a receipt for every revision plus deduplicated touched table/keys in the same transaction as business rows, result bodies, file references and the outbox event. A full import, unknown-format legacy write or body migration may emit a reset marker rather than an enormous key list. Keep retention bounded by age/count/bytes independently of Redis delivery. Readers behind the retained floor use a full snapshot. A writer that bypasses this journal is detected as a missing receipt and forces a full snapshot; it must never be treated as an empty delta.

`readCommittedChanges(fromRevision)` uses one read-only REPEATABLE READ transaction (or one SQL statement). Read target revision R, all receipts in `(fromRevision, R]`, changed keys, current rows and attributes under that same snapshot. Coalesce repeated keys: the row's existence in that snapshot decides upsert versus deletion, so delete/recreate and repeated edits converge correctly. Do not fetch R first and rows later using unrelated READ COMMITTED statements; those rows could belong to R+1. Verify receipt continuity and compatible format; otherwise return a full snapshot from the same transaction. Empty database and revision zero retain their existing distinct meanings.

Keep the response bounded. A large change set, reset marker or retention gap falls back to one full snapshot. Cursor-pagination across unrelated transactions is unsafe unless an exported snapshot remains valid; avoid that complexity for this increment. Tool-result bodies remain outside this response. Source metadata, authorization state and body references remain atomic with their changes.

## Applying committed changes safely

`state-commands.ts` captures the published base revision when starting its independent reader. Apply a response only when its `fromRevision` equals the current published revision. If a writer or faster refresh advanced publication during I/O, discard/re-read; never apply an index-based delta over a different base or regress revision. Keep the existing second refresh generation for requests arriving after a revocation commit.

Apply changes to immutable state while retaining unchanged row objects. Maintain table-key-to-domain-index sidecars per published revision. Deletion/order changes rebuild only affected containers; additions sort by durable position/tie-break rules. Membership and conversation rows are published together. Full snapshots remain a valid fallback and reset the sidecars.

On successful publication, pass the confirmed message upserts/removals and revision to a new `MessageHistoryPublisher.recordChanges` API. Preserve its bounded history/reset semantics and payer-only billing notice projection. Full resets should invalidate old cursors rather than manufacture incomplete changes. Broadcasts and HTTP results still follow durable ACK, and external effects still execute after lease release.

## Files and verification

Core changes: `state-commands.ts`, `database-projection.ts`, a new `database-change-journal.ts`, `database-store.ts`, `postgres-state-bridge.ts`, `postgres-state-worker.ts`, `async-postgres-app.ts`, `message-history-publisher.ts`, and the small `app.ts` publication hook. Keep the synchronous legacy bridge path unchanged until separately retired.

Required correctness tests before enabling:

- Differential oracle: randomized nested edits/add/delete/splice/reorder/map key changes; apply planned delta and compare all tables and reconstructed database with the existing full projection.
- Unique-ID conflicts, opaque keys, missing optional sections, attributes-only changes, positional/stable transition and full root replacement.
- First full save, failed full save, CAS conflict, failed delta/body/reference transaction and ACK/release failure; no baseline advances on rejected work.
- Real PostgreSQL two-writer/read races: row commit after target revision read, duplicate refresh, delayed old refresh, deletion/recreation, body migration and journal GC gap.
- Cross-instance session revocation during file I/O, group membership revocation, tool body source authorization, billing notice privacy, and history cursor reset after a gap.
- Read-only idle path still acquires zero mutation leases; manifest/row/attribute/body/reference/outbox changes all roll back together.

Required performance evidence after correctness: 1k/10k/100k metadata rows with a fixed single-row edit and append, record projection visits/encoded bytes/wire bytes, complete command CPU/loop time and allocation/GC; worker refresh rows/bytes per accepted message; then the same isolated 512 MiB/one-CPU 16-user load. Report Immer/container and domain scan costs separately. Existing 1400 MiB body tests remain mandatory; a metadata improvement must not reintroduce body hydration.
