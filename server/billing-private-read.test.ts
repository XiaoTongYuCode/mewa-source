import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Pool } from "pg";
import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";
import { createBillingService } from "./billing.js";
import { PLANS } from "../src/billing-types.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url, max: 2 });
  const schema = `private_billing_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const applicationName = `billing-read-${randomUUID()}`;
  const pool = new Pool({ connectionString: connection.href, max: 4, application_name: applicationName, statement_timeout: 5_000 });
  const billing = createBillingService(pool, { MEWA_COMMERCE_ENABLED: "true" }); await billing.initialize();
  const nodes: Array<Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>> = [];
  let code = "";
  t.after(async () => {
    for (const node of nodes) { node.httpServer.closeAllConnections(); await node.close(); }
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  const start = async () => {
    const node = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, runtimeRole: "api", billing, provider: {},
      auth: { secret: "private-billing-session-secret-long-enough", sendCode: async (_email, value) => { code = value; } } });
    nodes.push(node);
    await new Promise<void>(resolve => node.httpServer.listen(0, "127.0.0.1", resolve));
    const address = node.httpServer.address(); assert(address && typeof address !== "string");
    return async (path: string, body?: unknown, cookie = "") => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api${path}`, { method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(8_000),
        headers: { "Content-Type": "application/json", Cookie: cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, headers: response.headers, data: await response.json() };
    };
  };
  const left = await start(), right = await start();
  const challenge = await left("/auth/code", { email: "private-billing@example.test" }); assert.equal(challenge.status, 200);
  const verified = await left("/auth/verify", { challengeId: challenge.data.challengeId, code }); assert.equal(verified.status, 200);
  const cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await left("/auth/onboard", { name: "Billing fixture", avatar: "/avatars/onboard-1.svg", agent: { name: "Fixture", avatar: "/avatars/corn.png" } }, cookie)).status, 200);
  const bootstrap = await left("/bootstrap", undefined, cookie); assert.equal(bootstrap.status, 200);
  const ownerId = bootstrap.data.principals.find((person: { kind: string; official?: boolean }) => person.kind === "human" && !person.official)?.id;
  assert.equal(typeof ownerId, "string");
  const orderId = randomUUID();
  await pool.query(`INSERT INTO mewa_commerce_orders(id,owner_id,out_trade_no,plan,snapshot,amount_fen,config_revision,status,created_at,expires_at)
    VALUES($1,$2,$3,'plus',$4,100,1,'pending',now(),now()+interval '1 hour')`, [orderId, ownerId, `private-trade-${orderId}`, JSON.stringify(PLANS.plus)]);
  return { admin, pool, applicationName, left, right, cookie, orderId };
}

for (const path of ["/billing", "/commerce/account", "/commerce/orders", "/commerce/orders/:id"]) test(`private ${path} rechecks cross-instance session revocation after a blocked PostgreSQL read`, { skip: !url, timeout: 15_000 }, async t => {
  const f = await fixture(t), target = path.replace(":id", f.orderId);
  assert.equal((await f.left(target, undefined, f.cookie)).status, 200);
  const blocker = await f.pool.connect();
  await blocker.query("BEGIN");
  const table = path.startsWith("/commerce/orders") ? "mewa_commerce_orders" : "mewa_credit_periods";
  await blocker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  const pending = f.left(target, undefined, f.cookie);
  try {
    const deadline = Date.now() + 3_000;
    while (!(await f.admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [f.applicationName])).rowCount) {
      assert(Date.now() < deadline, "the account read must actually wait inside PostgreSQL");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal((await f.right("/auth/logout", {}, f.cookie)).status, 200, "the other coordinator can revoke while the billing read waits");
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  const result = await pending;
  assert.equal(result.status, 401);
  assert(!JSON.stringify(result.data).includes(f.orderId));
  assert.equal(result.data.balance, undefined); assert.equal(result.data.events, undefined);
});
