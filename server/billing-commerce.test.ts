import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Pool } from "pg";
import { createBillingService } from "./billing.js";
import { createReplyProvider } from "./provider.js";
import { createAgentRuntime } from "./agent-runtime.js";
import { createBrowserWorker } from "./browser-worker.js";
import { createBrowserbaseWorker } from "./browserbase-worker.js";
import { createSeed } from "./seed.js";
import type { UsageScope } from "../src/billing-types.js";
import { HttpError } from "./http-error.js";
import { createAdminAccounts } from "./admin-accounts.js";
import type { PaymentGateway, PaymentResult } from "./alipay.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const scope: UsageScope = { ownerId: "commerce-owner", agentId: "corn", conversationId: "direct-corn", runId: "commerce-run", source: "chat" };
const rateEnv = { MEWA_MODEL_RATES_JSON: JSON.stringify({ fixture: { input: 10, cachedInput: 1, output: 10, version: "test-v1" } }) };
async function fixture(t: TestContext, enabled = true) {
  const admin = new Pool({ connectionString: url });
  const schema = `meter_commerce_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const billing = createBillingService(pool, { ...rateEnv, MEWA_COMMERCE_ENABLED: String(enabled) }, { paymentGateway: null });
  await billing.initialize();
  return { pool, billing };
}
const modelBound = (credits: number) => ({ inputTokens: credits * 1000, outputTokens: 0 });

test("concurrent reservations cannot overspend, and duplicate begin cannot authorize two physical actions", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  const attempts = await Promise.allSettled(Array.from({ length: 40 }, () => billing.begin(scope, "search")));
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 33);
  const balance = (await billing.commerce.account(scope.ownerId)).balance;
  assert.deepEqual(balance, { granted: 200, reserved: 198, spent: 0, available: 2 });
  const other = { ...scope, ownerId: "duplicate-owner" };
  const duplicate = await Promise.allSettled(Array.from({ length: 8 }, () => billing.begin(other, "search", null, "one-physical-request")));
  assert.equal(duplicate.filter(result => result.status === "fulfilled").length, 1);
  assert.equal((await billing.commerce.account(other.ownerId)).balance.reserved, 6);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_usage_events WHERE owner_id=$1", [other.ownerId])).rows[0].n, 1);
});

test("only the first terminal receipt debits credits, unknown usage retains its reservation", { skip: !url }, async t => {
  const { billing } = await fixture(t);
  const measured = await billing.begin(scope, "model", "fixture", undefined, modelBound(20));
  await Promise.all(Array.from({ length: 10 }, () => measured.finish({ usage: { prompt_tokens: 1000, completion_tokens: 2000 } })));
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 0, spent: 3, available: 197 });
  const uncertain = await billing.begin(scope, "model", "fixture", undefined, modelBound(10));
  await uncertain.finish({ failed: true });
  await uncertain.finish({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 10, spent: 3, available: 187 });
  const overview = await billing.overview(scope.ownerId);
  assert.equal(overview.mode, "commerce");
  assert.equal(overview.totals.unknown, 1);
  assert.equal(overview.period.start, overview.commerce!.period.start);
});

test("a rejected new request still releases its owner's expired holds and keeps unknown usage auditable", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  const meter = await billing.begin(scope, "model", "fixture", "stale-unknown", modelBound(50));
  await meter.finish({ failed: true });
  await pool.query("UPDATE mewa_credit_reservations SET expires_at=now()-interval '1 second' WHERE event_id='stale-unknown'");
  await assert.rejects(billing.begin(scope, "model", "fixture", "too-large", modelBound(201)), { code: "CREDIT_INSUFFICIENT" });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 0, spent: 0, available: 200 });
  const [unresolved] = await billing.unresolvedUsage(scope.ownerId);
  assert.equal(unresolved.status, "unknown"); assert.equal(unresolved.reservedCredits, 0);
  assert(unresolved.reservationReleasedAt); assert(unresolved.reservationExpiresAt); assert(unresolved.reconcilable);
  // A genuine late receipt can close an expired unknown without replaying the model.
  await Promise.all(Array.from({ length: 5 }, () => meter.finish({ usage: { prompt_tokens: 1000, completion_tokens: 2000 } })));
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 0, spent: 3, available: 197 });
  assert.equal((await billing.unresolvedUsage(scope.ownerId)).length, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE event_id='stale-unknown' AND kind='release'")).rows[0].n, 1);
});

test("browser holds cover the full bounded session and expired pending receipts can be reconciled", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  await billing.grant(scope.ownerId, "pro", new Date(Date.now() + 86400_000).toISOString(), "expiry test");
  await billing.begin(scope, "browser", null, "long-browser", { quantity: 7200 + 35 });
  const r = (await pool.query("SELECT extract(epoch FROM expires_at-created_at)::int AS seconds FROM mewa_credit_reservations WHERE event_id='long-browser'")).rows[0];
  assert.equal(r.seconds, 7535);
  await pool.query("UPDATE mewa_credit_reservations SET expires_at=now()-interval '1 second' WHERE event_id='long-browser'");
  await billing.commerce.expireReservations();
  const [pending] = await billing.unresolvedUsage(scope.ownerId);
  assert.equal(pending.status, "pending"); assert.equal(pending.reconcilable, true);
  await billing.reconcileUsage(scope.ownerId, "long-browser", { reason: "核实浏览器用量", evidence: "供应商日志确认浏览器会话实际运行六十秒", quantity: 60 });
  const balance = (await billing.commerce.account(scope.ownerId)).balance;
  assert.equal(balance.reserved, 0); assert.equal(balance.spent, 10);
});

test("live model response activity renews the lease, then silence expires it without reviving a released hold", { skip: !url }, async t => {
  // Keep the simulated 56 minutes in one allowance period, including on month-end CI runs.
  const startedAt = Date.parse("2026-10-15T04:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: startedAt });
  const { billing, pool } = await fixture(t);
  const meter = await billing.begin(scope, "model", "fixture", "active-stream", modelBound(50));
  t.mock.timers.setTime(startedAt + 25 * 60_000);
  await meter.renew();
  assert.equal(await billing.commerce.renewReservation("active-stream", "foreign-owner"), false);
  const deadline = (await pool.query("SELECT expires_at FROM mewa_credit_reservations WHERE event_id='active-stream'")).rows[0].expires_at;
  assert.equal(deadline.getTime(), startedAt + 55 * 60_000);
  t.mock.timers.setTime(startedAt + 31 * 60_000);
  assert.equal((await billing.commerce.expireReservations()).released, 0);
  t.mock.timers.setTime(startedAt + 56 * 60_000);
  assert.equal(await billing.commerce.renewReservation("active-stream", scope.ownerId), false, "an expired lease cannot be revived before the sweep either");
  assert.equal((await billing.commerce.expireReservations()).released, 1);
  await meter.renew();
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.reserved, 0);
  await meter.finish({ usage: { prompt_tokens: 1000, completion_tokens: 2000 } });
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.spent, 3);
  assert.equal(await billing.commerce.renewReservation("active-stream", scope.ownerId), false);
});

test("settlement and receipt terminal state roll back together, then retry settles exactly once", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  const meter = await billing.begin(scope, "search", null, "atomic-receipt");
  const realSettle = billing.commerce.settle;
  billing.commerce.settle = async (...args) => { await realSettle(...args); throw new Error("simulated transaction failure"); };
  await assert.rejects(meter.finish({ quantity: 1 }), /simulated transaction failure/);
  billing.commerce.settle = realSettle;
  assert.equal((await pool.query("SELECT event->>'status' status FROM mewa_usage_events WHERE id='atomic-receipt'")).rows[0].status, "pending");
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 6, spent: 0, available: 194 });
  await meter.finish({ quantity: 1 });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 0, spent: 6, available: 194 });
});

test("physical model requests are reserved beforehand; unpriced and insufficient requests never reach provider", { skip: !url }, async t => {
  const { billing } = await fixture(t);
  let calls = 0, reservedBeforeResponse = 0;
  const gateway = createServer(async (req, res) => {
    calls++;
    let body = ""; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert(request.max_tokens > 0);
    reservedBeforeResponse = (await billing.commerce.account(scope.ownerId)).balance.reserved;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 100 }, choices: [{ finish_reason: "stop", message: { content: "这是一条完整回复。" } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const config = { baseUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`, apiKey: "fixture-only", model: "fixture" };
  const seed = createSeed();
  const context = { usageScope: scope, agent: seed.principals.find(p => p.id === "corn")!, conversation: seed.conversations.find(c => c.id === "direct-corn")!, principals: seed.principals, messages: [],
    source: { id: "message", senderId: scope.ownerId, conversationId: scope.conversationId, text: "你好", createdAt: new Date().toISOString(), reactions: {} } };
  assert.match(await createReplyProvider(config, billing).generate(context), /完整回复/);
  assert(reservedBeforeResponse > 0.2);
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.spent, 0.2);
  await assert.rejects(createReplyProvider({ ...config, model: "unpriced" }, billing).generate(context), { code: "MODEL_UNPRICED" });
  await billing.begin(scope, "model", "fixture", undefined, modelBound(199));
  await assert.rejects(createReplyProvider(config, billing).generate(context));
  assert.equal(calls, 1);
});

test("DSML repair and repeated protocol failure including final text correction settle every physical model call", { skip: !url }, async t => {
  const { billing } = await fixture(t);
  let scenario: "repair" | "repeat" | "final" = "repair", calls = 0;
  const dsml = { finish_reason: "stop", message: { content: '<|DSML|function_calls><|DSML|invoke name="web_search">ignored</|DSML|invoke>' } };
  const gateway = createServer(async (req, res) => {
    calls++; for await (const _chunk of req) { /* drain */ }
    const choice = scenario === "final" && calls === 1
      ? { finish_reason: "tool_calls", message: { tool_calls: [{ id: "expression", type: "function", function: { name: "display_expression", arguments: '{"state":"wink"}' } }] } }
      : scenario === "repair" && calls === 2 ? { finish_reason: "stop", message: { content: "格式已修正，完成回复。" } } : dsml;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ usage: { prompt_tokens: calls * 100, completion_tokens: calls * 10 }, choices: [choice] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const seed = createSeed();
  for (const value of ["repair", "repeat", "final"] as const) {
    scenario = value; calls = 0;
    const ownerId = `dsml-${scenario}`;
    const provider = createReplyProvider({ baseUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`, apiKey: "fixture-only", model: "fixture", maxToolSteps: 1 }, billing);
    const context = { usageScope: { ...scope, ownerId }, agent: seed.principals.find(p => p.id === "corn")!, conversation: seed.conversations.find(c => c.id === "direct-corn")!, principals: seed.principals, messages: [],
      source: { id: "message", senderId: "me", conversationId: "direct-corn", text: "你好", createdAt: new Date().toISOString(), reactions: {} } };
    if (scenario === "repair") assert.match(await provider.generate(context), /格式已修正/);
    else await assert.rejects(provider.generate(context), /这次回复没能完成/);
    const expectedCalls = scenario === "final" ? 3 : 2;
    assert.equal(calls, expectedCalls, scenario);
    const overview = await billing.overview(ownerId);
    assert.equal(overview.events.length, expectedCalls, scenario);
    assert(overview.events.every(event => event.status === "measured"), scenario);
    assert.equal(overview.events.filter(event => event.outcome === "failed").length, scenario === "repair" ? 1 : 2, scenario);
    assert.equal(overview.commerce!.balance.reserved, 0, scenario);
    assert.equal(overview.commerce!.balance.spent, scenario === "final" ? 0.66 : 0.33, scenario);
  }
});

test("search validates before reservation, releases measured usage, and holds ambiguous failures", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  let requests = 0, fail = false;
  const runtime = createAgentRuntime({ billing, env: { MEWA_AGENT_SEARCH_PROVIDER: "brave", MEWA_BRAVE_SEARCH_API_KEY: "fixture-only" },
    lookup: async () => [{ address: "8.8.8.8", family: 4 }], request: async () => { requests++; if (fail) throw new Error("response lost"); return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from('{"web":{"results":[]}}') }; } });
  t.after(() => runtime.close());
  assert.equal((await runtime.execute("web_search", { query: "" }, undefined, scope)).code, "INVALID_ARGUMENTS");
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_usage_events")).rows[0].n, 0);
  await runtime.execute("web_search", { query: "test" }, undefined, scope);
  fail = true;
  await runtime.execute("web_search", { query: "test" }, undefined, scope);
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 6, spent: 6, available: 188 });
  await billing.begin(scope, "model", "fixture", undefined, modelBound(188));
  await assert.rejects(runtime.execute("web_search", { query: "test" }, undefined, scope));
  assert.equal(requests, 2);
});

test("a provider search quota rejection releases the account reservation before any network request", { skip: !url }, async t => {
  const { billing } = await fixture(t);
  let requests = 0;
  const runtime = createAgentRuntime({ billing, env: { NODE_ENV: "production", MEWA_AGENT_SEARCH_PROVIDER: "doubao", MEWA_DOUBAO_SEARCH_API_KEY: "fixture-only" },
    lookup: async () => [{ address: "8.8.8.8", family: 4 }], request: async () => { requests++; throw new Error("must not dispatch"); } });
  t.after(() => runtime.close());
  const result = await runtime.execute("web_search", { query: "test" }, undefined, scope);
  assert.equal(result.code, "SEARCH_QUOTA_UNAVAILABLE");
  assert.equal(requests, 0);
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 0, spent: 0, available: 200 });
});

test("quota-denied tool results terminate the model loop without a follow-up paid request", async t => {
  let calls = 0;
  const gateway = createServer(async (req, res) => {
    calls++; for await (const _chunk of req) { /* drain */ }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ id: "search-1", type: "function", function: { name: "web_search", arguments: '{"query":"test"}' } }] } }] }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const provider = createReplyProvider({ baseUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`, apiKey: "fixture-only", model: "fixture" });
  const seed = createSeed();
  for (const asResult of [false, true]) {
    const context = { agent: seed.principals.find(p => p.id === "corn")!, conversation: seed.conversations.find(c => c.id === "direct-corn")!, principals: seed.principals, messages: [],
      source: { id: "message", senderId: "me", conversationId: "direct-corn", text: "搜索资料", createdAt: new Date().toISOString(), reactions: {} },
      workspace: { identity: { mainPrompt: "", soul: "", memory: "", revision: 1, updatedAt: new Date().toISOString(), memoryUpdatedAt: null },
        definitions: [{ type: "function" as const, function: { name: "web_search", description: "Search", parameters: { type: "object", properties: { query: { type: "string" } } } } }],
        execute: async () => { if (asResult) return { error: "额度不足", code: "CREDIT_INSUFFICIENT" }; throw new HttpError(402, "额度不足", "CREDIT_INSUFFICIENT"); }, onTool() {} } };
    await assert.rejects(provider.generate(context), { code: "CREDIT_INSUFFICIENT" });
  }
  assert.equal(calls, 2);
});

test("known pre-dispatch failure releases credits but a repeated finish cannot erase consumed usage", { skip: !url }, async t => {
  const { billing } = await fixture(t);
  await billing.grant(scope.ownerId, "plus", new Date(Date.now() + 86_400_000).toISOString(), "licensed browser fixture");
  const before = (await billing.commerce.account(scope.ownerId)).balance;
  const meter = await billing.begin(scope, "browser", null, "browser:not-created", { quantity: 600 });
  await meter.finish({ failed: true, notStarted: true });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, before);
  const completed = await billing.begin(scope, "search");
  await completed.finish({ quantity: 1 });
  await completed.finish({ failed: true, notStarted: true });
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.spent, 6);
});

for (const kind of ["code", "browser"] as const) test(`${kind} reservation rechecks plan revocation after an earlier feature precheck`, { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  await billing.grant(scope.ownerId, "plus", new Date(Date.now() + 86_400_000).toISOString(), "feature race fixture");
  await billing.assertFeature(scope.ownerId, kind);
  await billing.grant(scope.ownerId, "free", null, "revoke before provider dispatch");
  const before = (await billing.commerce.account(scope.ownerId)).balance;
  await assert.rejects(billing.begin(scope, kind, null, `revoked-${kind}`, { quantity: 1 }), { code: "PLAN_FEATURE_REQUIRED" });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, before);
  assert.equal((await pool.query("SELECT count(*)::integer n FROM mewa_credit_reservations")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::integer n FROM mewa_usage_events")).rows[0].n, 0);
});

test("tool reservation rechecks current catalog rights without changing credits or unrelated model usage", { skip: !url }, async t => {
  const { billing } = await fixture(t);
  await billing.grant(scope.ownerId, "plus", new Date(Date.now() + 86_400_000).toISOString(), "catalog race fixture");
  await billing.assertFeature(scope.ownerId, "code");
  const catalog = await billing.configuration.catalog();
  catalog.plans.plus.code = false;
  await billing.configuration.save({ ...catalog, reason: "disable code before dispatch" });
  const before = (await billing.commerce.account(scope.ownerId)).balance;
  await assert.rejects(billing.begin(scope, "code", null, "catalog-code", { quantity: 1 }), { code: "PLAN_FEATURE_REQUIRED" });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, before);
  const meter = await billing.begin({ ...scope, source: "background" }, "model", "fixture", "internal-model", modelBound(1));
  await meter.finish({ failed: true, notStarted: true });
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, before);
});

test("depleted accounts cannot launch Docker, Chromium or Browserbase and denied browser slots are released", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  await billing.grant(scope.ownerId, "plus", new Date(Date.now() + 86_400_000).toISOString(), "fixture paid grant");
  await billing.begin(scope, "model", "fixture", undefined, modelBound(3000));
  let spawns = 0, launches = 0, creates = 0;
  const runtime = createAgentRuntime({ billing, env: { MEWA_AGENT_CODE_ENABLED: "true" }, codeAvailable: true,
    spawn: () => { spawns++; throw new Error("must not run"); } });
  t.after(() => runtime.close());
  await assert.rejects(runtime.execute("run_code", { code: "print(1)" }, undefined, scope), { code: "CREDIT_INSUFFICIENT" });
  assert.equal(spawns, 0);
  const cipher = { seal: () => "unused", open: () => { throw new Error("unused"); } };
  const local = createBrowserWorker({ pool, billing, cipher, env: { MEWA_BROWSER_ENABLED: "true" },
    launch: async () => { launches++; throw new Error("must not run"); } });
  await local.initialize();
  t.after(() => local.close());
  const localResult = await local.execute("browser_open", { url: "https://example.com" }, scope);
  assert.equal(localResult.code, "CREDIT_INSUFFICIENT");
  assert.equal(launches, 0);
  const remote = createBrowserbaseWorker({ pool, billing, cipher, env: { MEWA_BROWSER_ENABLED: "true" }, browserbase: {
    configured: true, create: async () => { creates++; throw new Error("must not run"); }, release: async () => {},
    downloads: async () => [], download: async () => Buffer.alloc(0), deleteDownload: async () => {},
  } });
  await remote.initialize();
  t.after(() => remote.close());
  const remoteResult = await remote.runTask!(scope, async () => { throw new Error("must not run"); });
  assert.equal(remoteResult.code, "CREDIT_INSUFFICIENT");
  assert.equal(creates, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_browser_sessions WHERE status IN ('active','closing')")).rows[0].n, 0);
});

test("ambiguous browser creation retains its budget and slot instead of retrying the paid action", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  await billing.grant(scope.ownerId, "plus", new Date(Date.now() + 86_400_000).toISOString(), "fixture browser allowance");
  let creates = 0;
  const remote = createBrowserbaseWorker({ pool, billing, cipher: { seal: () => "unused", open: () => { throw new Error("unused"); } },
    env: { MEWA_BROWSER_ENABLED: "true", MEWA_BROWSER_MAX_SESSIONS: "1", MEWA_BROWSER_LIFETIME_SECONDS: "60" }, browserbase: {
      configured: true, create: async () => { creates++; throw new Error("provider response lost after create"); }, release: async () => {},
      downloads: async () => [], download: async () => Buffer.alloc(0), deleteDownload: async () => {},
    } });
  await remote.initialize(); t.after(() => remote.close());
  const first = await remote.runTask!(scope, async () => { throw new Error("must not run"); });
  assert.equal(first.closed, false);
  assert((await billing.commerce.account(scope.ownerId)).balance.reserved > 0);
  const second = await remote.runTask!(scope, async () => { throw new Error("must not run"); });
  assert.equal(second.code, "BROWSER_BUSY");
  assert.equal(creates, 1);
  assert.equal((await billing.unresolvedUsage(scope.ownerId)).length, 1);
});

test("commerce-disabled installations continue metering without reservation or model pricing requirements", { skip: !url }, async t => {
  const { billing } = await fixture(t, false);
  const meter = await billing.begin(scope, "model", "unknown-model", "legacy-receipt");
  await billing.begin(scope, "model", "unknown-model", "legacy-receipt");
  await meter.finish({ usage: { prompt_tokens: 10, completion_tokens: 2 } });
  await (await billing.begin(scope, "code")).finish({ quantity: 10000 });
  const data = await billing.overview(scope.ownerId);
  assert.equal(data.mode, "metering");
  assert.equal(data.commerce, undefined);
  assert.equal(data.totals.unpriced, 1);
  assert.equal(data.totals.credits, 1000);
});

test("enabling commerce preserves in-flight metering and reaps legacy browser receipts without charging the new allowance", { skip: !url }, async t => {
  const { billing: old, pool } = await fixture(t, false);
  const model = await old.begin(scope, "model", "fixture", "legacy-model-inflight");
  const search = await old.begin(scope, "search", null, "legacy-search-inflight");
  const code = await old.begin(scope, "code", null, "legacy-code-inflight");
  const sessions = [randomUUID(), randomUUID()];
  for (const session of sessions) await old.begin({ ...scope, source: "browser" }, "browser", null, `browser:${session}`);
  // Match the actual pre-commercial schema: old receipts had neither marker nor
  // priceSnapshot. The second browser receipt covers new explicit metering mode.
  await pool.query("UPDATE mewa_usage_events SET event=event-'billingMode' WHERE id=$1", [`browser:${sessions[0]}`]);
  const upgraded = createBillingService(pool, { ...rateEnv, MEWA_COMMERCE_ENABLED: "true" }, { paymentGateway: null });
  await upgraded.initialize();
  const before = (await upgraded.commerce.account(scope.ownerId)).balance;
  await model.finish({ usage: { prompt_tokens: 1000, completion_tokens: 2000 } });
  await search.finish({ quantity: 1 });
  await code.finish({ quantity: 20 });
  const remote = createBrowserbaseWorker({ pool, billing: upgraded,
    cipher: { seal: () => "unused", open: () => { throw new Error("unused"); } },
    env: { MEWA_BROWSER_ENABLED: "true", MEWA_BROWSER_MAX_SESSIONS: "1" }, browserbase: {
      configured: true, create: async () => { throw new Error("must not create a browser during reap"); },
      release: async () => { throw new Error("expired provider sessions need no release call"); },
      downloads: async () => [], download: async () => Buffer.alloc(0), deleteDownload: async () => {},
    } });
  await remote.initialize(); t.after(() => remote.close());
  const started = new Date(Date.now() - 120_000), ended = new Date(started.getTime() + 60_000);
  for (const session of sessions) {
    await pool.query("UPDATE mewa_usage_events SET started_at=$2::text::timestamptz,event=jsonb_set(event,'{startedAt}',to_jsonb($2::text)) WHERE id=$1", [`browser:${session}`, started.toISOString()]);
    await pool.query(`INSERT INTO mewa_browser_sessions(id,owner_id,agent_id,instance_id,status,url,lease_until,provider,remote_id)
      VALUES($1,$2,$3,$4,'active','about:blank',$5,'browserbase','legacy-provider-session')`, [session, scope.ownerId, scope.agentId, randomUUID(), ended]);
  }
  await remote.maintenance!();
  await remote.maintenance!();
  const receipts = (await pool.query("SELECT event FROM mewa_usage_events ORDER BY id")).rows.map(row => row.event);
  assert.equal(receipts.length, 5);
  assert(receipts.every(event => event.status === "measured" && event.billingMode === "metering"));
  assert.deepEqual(receipts.filter(event => event.kind === "browser").map(event => event.credits), [10, 10]);
  assert.deepEqual(receipts.filter(event => event.kind === "browser").map(event => event.quantity), [60, 60]);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_browser_sessions WHERE status IN ('active','closing')")).rows[0].n, 0);
  assert.deepEqual((await upgraded.commerce.account(scope.ownerId)).balance, before);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_reservations")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE kind='debit'")).rows[0].n, 0);
});

test("commerce receipts cannot bypass a missing reservation and their terminal update rolls back", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  for (const [index, removeField] of ["priceSnapshot", "billingMode"].entries()) {
    const id = `damaged-commerce-${index}`;
    const meter = await billing.begin(scope, "search", null, id);
    const event = (await pool.query("SELECT event FROM mewa_usage_events WHERE id=$1", [id])).rows[0].event;
    assert.equal(event.billingMode, "commerce"); assert.equal(event.priceSnapshot, null);
    await pool.query("DELETE FROM mewa_credit_reservations WHERE event_id=$1", [id]);
    await pool.query("UPDATE mewa_usage_events SET event=event-$2 WHERE id=$1", [id, removeField]);
    await assert.rejects(meter.finish({ quantity: 1 }), { code: "CREDIT_RESERVATION_MISSING" });
    assert.equal((await pool.query("SELECT event->>'status' status FROM mewa_usage_events WHERE id=$1", [id])).rows[0].status, "pending");
  }
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.spent, 0);
});

test("admin evidence resolves unknown holds using original prices, atomically audited and never twice", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  const meter = await billing.begin(scope, "model", "fixture", "reconcile-model", modelBound(10));
  await meter.finish({ failed: true });
  const changedRates = createBillingService(pool, { MEWA_COMMERCE_ENABLED: "true", MEWA_MODEL_RATES_JSON: JSON.stringify({ fixture: { input: 1000, cachedInput: 100, output: 1000, version: "new-price" } }) }, { paymentGateway: null });
  const listed = await changedRates.unresolvedUsage(scope.ownerId);
  assert.equal(listed[0].reservedCredits, 10);
  assert.equal(listed[0].reconcilable, true);
  const evidence = { reason: "供应商账单核实", evidence: "测试供应商 request-123 日志返回 1000 输入和 2000 输出" };
  const resolved = await changedRates.reconcileUsage(scope.ownerId, "reconcile-model", { ...evidence, usage: { prompt_tokens: 1000, completion_tokens: 2000 } }, "reviewer@example.test");
  assert.equal(resolved.credits, 3);
  assert.deepEqual((await billing.commerce.account(scope.ownerId)).balance, { granted: 200, reserved: 0, spent: 3, available: 197 });
  await assert.rejects(changedRates.reconcileUsage(scope.ownerId, "reconcile-model", { ...evidence, noCharge: true }), { code: "USAGE_RECONCILIATION_CONFLICT" });
  const audit = (await pool.query("SELECT * FROM mewa_usage_reconciliations")).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].operator, "reviewer@example.test");
  assert.equal(audit[0].previous_event.status, "unknown");
  assert.equal(audit[0].resolved_event.credits, 3);
});

test("reconciliation rejects missing evidence, live requests and amounts above reserve; stale no-charge can recover", { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  await billing.begin(scope, "search", null, "live-search");
  const evidence = { reason: "供应商账单核实", evidence: "供应商 request-456 已确认该请求没有发生任何计费" };
  await assert.rejects(billing.reconcileUsage(scope.ownerId, "live-search", { ...evidence, noCharge: true }), { code: "USAGE_STILL_RUNNING" });
  await pool.query("UPDATE mewa_usage_events SET event=jsonb_set(event,'{startedAt}',to_jsonb((now()-interval '25 hours')::text)),started_at=now()-interval '25 hours' WHERE id='live-search'");
  await assert.rejects(billing.reconcileUsage(scope.ownerId, "live-search", { ...evidence, evidence: "", noCharge: true }), { code: "USAGE_RECONCILIATION_INVALID" });
  await assert.rejects(billing.reconcileUsage(scope.ownerId, "live-search", { ...evidence, quantity: 2 }), { code: "USAGE_RECONCILIATION_OVER_LIMIT" });
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.reserved, 6);
  await billing.reconcileUsage(scope.ownerId, "live-search", { ...evidence, noCharge: true });
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.reserved, 0);
});

test("admin users, filters and analytics reflect purchased periods and renewals instead of stale manual plans", { skip: !url }, async t => {
  const { pool } = await fixture(t);
  await pool.query(`CREATE TABLE mewa_accounts(id text PRIMARY KEY,email text,payload jsonb);
    CREATE TABLE mewa_principals(id text PRIMARY KEY,name text,payload jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE mewa_messages(sender_id text,payload jsonb);`);
  for (const owner of [scope.ownerId, "free-owner"]) await pool.query("INSERT INTO mewa_accounts VALUES($1,$2,$3::jsonb)", [owner, `${owner}@example.test`, JSON.stringify({ createdAt: Date.now(), onboarded: true, ...(owner === scope.ownerId ? { registrationTrial: true } : {}) })]);
  const payments = new Map<string, PaymentResult>();
  const paymentGateway: PaymentGateway = {
    available: true, checkout: async order => ({ url: `https://example.test/pay/${order.id}` }), query: async id => payments.get(id) ?? null,
    close: async () => {}, verifyNotification: fields => payments.get(fields.order)!,
    refund: async input => ({ status: "succeeded", requestId: input.requestId, amountFen: input.amountFen, tradeNo: input.tradeNo }),
    queryRefund: async () => null, downloadBill: async date => ({ date, rows: [] }),
  };
  const billing = createBillingService(pool, { ...rateEnv, MEWA_COMMERCE_ENABLED: "true" }, { paymentGateway });
  const buy = async () => {
    const order = await billing.commerce.createOrder(scope.ownerId, { plan: "plus", requestId: randomUUID() });
    payments.set(order.outTradeNo, { outTradeNo: order.outTradeNo, tradeNo: `test_${order.id}`, amountFen: order.amountFen, status: "paid", paidAt: new Date().toISOString() });
    await billing.commerce.handleNotification({ order: order.outTradeNo });
    return billing.commerce.order(scope.ownerId, order.id);
  };
  const first = await buy(), renewed = await buy();
  const accounts = createAdminAccounts(pool, billing.configuration, billing.grant, true);
  const filters = { days: 30, page: 1, search: "", plan: "plus", activity: "all", sort: "new" };
  const list = await accounts.list(filters);
  assert.equal(list.total, 1);
  assert.equal(list.accounts[0].plan, "plus");
  assert.equal(list.accounts[0].assignedPlan, "plus");
  assert.equal(list.accounts[0].registrationTrial, false);
  assert.equal(list.accounts[0].expiresAt, renewed.period!.end);
  const detail = await accounts.detail(scope.ownerId, 30);
  assert.equal(detail.account.expiresAt, renewed.period!.end);
  assert.deepEqual((await accounts.analytics(30)).plans, [{ plan: "free", count: 1 }, { plan: "plus", count: 1 }, { plan: "pro", count: 0 }]);
  await assert.rejects(accounts.changePlan(scope.ownerId, { plan: "free", expiresAt: null, revision: 0, reason: "不能覆盖购买" }), { code: "PAID_PLAN_MANUAL_CONFLICT" });
  // The same database with commerce disabled retains the pre-commercial admin view.
  const legacy = createAdminAccounts(pool, billing.configuration, billing.grant);
  assert.equal((await legacy.list(filters)).total, 0);
  await billing.commerce.requestRefund(renewed.id, { requestId: randomUUID(), reason: "测试退还未使用续期" }, "help@mewa.site");
  assert.equal((await accounts.detail(scope.ownerId, 30)).account.expiresAt, first.period!.end);
  await billing.commerce.requestRefund(first.id, { requestId: randomUUID(), reason: "测试退还未使用周期" }, "help@mewa.site");
  assert.equal((await accounts.list(filters)).total, 0);
  assert.equal((await accounts.detail(scope.ownerId, 30)).account.plan, "pro");
  assert.equal((await accounts.detail(scope.ownerId, 30)).account.registrationTrial, true);
});

for (const enabled of [true, false]) test(`admin trial views match actual rights, expiry and overrides without issuing credits (commerce=${enabled})`, { skip: !url }, async t => {
  const { pool, billing } = await fixture(t, enabled);
  await pool.query(`CREATE TABLE mewa_accounts(id text PRIMARY KEY,email text,payload jsonb);
    CREATE TABLE mewa_principals(id text PRIMARY KEY,name text,payload jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE mewa_messages(sender_id text,payload jsonb);`);
  const start = Date.now() - 86_400_000;
  const owners = ['projected', 'persisted', 'expired', 'refunded', 'manual-free', 'manual-plus', 'expired-manual', 'legacy'];
  for (const owner of owners) await pool.query('INSERT INTO mewa_accounts VALUES($1,$2,$3)', [owner, `${owner}@example.test`, {
    createdAt: owner === 'expired' ? Date.now() - 8 * 86_400_000 : start,
    onboarded: owner !== 'projected', ...(owner === 'legacy' ? {} : { registrationTrial: true }),
  }]);
  await billing.commerce.account('persisted');
  await billing.commerce.account('refunded');
  await pool.query("UPDATE mewa_credit_periods SET status='refunded' WHERE id='registration:refunded'");
  await billing.grant('manual-free', 'free', null, 'fixture explicit free override');
  await billing.grant('manual-plus', 'plus', new Date(Date.now() + 30 * 86_400_000).toISOString(), 'fixture Plus override');
  await billing.grant('expired-manual', 'plus', new Date(Date.now() + 86_400_000).toISOString(), 'fixture expired override');
  await pool.query("UPDATE mewa_billing_accounts SET expires_at=now()-interval '1 second' WHERE owner_id='expired-manual'");
  const accounts = createAdminAccounts(pool, billing.configuration, billing.grant, enabled);
  const filters = { days: 30, page: 1, search: '', plan: 'all', activity: 'all', sort: 'new' };
  const count = async () => (await pool.query('SELECT (SELECT count(*) FROM mewa_credit_periods)::int periods,(SELECT count(*) FROM mewa_credit_ledger)::int ledger')).rows[0];
  const before = await count();
  const list = await accounts.list(filters);
  for (const owner of owners) {
    const actual = await billing.commerce.readAccount(owner);
    const row = list.accounts.find(a => a.id === owner)!;
    assert.equal(row.plan, actual.plan, owner);
    assert.equal(row.registrationTrial, actual.registrationTrial, owner);
    assert.equal(row.expiresAt, actual.expiresAt, owner);
    assert.deepEqual((await accounts.detail(owner, 30)).account, row);
  }
  const projected = list.accounts.find(a => a.id === 'projected')!;
  assert.equal(projected.plan, 'pro');
  assert.equal(projected.assignedPlan, 'pro');
  assert.equal(projected.expiresAt, new Date(start + 7 * 86_400_000).toISOString());
  assert.equal((await accounts.list({ ...filters, plan: 'pro' })).total, 3);
  assert.deepEqual((await accounts.analytics(30)).plans, [{ plan: 'free', count: 4 }, { plan: 'plus', count: 1 }, { plan: 'pro', count: 3 }]);
  assert.deepEqual(await count(), before);
  // Never renew an existing trial from the registration marker after its stored expiry.
  await pool.query("UPDATE mewa_credit_periods SET starts_at=now()-interval '8 days',ends_at=now()-interval '1 second' WHERE id='registration:persisted'");
  const expired = (await accounts.detail('persisted', 30)).account;
  assert.equal(expired.plan, 'free');
  assert.equal(expired.registrationTrial, false);
  assert.equal((await accounts.list({ ...filters, plan: 'pro' })).total, 2);
});


for (const protocol of ['chat-completions', 'responses'] as const) for (const compactHistory of [false, true]) test(`${protocol} insufficient admission adapts ${compactHistory ? 'old context' : 'output'} before its only physical request`, { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  const seed = createSeed(), source = { id: 'budget-source', senderId: 'me', conversationId: 'direct-corn', text: 'Keep the current request', createdAt: new Date().toISOString(), reactions: {} };
  const history = compactHistory ? [
    { ...source, id: 'old', text: 'OLD_HISTORY '.repeat(1500) },
    { ...source, id: 'recent-one', text: 'Keep the correction' },
    { ...source, id: 'recent-two', text: 'Keep the latest constraints' },
  ] : [];
  const ctx = { usageScope: scope, agent: seed.principals.find(p => p.id === 'corn')!, conversation: seed.conversations.find(c => c.id === 'direct-corn')!, principals: seed.principals, messages: [...history, source], source };
  const requests: any[] = [], holds: number[] = [], bounds: { inputTokens: number; outputTokens: number }[] = [];
  const originalBegin = billing.begin;
  billing.begin = async (...args) => { const meter = await originalBegin(...args); bounds.push(args[4] as { inputTokens: number; outputTokens: number }); return meter; };
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    holds.push((await billing.commerce.account(scope.ownerId)).balance.reserved);
    if (protocol === 'responses') return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 100 }, output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '预算内完成回复。' }] }] } }) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    return new Response(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 100 }, choices: [{ finish_reason: 'stop', message: { content: '预算内完成回复。' } }] }), { headers: { 'Content-Type': 'application/json' } });
  });
  const provider = createReplyProvider({ baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'fixture', outputMaxTokens: 16_384, protocol }, billing);
  await provider.generate(ctx);
  const first = requests[0], input = bounds[0].inputTokens;
  const available = compactHistory ? (input - 500 + 1024) / 1000 : (input + 2048) / 1000;
  await pool.query('UPDATE mewa_credit_periods SET spent_micro=granted_micro-$2 WHERE owner_id=$1', [scope.ownerId, Math.round(available * 1e6)]);
  assert.equal(await provider.generate(ctx), '预算内完成回复。');
  assert.equal(requests.length, 2, 'declined preflight must not dispatch or create receipts');
  assert(holds[1] <= available);
  const second = requests[1], maxKey = protocol === 'responses' ? 'max_output_tokens' : 'max_tokens';
  assert(second[maxKey] >= 1024 && second[maxKey] < first[maxKey]);
  const firstMessages = first.messages ?? first.input, secondMessages = second.messages ?? second.input;
  if (compactHistory) {
    assert(!JSON.stringify(secondMessages).includes('OLD_HISTORY'));
    for (const text of ['Keep the correction', 'Keep the latest constraints', 'Keep the current request']) assert(JSON.stringify(secondMessages).includes(text));
  } else { assert.deepEqual(secondMessages.slice(1), firstMessages.slice(1)); const normalize = (m: unknown) => JSON.stringify(m).replace(/\d{4}-\d{2}-\d{2}T[^。]+/, 'CLOCK'); assert.equal(normalize(secondMessages[0]), normalize(firstMessages[0])); }
  assert.equal((await pool.query('SELECT count(*)::int n FROM mewa_usage_events')).rows[0].n, 2);
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.reserved, 0);
});

test('task-budget rejection after model admission releases the undispatched hold with a zero receipt', { skip: !url }, async t => {
  const { billing } = await fixture(t); const seed = createSeed();
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not dispatch'); });
  const ctx = { usageScope: scope, agent: seed.principals.find(p => p.id === 'corn')!, conversation: seed.conversations.find(c => c.id === 'direct-corn')!, principals: seed.principals, messages: [],
    source: { id: 'no-dispatch', senderId: 'me', conversationId: 'direct-corn', text: '你好', createdAt: new Date().toISOString(), reactions: {} },
    budget: { reserve: async () => { throw new Error('task budget exhausted'); } } };
  await assert.rejects(createReplyProvider({ baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'fixture' }, billing).generate(ctx), /task budget exhausted/);
  assert.equal(calls, 0); const overview = await billing.overview(scope.ownerId);
  assert.equal(overview.commerce!.balance.reserved, 0); assert.equal(overview.commerce!.balance.spent, 0);
  assert.equal(overview.events[0].status, 'measured'); assert.equal(overview.events[0].credits, 0);
});


test('a concurrent hold between adaptive admissions is rechecked and never dispatches using a stale balance', { skip: !url }, async t => {
  const { billing, pool } = await fixture(t); const seed = createSeed();
  await billing.commerce.account(scope.ownerId);
  await pool.query('UPDATE mewa_credit_periods SET spent_micro=granted_micro-15000000 WHERE owner_id=$1', [scope.ownerId]);
  const original = billing.begin; let admissions = 0, calls = 0;
  billing.begin = async (...args) => {
    if (++admissions === 2) await original(scope, 'model', 'fixture', 'concurrent-hold', modelBound(14.99));
    return original(...args);
  };
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not dispatch'); });
  const ctx = { usageScope: scope, agent: seed.principals.find(p => p.id === 'corn')!, conversation: seed.conversations.find(c => c.id === 'direct-corn')!, principals: seed.principals, messages: [],
    source: { id: 'concurrent-source', senderId: 'me', conversationId: 'direct-corn', text: '你好', createdAt: new Date().toISOString(), reactions: {} } };
  await assert.rejects(createReplyProvider({ baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'fixture', outputMaxTokens: 16_384 }, billing).generate(ctx), { code: 'CREDIT_INSUFFICIENT' });
  assert.equal(admissions, 2); assert.equal(calls, 0);
  assert.equal((await billing.commerce.account(scope.ownerId)).balance.reserved, 14.99);
  assert.equal((await pool.query('SELECT count(*)::int n FROM mewa_usage_events')).rows[0].n, 1);
});
