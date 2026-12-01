import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBillingService,
  normalizeModelUsage,
  modelRates,
  priceModel,
  affordableModelReservation,
  assertSchedulePlan,
  billingPeriod,
} from "./billing.js";
import { createReplyProvider } from "./provider.js";
import { createMewaServer } from "./app.js";
import { createSeed } from "./seed.js";
import { createAgentRuntime } from "./agent-runtime.js";
import { createBrowserWorker, type BrowserWorkerOptions } from "./browser-worker.js";
import type { UsageScope } from "../src/billing-types.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const scope: UsageScope = {
  ownerId: "owner-a",
  agentId: "agent-a",
  conversationId: "chat-a",
  runId: "run-a",
  source: "chat",
};
const usage = {
  prompt_tokens: 20000,
  completion_tokens: 2000,
  prompt_tokens_details: { cached_tokens: 5000 },
  completion_tokens_details: { reasoning_tokens: 500 },
};
const env = {
  MEWA_MODEL_RATES_JSON: JSON.stringify({
    fixture: { input: 2, cachedInput: 0.2, output: 8, version: "fixture-v1" },
  }),
};
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url });
  const schema = `billing_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const billing = createBillingService(pool, env);
  await billing.initialize();
  return { billing, pool };
}

test("actual model usage rejects missing, invalid and contradictory counts and never adds subsets twice", () => {
  for (const invalid of [
    undefined,
    {},
    { prompt_tokens: 1 },
    { prompt_tokens: -1, completion_tokens: 2 },
    { prompt_tokens: 2.5, completion_tokens: 1 },
    { prompt_tokens: "1", completion_tokens: 2 },
    {
      prompt_tokens: 2,
      completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 3 },
    },
    {
      prompt_tokens: 2,
      completion_tokens: 1,
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  ])
    assert.equal(normalizeModelUsage(invalid), null);
  const normalized = normalizeModelUsage(usage)!;
  assert.deepEqual(normalized, {
    inputTokens: 20000,
    cachedInputTokens: 5000,
    outputTokens: 2000,
    reasoningTokens: 500,
  });
  assert.equal(priceModel(normalized, modelRates(env).fixture), 4.7);
  assert.equal(priceModel(normalized), null);
  assert.deepEqual(normalizeModelUsage({ input_tokens: 0, output_tokens: 0 }), {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: null,
  });
  assert.throws(() =>
    modelRates({ MEWA_MODEL_RATES_JSON: '{"m":{"input":-1}}' }),
  );
});

test('Responses cache writes are separate subsets and are not silently priced as ordinary input', () => {
  assert.equal(normalizeModelUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 80 })?.cachedInputTokens, 80);
  const raw = { input_tokens: 1000, output_tokens: 100, input_tokens_details: {
    cached_tokens: 200, cache_write_tokens: 300, cache_write_tokens_details: { ttl_30m_tokens: 100, ttl_12h_tokens: 200 },
  } };
  const parsed = normalizeModelUsage(raw)!;
  const rate = { input: 1, cachedInput: 0.05, output: 5, cacheWrite30m: 1.25, cacheWrite12h: 2.5, version: 'fixture' };
  assert.equal(parsed.cacheWriteTokens, 300);
  assert.equal(priceModel(parsed, rate), 0.1635);
  assert.equal(priceModel(parsed, { input: 1, cachedInput: 0.05, output: 5, version: 'fixture' }), null);
  assert.equal(normalizeModelUsage({ ...raw, input_tokens: 400 }), null);
  assert.equal(normalizeModelUsage({ ...raw, input_tokens_details: { ...raw.input_tokens_details, cache_write_tokens: 299 } }), null);
  assert.equal(priceModel(normalizeModelUsage({ input_tokens: 1000, output_tokens: 0, input_tokens_details: { cache_write_tokens: 100 } })!, rate), null);
});

test("Shanghai billing month and plan schedule boundaries are explicit", () => {
  assert.equal(
    billingPeriod(new Date("2026-10-31T15:59:59Z")).start,
    "2026-09-30T16:00:00.000Z",
  );
  assert.equal(
    billingPeriod(new Date("2026-10-31T16:00:00Z")).start,
    "2026-10-31T16:00:00.000Z",
  );
  assertSchedulePlan("free", 0, 1440);
  assertSchedulePlan("plus", 4, 60);
  assertSchedulePlan("pro", 29, 5);
  assert.throws(() => assertSchedulePlan("free", 1), {
    code: "PLAN_SCHEDULE_LIMIT",
  });
  assert.throws(() => assertSchedulePlan("plus", 0, 59), {
    code: "PLAN_SCHEDULE_INTERVAL",
  });
});

test(
  "durable metering is idempotent, owner isolated, paginated and distinguishes unknown/unpriced from zero",
  { skip: !url },
  async (t) => {
    const { billing, pool } = await fixture(t);
    const meter = await billing.begin(
      scope,
      "model",
      "fixture",
      "physical-call",
    );
    await Promise.all(Array.from({ length: 5 }, () => meter.finish({ usage })));
    await (await billing.begin(scope, "model", "other")).finish({ usage });
    await (
      await billing.begin(scope, "model", "fixture")
    ).finish({ failed: true });
    await billing.begin(scope, "browser", null, "browser:pending");
    await (
      await billing.begin({ ...scope, ownerId: "owner-b" }, "search")
    ).finish({ quantity: 999 });
    let data = await billing.overview(scope.ownerId);
    assert.equal(data.totals.inputTokens, 40000);
    assert.equal(data.totals.outputTokens, 4000);
    assert.equal(data.totals.credits, 4.7);
    assert.equal(data.totals.unpriced, 1);
    assert.equal(data.totals.unknown, 2);
    assert.equal(data.totals.searchCalls, 0);
    const restarted = createBillingService(pool, env);
    assert.deepEqual(
      (await restarted.overview(scope.ownerId)).totals,
      data.totals,
    );
    for (let i = 0; i < 35; i++)
      await (await billing.begin(scope, "search")).finish({ quantity: 1 });
    data = await billing.overview(scope.ownerId);
    assert.equal(data.events.length, 30);
    assert.equal(data.hasMore, true);
    const page = await billing.overview(scope.ownerId, data.nextCursor!);
    assert.equal(page.events.length, 9);
    assert.equal(
      new Set([...data.events, ...page.events].map((e) => e.id)).size,
      39,
    );
    assert.equal(
      (await billing.overview("owner-b", data.nextCursor!)).events.every(
        (e) => e.ownerId === "owner-b",
      ),
      true,
    );
    await assert.rejects(billing.overview(scope.ownerId, "invalid"), {
      code: "USAGE_CURSOR_INVALID",
    });
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM mewa_usage_events WHERE id=$1",
          ["physical-call"],
        )
      ).rows[0].n,
      1,
    );
  },
);

test(
  "paid grants are audited, expire to Free, and resource entitlements cannot be bought through usage APIs",
  { skip: !url },
  async (t) => {
    const { billing, pool } = await fixture(t);
    await assert.rejects(billing.assertFeature("person", "browser"), {
      code: "PLAN_FEATURE_REQUIRED",
    });
    await billing.grant(
      "person",
      "pro",
      new Date(Date.now() + 86400000).toISOString(),
      "test grant",
    );
    assert.equal(
      (await billing.assertFeature("person", "background"))
        .backgroundConcurrency,
      3,
    );
    await pool.query(
      "UPDATE mewa_billing_accounts SET expires_at=now()-interval '1 second' WHERE owner_id='person'",
    );
    assert.equal((await billing.account("person")).plan, "free");
    await assert.rejects(billing.assertFeature("person", "code"), {
      code: "PLAN_FEATURE_REQUIRED",
    });
    assert.equal(
      (await pool.query("SELECT count(*)::int n FROM mewa_billing_grants"))
        .rows[0].n,
      1,
    );
    await assert.rejects(billing.grant("person", "plus", null, "invalid"));
  },
);

test(
  "every model round records supplier usage, including tool rounds and missing usage; failed settlement does not repeat model work",
  { skip: !url },
  async (t) => {
    const { billing, pool } = await fixture(t);
    let calls = 0;
    const gateway = createServer(async (_req, res) => {
      calls++;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          usage: calls === 3 ? undefined : usage,
          choices: [
            {
              finish_reason: calls === 1 ? "tool_calls" : "stop",
              message:
                calls === 1
                  ? {
                      tool_calls: [
                        {
                          id: "tool1",
                          type: "function",
                          function: {
                            name: "display_expression",
                            arguments: '{"state":"happy"}',
                          },
                        },
                      ],
                    }
                  : { content: "这是一条完整回复。" },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      gateway.listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      gateway.closeAllConnections();
      gateway.close();
    });
    const port = (gateway.address() as { port: number }).port;
    const provider = createReplyProvider(
      {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-only",
        model: "fixture",
      },
      billing,
    );
    const seed = createSeed(),
      conversation = seed.conversations.find((c) => c.id === "direct-corn")!,
      agent = seed.principals.find((p) => p.id === "corn")!;
    const context = {
      usageScope: scope,
      agent,
      conversation,
      principals: seed.principals,
      source: {
        id: "source",
        senderId: "owner-a",
        conversationId: conversation.id,
        text: "你好",
        createdAt: new Date().toISOString(),
        reactions: {},
      },
      messages: [],
    };
    assert.match(await provider.generate(context), /完整回复/);
    assert.equal(calls, 2);
    let data = await billing.overview(scope.ownerId);
    assert.equal(data.totals.inputTokens, 40000);
    assert.equal(data.totals.credits, 9.4);
    await provider.generate(context);
    data = await billing.overview(scope.ownerId);
    assert.equal(data.totals.unknown, 1);
    await pool.query(
      `CREATE FUNCTION reject_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture receipt failure'; END $$; CREATE TRIGGER reject_receipt BEFORE UPDATE ON mewa_usage_events FOR EACH ROW EXECUTE FUNCTION reject_receipt()`,
    );
    await provider.generate(context);
    assert.equal(calls, 4);
    assert.equal((await billing.overview(scope.ownerId)).totals.unknown, 2);
    assert.doesNotMatch(JSON.stringify(data.events), /test-only|你好|完整回复/);
  },
);

test(
  "authenticated billing API ignores spoofed payer and applies Free schedule limits before mutation",
  { skip: !url },
  async (t) => {
    const { billing } = await fixture(t);
    const folder = mkdtempSync(join(tmpdir(), "mewa-billing-app-"));
    let code = "";
    const app = createMewaServer({
      dataFile: join(folder, "db.json"),
      billing,
      auth: {
        secret: "test-only-billing-secret-long-enough",
        sendCode: async (_email, value) => {
          code = value;
        },
      },
    });
    await new Promise<void>((resolve) =>
      app.httpServer.listen(0, "127.0.0.1", resolve),
    );
    t.after(async () => {
      await app.close();
      rmSync(folder, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${(app.httpServer.address() as { port: number }).port}`;
    let cookie = "";
    async function api(path: string, body?: unknown) {
      const response = await fetch(`${base}/api${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { response, data: await response.json() };
    }
    assert.equal((await api("/billing")).response.status, 401);
    const challenge = await api("/auth/code", {
      email: "billing@example.test",
    });
    const verified = await api("/auth/verify", {
      challengeId: challenge.data.challengeId,
      code,
    });
    cookie = verified.response.headers.get("set-cookie")!.split(";")[0];
    await api("/auth/onboard", {
      name: "Billing user",
      avatar: "/avatars/onboard-1.svg",
      agent: { name: "Test", avatar: "/avatars/corn.png" },
    });
    const bootstrap = (await api("/bootstrap")).data;
    const owner = bootstrap.principals.find((p: any) => p.kind === "human"),
      agent = bootstrap.principals.find((p: any) => p.kind === "agent");
    await (
      await billing.begin({ ...scope, ownerId: owner.id }, "search")
    ).finish({ quantity: 1 });
    await (
      await billing.begin({ ...scope, ownerId: "foreign" }, "search")
    ).finish({ quantity: 123 });
    const overview = await api("/billing?actorId=foreign");
    assert.equal(overview.data.totals.searchCalls, 1);
    assert.match(overview.response.headers.get("cache-control")!, /no-store/);
    assert.equal((await api("/billing", { plan: "pro" })).response.status, 404);
    const input = {
      title: "每日检查",
      prompt: "检查工作进展",
      schedule: { kind: "interval", minutes: 60, timezone: "Asia/Shanghai" },
    };
    assert.equal(
      (await api(`/agents/${agent.id}/schedules`, input)).data.code,
      "PLAN_SCHEDULE_INTERVAL",
    );
    input.schedule.minutes = 1440;
    assert.equal(
      (await api(`/agents/${agent.id}/schedules`, input)).response.status,
      201,
    );
    assert.equal(
      (await api(`/agents/${agent.id}/schedules`, input)).data.code,
      "PLAN_SCHEDULE_LIMIT",
    );
    await billing.grant(
      owner.id,
      "plus",
      new Date(Date.now() + 86400000).toISOString(),
      "test",
    );
    input.schedule.minutes = 60;
    assert.equal(
      (await api(`/agents/${agent.id}/schedules`, input)).response.status,
      201,
    );
  },
);

test(
  "search meter records completed calls without leaking queries and code entitlement blocks dispatch",
  { skip: !url },
  async (t) => {
    const { billing } = await fixture(t);
    let requests = 0,
      spawns = 0;
    const runtime = createAgentRuntime({
      billing,
      env: {
        MEWA_AGENT_SEARCH_PROVIDER: "brave",
        MEWA_BRAVE_SEARCH_API_KEY: "test-key",
      },
      lookup: async () => [{ address: "8.8.8.8", family: 4 }],
      request: async () => {
        requests++;
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from('{"web":{"results":[]}}'),
        };
      },
      spawn: () => {
        spawns++;
        throw new Error("must not run");
      },
    });
    t.after(() => runtime.close());
    await runtime.execute(
      "web_search",
      { query: "private query" },
      undefined,
      scope,
    );
    assert.equal(requests, 1);
    assert.equal((await billing.overview(scope.ownerId)).totals.searchCalls, 1);
    await assert.rejects(
      runtime.execute("run_code", { code: "print(1)" }, undefined, scope),
      { code: "PLAN_FEATURE_REQUIRED" },
    );
    assert.equal(spawns, 0);
    assert.doesNotMatch(
      JSON.stringify((await billing.overview(scope.ownerId)).events),
      /private query|test-key/,
    );
  },
);

test(
  "shared database enforces per-account background concurrency across workers and denies Free submissions",
  { skip: !url, timeout: 30000 },
  async (t) => {
    const { createAgentTaskQueue } = await import("./agent-task-queue.js");
    const admin = new Pool({ connectionString: url });
    const schema = `bill_cc_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    const connection = new URL(url!);
    connection.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new Pool({ connectionString: connection.href, max: 16 });
    const billing = createBillingService(pool);
    await billing.initialize();
    for (const [owner, plan] of [
      ["paid-plus", "plus"],
      ["paid-pro", "pro"],
    ] as const)
      await billing.grant(
        owner,
        plan,
        new Date(Date.now() + 86400000).toISOString(),
        "concurrency fixture",
      );
    const active = new Map<string, number>(),
      peak = new Map<string, number>();
    let releasePro!: () => void;
    const proOverlap = new Promise<void>(resolve => { releasePro = resolve; });
    const provider = {
      mode: "openai-compatible" as const,
      async generate(context: import("./provider.js").ReplyContext) {
        const owner = context.agent.ownerId!;
        active.set(owner, (active.get(owner) ?? 0) + 1);
        peak.set(owner, Math.max(peak.get(owner) ?? 0, active.get(owner)!));
        if (owner === "paid-pro") {
          // Establish overlap explicitly; slow CI claims need not fit in 220 ms.
          if (active.get(owner) === 3) releasePro();
          await proOverlap;
        } else await new Promise((resolve) => setTimeout(resolve, 220));
        active.set(owner, active.get(owner)! - 1);
        return "已完成";
      },
    };
    const options = {
      pool,
      connectionString: connection.href,
      billing,
      provider,
      env: { MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs` },
    };
    const first = createAgentTaskQueue(options),
      second = createAgentTaskQueue(options);
    try {
      await first.initialize();
      await second.initialize();
      const snapshot = (owner: string) => {
        const seed = createSeed(),
          agent = {
            ...seed.principals.find((p) => p.id === "corn")!,
            ownerId: owner,
          };
        const conversation = {
          ...seed.conversations.find((c) => c.id === "direct-corn")!,
          memberIds: [owner, agent.id],
        };
        return {
          agent,
          conversation,
          source: {
            id: randomUUID(),
            senderId: owner,
            conversationId: conversation.id,
            text: "执行一个独立任务",
            createdAt: new Date().toISOString(),
            reactions: {},
          },
          principals: [],
          messages: [],
          identity: {
            mainPrompt: "",
            soul: "",
            memory: "",
            revision: 1,
            memoryUpdatedAt: null,
            updatedAt: new Date().toISOString(),
          },
        };
      };
      const submit = (owner: string) => {
        const data = snapshot(owner);
        return first.submit(
          {
            ownerId: owner,
            agentId: data.agent.id,
            conversationId: data.conversation.id,
            runId: randomUUID(),
          },
          data,
          "执行一个独立任务",
          randomUUID(),
        );
      };
      await assert.rejects(submit("free-owner"), {
        code: "PLAN_FEATURE_REQUIRED",
      });
      const jobs = [];
      for (const owner of [
        "paid-pro",
        "paid-pro",
        "paid-pro",
        "paid-plus",
        "paid-plus",
        "paid-plus",
      ])
        jobs.push(await submit(owner));
      await first.startWorkers();
      await second.startWorkers();
      const deadline = Date.now() + 20000;
      while (
        (
          await pool.query(
            "SELECT count(*)::int n FROM mewa_agent_tasks WHERE status='completed'",
          )
        ).rows[0].n < jobs.length
      ) {
        assert(Date.now() < deadline, "jobs did not finish");
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      assert.equal(peak.get("paid-plus"), 1);
      assert.equal(peak.get("paid-pro"), 3);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int n FROM mewa_agent_tasks WHERE owner_id='free-owner'",
          )
        ).rows[0].n,
        0,
      );
    } finally {
      releasePro();
      await first.close();
      await second.close();
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test('malformed successful HTTP responses retain measured tokens but record a failed model outcome', { skip: !url }, async t => {
  const { billing } = await fixture(t);
  let payload: unknown;
  const gateway = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(payload)); });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const provider = createReplyProvider({ baseUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`, apiKey: 'test-only', model: 'fixture' }, billing);
  const seed = createSeed(), conversation = seed.conversations.find(c => c.id === 'direct-corn')!, agent = seed.principals.find(p => p.id === 'corn')!;
  const context = { usageScope: scope, agent, conversation, principals: seed.principals, messages: [], source: { id: 'malformed-response', senderId: scope.ownerId, conversationId: conversation.id, text: 'hello', createdAt: new Date().toISOString(), reactions: {} } };
  const malformed = [
    { usage },
    { usage, choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [] } }] },
    { usage, choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'broken', type: 'function', function: { name: 'display_expression', arguments: {} } }] } }] },
    { usage, choices: [{ finish_reason: 'stop', message: { content: '' } }] },
    { usage, choices: [{ finish_reason: 'length', message: { content: 'truncated' } }] },
  ];
  for (payload of malformed) await assert.rejects(provider.generate(context));
  const result = await billing.overview(scope.ownerId);
  assert.equal(result.events.length, malformed.length);
  assert.equal(result.totals.inputTokens, malformed.length * usage.prompt_tokens);
  assert(result.events.every(event => event.status === 'measured' && event.outcome === 'failed'));
});

test('legacy schedule reconciliation waits for plan lookup and rejects stale requests without pausing valid schedules', { skip: !url }, async t => {
  const { billing } = await fixture(t);
  const { createAgentWorkspaceService } = await import('./agent-workspace.js');
  const express = (await import('express')).default;
  const db = createSeed(), agent = db.principals.find(p => p.id === 'corn')!;
  const now = Date.now();
  const service = createAgentWorkspaceService({ db, billing, managedBackground: true, now: () => now, actor: () => db.principals.find(p => p.id === agent.ownerId)!, commit: () => {}, capacity: () => true, execute: async () => ({ text: '', failed: false }), deliver: () => {} });
  t.after(() => service.close());
  const state = service.workspace(agent);
  state.schedules.push({ id: 'valid-existing', agentId: agent.id, title: 'valid', prompt: 'remind me', schedule: { kind: 'interval', minutes: 1440, timezone: 'Asia/Shanghai' }, status: 'active', nextRunAt: new Date(now + 86400000).toISOString(), lastRunAt: null, lastRunStatus: null, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), revision: 1, running: false });
  const addLegacy = (id: string, minutes: number) => state.approvals.push({ id, agentId: agent.id, kind: 'create_schedule', title: id, summary: 'pending', status: 'pending', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86400000).toISOString(), decidedAt: null, proposal: { title: id, prompt: 'remind me', schedule: { kind: 'interval', minutes, timezone: 'Asia/Shanghai' } }, runId: id });
  addLegacy('over-limit', 1440);
  service.start();
  assert.equal(state.approvals[0].status, 'pending');
  assert.equal(state.schedules.length, 1);
  const app = express(); service.register(app);
  const server = createServer(app); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/agents/${agent.id}/workspace`);
  assert.equal(response.status, 200); await response.json();
  assert.equal(state.approvals[0].status, 'expired');
  assert.match(state.approvals[0].summary, /数量已达上限/);
  assert.equal(state.schedules.length, 1);
  assert.equal(state.schedules[0].status, 'active');
  assert.equal(state.toolResults['over-limit:create_schedule'].created, false);
  state.schedules[0].status = 'paused';
  addLegacy('too-frequent', 5);
  await service.tick();
  assert.equal(state.approvals[1].status, 'expired');
  assert.match(state.approvals[1].summary, /执行频率/);
  await billing.grant(agent.ownerId!, 'plus', new Date(now + 86400000).toISOString(), 'eligible migration fixture');
  addLegacy('eligible', 60);
  await service.tick(); await service.tick();
  assert.equal(state.approvals[2].status, 'approved');
  assert.equal(state.schedules.length, 2);
  assert.equal(state.schedules[1].title, 'eligible');
});

test("browser launch failures and cancellation keep measured duration without reporting success", { skip: !url }, async (t) => {
  const { billing, pool } = await fixture(t);
  await billing.grant(scope.ownerId, "pro", new Date(Date.now() + 86400000).toISOString(), "browser metering regression");
  for (const failure of ["navigation", "snapshot", "cancel", "context", "disconnect", "none"] as const) {
    const controller = new AbortController();
    let disconnected: (() => void) | undefined;
    let closed = 0;
    const page = {
      on() {},
      async goto() {
        await new Promise(resolve => setTimeout(resolve, 10));
        if (failure === "cancel") controller.abort();
        if (failure === "disconnect") disconnected?.();
        if (failure === "navigation" || failure === "disconnect") throw new Error("browser failed");
      },
      frames: () => [],
      locator: () => ({ innerText: async () => "Browser fixture" }),
      url: () => "https://example.com/",
      async title() { if (failure === "snapshot") throw new Error("snapshot failed"); return "Browser fixture"; },
    };
    const browser = {
      async close() { closed++; disconnected?.(); },
      on(_name: string, listener: () => void) { disconnected = listener; },
      async newContext() {
        if (failure === "context") throw new Error("context failed");
        return { setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, route: async () => {}, routeWebSocket: async () => {}, newPage: async () => page };
      },
    };
    const worker = createBrowserWorker({
      pool, billing, cipher: { seal: () => "unused", open: () => { throw new Error("unused"); } },
      env: { MEWA_BROWSER_ENABLED: "true" },
      launch: (async () => browser) as unknown as BrowserWorkerOptions["launch"],
    });
    await worker.initialize();
    try {
      const runId = `browser-${failure}`;
      const result = await worker.execute("browser_open", { url: "https://example.com/" }, { ...scope, runId, signal: controller.signal });
      if (failure === "none") {
        assert.equal(result.error, undefined);
        assert.equal((await worker.execute("browser_close", { sessionId: result.sessionId }, scope)).closed, true);
      } else assert.equal(result.code, failure === "cancel" ? "CANCELLED" : "BROWSER_FAILED");
      assert.equal(closed, 1, failure);
      const events = (await billing.overview(scope.ownerId)).events.filter(event => event.runId === runId);
      assert.equal(events.length, 1, failure);
      const event = events[0];
      assert.equal(event.status, "measured", failure);
      assert.equal(event.outcome, failure === "none" ? "success" : "failed", failure);
      assert.equal(typeof event.quantity, "number");
      assert(event.quantity! >= 0);
      if (failure !== "context") assert(event.quantity! > 0);
      assert.equal(event.credits, Math.round((event.quantity! / 6) * 1e6) / 1e6);
      // A duplicate default-success close must not rewrite a failed terminal receipt.
      await billing.finishBrowser(scope.ownerId, event.id.slice("browser:".length));
      assert.deepEqual((await billing.overview(scope.ownerId)).events.find(item => item.id === event.id), event);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_browser_sessions WHERE status='active'")).rows[0].n, 0);
    } finally { await worker.close(); }
  }
});

test('registration trial grants Pro entitlements in metering mode too, with the original expiry', { skip: !url }, async t => {
  const { billing, pool } = await fixture(t);
  await pool.query('CREATE TABLE mewa_accounts(id text PRIMARY KEY,payload jsonb)');
  const createdAt = Date.now() - 86400000;
  await pool.query('INSERT INTO mewa_accounts VALUES($1,$2)', ['trial-owner', JSON.stringify({ registrationTrial: true, createdAt })]);
  const rights = await billing.entitlements('trial-owner');
  assert.equal(rights.plan, 'pro');
  assert.equal(rights.expiresAt, new Date(createdAt + 7 * 86400000).toISOString());
  const overview = await billing.overview('trial-owner');
  assert.equal(overview.registrationTrial, true);
  assert.equal(overview.mode, 'metering');
});


test("affordable model bounds retain worst-case cache-write pricing and never exceed remaining microcredits", () => {
  const rate = { input: 6.67, cachedInput: 0.667, cacheWrite12h: 16.675, output: 33.35, version: 'test' };
  const requested = { inputTokens: 80_000, outputTokens: 16_384 };
  const reduced = affordableModelReservation(rate, 169.949089, requested)!;
  assert.equal(reduced.inputTokens, requested.inputTokens);
  assert(reduced.outputTokens >= 1024 && reduced.outputTokens < requested.outputTokens);
  const compacted = affordableModelReservation(rate, 100, requested)!;
  assert(compacted.inputTokens < requested.inputTokens); assert.equal(compacted.outputTokens, 1024);
  for (const balance of [0.000001, 1, 50, 100, 169.949089, 400]) {
    const plan = affordableModelReservation(rate, balance, requested);
    if (plan) assert(priceModel({ ...plan, cachedInputTokens: 0, reasoningTokens: null }, { ...rate, input: rate.cacheWrite12h })! <= balance);
  }
  assert.equal(affordableModelReservation(rate, 0, requested), null);
  assert.equal(affordableModelReservation(undefined, 400, requested), null);
  assert.deepEqual(affordableModelReservation({ input: 0, cachedInput: 0, output: 0, version: 'free' }, 0.000001, requested), requested);
});
