import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { createMewaServer } from "./app.js";
import { createMewaServerWithPostgres } from "./postgres-app.js";

const icon = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=", "base64");

test("website favicon HTTP requires onboarded sessions and forwards image bytes, query validation and cacheable misses", { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "mewa-favicon-route-"));
  const realFetch = globalThis.fetch, upstreamRequests: string[] = [];
  let code = "";
  // Install before the server creates its default handler; no new server option
  // or production endpoint is necessary solely to inject a test transport.
  t.mock.method(globalThis, "fetch", async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert(["cn.cravatar.com", "a.favicon.im"].includes(url.hostname), "the favicon proxy must use only its fixed image providers");
    assert.equal(init?.credentials, "omit"); assert.equal(init?.redirect, "error"); assert(init?.signal);
    upstreamRequests.push(url.href);
    const hostname = url.hostname === "cn.cravatar.com" ? url.searchParams.get("url") : url.pathname.slice(1);
    if (hostname === "found.example.com") return new Response(icon, { status: 200, headers: { "Content-Type": "image/png", "X-Favicon-State": "ready" } });
    if (hostname === "missing.example.com") return new Response(null, { status: 404 });
    if (hostname === "placeholder.example.com") return new Response(icon, { status: 200, headers: { "Content-Type": "image/png", "X-Favicon-State": "ready", "X-Favicon-Fallback": "true" } });
    if (hostname === "oversized.example.com") return new Response(icon, { status: 200, headers: { "Content-Type": "image/png", "Content-Length": String(256 * 1024 + 1), "X-Favicon-State": "ready" } });
    assert.fail(`Unexpected fixture hostname: ${hostname}`);
  });
  const server = createMewaServer({ dataFile: join(directory, "db.json"), provider: {},
    auth: { secret: "favicon-route-test-secret-with-32-characters", sendCode: async (_email, value) => { code = value; } } });
  t.after(async () => { await server.close(); rmSync(directory, { recursive: true, force: true }); });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api`;
  let cookie = "";
  const api = (path: string, body?: unknown) => realFetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const favicon = (hostname: string, provider = "cravatar") => api(`/website-favicon?provider=${encodeURIComponent(provider)}&hostname=${encodeURIComponent(hostname)}`);

  assert.equal((await favicon("found.example.com")).status, 401);
  assert.equal((await api("/website-favicon?provider=cravatar&hostname=found.example.com&actorId=me")).status, 401, "an actorId query is not a browser session");
  assert.equal(upstreamRequests.length, 0, "unauthenticated requests must never contact image providers");
  const challenge = await (await api("/auth/code", { email: "favicon-owner@example.test" })).json() as { challengeId: string };
  const verified = await api("/auth/verify", { challengeId: challenge.challengeId, code });
  assert.equal(verified.status, 200); cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await favicon("found.example.com")).status, 403, "a session must complete onboarding before using private app routes");
  assert.equal(upstreamRequests.length, 0);
  assert.equal((await api("/auth/onboard", { name: "Favicon Owner", avatar: "/avatars/onboard-1.svg", agent: { name: "Favicon Agent", avatar: "/avatars/corn.png" } })).status, 200);

  const found = await favicon("found.example.com");
  assert.equal(found.status, 200); assert.equal(found.headers.get("content-type"), "image/png");
  assert.equal(found.headers.get("x-content-type-options"), "nosniff");
  assert.match(found.headers.get("cache-control")!, /^private, max-age=86400$/);
  assert.match(found.headers.get("content-security-policy")!, /default-src 'none'; sandbox/);
  assert.deepEqual(Buffer.from(await found.arrayBuffer()), icon, "Express must preserve the original image bytes");
  assert.equal(upstreamRequests.length, 1);
  const cached = await favicon("FOUND.EXAMPLE.COM");
  assert.equal(cached.status, 200); assert.deepEqual(Buffer.from(await cached.arrayBuffer()), icon);
  assert.equal(upstreamRequests.length, 1, "normalized repeated requests should reuse the cached image");

  for (const hostname of ["localhost", "127.0.0.1", "https://found.example.com/private", "found.example.com:8443", "found.example.com/path"]) {
    const invalid = await favicon(hostname); assert.equal(invalid.status, 204); assert.equal((await invalid.arrayBuffer()).byteLength, 0);
  }
  assert.equal((await favicon("found.example.com", "https://attacker.example.com")).status, 204);
  assert.equal((await api("/website-favicon?provider[]=cravatar&hostname[]=found.example.com")).status, 204);
  assert.equal(upstreamRequests.length, 1, "invalid query values must not become upstream URLs");

  const missing = await favicon("missing.example.com");
  assert.equal(missing.status, 204); assert.equal((await missing.arrayBuffer()).byteLength, 0);
  assert.equal(missing.headers.get("cache-control"), "private, max-age=300");
  assert.equal((await favicon("missing.example.com")).status, 204);
  assert.equal(upstreamRequests.length, 2, "upstream misses should be cached instead of repeatedly fetched");
  assert.equal((await favicon("placeholder.example.com")).status, 204, "a provider fallback must not masquerade as a website's real icon");
  assert.equal((await favicon("oversized.example.com")).status, 204);
  const alternate = await favicon("found.example.com", "favicon-im");
  assert.equal(alternate.status, 200); assert.deepEqual(Buffer.from(await alternate.arrayBuffer()), icon);
  assert(upstreamRequests.some(url => url === "https://a.favicon.im/found.example.com?larger=true&throw-error-on-404=true"));
});

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
test("a stalled website favicon provider does not hold the PostgreSQL application lease or block chat bootstrap", { skip: !databaseUrl, timeout: 15_000 }, async t => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `favicon_route_${randomUUID().replaceAll("-", "")}`;
  const scoped = new URL(databaseUrl!); scoped.searchParams.set("options", `-c search_path=${schema}`);
  const realFetch = globalThis.fetch;
  let release!: () => void, markStarted!: () => void, code = "";
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  t.mock.method(globalThis, "fetch", async (input: URL | RequestInfo) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.hostname, "cn.cravatar.com"); assert.equal(url.searchParams.get("url"), "lease.example.com");
    markStarted(); await held;
    return new Response(icon, { headers: { "Content-Type": "image/png", "X-Favicon-State": "ready" } });
  });
  let server: Awaited<ReturnType<typeof createMewaServerWithPostgres>> | undefined, pending: Promise<Response> | undefined;
  t.after(async () => {
    release(); await pending?.catch(() => {}); await server?.close();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  server = await createMewaServerWithPostgres({ connectionString: scoped.href, provider: {}, auth: { secret: "favicon-postgres-route-test-secret-long-enough", sendCode: async (_email, value) => { code = value; } } });
  await new Promise<void>(resolve => server!.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api`;
  let cookie = "";
  const api = (path: string, body?: unknown, signal?: AbortSignal) => realFetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", signal, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const challenge = await (await api("/auth/code", { email: "favicon-lease-owner@example.test" })).json() as { challengeId: string };
  const verified = await api("/auth/verify", { challengeId: challenge.challengeId, code });
  cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await api("/auth/onboard", { name: "Favicon Lease Owner", avatar: "/avatars/onboard-1.svg", agent: { name: "Lease Agent", avatar: "/avatars/corn.png" } })).status, 200);
  pending = api("/website-favicon?provider=cravatar&hostname=lease.example.com");
  await started;
  const bootstrap = await api("/bootstrap", undefined, AbortSignal.timeout(1500));
  assert.equal(bootstrap.status, 200, "normal chat requests must finish while optional website image I/O is still pending");
  release();
  const response = await pending; assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), icon);
});
