import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay, performance, type Histogram as NodeHistogram } from "node:perf_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";

const bounds = [1, 5, 10, 25, 50, 100, 200, 500, 1000, 3000, 10000];
class Histogram {
  readonly buckets = new Array<number>(bounds.length + 1).fill(0);
  count = 0; sumMs = 0; maxMs = 0;
  observe(ms: number) {
    const value = Math.max(0, ms);
    const index = bounds.findIndex(bound => value <= bound);
    this.buckets[index === -1 ? bounds.length : index]++;
    this.count++; this.sumMs += value; this.maxMs = Math.max(this.maxMs, value);
  }
  snapshot() { return { count: this.count, sumMs: this.sumMs, maxMs: this.maxMs, boundsMs: bounds, buckets: this.buckets.slice() }; }
}

type Trace = { requestId: string; started: number; phases: Record<string, number> };
const traces = new AsyncLocalStorage<Trace>();

/** Read native histogram quantiles without consuming or replaying samples. */
export function eventLoopHistogramSnapshot(histogram: Pick<NodeHistogram, "count" | "percentile" | "max">) {
  const count = histogram.count;
  return { count, p50Ms: count ? histogram.percentile(50) / 1e6 : null,
    p95Ms: count ? histogram.percentile(95) / 1e6 : null,
    p99Ms: count ? histogram.percentile(99) / 1e6 : null,
    maxMs: count ? histogram.max / 1e6 : null };
}

function operation(url: string | undefined): string {
  const path = (url ?? "").split("?", 1)[0];
  if (path === "/api/health") return "health";
  if (path === "/api/ready") return "readiness";
  if (path === "/api/bootstrap") return "bootstrap";
  if (/^\/api\/messages(?:\/|$)/.test(path)) return "messages";
  if (/^\/api\/conversations(?:\/|$)/.test(path)) return "conversations";
  if (/^\/api\/agents\/[^/]+\/ideas(?:\/|$)/.test(path)) return "ideas";
  if (/^\/api\/agents\/[^/]+\/work(?:\/|$)/.test(path)) return "work";
  if (/^\/api\/agents\/[^/]+\/(?:status|workspace|proactivity)(?:\/|$)/.test(path)) return "agent_status";
  if (path.startsWith("/api/auth/")) return "authentication";
  if (path.startsWith("/api/")) return "other_api";
  return "public";
}

/** Fixed-size aggregates, no URLs, identifiers, cookies, bodies or SQL text. */
export function createPerformanceMonitor(options: { log?: (event: unknown) => void; details?: () => unknown; logIntervalMs?: number; slowRequestMs?: number } = {}) {
  const log = options.log ?? (event => console.info(JSON.stringify(event)));
  const timings = new Map<string, Histogram>();
  const operations = new Map<string, { timing: Histogram; errors: number; clientErrors: number; rateLimited: number; statusCodes: Record<string,number> }>();
  const startedAt = new Date().toISOString(), started = performance.now();
  const loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
  // Node 24's RecordableHistogram.add rejects monitorEventLoopDelay's native
  // ELDHistogram. A second fixed-space monitoring handle retains the complete
  // distribution without resetting or estimating it from window percentiles.
  // It includes startup/warmup and final verification, not just HTTP load.
  const cumulativeLoop = monitorEventLoopDelay({ resolution: 10 }); cumulativeLoop.enable();
  let utilization = performance.eventLoopUtilization();
  let activeRequests = 0;
  const observe = (name: "http" | "coordinator_queue" | "coordinator_lease" | "state_refresh" | "state_save" | "cache_query", ms: number) => {
    let histogram = timings.get(name);
    if (!histogram) { histogram = new Histogram(); timings.set(name, histogram); }
    histogram.observe(ms);
    const current = traces.getStore();
    if (current) current.phases[name] = (current.phases[name] ?? 0) + ms;
  };
  const measure = async <T>(name: Parameters<typeof observe>[0], work: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    try { return await work(); } finally { observe(name, performance.now() - started); }
  };
  const snapshot = () => {
    const next = performance.eventLoopUtilization();
    const delta = performance.eventLoopUtilization(next, utilization); utilization = next;
    const result = { event: "mewa.performance", activeRequests, timings: Object.fromEntries([...timings].map(([name, histogram]) => [name, histogram.snapshot()])),
      eventLoop: { p50Ms: loop.percentile(50) / 1e6, p95Ms: loop.percentile(95) / 1e6, p99Ms: loop.percentile(99) / 1e6, maxMs: loop.max / 1e6, utilization: delta.utilization },
      cumulativeEventLoop: { startedAt, uptimeMs: performance.now() - started, ...eventLoopHistogramSnapshot(cumulativeLoop) },
      operations: Object.fromEntries([...operations].map(([name, value]) => [name, { ...value.timing.snapshot(), errors: value.errors, clientErrors: value.clientErrors, rateLimited: value.rateLimited, statusCodes: { ...value.statusCodes } }])),
      memory: { rss: process.memoryUsage.rss() }, details: options.details?.() };
    loop.reset(); return result;
  };
  const timer = setInterval(() => log(snapshot()), options.logIntervalMs ?? 60_000); timer.unref();
  const request = (req: IncomingMessage, res: ServerResponse, work: () => void) => {
    // Generate our own bounded ID. Never reflect arbitrary client values into logs.
    const trace: Trace = { requestId: randomUUID(), started: performance.now(), phases: {} };
    const name = operation(req.url);
    res.setHeader("X-Request-ID", trace.requestId);
    activeRequests++;
    let done = false;
    const finish = () => {
      if (done) return; done = true; activeRequests--;
      const durationMs = performance.now() - trace.started;
      observe("http", durationMs);
      let value = operations.get(name);
      if (!value) { value = { timing: new Histogram(), errors: 0, clientErrors: 0, rateLimited: 0, statusCodes: {} }; operations.set(name, value); }
      value.timing.observe(durationMs);
      const status = String(res.statusCode);
      value.statusCodes[status] = (value.statusCodes[status] ?? 0) + 1;
      if (res.statusCode >= 400 && res.statusCode < 500) value.clientErrors++;
      if (res.statusCode === 429) value.rateLimited++;
      if (res.statusCode >= 500 || !res.writableFinished) value.errors++;
      if (durationMs >= (options.slowRequestMs ?? 500) || res.statusCode >= 500) log({ event: "mewa.request", requestId: trace.requestId,
        method: ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"].includes(req.method ?? "") ? req.method : "OTHER",
        operation: name, status: res.statusCode, durationMs, phases: trace.phases, aborted: !res.writableFinished });
    };
    res.once("finish", finish); res.once("close", finish);
    traces.run(trace, work);
  };
  return { request, measure, observe, snapshot, close() { clearInterval(timer); loop.disable(); cumulativeLoop.disable(); } };
}
