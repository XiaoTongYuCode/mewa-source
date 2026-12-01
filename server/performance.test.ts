import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHistogram } from "node:perf_hooks";
import { createPerformanceMonitor, eventLoopHistogramSnapshot } from "./performance.js";

test("cumulative loop histogram reads retain exact sample count and do not invent empty quantiles", () => {
  const histogram = createHistogram();
  assert.deepEqual(eventLoopHistogramSnapshot(histogram), { count: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null });
  for (const value of [10, 10, 20, 40]) histogram.record(value * 1e6);
  const first = eventLoopHistogramSnapshot(histogram);
  assert.equal(first.count, 4);
  assert(first.p50Ms! >= 10 && first.p50Ms! < 10.02);
  assert(first.p99Ms! >= 40 && first.p99Ms! < 40.05);
  assert.deepEqual(eventLoopHistogramSnapshot(histogram), first, "a second snapshot must not replay prior samples");
  histogram.record(80 * 1e6);
  const second = eventLoopHistogramSnapshot(histogram);
  assert.equal(second.count, 5);
  assert(second.p99Ms! >= 80 && second.p99Ms! < 80.1);
  assert.equal(eventLoopHistogramSnapshot(histogram).count, 5);
});

test("request metrics retain bounded timings without URLs, credentials or request content", async t => {
  const events: unknown[] = [];
  const metrics = createPerformanceMonitor({ log: event => events.push(event), slowRequestMs: 0 });
  const server = createServer((req, res) => metrics.request(req, res, () => {
    void metrics.measure("state_refresh", async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      res.end("ok");
    });
  }));
  t.after(async () => { metrics.close(); await new Promise<void>(done => server.close(() => done())); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/private/person@example.test?token=secret`, { headers: { Cookie: "mewa_session=private-cookie", "X-Request-ID": "untrusted-secret" } });
  assert.equal(await response.text(), "ok");
  assert.match(response.headers.get("x-request-id")!, /^[0-9a-f-]{36}$/);
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.activeRequests, 0);
  assert.equal(snapshot.timings.http.count, 1);
  assert.equal(snapshot.timings.state_refresh.count, 1);
  assert(Number.isFinite(Date.parse(snapshot.cumulativeEventLoop.startedAt)));
  assert(snapshot.cumulativeEventLoop.uptimeMs >= 0);
  assert.equal(metrics.snapshot().cumulativeEventLoop.count, snapshot.cumulativeEventLoop.count, "synchronous snapshots do not add samples");
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /secret|cookie|person|token|private/);
});

test("request metrics distinguish rate limits and other client failures from server errors", async t => {
  const metrics = createPerformanceMonitor({ log() {} });
  const statuses = [201, 400, 429, 503];
  const server = createServer((req, res) => metrics.request(req, res, () => {
    res.statusCode = statuses.shift()!; res.end();
  }));
  t.after(async () => { metrics.close(); await new Promise<void>(done => server.close(() => done())); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert(address && typeof address !== "string");
  for (const status of [...statuses]) assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/messages`, { method: "POST" })).status, status);
  const messages = metrics.snapshot().operations.messages;
  assert.equal(messages.count, 4);
  assert.equal(messages.errors, 1);
  assert.equal(messages.clientErrors, 2);
  assert.equal(messages.rateLimited, 1);
  assert.deepEqual(messages.statusCodes, { 201: 1, 400: 1, 429: 1, 503: 1 });
});
