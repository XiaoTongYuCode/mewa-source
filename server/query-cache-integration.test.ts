import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import type { AgentIdea } from "../src/initiative-types.js";
import { createMewaServer } from "./app.js";
import { createMewaServerWithPostgres } from "./postgres-app.js";
import { createQueryCache, type CachedQuery, type VersionedValue } from "./query-cache.js";
import { createRedisRuntime } from "./redis.js";
import { createSeed, type Database } from "./seed.js";

const redisUrl = process.env.MEWA_TEST_REDIS_URL;
const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(accept => { resolve = accept; }); return { promise, resolve }; };

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-cache-integration-"));
  const redis = createRedisRuntime({ namespace: `mewa:integration:${randomUUID()}`, url: redisUrl, timeoutMs: 250 });
  const cache = createQueryCache(redis);
  const database = createSeed();
  database.conversations.push({ id: "direct-milo", name: "Milo", kind: "direct", memberIds: ["xia", "milo"], createdAt: new Date().toISOString() });
  let clock = Date.now();
  const now = new Date(clock).toISOString();
  const idea = (ownerId: string, agentId: string): AgentIdea => ({
    id: `idea-${ownerId}`, ownerId, agentId, conversationId: `direct-${agentId}`, topicKey: `topic-${ownerId}`,
    title: `${ownerId} private idea`, summary: "A suggestion grounded in the owner's own message", reason: "Owner requested research", nextStep: "Compare alternatives",
    category: "work", sourceMessageIds: [`source-${ownerId}`], evidence: "Owner's message", assessment: { relevance: 3, value: 3, novelty: 2, confidence: 3, timing: 2 },
    status: "suggested", revision: 1, createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), delivery: "ideas", runId: `run-${ownerId}`,
  });
  database.agentIdeas = { items: [idea("me", "corn"), idea("xia", "milo")] };
  for (const item of database.agentIdeas.items) database.messages.push({ id: item.sourceMessageIds[0], conversationId: item.conversationId, senderId: item.ownerId, text: item.title, createdAt: now, reactions: {} });
  let saved: Database;
  let hold: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | undefined;
  let holdLoad: typeof hold;
  const server = createMewaServer({ database, auth: false, managedBackground: true, provider: {}, wakeNow: () => clock, dataFile: join(directory, "unused.json"),
    persistDatabase: value => { saved = structuredClone(value); },
    queryCache: { ...cache, async getOrLoad<T>(query: CachedQuery<T>): Promise<VersionedValue<T>> {
      const waiting = holdLoad; holdLoad = undefined;
      const result = await cache.getOrLoad(waiting ? { ...query, load: async () => { waiting.entered.resolve(); await waiting.release.promise; return query.load(); } } : query);
      const pending = hold;
      if (pending) { hold = undefined; pending.entered.resolve(); await pending.release.promise; }
      return result;
    } },
  });
  await server.ready();
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  t.after(async () => { hold?.release.resolve(); holdLoad?.release.resolve(); await server.close(); await redis.close(); rmSync(directory, { recursive: true, force: true }); });
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, { method,
      headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const createWork = async (title: string, conversationId = "direct-corn", ownerId = "me", agentId = "corn") => {
    const result = await api(`/agents/${agentId}/work?actorId=${ownerId}`, { title, instruction: "Compare three documented alternatives and report the evidence.", conversationId, requestId: randomUUID() });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result;
  };
  const holdNextCacheResult = () => { const pending = { entered: deferred(), release: deferred() }; hold = pending; return pending; };
  const holdNextOrigin = () => { const pending = { entered: deferred(), release: deferred() }; holdLoad = pending; return pending; };
  return { api, createWork, cache, redis, server, saved: () => structuredClone(saved!), holdNextCacheResult, holdNextOrigin, advance: (ms: number) => { clock += ms; } };
}

test("cached work and ideas preserve owner isolation and hit for repeated authorized views", { skip: !redisUrl }, async t => {
  const f = await fixture(t);
  await f.createWork("me private work");
  await f.createWork("xia private work", "direct-milo", "xia", "milo");
  for (const [owner, agent, foreign] of [["me", "corn", "xia"], ["xia", "milo", "me"]]) {
    for (const resource of ["work", "ideas"]) {
      const path = `/agents/${agent}/${resource}?actorId=${owner}`;
      const first = await f.api(path);
      assert.equal(first.status, 200, JSON.stringify(first.data));
      assert.ok(first.data.items.some((item: { title: string }) => item.title === `${owner} private ${resource === "work" ? "work" : "idea"}`));
      assert.ok(!JSON.stringify(first.data).includes(`${foreign} private`));
      const hits = f.cache.metrics().hits;
      assert.deepEqual((await f.api(path)).data, first.data);
      assert.equal(f.cache.metrics().hits, hits + 1);
      const requests = f.cache.metrics().requests;
      assert.equal((await f.api(`/agents/${agent}/${resource}?actorId=${foreign}`)).status, 403);
      assert.equal(f.cache.metrics().requests, requests, "authorization must reject before Redis/cache lookup");
    }
  }
});

test("work mutation changes its authoritative content scope and replaces an old cached list", { skip: !redisUrl }, async t => {
  const f = await fixture(t);
  const path = "/agents/corn/work?actorId=me";
  assert.deepEqual((await f.api(path)).data.items, []);
  await f.api(path);
  const old = f.saved().revision!;
  const created = await f.createWork("new committed work");
  assert.ok(Number(created.headers.get("x-mewa-revision")) > old);
  const misses = f.cache.metrics().misses;
  const current = await f.api(path);
  assert.equal(current.status, 200);
  assert.equal(current.data.items[0].id, created.data.work.id);
  assert.equal(f.cache.metrics().misses, misses + 1, "new dependencies must select a new content scope");
  const hits = f.cache.metrics().hits;
  assert.deepEqual((await f.api(path)).data, current.data);
  assert.equal(f.cache.metrics().hits, hits + 1);
});

test("ordinary messages and another owner's work retain hits while paginated responses stamp the current commit", { skip: !redisUrl }, async t => {
  const f = await fixture(t);
  await f.createWork("stable owner work");
  const paths = ["/agents/corn/work?actorId=me&limit=20", "/agents/corn/ideas?actorId=me&limit=20"];
  const originals = await Promise.all(paths.map(path => f.api(path)));
  const message = await f.api("/messages", { actorId: "me", conversationId: "direct-corn", text: "An unrelated new message", requestId: randomUUID() });
  assert.equal(message.status, 201);
  await f.createWork("other owner's work", "direct-milo", "xia", "milo");
  for (const [index, path] of paths.entries()) {
    const hits = f.cache.metrics().hits, current = await f.api(path);
    assert.equal(current.status, 200);
    assert.equal(f.cache.metrics().hits, hits + 1, "unrelated writes must keep the content cache usable");
    assert.deepEqual(current.data.items, originals[index].data.items);
    assert.equal(current.data.contentVersion, originals[index].data.contentVersion);
    assert(current.data.revision > originals[index].data.revision);
    assert(current.data.revision >= Number(message.headers.get("x-mewa-revision")));
  }
});

test("idea expiry and withdrawn sources invalidate content independently of the global commit revision", { skip: !redisUrl }, async t => {
  const f = await fixture(t), path = "/agents/corn/ideas?actorId=me&limit=20";
  assert.equal((await f.api(path)).data.items.length, 1);
  const pending = f.holdNextCacheResult(), inFlight = f.api(path);
  await pending.entered.promise;
  f.advance(86_400_001); pending.release.resolve();
  assert.deepEqual((await inFlight).data.items, [], "expiry while awaiting a hit must be rechecked");
  const misses = f.cache.metrics().misses;
  assert.deepEqual((await f.api(path)).data.items, []);
  assert.equal(f.cache.metrics().misses, misses + 1);
  f.advance(-86_400_001);
  assert.equal((await f.api(path)).data.items.length, 1);
  const next = f.saved(); next.messages.find(message => message.id === "source-me")!.deletedAt = new Date().toISOString(); next.revision!++;
  f.server.refreshDatabase(next);
  assert.deepEqual((await f.api(path)).data.items, []);
});

test("attention is always fresh even when unchanged idea cards hit the cache", { skip: !redisUrl }, async t => {
  const f = await fixture(t), path = "/agents/corn/ideas?actorId=me&limit=20";
  const before = await f.api(path);
  assert.equal((await f.api("/agents/corn/proactivity?actorId=me", { enabled: false }, "PATCH")).status, 200);
  const hits = f.cache.metrics().hits, current = await f.api(path);
  assert.equal(f.cache.metrics().hits, hits + 1);
  assert.deepEqual(current.data.items, before.data.items);
  assert.equal(current.data.attention.status, "paused");
  assert.equal(current.data.revision, f.saved().revision);
});

test("a relevant commit during an awaited hit rebuilds the view, and a Redis reconnect preserves content identity", { skip: !redisUrl }, async t => {
  const f = await fixture(t), path = "/agents/corn/work?actorId=me&limit=20";
  await f.createWork("first goal"); await f.api(path);
  const pending = f.holdNextCacheResult(), inFlight = f.api(path);
  await pending.entered.promise;
  try { await f.createWork("second goal"); } finally { pending.release.resolve(); }
  assert.equal((await inFlight).data.items.length, 2);
  await f.api(path);
  const connections = f.redis.metrics().connections;
  await f.redis.run(client => { client.destroy(); throw new Error("fixture connection interrupted"); });
  const hits = f.cache.metrics().hits, current = await f.api(path);
  assert.equal(current.status, 200); assert.equal(current.data.items.length, 2);
  assert.equal(f.cache.metrics().hits, hits + 1);
  assert(f.redis.metrics().connections > connections);
});

test("a queued loader cannot write newer content into the old dependency scope", { skip: !redisUrl, timeout: 10_000 }, async t => {
  const f = await fixture(t), path = "/agents/corn/work?actorId=me&limit=19";
  const pending = f.holdNextOrigin(), fills = f.cache.metrics().fills, inFlight = f.api(path);
  await pending.entered.promise;
  try { await f.createWork("committed while origin waited"); } finally { pending.release.resolve(); }
  const result = await inFlight;
  assert.equal(result.status, 200); assert.equal(result.data.items.length, 1);
  assert.equal(f.cache.metrics().fills, fills, "the changed loader must not fill its old scope");
  const misses = f.cache.metrics().misses;
  assert.deepEqual((await f.api(path)).data.items, result.data.items);
  assert.equal(f.cache.metrics().misses, misses + 1);
  const hits = f.cache.metrics().hits;
  await f.api(path); assert.equal(f.cache.metrics().hits, hits + 1);
});

test("idea dismissal cannot be undone by a previously cached suggested list", { skip: !redisUrl }, async t => {
  const f = await fixture(t);
  const path = "/agents/corn/ideas?actorId=me";
  assert.equal((await f.api(path)).data.items[0].id, "idea-me");
  await f.api(path);
  assert.equal((await f.api("/agents/corn/ideas/idea-me/dismiss?actorId=me", { revision: 1 })).status, 200);
  const misses = f.cache.metrics().misses;
  assert.deepEqual((await f.api(path)).data.items, []);
  assert.equal(f.cache.metrics().misses, misses + 1);
});

test("membership removal denies a warmed scoped work cache before lookup", { skip: !redisUrl }, async t => {
  const f = await fixture(t);
  await f.createWork("group private work", "weekend");
  const path = "/agents/corn/work?actorId=me&conversationId=weekend";
  assert.equal((await f.api(path)).data.items.length, 1);
  await f.api(path);
  assert.equal((await f.api("/conversations/weekend/members", { actorId: "me", principalId: "corn", action: "remove" })).status, 200);
  const requests = f.cache.metrics().requests;
  assert.equal((await f.api(path)).status, 403);
  assert.equal(f.cache.metrics().requests, requests);
});

test("membership revocation during an awaited aggregate work hit cannot expose the revoked group", { skip: !redisUrl, timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await f.createWork("revoked group private work", "weekend");
  const path = "/agents/corn/work?actorId=me";
  assert.equal((await f.api(path)).data.items.length, 1);
  const pending = f.holdNextCacheResult();
  const inFlight = f.api(path);
  await pending.entered.promise;
  try {
    assert.equal((await f.api("/conversations/weekend/members", { actorId: "me", principalId: "corn", action: "remove" })).status, 200);
  } finally { pending.release.resolve(); }
  const result = await inFlight;
  assert.ok(result.status === 403 || result.status === 200 && !result.data.items.some((item: { conversationId: string }) => item.conversationId === "weekend"), JSON.stringify(result));
});

test("Redis disconnect never converts a committed work write to failure, and reads retain origin fallback", { skip: !redisUrl }, async t => {
  const f = await fixture(t);
  await f.api("/agents/corn/work?actorId=me");
  await f.redis.close();
  const created = await f.createWork("saved with Redis unavailable");
  assert.ok(f.saved().agentWork!.items.some(item => item.id === created.data.work.id));
  assert.equal(await f.cache.invalidate("owner:me:agent:corn:work", f.saved().revision!), false);
  const read = await f.api("/agents/corn/work?actorId=me");
  assert.equal(read.status, 200);
  assert.equal(read.data.items[0].id, created.data.work.id);
});

test("ideas recheck direct-chat membership after an awaited cached hit", { skip: !redisUrl, timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const path = "/agents/corn/ideas?actorId=me";
  assert.equal((await f.api(path)).data.items[0].id, "idea-me");
  const pending = f.holdNextCacheResult();
  const inFlight = f.api(path);
  await pending.entered.promise;
  try {
    // Simulate the coordinator loading another process's committed membership change.
    const updated = f.saved();
    updated.conversations.find(chat => chat.id === "direct-corn")!.memberIds = ["corn"];
    updated.revision! += 1;
    f.server.refreshDatabase(updated);
  } finally { pending.release.resolve(); }
  const result = await inFlight;
  assert.equal(result.status, 403);
  assert.equal(result.data.code, "IDEA_PRIVATE_ONLY");
  assert.ok(!JSON.stringify(result.data).includes("me private idea"));
});

test("owner authorization is repeated after a cached response waits", { skip: !redisUrl, timeout: 10_000 }, async t => {
  const f = await fixture(t);
  await f.createWork("former owner private work");
  const path = "/agents/corn/work?actorId=me";
  await f.api(path);
  const pending = f.holdNextCacheResult();
  const inFlight = f.api(path);
  await pending.entered.promise;
  try {
    const updated = f.saved();
    updated.principals.find(person => person.id === "corn")!.ownerId = "xia";
    updated.revision! += 1;
    f.server.refreshDatabase(updated);
  } finally { pending.release.resolve(); }
  const result = await inFlight;
  assert.equal(result.status, 403);
  assert.equal(result.data.code, "NOT_AGENT_OWNER");
});

for (const asynchronous of [false, true]) test(`PostgreSQL coordinators (${asynchronous ? "async" : "legacy"}) share content versions and refresh relevant dependencies after another process commits`, { skip: !redisUrl || !databaseUrl, timeout: 30_000 }, async t => {
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `cache_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(databaseUrl!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const directory = mkdtempSync(join(tmpdir(), "mewa-pg-cache-integration-"));
  const previousRedisUrl = process.env.MEWA_REDIS_URL;
  const previousNamespace = process.env.MEWA_REDIS_NAMESPACE;
  process.env.MEWA_REDIS_URL = redisUrl;
  process.env.MEWA_REDIS_NAMESPACE = `mewa:pg-cache:${randomUUID()}`;
  const nodes: Array<{ server: Awaited<ReturnType<typeof createMewaServerWithPostgres>>; base: string }> = [];
  t.after(async () => {
    for (const node of nodes) await node.server.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    if (previousRedisUrl === undefined) delete process.env.MEWA_REDIS_URL; else process.env.MEWA_REDIS_URL = previousRedisUrl;
    if (previousNamespace === undefined) delete process.env.MEWA_REDIS_NAMESPACE; else process.env.MEWA_REDIS_NAMESPACE = previousNamespace;
    rmSync(directory, { recursive: true, force: true });
  });
  const start = async () => {
    const server = await createMewaServerWithPostgres({ asynchronous, connectionString: connection.href, auth: false, provider: {}, dataFile: join(directory, "must-not-be-written.json") });
    await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
    const address = server.httpServer.address(); assert(address && typeof address !== "string");
    const node = { server, base: `http://127.0.0.1:${address.port}` };
    nodes.push(node);
    return node;
  };
  const api = async (node: typeof nodes[number], path: string, body?: unknown) => {
    const response = await fetch(node.base + "/api" + path, { method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  };
  const first = await start(), second = await start();
  const path = "/agents/corn/work?actorId=me";
  assert.deepEqual((await api(first, path)).data.items, []);
  await api(first, path);
  assert.ok(first.server.cacheMetrics().hits >= 1, "default postgres-app wiring must use Redis");
  const written = await api(second, path, { title: "another process committed", instruction: "Collect and verify three source documents.", requestId: randomUUID() });
  assert.equal(written.status, 201, JSON.stringify(written.data));
  const misses = first.server.cacheMetrics().misses;
  const refreshed = await api(first, path);
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.items[0].id, written.data.work.id);
  assert.equal(first.server.cacheMetrics().misses, misses + 1, "PG refresh must select the changed content scope");
  const secondHits = second.server.cacheMetrics().hits;
  assert.deepEqual((await api(second, path)).data.items, refreshed.data.items);
  assert.equal(second.server.cacheMetrics().hits, secondHits + 1, "the writer and reader must share a canonical content version");
  const firstHits = first.server.cacheMetrics().hits;
  assert.equal((await api(second, "/messages", { actorId: "me", conversationId: "direct-xia", text: "unrelated peer commit", requestId: randomUUID() })).status, 201);
  assert.deepEqual((await api(first, path)).data.items, refreshed.data.items);
  assert.equal(first.server.cacheMetrics().hits, firstHits + 1, "an unrelated remote commit must preserve the cache hit");
  const requests = first.server.cacheMetrics().requests;
  assert.equal((await api(first, "/agents/corn/work?actorId=xia")).status, 403);
  assert.equal(first.server.cacheMetrics().requests, requests);
});
