import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { createMewaServer } from "./app.js";
import { createBillingService } from "./billing.js";
import { createSeed } from "./seed.js";
import type { PaymentGateway, PaymentResult } from "./alipay.js";

test("commerce HTTP isolates owners, authenticates admin, accepts only verified form callbacks", { skip: !process.env.MEWA_TEST_DATABASE_URL }, async t => {
  const admin = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL });
  const schema = `commerce_http_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(process.env.MEWA_TEST_DATABASE_URL!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href }), directory = mkdtempSync(join(tmpdir(), "mewa-commerce-http-"));
  const secret = "commerce-http-fixture-secret-32-characters-only";
  const payments = new Map<string, PaymentResult>(); let code = "";
  const gateway: PaymentGateway = {
    available: true, async checkout() { return { url: "https://openapi.alipay.com/gateway.do?fixture=true" }; },
    async query(id) { return payments.get(id) ?? null; }, async close() {},
    verifyNotification(fields) { if (fields.sign !== "fixture-valid" || !payments.has(fields.out_trade_no)) throw new Error("invalid signature"); return payments.get(fields.out_trade_no)!; },
    async refund(i) { return { requestId: i.requestId, amountFen: i.amountFen, status: "succeeded", tradeNo: i.tradeNo }; },
    async queryRefund() { return null; }, async downloadBill(date) { return { date, rows: [] }; },
  };
  const billing = createBillingService(pool, { MEWA_COMMERCE_ENABLED: "true", MEWA_AUTH_SECRET: secret, MEWA_ADMIN_EMAIL: "admin@example.test" }, { paymentGateway: gateway, sendAdminCode: async (_email, value) => { code = value; } });
  await billing.initialize();
  const database = createSeed();
  const session = "a".repeat(64), session2 = "b".repeat(64);
  database.auth = { accounts: {}, sessions: {}, challenges: {}, limits: {} };
  for (const [id, token] of [["me", session], ["xia", session2]]) {
    database.auth.accounts[`${id}@example.test`] = { id, email: `${id}@example.test`, onboarded: true, createdAt: Date.now() };
    database.auth.sessions[createHmac("sha256", secret).update(`session:${token}`).digest("hex")] = { actorId: id, expiresAt: Date.now() + 3600000 };
  }
  const server = createMewaServer({ database, billing, auth: { secret }, dataFile: join(directory, "db.json"), managedBackground: true });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
  t.after(async () => { await server.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); rmSync(directory, { recursive: true, force: true }); });
  const request = (path: string, body?: unknown, cookie?: string, extraHeaders?: Record<string, string>) => fetch(origin + path, {
    method: body === undefined ? "GET" : "POST", headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await request("/api/commerce/account")).status, 401);
  const ownerCookie = `mewa_session=${session}`;
  const created = await request("/api/commerce/orders", { plan: "plus", requestId: randomUUID(), amountFen: 1, ownerId: "xia" }, ownerCookie);
  assert.equal(created.status, 201); const order = await created.json(); assert.equal(order.amountFen, 3900); assert.equal(order.ownerId, "me");
  assert.equal((await request(`/api/commerce/orders/${order.id}`, undefined, `mewa_session=${session2}`)).status, 404);
  assert.equal((await request(`/api/commerce/orders/${order.id}/refresh`, {}, `mewa_session=${session2}`)).status, 404);
  assert.equal((await request("/api/commerce/orders", { plan: "plus", requestId: randomUUID() }, ownerCookie, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await request("/api/billing-admin/commerce/orders", undefined, ownerCookie)).status, 401);
  assert.equal((await request(`/api/billing-admin/commerce/orders/${order.id}/refund`, { requestId: randomUUID(), reason: "unused" }, ownerCookie)).status, 401);
  payments.set(order.outTradeNo, { outTradeNo: order.outTradeNo, tradeNo: "fixture-alipay-1", amountFen: 3900, status: "paid", paidAt: new Date().toISOString() });
  const callback = (body: string) => fetch(origin + "/api/payments/alipay/notify", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://openapi.alipay.com" }, body });
  assert.equal((await callback(`out_trade_no=${order.outTradeNo}&sign=wrong`)).status, 400);
  assert.equal((await callback(`out_trade_no=${order.outTradeNo}&sign=fixture-valid&sign=duplicate`)).status, 400);
  assert.equal((await request("/api/payments/alipay/notify", { out_trade_no: order.outTradeNo, sign: "fixture-valid" })).status, 400);
  for (let i = 0; i < 2; i++) { const result = await callback(`out_trade_no=${order.outTradeNo}&sign=fixture-valid`); assert.equal(result.status, 200); assert.equal(await result.text(), "success"); }
  const account = await (await request("/api/commerce/account", undefined, ownerCookie)).json(); assert.equal(account.plan, "plus"); assert.equal(account.balance.granted, 3000);
  const sent = await request("/api/billing-admin/code", {}); assert.equal(sent.status, 200);
  const verify = await request("/api/billing-admin/verify", { code }, sent.headers.get("set-cookie")!.split(";")[0]); assert.equal(verify.status, 200);
  const adminCookie = verify.headers.getSetCookie().find(v => v.startsWith("mewa_billing_admin="))!.split(";")[0];
  const list = await request("/api/billing-admin/commerce/orders", undefined, adminCookie); assert.equal(list.status, 200); assert.equal((await list.json()).total, 1);
  await pool.query("CREATE TABLE mewa_accounts(id text PRIMARY KEY,email text NOT NULL,payload jsonb DEFAULT '{}'); CREATE TABLE mewa_principals(id text PRIMARY KEY,name text NOT NULL,payload jsonb NOT NULL DEFAULT '{}')");
  await pool.query("INSERT INTO mewa_accounts(id,email) VALUES('me','me@example.test'),('xia','xia@example.test')");
  assert.equal((await request("/api/billing-admin/usage-reset", undefined, ownerCookie)).status, 401);
  assert.equal((await request("/api/billing-admin/usage-reset", {}, ownerCookie)).status, 401);
  const resetPreview = await request("/api/billing-admin/usage-reset", undefined, adminCookie);
  assert.equal(resetPreview.status, 200); const preview = await resetPreview.json(); assert.equal(preview.accounts.length, 2);
  const resetInput = { requestId: randomUUID(), snapshotVersion: preview.version };
  assert.equal((await request("/api/billing-admin/usage-reset", resetInput, adminCookie, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await request("/api/billing-admin/usage-reset", { ...resetInput, ownerId: "me" }, adminCookie)).status, 400);
  const resetResponse = await request("/api/billing-admin/usage-reset", resetInput, adminCookie);
  assert.equal(resetResponse.status, 200); const resetResult = await resetResponse.json();
  assert.equal(resetResult.totalAccounts, 2);
  assert.deepEqual(await (await request("/api/billing-admin/usage-reset", resetInput, adminCookie)).json(), resetResult);
  const detail = await request(`/api/billing-admin/commerce/orders/${order.id}`, undefined, adminCookie); assert.equal(detail.status, 200); assert.equal((await detail.json()).refundEligible, true);
  assert.equal((await request(`/api/billing-admin/commerce/orders/${order.id}/refund`, { requestId: randomUUID(), reason: "未使用套餐退回" }, adminCookie, { Origin: "https://evil.example" })).status, 403);
  const refunded = await request(`/api/billing-admin/commerce/orders/${order.id}/refund`, { requestId: randomUUID(), reason: "未使用套餐退回" }, adminCookie); assert.equal(refunded.status, 200); assert.equal((await refunded.json()).status, "succeeded");
  const restored = await (await request("/api/commerce/account", undefined, ownerCookie)).json(); assert.equal(restored.plan, "free");
});
