# Long-run and constrained-resource verification — 2026-10-28

These are isolated synthetic local tests, not a claim about ECS capacity or real-model throughput. All workloads use 16 synthetic users and fixed arrivals at 20 requests/second: 20% ideas, 20% work, 20% status, 20% health, and 20% human-only message writes. Automatic tasks are paused. Active WebSocket clients, model calls, browser tasks, payments and uploads are outside this load profile.

## Evidence and version boundaries

| Run | Runtime boundary | Meaning |
| --- | --- | --- |
| Historical core-only two-hour run, 140 MiB | Loaded before idle-command prefilters and stable scoped caches; exact source manifest was not captured | Historical comparison only. The fixture and core server share a process; its RSS is not isolated application memory. |
| Full-platform API/worker process run, 1400 MiB | Source manifest `14527a7acf93a9e158187e69d29a2f704184f67af7feed2025dc939b89a1fcd8`; identical immediately before/after startup | Complete: 43 admission drops; zero admitted HTTP failures; all 28,795 ACKs and 700 bodies verified. Uncapped Node 24.22.1/macOS; not a performance-gate pass. |
| Constrained 30-second smoke, 1400 MiB | Image `sha256:b1dbbba1a3ff5aa36ab19f234efd1b3f1e956df838a344d26cc59904df620202` | Actual `api.ts` and `background-worker.ts` entry points, each with 512 MiB and one CPU. All bodies and acknowledged messages verified; all temporary resources removed. |
| Constrained 30-minute run, 1400 MiB | Same immutable image ID as smoke; server-source SHA-256 `eb2f9f4fbcd0666305a1261655a5f4dbc5615c1df6d4a4ea9b0d16283b7db677` | Complete: HTTP, ACK/body integrity and cleanup passed. Some event-loop windows exceed 20 ms; whole-run P99 is unavailable. Swap was not measured. |
| Incremental-runtime strict smoke, 1400 MiB | Image `sha256:88d38ad5b2936f4f0759365cbd9db155348c8caddd2eb95a68e5d4e1bc44bafe`, label commit `d98e88a03f30e7c68eede9e12ba0815000d6ef2f` | Complete: 600 requests, 120 durable ACKs, 700 body hashes, zero swap/OOM, complete cleanup. |
| Incremental-runtime strict two-hour baseline, 1400 MiB | Same fixed `88d38ad5…` image | Complete: 810 admission drops, zero admitted HTTP failures; all 28,624 ACKs and 700 bodies verified; complete cleanup. Message latency goals failed. This predates the subsequent request-map/queue fast paths and cumulative-loop metric. |

The uncapped process snapshot does not include later fixes for schedule-result persistence retry, member-removal cancellation after commit, or fresh cross-instance authorization after file I/O. Those have independent fault/revocation regressions and are included in the constrained image. Do not attribute the older snapshot's results to those later changes.

## Historical core-only result

The complete [historical report](results/core-only-2h-baseline.json) records 144,000 offered requests, 143,395 admitted, **605 admission drops**, and no non-2xx responses among admitted requests. All 28,682 acknowledged messages were found durably and the 140 MiB evidence check passed.

Message P95/P99 was 120.80/570.44 ms; P99 exceeds the proposed 500 ms target. Whole-run event-loop P99 was 78.32 ms, above 20 ms. The process acquired 2,294,972 command leases for 28,682 messages, preserving the earlier no-op amplification. This is not a successful performance gate.

## Uncapped run: 30-minute intermediate result and later failure

At 1,800 seconds, the progress record contains 36,001 offered/admitted requests, 36,000 completed responses and 7,200 acknowledged messages, with no drops or HTTP failures at that instant. Cumulative client-measured P95/P99:

| Operation | P95 (ms) | P99 (ms) |
| --- | ---: | ---: |
| Ideas | 3.770 | 5.657 |
| Work | 2.425 | 4.289 |
| Status | 6.248 | 8.127 |
| Message acknowledgement | 36.775 | 48.211 |

The first drops occur at 2,010 seconds; by 2,040 seconds there are 41. [Adjacent original progress records](results/process-soak-first-admission-drops.json) preserve HTTP tails, RSS, event-loop windows and SQL/coordinator counters. The API's sampled one-second event-loop P99 reached 374 ms; the worker's reached 419 ms. Concurrent local work existed, but causality is not established and no failed arrival is excluded.

The uncapped harness stores exact cumulative HTTP quantiles, one-second loop snapshots and stage **counts**, not stage latency histograms. Window P99 values cannot be aggregated into a whole-run event-loop P99. Progress ACK counters also do not replace the final per-ID durability and full-body hash checks.

The [final two-hour report](results/process-soak-2h-1400m.json) covers 11:28:52–13:28:52 UTC: 144,000 offered requests, 143,957 admitted, **43 admission drops** (0.02986%), and zero non-2xx responses among admitted requests. The last two drops appear in the 6,900-second progress window at 13:23:52 UTC; [all adjacent drop windows](results/process-soak-admission-drop-windows.json) retain their original measurements. No arrivals are excluded.

All 28,795 acknowledged message IDs were present durably. All 700 complete bodies (1,468,006,400 bytes) passed SHA-256 readback; body-set hash `ecbfdee03e0a9cf6435fe137f4c28a47fc9f5dc6e67f523427d582d10bcbab9d`. Both children exited zero without signals; application and task-queue schemas were confirmed absent after cleanup.

| Final measurement | API | Worker |
| --- | ---: | ---: |
| One-second resource samples | 7,190 | 7,190 |
| RSS peak, MiB | 990.73 | 1,154.03 |
| RSS at end, MiB | 782.77 | 668.17 |
| Linear RSS trend after first 5 minutes, MiB/min | 4.96 | 1.37 |
| Windows with event-loop P99 ≥20 ms | 6,056 | 6,745 |
| Maximum window P99, ms | 454.03 | 898.63 |

Final message acknowledgement P95/P99 was 121.93/248.20 ms; ideas 47.11/132.15 ms, work 41.30/151.40 ms, and status 55.50/132.76 ms. Ordinary HTTP thresholds pass, while the warm-cache 30/100 ms goal and zero-drop gate do not. Event-loop windows show substantial delays, but the whole-run P99 goal cannot be assessed from the retained quantiles. The RSS trend describes this accumulating-history workload and does not alone establish a leak.

API mutation leases increased by 28,795 for 28,795 acknowledged messages. The worker remained at its two startup leases, confirming that idle background loops no longer multiply mutation leases. API/worker refresh counts ended at 143,461/34,117; those full-metadata refreshes and projection work remain part of this older snapshot. The completed run does not validate the later patch projection, revision manifests or shared-reference history improvements.

## Constrained-resource method and smoke

`scripts/benchmark-ecs-containers.ts` creates a dedicated internal Docker network and publishes no ports. Separate utility, PostgreSQL and Redis containers perform setup/load/verification; only API and worker measurements are application measurements. The utility streams evidence in 2 MiB rows and verifies every body after the workload. Generated credentials are private temporary test values; application environment is explicit and does not inherit production settings.

PostgreSQL 17.11 has 40 connections and a 768 MiB limit. Redis 8.10.3 has a 128 MiB cgroup limit and a 64 MiB cache budget with `volatile-lru`. Each application container has a 512 MiB limit and one CPU. Docker stats, PID1 RSS, cgroup memory/peak/OOM/throttling counters, connection states, and complete timestamped `mewa.performance` histograms are recorded.

The 30-second smoke completed all 600 requests and verified all 120 acknowledged messages and all 700 bodies (1,468,006,400 bytes). The body-set SHA-256 is `b4612c2b174274bb69031e4e557dad75ceafed08bcbfd1169edd3ee95cd20160`. There were no model usage events or OOM kills; both applications exited 0 and all five containers, the network and database volume were removed. Message P95/P99 was 22.31/25.61 ms. The first application metric window reported API event-loop P99 15.11 ms and state-save P95 within the ≤25 ms histogram bucket.

Smoke's `/proc` RSS parser omitted tabs and recorded zero in its per-sample RSS field; **those zero values are invalid**. Native runtime metric RSS remains valid (API 280.2 MiB, worker 284.6 MiB). The parser was corrected and now asserts positive readings before the 30-minute run. Smoke cgroup observations and OOM/exit evidence are unaffected. Short smoke collects the first 60-second histogram after the 30-second load, so that window includes startup and idle time.

The [heap-budget comparison](results/node-heap-budget-comparison.json) independently confirms Node 24.22.1 selects a 259 MiB V8 heap limit inside a 512 MiB Linux cgroup, versus 4,288 MiB in the uncapped macOS process. Uncapped RSS cannot establish the deployment budget.

## Constrained 30-minute result

The [complete aggregate report](results/container-steady-30min-1400m.json) records all 36,000 arrivals admitted and completed, zero HTTP failures, and all 7,200 acknowledged message IDs durably present. All 700 bodies (1,468,006,400 bytes) were read back and hashed; body-set SHA-256 `9536716796c69f7a063f589797b69a238d38145b42e421ac9fbb5d81876ed8cb`. There were zero model usage events, zero OOM kills, both applications exited zero, and every allocated container, the internal network and database volume were removed.

| Measurement | API | Worker |
| --- | ---: | ---: |
| PID1 RSS peak, MiB | 355.82 | 348.89 |
| cgroup `memory.peak`, MiB | 366.46 | 337.56 |
| 60-second event-loop windows | 30 | 30 |
| Windows with P99 ≥20 ms | 23 | 29 |
| Windows with P99 ≥100 ms | 0 | 9 |
| Maximum window P99, ms | 71.70 | 143.52 |

Message acknowledgement P95/P99 was 59.03/87.62 ms. Ideas, work and status P95 was 7.59/3.48/9.93 ms; P99 was 21.07/20.01/26.64 ms. These HTTP targets pass for this synthetic profile. The whole-run event-loop target cannot be assessed: window P99 values cannot be combined into a whole-run P99 without the underlying counts/distribution. The window breaches remain evidence of local delays.

API state-save P95 lies in `(25, 50]` ms and P99 in `(50, 100]` ms; worker refresh P95 and P99 both lie in `(50, 100]` ms. These are histogram bounds, not exact quantiles or pure SQL transaction durations. The final periodic API histogram covers 7,176 of 7,200 message requests, ending several seconds before workload completion. The exact client HTTP samples and per-ID durability verification cover all 7,200. The next harness revision waits for a post-workload histogram before shutdown.

Observed PostgreSQL connections peaked at 22 including the sampler. Worker refresh still moved substantial metadata (about 12.9 GB inbound by the last load sample), supporting the next incremental-refresh work. The uncapped long test ran on the same host; no claim of isolated ECS capacity or cause of tails is made.

Both completed container tests set `--memory 512m` without an explicit `--memory-swap`. Actual swap use was not sampled, and the containers had already been removed when retrospective collection was requested. Thus these runs establish resident/cgroup memory observations, **not a strict 512 MiB total memory-plus-swap budget**. The next harness revision explicitly sets `--memory-swap 512m` and records current/peak/max swap and swap events. Do not retroactively apply that stronger configuration to these reports.

The revised harness passed a separate [1 MiB/30-second preflight](results/container-noswap-harness-smoke.json) against the same older fixed image: 600/600 requests, 120/120 durable ACKs, complete body hash, zero current/peak/max swap for both roles, zero OOMs and complete cleanup. Its last runtime histogram covers all 120 messages. This validates harness operation; it is not a 1400 MiB steady-state or new-runtime acceptance result.

## Incremental runtime with strict memory and swap limits

The new fixed image `sha256:88d38ad5b2936f4f0759365cbd9db155348c8caddd2eb95a68e5d4e1bc44bafe` is labelled commit `d98e88a03f30e7c68eede9e12ba0815000d6ef2f`. Its server-source manifest SHA-256 is `a0c69614a047a1259ad0a2bb97fbd85eb7e8f35825df6612b9f4f7c53f565411`. The benchmark harness/fixture/driver/load-worker manifest is `3d976de472ed95362e808ae1df7cc831f0e75754bf8a1c9aec23b9594f12db24`. This image includes patch-selected writes, committed revision manifests, shared-reference history publication and the executor's single explicit deep freeze.

Each application now runs with both `--memory 512m` and `--memory-swap 512m`, plus one CPU. The [1400 MiB smoke report](results/container-incremental-smoke-final.json) verifies all 600 arrivals, all 120 message ACKs and all 700 full bodies. Body-set SHA-256 is `563f35006f3968407bb945b7aa95b8947e0395245c3d91f99fdfc21861e68b63`. Both roles reported zero current/peak/max swap and zero OOM kills, exited zero, and all temporary containers/network/volume were removed. Message P95/P99 was 25.22/72.39 ms; the first 60-second API/worker event-loop P99 was 15.13/15.14 ms. Those short windows include startup/load/idle and do not establish long-run performance.

The subsequent two-hour workload ran approximately 13:44:48–15:44:48 UTC using the same image, 16 users and fixed 20 arrivals/second. Its raw report remains `/tmp/mewa-performance-20261028/container-incremental-2h-final.json`; despite that historical filename, this is an older-runtime baseline. No runtime code or container settings changed during the run. Verification followed the complete arrival schedule and 2.25-second request drain.

At the first five-minute monitoring check (390 seconds of load), all 7,800 requests were admitted without HTTP failures and 1,560 messages were acknowledged. Three of the API's six completed 60-second windows had event-loop P99 ≥20 ms, peaking at 26.00 ms; the worker's windows remained below 20 ms. This is a window-level concern. The monitor records only loop quantiles and resets its histogram after every snapshot, so a whole-run loop P99 cannot be reconstructed from this data. The final compact report retains the window distribution, aligned CPU throttling, cgroup/RSS and stage timing summaries without treating correlation as causation.

The [first 30-minute cumulative milestone](results/container-incremental-first-30min.json) contains 36,001 offered/admitted requests, 36,000 completed responses and 7,200 message ACKs, with zero admission drops or HTTP failures. Message P50/P95/P99 is 38.04/102.28/129.93 ms; ideas/work/status P95 is 12.86/7.14/20.95 ms. This is part of the same two-hour workload. Its intermediate counters were subsequently covered by the final per-ACK durability and full-body verification.

Of 30 completed one-minute event-loop windows, API has 27 at or above 20 ms, maximum 62.69 ms; worker has nine, maximum 25.28 ms. Whole-run P99 remains unknown. At the milestone, API/worker RSS is 320.45/236.93 MiB and cgroup memory peaks are 399.36/275.21 MiB. Swap current/peak/max and OOM counts remain zero. Cumulative CPU throttling is 167.46/40.31 seconds; this coincides with the observed windows but does not establish causality. API state-save histograms cover 7,175 completed saves at that sample, with P95 bounded by `(50, 100]` ms; periodic metrics are not exactly aligned to the 7,200 HTTP ACK counter.

The host was not exclusive: after 13:56 UTC it also ran one throttled Chromium UI reproduction and small migration tests on another PostgreSQL instance. Later targeted Node 24 process-lifecycle regressions also ran on that separate test database. Runtime source changes made after image construction did not affect these fixed containers. The harness has no graceful early-finish-and-verify protocol; the scheduled two-hour run therefore completed intact.

The [final strict two-hour baseline](results/container-incremental-2h-baseline.json) records **144,000 offered, 143,190 admitted and 810 dropped arrivals** (0.5625%). Admitted HTTP failures are zero. The first failed-arrival window is 6,630.1 seconds, around 15:35:20 UTC; [all 20 drop windows](results/container-incremental-2h-admission-drops.json) are preserved. No arrivals are removed from the denominator. The harness correctly exited 1 with `success: false` because its zero-drop assertion failed, after completing integrity verification and cleanup.

Every one of the **28,624 acknowledged message IDs** existed in PostgreSQL. All **700 complete bodies / 1,468,006,400 bytes** passed SHA-256 readback, with body-set hash `984401ddc5d428f338fd992b95a66a81446c28f7a97ec066acc44934435a0837`. Model-usage events remain zero. API and worker exited 0; all five containers, the dedicated internal network and database volume were confirmed removed, including a subsequent name-prefix readback. The last runtime metric at 15:45:46 UTC includes all 28,624 message responses.

| Final client HTTP latency | P95 (ms) | P99 (ms) |
| --- | ---: | ---: |
| Ideas | 199.66 | 394.36 |
| Work | 211.91 | 431.41 |
| Status | 270.82 | 478.00 |
| Message acknowledgement | 2,597.46 | 2,980.65 |

The independent server histograms place message P95 and P99 in `(1,000, 3,000]` ms, conclusively failing the 150/500 ms targets. Status P95 is in `(100, 200]` ms, failing the 100 ms target. Ideas/work P95 is in `(50, 100]` ms; their P99 bucket `(200, 500]` straddles the 300 ms target, so it cannot determine that server percentile more precisely. Client timings include delay before the Node request handler runs. GET results follow warmup but mix cache outcomes; they are not separately classified pure-hit percentiles.

| Final resource/window measurement | API | Worker |
| --- | ---: | ---: |
| PID1 RSS peak, MiB | 382.98 | 330.73 |
| cgroup `memory.peak`, MiB | 479.76 | 351.88 |
| RSS trend after first 5 min, MiB/min | 0.924 | 0.998 |
| Event-loop windows | 121 | 121 |
| Windows with P99 ≥20 ms | 117 | 99 |
| Windows with P99 ≥100 ms | 70 | 0 |
| Maximum window P99, ms | 291.24 | 90.77 |

Both applications remained within the configured 512 MiB memory-plus-swap limit: current/peak/max swap and OOM counts stayed zero. These RSS trends concern an accumulating-message workload and do not establish a memory leak. PostgreSQL connections peaked at 22 including the observer. API mutation leases/saves totaled 28,625, including initialization; worker leases remained at two and saves at one, so idle write amplification did not recur.

The first five active API metric windows averaged 11.91 ms per state save; the last five averaged 177.35 ms. Matched resource intervals changed from 32/2,401 to 2,444/2,507 throttled CPU periods. This accompanies the growing metadata and latency but is correlation, not a causal attribution. State-save combines projection, worker IPC and PostgreSQL; no independent SQL/projection timing is available. Coordinator queue P99 stayed ≤1 ms, which does not measure all HTTP waiting: the message route also has an outer file-mutation serialization boundary and the event loop can delay admission.

One harness coverage limit emerged from readback: the inherited Dockerfile periodic healthcheck targets API port 8787. Production Compose correctly overrides the worker to 8788, but this direct-`docker run` harness only manually verified worker readiness at startup and did not override that inherited periodic check. The run therefore does not validate production worker periodic readiness checks. Worker process/resource/leadership observations and integrity results retain their stated scope.

This baseline establishes completed integrity/cleanup and bounded-memory observations, **not successful performance acceptance**. The later backend, including request-map/queue fast paths and cumulative-loop instrumentation, has a separate Linux run `40706779770` at head `7b42b714`; its results must be assessed independently.

## Remaining scale boundary

The tested `88d38ad5…` image writes patch-selected rows and reads committed manifests, with full fallback for gaps/unknown formats. Tool bodies remain external. Changed core arrays still incur Immer copy/patch/freeze work; changed ordinal entry maps reconcile their collection. Its message route also scans message history for an owner queue limit even with no pending jobs. Both latter costs occur in the human-only workload and were absent from the message-only projection microbenchmark.

Source now adds a proven-order request-map tail-append/edit fast path and skips the owner-history scan when the queue limit cannot be exceeded. These changes are absent from the tested `88d38ad5…` image and belong to the separate Linux run. Key enumeration and modified array/object container copying remain linear; this is not an O(1) write claim. Removing the shared write lease first would weaken correctness: shared revision/CAS must be replaced by explicit row/domain concurrency control before independent writers can safely run in parallel.

The later source version also retains a separate cumulative event-loop histogram while preserving the existing reset window. Node 24.22.1 rejects `createHistogram().add(monitorEventLoopDelay())`, so it uses a second fixed-space native monitoring handle; that has a small additional monitoring cost. The new fields record count, nullable empty quantiles, monitor start time and uptime. This makes the monitor-start-to-final-sample P99 observable, including warmup and final verification; it is not an exact load-only percentile. The tested `88d38ad5…` image lacks this change, and its missing whole-run distribution cannot be reconstructed retroactively.
