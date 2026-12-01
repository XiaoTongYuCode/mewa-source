import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { Pool } from "pg";
import { PLANS, type PlanConfiguration } from "../src/billing-types.js";
import { createBillingService, assertSchedulePlan } from "./billing.js";
import { validatePlans } from "./billing-config.js";
import { HttpError } from "./http-error.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
const secret = "fixture-admin-secret-only-at-least-32-chars";
async function fixture(
  t: TestContext,
  options: { failMail?: boolean; legacy?: boolean; adminEmail?: string } = {},
) {
  const admin = new Pool({ connectionString: url });
  const schema = `admin_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href });
  if (options.legacy) {
    await pool.query(
      "CREATE TABLE mewa_admin_sessions(token_hash text PRIMARY KEY,password_tag text NOT NULL,expires_at timestamptz NOT NULL)",
    );
    await pool.query(
      "INSERT INTO mewa_admin_sessions VALUES($1,'old-password',now()+interval '8 hours')",
      [createHash("sha256").update("a".repeat(43)).digest("hex")],
    );
  }
  const delivered: { email: string; code: string }[] = [];
  const billing = createBillingService(
    pool,
    { MEWA_AUTH_SECRET: secret, MEWA_ADMIN_EMAIL: options.adminEmail ?? "admin@example.test" },
    {
      sendAdminCode: async (email, code) => {
        if (options.failMail) throw new Error("SMTP_NOT_CONFIGURED");
        delivered.push({ email, code });
      },
    },
  );
  await billing.initialize();
  const app = express();
  app.use(express.json());
  app.use("/api/billing-admin", billing.adminRouter);
  app.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) =>
      res
        .status(error instanceof HttpError ? error.status : 500)
        .json({ error: error instanceof Error ? error.message : "Failed" }),
  );
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (
    path: string,
    input?: unknown,
    cookie?: string,
    method = "POST",
    extraHeaders: Record<string, string> = {},
  ) =>
    fetch(`${origin}/api/billing-admin${path}`, {
      method: input === undefined ? "GET" : method,
      headers: {
        Origin: origin,
        ...(input === undefined ? {} : { "Content-Type": "application/json" }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
  const send = async () => {
    const response = await request("/code", {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      email: "admin@example.test",
      expiresIn: 600,
      retryAfter: 60,
    });
    return {
      cookie: response.headers.get("set-cookie")!.split(";")[0],
      code: delivered.at(-1)!.code,
    };
  };
  const login = async () => {
    // Independent sessions in a test may skip the send cooldown; rate limits have dedicated tests.
    await pool.query("DELETE FROM mewa_admin_mail_limit");
    const sent = await send();
    const response = await request("/verify", { code: sent.code }, sent.cookie);
    assert.equal(response.status, 200);
    return response.headers
      .getSetCookie()
      .find((v) => v.startsWith("mewa_billing_admin="))!
      .split(";")[0];
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return { pool, billing, request, login, send, delivered };
}

test("plan config validates IDs, fixed names, whole limits, money precision and rejects partial/extra values", () => {
  assert.deepEqual(validatePlans(PLANS), PLANS);
  for (const mutate of [
    (p: any) => (p.free.monthlyPrice = 1),
    (p: any) => (p.free.yearlyPrice = 1),
    (p: any) => (p.plus.credits = 0),
    (p: any) => (p.plus.schedules = 1.5),
    (p: any) => (p.pro.intervalMinutes = 0),
    (p: any) => (p.plus.monthlyPrice = 1.001),
    (p: any) => (p.plus.yearlyPrice = 273.001),
    (p: any) => (p.pro.yearlyPrice = -1),
    (p: any) => delete p.plus.yearlyPrice,
    (p: any) => (p.plus.browserConcurrency = -1),
    (p: any) => (p.pro.backgroundConcurrency = 21),
    (p: any) => (p.free.code = "true"),
    (p: any) => (p.plus.name = "renamed"),
    (p: any) => (p.pro.admin = true),
    (p: any) => delete p.pro,
  ]) {
    const p = structuredClone(PLANS);
    mutate(p);
    assert.throws(() => validatePlans(p), { code: "PLAN_CONFIG_INVALID" });
  }
});

test(
  "admin email verification requires JSON and same-origin; sessions expire, rotate and logout revokes",
  { skip: !url },
  async (t) => {
    const { request, login, pool, send, delivered } = await fixture(t);
    for (const path of [
      "/plans",
      "/usage",
      "/session",
      "/accounts",
      "/activity",
    ])
      assert.equal((await request(path)).status, 401);
    assert.equal(
      (
        await request(
          "/plans",
          { plans: PLANS, revision: 1, reason: "attempt" },
          undefined,
          "PUT",
        )
      ).status,
      401,
    );
    assert.equal(
      (await request("/login", { password: "fixture-admin-password-only" }))
        .status,
      404,
    );
    for (const origin of ["https://other.example", ""]) {
      assert.equal(
        (await request("/code", {}, undefined, "POST", { Origin: origin }))
          .status,
        403,
      );
      assert.equal(
        (
          await request("/verify", { code: "123456" }, undefined, "POST", {
            Origin: origin,
          })
        ).status,
        403,
      );
    }
    assert.equal(
      (
        await request("/code", {}, undefined, "POST", {
          "Content-Type": "text/plain",
        })
      ).status,
      415,
    );
    assert.equal(
      (await request("/code", { email: "attacker@example.test" })).status,
      400,
    );
    assert.equal(delivered.length, 0);
    const sent = await send();
    assert.equal(delivered[0].email, "admin@example.test");
    assert.match(sent.code, /^\d{6}$/);
    assert.equal(
      (await request("/verify", { code: sent.code })).status,
      401,
      "the challenge cookie binds the code to the requesting browser",
    );
    const response = await request("/verify", { code: sent.code }, sent.cookie);
    assert.equal(response.status, 200);
    const header = response.headers
      .getSetCookie()
      .find((v) => v.startsWith("mewa_billing_admin="))!;
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    assert.match(header, /Path=\/api\/billing-admin/);
    const cookie = header.split(";")[0];
    assert.equal(
      (await request("/verify", { code: sent.code }, sent.cookie)).status,
      401,
      "one use only",
    );
    assert.equal((await request("/session", undefined, cookie)).status, 200);
    assert.match(
      (await request("/usage", undefined, cookie)).headers.get(
        "cache-control",
      )!,
      /no-store/,
    );
    const session = (await pool.query("SELECT * FROM mewa_admin_sessions"))
      .rows[0];
    assert.ok(!cookie.includes(session.token_hash));
    assert.ok(!JSON.stringify(session).includes(secret));
    assert.equal((await request("/logout", {}, cookie)).status, 200);
    assert.equal((await request("/plans", undefined, cookie)).status, 401);
    const expired = await login();
    await pool.query(
      "UPDATE mewa_admin_sessions SET expires_at=now()-interval '1 second'",
    );
    assert.equal((await request("/usage", undefined, expired)).status, 401);
    const rotated = await login();
    await pool.query("UPDATE mewa_admin_sessions SET auth_tag='old-secret'");
    assert.equal((await request("/usage", undefined, rotated)).status, 401);
  },
);

test(
  "email codes expire, store only hashes and exhaust after five incorrect attempts",
  { skip: !url },
  async (t) => {
    const { request, pool, send } = await fixture(t);
    const sent = await send();
    const row = (await pool.query("SELECT * FROM mewa_admin_challenges"))
      .rows[0];
    assert.notEqual(row.code_hash, sent.code);
    assert.ok(!sent.cookie.includes(row.token_hash));
    const wrong = sent.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++)
      assert.equal(
        (await request("/verify", { code: wrong }, sent.cookie)).status,
        401,
      );
    assert.equal(
      (await pool.query("SELECT attempts FROM mewa_admin_challenges")).rows[0]
        .attempts,
      5,
    );
    assert.equal(
      (await request("/verify", { code: sent.code }, sent.cookie)).status,
      401,
    );
    await pool.query("DELETE FROM mewa_admin_mail_limit");
    const expired = await send();
    await pool.query(
      "UPDATE mewa_admin_challenges SET expires_at=now()-interval '1 second'",
    );
    assert.equal(
      (await request("/verify", { code: expired.code }, expired.cookie)).status,
      401,
    );
  },
);

test(
  "concurrent verification consumes one code exactly once",
  { skip: !url },
  async (t) => {
    const { request, send, pool } = await fixture(t);
    const sent = await send();
    const results = await Promise.all([
      request("/verify", { code: sent.code }, sent.cookie),
      request("/verify", { code: sent.code }, sent.cookie),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
    assert.equal(
      (await pool.query("SELECT count(*) FROM mewa_admin_sessions")).rows[0]
        .count,
      "1",
    );
  },
);

test(
  "sending cooldown and hourly budget survive requests; arbitrary forwarded IP cannot bypass verification limits",
  { skip: !url },
  async (t) => {
    const { request, pool, delivered } = await fixture(t);
    const responses = await Promise.all([
      request("/code", {}),
      request("/code", {}),
    ]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 429]);
    assert.equal(delivered.length, 1);
    assert.ok(
      Number(
        responses.find((r) => r.status === 429)!.headers.get("Retry-After"),
      ) > 0,
    );
    await pool.query(
      "UPDATE mewa_admin_mail_limit SET next_send_at=now()-interval '1 second',sends=10",
    );
    assert.equal((await request("/code", {})).status, 429);
    await pool.query(
      "UPDATE mewa_admin_mail_limit SET window_start=now()-interval '61 minutes'",
    );
    assert.equal((await request("/code", {})).status, 200);
    for (let i = 0; i < 30; i++)
      assert.equal(
        (
          await request("/verify", { code: "000000" }, undefined, "POST", {
            "X-Forwarded-For": `192.0.2.${i}`,
          })
        ).status,
        401,
      );
    assert.equal((await request("/verify", { code: "000000" })).status, 429);
    await pool.query(
      "UPDATE mewa_admin_login_limits SET window_start=now()-interval '16 minutes'",
    );
    assert.equal((await request("/verify", { code: "000000" })).status, 401);
  },
);

test(
  "SMTP failure does not create a usable challenge or disclose transport data",
  { skip: !url },
  async (t) => {
    const { request, pool } = await fixture(t, { failMail: true });
    const response = await request("/code", {});
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(await response.json(), {
      error: "验证码暂时无法发送，请稍后重试。",
    });
    assert.equal(
      (await pool.query("SELECT count(*) FROM mewa_admin_challenges")).rows[0]
        .count,
      "0",
    );
  },
);

test(
  "migration invalidates legacy password sessions and removes the password login path",
  { skip: !url },
  async (t) => {
    const { request, login } = await fixture(t, { legacy: true });
    assert.equal(
      (
        await request(
          "/session",
          undefined,
          `mewa_billing_admin=${"a".repeat(43)}`,
        )
      ).status,
      401,
    );
    assert.equal(
      (await request("/login", { password: "fixture-admin-password-only" }))
        .status,
      404,
    );
    assert.equal(
      (await request("/session", undefined, await login())).status,
      200,
    );
  },
);

test(
  "disabled admin configuration is closed by default",
  { skip: !url },
  async (t) => {
    const { pool } = await fixture(t);
    const billing = createBillingService(pool, {});
    const app = express();
    app.use(billing.adminRouter);
    app.use(
      (
        err: HttpError,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => res.sendStatus(err.status),
    );
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    assert.equal(
      (
        await fetch(
          `http://127.0.0.1:${(server.address() as { port: number }).port}/plans`,
        )
      ).status,
      503,
    );
  },
);

test(
  "saved catalog is durable, audited, versioned and applies to overview, schedule and tool entitlements",
  { skip: !url },
  async (t) => {
    const { billing, request, login, pool } = await fixture(t);
    const cookie = await login();
    const initial = (await (
      await request("/plans", undefined, cookie)
    ).json()) as PlanConfiguration;
    const plans = structuredClone(initial.plans);
    plans.free.code = true;
    plans.free.schedules = 3;
    plans.free.intervalMinutes = 30;
    plans.plus.monthlyPrice = 42.5;
    plans.plus.yearlyPrice = 297.5;
    const saved = await request(
      "/plans",
      { plans, revision: initial.revision, reason: "Test entitlement change" },
      cookie,
      "PUT",
    );
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).revision, 2);
    assert.equal(
      (await billing.assertFeature("new-account", "code")).code,
      true,
    );
    const rights = (await billing.entitlements("new-account")).rights;
    assertSchedulePlan(rights, 2, 30);
    assert.throws(() => assertSchedulePlan(rights, 3, 30));
    assert.deepEqual((await billing.overview("new-account")).plans, plans);
    assert.deepEqual(
      (await createBillingService(pool, {}).configuration.catalog()).plans,
      plans,
    );
    assert.equal(
      (
        await request(
          "/plans",
          { plans: PLANS, revision: 1, reason: "Stale browser" },
          cookie,
          "PUT",
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await request(
          "/plans",
          { plans, revision: 2, reason: "" },
          cookie,
          "PUT",
        )
      ).status,
      400,
    );
    assert.equal(
      (await pool.query("SELECT * FROM mewa_plan_config_audit")).rows.length,
      1,
    );
    const concurrent = await Promise.all(
      [1, 2].map((i) =>
        request(
          "/plans",
          { plans, revision: 2, reason: `Concurrent ${i}` },
          cookie,
          "PUT",
        ),
      ),
    );
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
  },
);

test(
  "site statistics combine accounts, fill Shanghai dates and separate missing usage/pricing without double-counting",
  { skip: !url },
  async (t) => {
    const { billing, pool, request, login } = await fixture(t);
    const scope = {
      ownerId: "a",
      agentId: "agent",
      conversationId: "chat",
      runId: "run",
      source: "chat" as const,
    };
    await (
      await billing.begin(scope, "model", "unpriced")
    ).finish({
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    });
    await (
      await billing.begin({ ...scope, ownerId: "b" }, "search")
    ).finish({ quantity: 1 });
    await (
      await billing.begin(scope, "code")
    ).finish({ quantity: 10, failed: true });
    await billing.begin(scope, "model", "pending");
    await (
      await billing.begin(scope, "model", "unknown")
    ).finish({ failed: true });
    await billing.begin(scope, "browser", null, "outside");
    await pool.query(
      "UPDATE mewa_usage_events SET started_at=now()-interval '100 days' WHERE id='outside'",
    );
    const summary = await billing.configuration.statistics(7);
    assert.equal(summary.daily.length, 7);
    assert.equal(summary.totals.events, 5);
    assert.equal(summary.totals.activeAccounts, 2);
    assert.equal(summary.totals.inputTokens + summary.totals.outputTokens, 120);
    assert.equal(summary.totals.cachedInputTokens, 40);
    assert.equal(summary.totals.unknown, 2);
    assert.equal(summary.totals.unpriced, 1);
    assert.equal(summary.totals.failed, 2);
    assert.equal(summary.totals.credits, 7);
    assert.equal(
      summary.daily.slice(0, -1).every((d) => d.events === 0),
      true,
    );
    assert.equal(
      summary.daily.reduce((sum, d) => sum + d.events, 0),
      summary.totals.events,
    );
    const localDay = new Date(Date.now() + 8 * 3600000)
      .toISOString()
      .slice(0, 10);
    assert.equal(summary.daily.at(-1)!.date, localDay);
    const cookie = await login();
    assert.equal(
      (await request("/usage?days=10000", undefined, cookie)).status,
      400,
    );
    assert.equal(
      (await request("/usage?days=7&days=30", undefined, cookie)).status,
      400,
    );
    const result = await (
      await request("/usage?days=90", undefined, cookie)
    ).json();
    assert.equal(result.daily.length, 90);
    assert.ok(!JSON.stringify(result).includes('"ownerId"'));
  },
);

test(
  "failed browser release keeps measured seconds and first terminal settlement",
  { skip: !url },
  async (t) => {
    const { billing } = await fixture(t);
    await billing.begin(
      {
        ownerId: "a",
        agentId: "agent",
        conversationId: "chat",
        runId: "run",
        source: "browser",
      },
      "browser",
      null,
      "browser:failure",
    );
    await billing.finishBrowser("a", "failure", true);
    await billing.finishBrowser("a", "failure", false);
    const event = (await billing.overview("a")).events[0];
    assert.equal(event.outcome, "failed");
    assert.equal(event.status, "measured");
    assert.ok(event.quantity! >= 0);
  },
);

async function seedAccounts(pool: Pool) {
  const { createPostgresDatabaseStore } = await import("./database-store.js");
  const store = await createPostgresDatabaseStore({ pool });
  await store.close();
  const now = Date.now();
  for (const [id, name, email, age, onboarded] of [
    ["user-a", "小林", "lin@example.test", 45, true],
    ["user-b", "小周", "zhou@example.test", 3, true],
    ["user-c", "待完善", "pending@example.test", 1, false],
  ] as const) {
    await pool.query(
      "INSERT INTO mewa_accounts(email,id,payload) VALUES($1,$2,$3)",
      [email, id, { id, email, createdAt: now - age * 86400000, onboarded }],
    );
    await pool.query(
      "INSERT INTO mewa_principals(id,kind,name,position,payload) VALUES($1,'human',$2,0,$3)",
      [id, name, { id, name, kind: "human" }],
    );
  }
  const today =
    Math.floor((now + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000;
  for (const [id, sender, at] of [
    ["a", "user-a", now - 1000],
    ["b", "user-a", today - 86400000],
    ["old", "user-b", today - 40 * 86400000],
    ["agent", "agent-a", now - 1000],
  ])
    await pool.query(
      "INSERT INTO mewa_messages(id,conversation_id,sender_id,text,position,payload) VALUES($1,$2,$3,$4,0,$5)",
      [
        id,
        "chat",
        sender,
        "Private content must never reach the admin response",
        { createdAt: new Date(at).toISOString() },
      ],
    );
}

test(
  "account administration lists registered users, searches literally, and separates human activity from automated usage",
  { skip: !url },
  async (t) => {
    const { pool, billing, request, login } = await fixture(t);
    await seedAccounts(pool);
    const cookie = await login();
    for (const path of ["/accounts", "/activity", "/accounts/user-a"])
      assert.equal((await request(path)).status, 401);
    const automated = await billing.begin(
      {
        ownerId: "user-b",
        agentId: "agent-b",
        source: "background",
        runId: "background-test",
        conversationId: "test-chat",
      },
      "model",
      "deepseek-v4-flash",
    );
    await automated.finish({
      usage: {
        prompt_tokens: 100,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    });
    const orphan = await billing.begin(
      {
        ownerId: "not-a-registered-account",
        agentId: "agent-x",
        source: "schedule",
        runId: "orphan-test",
        conversationId: "test-chat",
      },
      "model",
      "deepseek-v4-flash",
    );
    await orphan.finish({
      usage: { prompt_tokens: 900, completion_tokens: 100 },
    });
    const response = await request("/accounts?sort=usage", undefined, cookie);
    assert.equal(response.status, 200);
    const list = await response.json();
    assert.equal(list.total, 3);
    assert.equal(list.accounts[0].id, "user-b");
    assert.equal(list.accounts[0].tokens, 130); // Cached input is a subset, not additional usage.
    assert.equal(list.accounts[0].activeDays, 0);
    assert.equal(list.accounts[0].messages, 0);
    assert.equal(
      list.accounts.find((a: any) => a.id === "user-a").activeDays,
      2,
    );
    assert.equal(JSON.stringify(list).includes("Private content"), false);
    assert.equal(
      (await (await request("/accounts?search=小林", undefined, cookie)).json())
        .total,
      1,
    );
    assert.equal(
      (await (await request("/accounts?search=%25", undefined, cookie)).json())
        .total,
      0,
    );
    assert.equal(
      (
        await (
          await request("/accounts?activity=active", undefined, cookie)
        ).json()
      ).total,
      1,
    );
    assert.equal(
      (
        await (
          await request("/accounts?activity=pending", undefined, cookie)
        ).json()
      ).total,
      1,
    );
    const analytics = await (
      await request("/activity?days=7", undefined, cookie)
    ).json();
    assert.equal(analytics.totalAccounts, 3);
    assert.equal(analytics.activeToday, 1);
    assert.equal(analytics.activeWeek, 1);
    assert.equal(analytics.activeMonth, 1);
    assert.equal(analytics.messages, 2);
    assert.equal(analytics.daily.length, 7);
    assert.equal(analytics.newAccounts, 2);
    assert.equal(
      analytics.daily.reduce((n: number, d: any) => n + d.messages, 0),
      2,
    );
    for (const query of [
      "days=10",
      "page=0",
      "page=1.5",
      "plan=owner",
      "activity=bad",
      "sort=bad",
      "search=x&search=y",
    ])
      assert.equal(
        (await request(`/accounts?${query}`, undefined, cookie)).status,
        400,
      );
    const detail = await (
      await request("/accounts/user-b", undefined, cookie)
    ).json();
    assert.equal(detail.usage.totals.inputTokens, 100);
    assert.equal(detail.usage.totals.outputTokens, 30);
    assert.equal(
      detail.activity.reduce((n: number, d: any) => n + d.messages, 0),
      0,
    );
    assert.equal(
      (await request("/accounts/not-a-registered-account", undefined, cookie))
        .status,
      404,
    );
  },
);

test(
  "per-user grants require a real account, reason, expiry, same origin and a current revision; grants are audited and applied",
  { skip: !url },
  async (t) => {
    const { pool, billing, request, login } = await fixture(t);
    await seedAccounts(pool);
    const cookie = await login();
    const expiry = new Date(Date.now() + 86400000).toISOString();
    const body = {
      plan: "plus",
      expiresAt: expiry,
      reason: "试用升级",
      revision: 0,
    };
    assert.equal(
      (await request("/accounts/user-a/plan", body, undefined, "PUT")).status,
      401,
    );
    assert.equal(
      (
        await request("/accounts/user-a/plan", body, cookie, "PUT", {
          Origin: "https://other.example",
        })
      ).status,
      403,
    );
    assert.equal(
      (await request("/accounts/missing/plan", body, cookie, "PUT")).status,
      404,
    );
    for (const invalid of [
      { ...body, reason: "" },
      { ...body, revision: -1 },
      { ...body, plan: "admin" },
      { ...body, expiresAt: null },
      { ...body, expiresAt: "2000-01-01T00:00:00Z" },
      { ...body, plan: "free" },
    ])
      assert.equal(
        (await request("/accounts/user-a/plan", invalid, cookie, "PUT")).status,
        400,
      );
    assert.equal(
      (await request("/accounts/user-a/plan", body, cookie, "PUT")).status,
      200,
    );
    assert.equal((await billing.entitlements("user-a")).plan, "plus");
    assert.equal((await billing.entitlements("user-a")).rights.code, true);
    assert.equal(
      (await request("/accounts/user-a/plan", body, cookie, "PUT")).status,
      409,
    );
    const detail = await (
      await request("/accounts/user-a", undefined, cookie)
    ).json();
    assert.equal(detail.account.revision, 1);
    assert.equal(detail.account.plan, "plus");
    assert.equal(detail.grants.length, 1);
    assert.equal(detail.grants[0].reason, "试用升级");
    // The CLI/service also increments the revision so it cannot be overwritten by a stale browser.
    await billing.grant("user-a", "pro", expiry, "CLI extension");
    assert.equal(
      (
        await request(
          "/accounts/user-a/plan",
          { ...body, revision: 1 },
          cookie,
          "PUT",
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await request(
          "/accounts/user-a/plan",
          { plan: "free", expiresAt: null, reason: "试用结束", revision: 2 },
          cookie,
          "PUT",
        )
      ).status,
      200,
    );
    assert.equal((await billing.entitlements("user-a")).plan, "free");
    assert.equal((await billing.entitlements("user-a")).rights.code, false);
    const audit = await (
      await request("/accounts/user-a", undefined, cookie)
    ).json();
    assert.equal(audit.grants.length, 3);
    assert.equal(audit.account.expiresAt, null);
    assert.equal(
      (await (await request("/accounts?plan=free", undefined, cookie)).json())
        .total,
      3,
    );
  },
);

test(
  "concurrent plan writes allow one winner and expired paid plans appear as Free",
  { skip: !url },
  async (t) => {
    const { pool, billing, request, login } = await fixture(t);
    await seedAccounts(pool);
    const cookie = await login();
    const body = {
      plan: "pro",
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      reason: "Concurrent change",
      revision: 0,
    };
    const results = await Promise.all([
      request("/accounts/user-a/plan", body, cookie, "PUT"),
      request("/accounts/user-a/plan", body, cookie, "PUT"),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    await pool.query(
      "UPDATE mewa_billing_accounts SET expires_at=now()-interval '1 second' WHERE owner_id='user-a'",
    );
    const detail = await (
      await request("/accounts/user-a", undefined, cookie)
    ).json();
    assert.equal(detail.account.plan, "free");
    assert.equal(detail.account.assignedPlan, "pro");
    assert.equal((await billing.account("user-a")).plan, "free");
    assert.equal(
      (await (await request("/activity", undefined, cookie)).json()).plans.find(
        (p: any) => p.plan === "free",
      ).count,
      3,
    );
  },
);

test("unconfigured admin mailbox disables login before sending a code", { skip: !url }, async t => {
  const { request, delivered } = await fixture(t, { adminEmail: "" });
  assert.equal((await request("/code", {})).status, 503);
  assert.equal(delivered.length, 0);
});
