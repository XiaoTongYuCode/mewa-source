import test from "node:test";
import assert from "node:assert/strict";
import { createWebsiteFaviconHandler } from "./website-favicon.js";

const request = (hostname = "example.com", provider = "cravatar", method = "GET") =>
  new Request(`https://mewa.test/api/website-favicon?${new URLSearchParams({ hostname, provider })}`, { method });
const image = () => new Response(new Uint8Array([1, 2, 3]), {
  headers: { "content-type": "image/png", "x-favicon-state": "ready" },
});

test("website favicon deduplicates concurrent probes and caches the image with safe response headers", async () => {
  const calls: Parameters<typeof fetch>[] = [];
  const handle = createWebsiteFaviconHandler(async (...args) => { calls.push(args); return image(); });
  const responses = await Promise.all([handle(request()), handle(request())]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.deepEqual(new Uint8Array(await responses[0].arrayBuffer()), new Uint8Array([1, 2, 3]));
  const cached = await handle(request());
  assert.equal(cached.headers.get("content-type"), "image/png");
  assert.equal(cached.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(cached.headers.get("x-content-type-options"), "nosniff");
  assert.equal(cached.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://cn.cravatar.com/favicon/api/index.php?url=example.com");
  assert.equal(calls[0][1]?.redirect, "error");
  assert.equal(calls[0][1]?.credentials, "omit");
  assert(calls[0][1]?.signal instanceof AbortSignal);
});

test("website favicon caches 429 misses and pauses that provider across domains while another provider works", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-10-14T00:00:00Z") });
  const calls: Parameters<typeof fetch>[] = [];
  const handle = createWebsiteFaviconHandler(async (...args) => {
    calls.push(args);
    return calls.length === 1 ? new Response(null, { status: 429, headers: { "retry-after": "120" } }) : image();
  });
  const missed = await handle(request());
  assert.equal(missed.status, 204); assert.equal(missed.headers.get("cache-control"), "private, max-age=300");
  assert.equal((await handle(request())).status, 204);
  assert.equal((await handle(request("another.com"))).status, 204);
  assert.equal(calls.length, 1);
  assert.equal((await handle(request("example.com", "favicon-im"))).status, 200);
  assert.equal(calls[1][0], "https://a.favicon.im/example.com?larger=true&throw-error-on-404=true");
  t.mock.timers.tick(121_000);
  assert.equal((await handle(request("third.com"))).status, 200);
  t.mock.timers.tick(180_000);
  assert.equal((await handle(request())).status, 200);
  assert.equal(calls.length, 4);
});

const unavailable: [string, () => Response][] = [
  ["provider 503", () => new Response("error", { status: 503 })],
  ["nonimage body", () => new Response("<html>error</html>")],
  ["pending favicon", () => new Response("fallback", { headers: { "content-type": "image/png", "x-favicon-state": "pending" } })],
  ["default favicon", () => new Response("fallback", { headers: { "content-type": "image/png", "x-favicon-state": "ready", "x-favicon-fallback": "default" } })],
  ["oversized stream", () => new Response(new Uint8Array(256 * 1024 + 1), { headers: { "content-type": "image/png", "x-favicon-state": "ready" } })],
  ["oversized declared body", () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png", "x-favicon-state": "ready", "content-length": String(256 * 1024 + 1) } })],
  ["empty image", () => new Response(new Uint8Array(), { headers: { "content-type": "image/png", "x-favicon-state": "ready" } })],
  ["network failure", () => { throw new Error("network failed"); }],
];
for (const [name, response] of unavailable) test(`website favicon silently caches a miss for ${name}`, async () => {
  let calls = 0;
  const handle = createWebsiteFaviconHandler(async () => { calls++; return response(); });
  assert.equal((await handle(request())).status, 204);
  assert.equal((await handle(request())).status, 204);
  assert.equal(calls, 1);
});

test("website favicon rejects arbitrary targets, provider keys and non-GET methods without transport", async () => {
  let calls = 0;
  const handle = createWebsiteFaviconHandler(async () => { calls++; return image(); });
  for (const hostname of ["localhost", "127.0.0.1", "https://example.com", "example.com/path", "example.com?url=evil.com", "example.com:8080", "user@example.com", "a".repeat(254) + ".com"])
    assert.equal((await handle(request(hostname))).status, 204, hostname);
  for (const provider of ["__proto__", "constructor", "https://evil.com", ""])
    assert.equal((await handle(request("example.com", provider))).status, 204, provider);
  assert.equal((await handle(request("example.com", "cravatar", "POST"))).status, 204);
  assert.equal(calls, 0);
});

test("website favicon aborts a stalled provider after six seconds and cools down across domains", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-10-14T00:00:00Z") });
  let calls = 0;
  const handle = createWebsiteFaviconHandler((_url, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  });
  let finished = false;
  const response = handle(request()).then(value => { finished = true; return value; });
  t.mock.timers.tick(5_999); await Promise.resolve();
  assert.equal(finished, false);
  t.mock.timers.tick(1);
  assert.equal((await response).status, 204);
  assert.equal((await handle(request("another.com"))).status, 204);
  assert.equal(calls, 1);
});

test("website favicon bounds upstream concurrency while completing the whole list", async () => {
  let active = 0, maximum = 0;
  const handle = createWebsiteFaviconHandler(async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return image();
  });
  const responses = await Promise.all(Array.from({ length: 40 }, (_, index) => handle(request(`website${index}.com`))));
  assert(maximum <= 8); assert(responses.every(response => response.status === 200));
});
