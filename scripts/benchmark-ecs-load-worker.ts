import { parentPort, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";

type User = { cookie: string; agentId: string; humanConversationId: string };
type Config = { base: string; users: User[]; durationSeconds: number; requestsPerSecond: number; concurrency: number; phase: string };
const config = workerData as Config;
const samples = new Map<string, { latency: number[]; scheduledLatency: number[]; failures: number; statuses: Record<string, number>; errorCodes: Record<string, number> }>();
const pending = new Set<Promise<void>>();
let offered = 0, admitted = 0, dropped = 0, acknowledgedMessages = 0, maxInFlight = 0;
const acknowledgedMessageIds: string[] = [];
const start = performance.now(), interval = 1000 / config.requestsPerSecond, finish = start + config.durationSeconds * 1000;
const kinds = ["ideas", "work", "status", "health", "message"] as const;
const summary = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (p: number) => sorted.length ? Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3)) : null;
  return { count: sorted.length, p50_ms: quantile(0.5), p95_ms: quantile(0.95), p99_ms: quantile(0.99), max_ms: quantile(1) };
};

function launch(index: number, scheduledAt: number) {
  // Reproducibly shuffle each five-request block. Merely rotating the same
  // order always puts health before messages and can conceal its blocking tail.
  const order = [...kinds];
  let seed = Math.floor(index / kinds.length) + 1;
  for (let i = order.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1); [order[i], order[j]] = [order[j], order[i]];
  }
  const kind = order[index % order.length];
  const user = config.users[Math.floor(index / kinds.length) % config.users.length];
  const path = kind === "message" ? "/api/messages" : kind === "health" ? "/api/health" : `/api/agents/${user.agentId}/${kind}${kind === "work" ? "?overview=true" : ""}`;
  const stats = samples.get(kind) ?? { latency: [], scheduledLatency: [], failures: 0, statuses: {}, errorCodes: {} };
  samples.set(kind, stats);
  const dispatched = performance.now();
  const request = fetch(config.base + path, {
    method: kind === "message" ? "POST" : "GET", signal: AbortSignal.timeout(30_000),
    headers: { Cookie: user.cookie, ...(kind === "message" ? { "Content-Type": "application/json" } : {}) },
    ...(kind === "message" ? { body: JSON.stringify({ conversationId: user.humanConversationId, requestId: `perf-${config.phase}-${index}`, text: `perf human message ${config.phase} ${index}` }) } : {}),
  }).then(async response => {
    const body = await response.text();
    stats.statuses[String(response.status)] = (stats.statuses[String(response.status)] ?? 0) + 1;
    if (response.status !== (kind === "message" ? 201 : 200)) {
      stats.failures++;
      try { const code = (JSON.parse(body) as { code?: unknown }).code; if (typeof code === "string" && /^[A-Z_]{1,64}$/.test(code)) stats.errorCodes[code] = (stats.errorCodes[code] ?? 0) + 1; } catch { /* Never log response bodies. */ }
    }
    else if (kind === "message") {
      const message = JSON.parse(body) as { id?: string };
      if (typeof message.id !== "string") throw new Error("Successful message response has no durable ID");
      acknowledgedMessages++; acknowledgedMessageIds.push(message.id);
    }
  }).catch(() => { stats.failures++; stats.statuses.transport_error = (stats.statuses.transport_error ?? 0) + 1; })
    .finally(() => {
      const now = performance.now();
      stats.latency.push(now - dispatched); stats.scheduledLatency.push(now - scheduledAt); pending.delete(request);
    });
  pending.add(request); admitted++; maxInFlight = Math.max(maxInFlight, pending.size);
}

// Arrival scheduling runs in a different thread from the HTTP server. A blocked
// server cannot silently slow the generator and hide queueing (coordinated omission).
const progress = setInterval(() => parentPort!.postMessage({ event: "mewa.benchmark.progress", phase: config.phase,
  elapsed_seconds: Number(((performance.now()-start)/1000).toFixed(1)), offered, admitted, admission_drops: dropped,
  acknowledged_messages: acknowledgedMessages,
  requests: Object.fromEntries([...samples].map(([kind,value])=>[kind,{ latency: summary(value.latency), scheduled_latency: summary(value.scheduledLatency),
    failures:value.failures,statuses:value.statuses,error_codes:value.errorCodes}])) }),30_000);
progress.unref();
await new Promise<void>(resolve => {
  const timer = setInterval(() => {
    const now = performance.now();
    while (start + offered * interval < finish && start + offered * interval <= now) {
      const index = offered++, scheduledAt = start + index * interval;
      if (pending.size < config.concurrency) launch(index, scheduledAt); else dropped++;
    }
    if (start + offered * interval >= finish && now >= finish) { clearInterval(timer); resolve(); }
  }, 2);
});
await Promise.all(pending);
clearInterval(progress);
const failures = [...samples.values()].reduce((sum, row) => sum + row.failures, 0);
const elapsedSeconds = (performance.now() - start) / 1000;
parentPort!.postMessage({ phase: config.phase, offered, admitted, admission_drops: dropped, max_in_flight: maxInFlight,
  failures, failure_rate_including_admission_drops: (failures + dropped) / offered, acknowledged_messages: acknowledgedMessages, acknowledged_message_ids: acknowledgedMessageIds,
  elapsed_seconds_including_drain: Number(elapsedSeconds.toFixed(3)), completed_requests_per_second: admitted / elapsedSeconds,
  requests: Object.fromEntries([...samples].map(([kind, values]) => [kind, { latency: summary(values.latency), scheduled_latency: summary(values.scheduledLatency), failures: values.failures, statuses: values.statuses, error_codes: values.errorCodes }])) });
