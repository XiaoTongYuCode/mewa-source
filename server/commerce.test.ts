import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { createCommerceService, servicePeriodEnd } from "./commerce.js";
import { createBillingConfiguration } from "./billing-config.js";
import { PLANS } from "../src/billing-types.js";
import type { PaymentGateway, PaymentResult, PaymentBill, RefundInput, RefundResult } from "./alipay.js";
import { AlipayProviderError } from "./alipay.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const url = process.env.MEWA_TEST_DATABASE_URL;
class FakeGateway implements PaymentGateway {
  readonly available = true;
  payments = new Map<string, PaymentResult>();
  refunds = new Map<string, RefundResult>();
  refundCalls = 0;
  throwAfterRefund = false;
  throwBeforeRefund = false;
  failRefund = false;
  queryUnavailable = false;
  billUnavailable = false;
  bills: PaymentBill["rows"] = [];
  billsByDate = new Map<string, PaymentBill["rows"]>();
  billDates: string[] = [];
  billCalls = 0;
  async checkout(o: { outTradeNo: string }) { return { url: `https://example.test/checkout/${o.outTradeNo}` }; }
  async query(id: string) { if (this.queryUnavailable) throw new Error("offline"); return this.payments.get(id) ?? null; }
  async close(id: string) { const p = this.payments.get(id); if (p?.status === "pending") this.payments.set(id, { ...p, status: "closed" }); }
  verifyNotification(fields: Record<string, string>) { if (fields.signature !== "valid") throw new Error("invalid signature"); return this.payments.get(fields.order)!; }
  async refund(input: RefundInput) {
    this.refundCalls++;
    if (this.throwBeforeRefund) throw new Error("timeout before receipt");
    if (this.failRefund) return { requestId: input.requestId, amountFen: input.amountFen, status: "failed" as const, tradeNo: input.tradeNo, failureCode: "ACQ.TRADE_HAS_FINISHED" };
    const result: RefundResult = { requestId: input.requestId, amountFen: input.amountFen, status: "succeeded", tradeNo: input.tradeNo };
    this.refunds.set(input.requestId, result);
    if (this.throwAfterRefund) throw new Error("timeout after receipt");
    return result;
  }
  async queryRefund(input: RefundInput) { return this.refunds.get(input.requestId) ?? null; }
  async downloadBill(date: string) { this.billCalls++; this.billDates.push(date); if (this.billUnavailable) throw new Error("no bill yet"); return { date, rows: this.billsByDate.get(date) ?? this.bills }; }
}
async function fixture(t: TestContext) {
  const admin = new Pool({ connectionString: url });
  const schema = `commerce_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url!);
  connection.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: connection.href });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await pool.query(`CREATE TABLE mewa_billing_accounts(owner_id text PRIMARY KEY,plan text NOT NULL,expires_at timestamptz);
    CREATE TABLE mewa_usage_events(id text PRIMARY KEY,owner_id text,kind text,started_at timestamptz,event jsonb);`);
  const configuration = createBillingConfiguration(pool);
  await configuration.initialize();
  const gateway = new FakeGateway();
  let clock = new Date("2026-01-31T04:00:00Z");
  const service = createCommerceService(pool, configuration, { MEWA_COMMERCE_ENABLED: "true" }, gateway, { now: () => clock });
  await service.initialize();
  const tx = async <T>(fn: (client: PoolClient) => Promise<T>) => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  };
  async function buy(owner = "owner-a", plan: "plus" | "pro" = "plus", billingCycle: "monthly" | "yearly" = "monthly") {
    const o = await service.createOrder(owner, { plan, requestId: randomUUID(), billingCycle });
    gateway.payments.set(o.outTradeNo, { outTradeNo: o.outTradeNo, tradeNo: `alipay_${o.id}`, amountFen: o.amountFen, status: "paid", paidAt: clock.toISOString() });
    await service.handleNotification({ order: o.outTradeNo, signature: "valid" });
    return service.order(owner, o.id);
  }
  const reserve = (id: string, amount: number, ownerId = "owner-a") => tx(c => service.reserve(c, { id, ownerId, kind: "model", startedAt: clock.toISOString() }, amount));
  const settle = (id: string, amount: number | null, ownerId = "owner-a") => tx(c => service.settle(c, id, ownerId, amount));
  return { pool, configuration, gateway, service, tx, buy, reserve, settle, setTime: (value: string) => { clock = new Date(value); } };
}

test("account display is read-only and stays responsive while the account writer lock is held", { skip: !url, timeout: 10_000 }, async t => {
  const { pool, service } = await fixture(t);
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('billing-grant:view-owner'))");
  let view: Awaited<ReturnType<typeof service.readAccount>>;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { view = await Promise.race([service.readAccount("view-owner"), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("display blocked behind the writer")), 1000); })]); }
    finally { clearTimeout(timer); }
    assert.equal(view.balance.available, PLANS.free.credits);
    assert.equal(Number((await pool.query("SELECT count(*) FROM mewa_credit_periods")).rows[0].count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM mewa_credit_ledger")).rows[0].count), 0);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  assert.deepEqual(await service.account("view-owner"), view!, "explicit initialization matches the projected view");
  assert.equal(Number((await pool.query("SELECT count(*) FROM mewa_credit_ledger WHERE kind='grant'")).rows[0].count), 1);
});

test("read-only account projection matches durable catalog/expiry updates without changing holds or ledger", { skip: !url }, async t => {
  const { pool, service, configuration, reserve, settle, setTime } = await fixture(t);
  await pool.query("INSERT INTO mewa_billing_accounts VALUES('read-manual','pro','2026-01-31T05:00:00Z')");
  await reserve("read-manual-use", 100, "read-manual"); await settle("read-manual-use", 25, "read-manual");
  await reserve("read-manual-held", 50, "read-manual");
  const catalog = await configuration.catalog(); catalog.plans.pro.credits += 100;
  await configuration.save({ ...catalog, reason: "read-only projection fixture" });
  const ledgerBefore = await service.ledger("read-manual");
  const view = await service.readAccount("read-manual");
  assert.equal(view.balance.spent, 25); assert.equal(view.balance.reserved, 50);
  assert.deepEqual(await service.ledger("read-manual"), ledgerBefore);
  assert.deepEqual(await service.account("read-manual"), view);
  setTime("2026-01-31T06:00:00Z");
  const downgraded = await service.readAccount("read-manual");
  assert.equal(downgraded.plan, "free");
  assert.deepEqual(await service.account("read-manual"), downgraded);
  assert.equal(downgraded.balance.spent, 25); assert.equal(downgraded.balance.reserved, 50);
});

test("read-only registration trial and purchased periods match their explicit durable views", { skip: !url }, async t => {
  const { pool, service, buy } = await fixture(t);
  await pool.query("CREATE TABLE mewa_accounts(id text PRIMARY KEY,payload jsonb NOT NULL)");
  await pool.query("INSERT INTO mewa_accounts VALUES('new-owner',$1)", [JSON.stringify({ createdAt: Date.parse("2026-01-30T04:00:00Z"), registrationTrial: true })]);
  const trial = await service.readAccount("new-owner");
  assert.equal(trial.registrationTrial, true); assert.equal(trial.plan, "pro");
  assert.deepEqual(await service.ledger("new-owner"), []);
  assert.deepEqual(await service.account("new-owner"), trial);
  await buy("paid-owner");
  const paid = await service.readAccount("paid-owner");
  assert.equal(paid.plan, "plus"); assert.equal(paid.registrationTrial, false);
  assert.deepEqual(await service.account("paid-owner"), paid);
});

test("maintenance cancellation discards late payment results, releases its lock and preserves independent notifications", { skip: !url, timeout: 10_000 }, async t => {
  const { pool, gateway, service, setTime } = await fixture(t);
  const pending = await service.createOrder("cancel-owner", { plan: "plus", requestId: randomUUID() });
  const concurrent = await service.createOrder("notification-owner", { plan: "plus", requestId: randomUUID() });
  const payment: PaymentResult = { outTradeNo: pending.outTradeNo, tradeNo: `alipay_${pending.id}`, amountFen: pending.amountFen, status: "paid", paidAt: "2026-01-31T04:00:00Z" };
  const originalQuery = gateway.query.bind(gateway);
  const entered = deferred<void>(), response = deferred<PaymentResult | null>();
  gateway.query = async () => { entered.resolve(); return response.promise; };
  const controller = new AbortController();
  const run = service.maintenance({ signal: controller.signal });
  const stopped = assert.rejects(run, /test shutdown/);
  await entered.promise;
  gateway.payments.set(concurrent.outTradeNo, { ...payment, outTradeNo: concurrent.outTradeNo, tradeNo: `alipay_${concurrent.id}` });
  await service.handleNotification({ order: concurrent.outTradeNo, signature: "valid" });
  assert.equal((await service.order("notification-owner", concurrent.id)).status, "paid", "worker cancellation context must not affect HTTP notifications");
  controller.abort(new Error("test shutdown"));
  await stopped;
  const lock = await pool.connect();
  try {
    // Cancellation destroys the connection without issuing more SQL. PostgreSQL
    // releases its session lock after the asynchronous socket close is observed.
    const deadline = Date.now() + 1000;
    let acquired = false;
    do {
      acquired = (await lock.query("SELECT pg_try_advisory_lock(hashtext(current_schema()),hashtext('mewa-commerce-maintenance')) AS locked")).rows[0].locked;
      if (acquired) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    assert.equal(acquired, true, "cancelled maintenance must release its session lock within one second");
  } finally { lock.release(true); }
  response.resolve(payment);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.order("cancel-owner", pending.id)).status, "pending", "late provider success is recovered by a new signed query, never by a detached continuation");
  gateway.query = originalQuery;
  gateway.payments.set(pending.outTradeNo, payment);
  setTime("2026-01-31T04:01:01Z");
  await service.maintenance();
  assert.equal((await service.order("cancel-owner", pending.id)).status, "paid");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_credit_periods WHERE order_id=$1", [pending.id])).rows[0].n, 1);
});

test("maintenance deadline bounds a stalled bill and leaves no false reconciliation result", { skip: !url, timeout: 10_000 }, async t => {
  const { gateway, service, setTime } = await fixture(t);
  const entered = deferred<void>(), response = deferred<PaymentBill>();
  const download = gateway.downloadBill.bind(gateway);
  gateway.downloadBill = async date => { entered.resolve(); return response.promise.then(bill => ({ ...bill, date })); };
  // Advance the deadline only after real PostgreSQL setup reaches the stalled
  // external read. Runner load must not consume the budget before that phase.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const controller = new AbortController();
  const cancelled = () => controller.abort(new Error("deadline test cancelled"));
  t.signal.addEventListener("abort", cancelled, { once: true });
  const run = service.maintenance({ signal: controller.signal, deadline: Date.now() + 100 });
  const stopped = assert.rejects(run, { name: "TimeoutError" });
  void stopped.catch(() => {}); // An unexpected early failure is reported by the entry race below.
  let settled = false;
  void run.then(() => { settled = true; }, () => { settled = true; });
  try {
    await Promise.race([entered.promise, run.then(() => { throw new Error("maintenance completed before requesting the bill"); })]);
    t.mock.timers.tick(99);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, "the held download remains active before the configured deadline");
    t.mock.timers.tick(1);
    await stopped;
  } finally {
    controller.abort();
    response.resolve({ date: "2026-01-30", rows: [] });
    await run.catch(() => {});
    t.mock.timers.reset();
    t.signal.removeEventListener("abort", cancelled);
    gateway.downloadBill = download;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await service.reconciliationRuns(), [], "a cancelled download cannot persist an empty/matched bill");
  setTime("2026-01-31T05:01:01Z");
  await service.maintenance();
  assert.equal((await service.reconciliationRuns())[0].status, "matched");
});

test("maintenance cancellation during an owner lock rolls back the financial transaction", { skip: !url, timeout: 10_000 }, async t => {
  const { pool, gateway, service, setTime } = await fixture(t);
  const pending = await service.createOrder("lock-owner", { plan: "plus", requestId: randomUUID() });
  gateway.payments.set(pending.outTradeNo, { outTradeNo: pending.outTradeNo, tradeNo: `alipay_${pending.id}`, amountFen: pending.amountFen, status: "paid", paidAt: "2026-01-31T04:00:00Z" });
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('billing-grant:lock-owner'))");
  const controller = new AbortController();
  const run = service.maintenance({ signal: controller.signal });
  const stopped = assert.rejects(run, /locked shutdown/);
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      waiting = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid=hashtext(current_schema())::oid AND objid=hashtext('billing-grant:lock-owner')::oid) AS waiting")).rows[0].waiting;
      if (waiting) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true);
    controller.abort(new Error("locked shutdown"));
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  await stopped;
  assert.equal((await service.order("lock-owner", pending.id)).status, "pending");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_credit_periods WHERE order_id=$1", [pending.id])).rows[0].n, 0);
  setTime("2026-01-31T04:01:01Z");
  await service.maintenance();
  assert.equal((await service.order("lock-owner", pending.id)).status, "paid");
});

test("cancelled refund recovery neither retries a late query nor releases the durable refund hold", { skip: !url, timeout: 10_000 }, async t => {
  const { gateway, service, buy, setTime } = await fixture(t);
  const paid = await buy();
  gateway.throwBeforeRefund = true;
  await service.requestRefund(paid.id, { requestId: randomUUID(), reason: "refund cancellation fixture" }, "help@mewa.site");
  assert.equal(gateway.refundCalls, 1);
  setTime("2026-01-31T04:00:11Z");
  const entered = deferred<void>(), response = deferred<RefundResult | null>();
  const queryRefund = gateway.queryRefund.bind(gateway);
  gateway.queryRefund = async () => { entered.resolve(); return response.promise; };
  const controller = new AbortController();
  const run = service.maintenance({ signal: controller.signal });
  const stopped = assert.rejects(run, /refund shutdown/);
  await entered.promise;
  controller.abort(new Error("refund shutdown"));
  await stopped;
  response.resolve(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gateway.refundCalls, 1, "a late refund-not-found response cannot dispatch a second provider mutation");
  assert.equal((await service.order("owner-a", paid.id)).status, "refunding");
  gateway.queryRefund = queryRefund;
  gateway.throwBeforeRefund = false;
  setTime("2026-01-31T04:01:12Z");
  await service.maintenance();
  assert.equal((await service.order("owner-a", paid.id)).status, "refunded");
  assert.equal(gateway.refundCalls, 2);
});

test("service month uses Shanghai anniversary and preserves month-end anchor", () => {
  const first = servicePeriodEnd(new Date("2026-01-30T17:23:45Z"));
  assert.equal(first.toISOString(), "2026-02-27T17:23:45.000Z");
  assert.equal(servicePeriodEnd(first, 31).toISOString(), "2026-03-30T17:23:45.000Z");
  assert.equal(servicePeriodEnd(new Date("2027-12-31T03:00:00Z")).toISOString(), "2028-01-31T03:00:00.000Z");
});

test("orders reuse pending intent, snapshot catalog, verify ownership/amount and grant once under duplicate notifications", { skip: !url }, async t => {
  const { service, gateway, configuration, pool } = await fixture(t);
  const o = await service.createOrder("owner-a", { plan: "plus", requestId: "purchase-1" });
  const again = await service.createOrder("owner-a", { plan: "plus", requestId: "purchase-2" });
  assert.equal(again.id, o.id);
  await assert.rejects(service.createOrder("owner-a", { plan: "pro", requestId: "purchase-2" }), { code: "ORDER_REQUEST_CONFLICT" });
  const cfg = await configuration.catalog(); cfg.plans.plus.monthlyPrice = 99; cfg.plans.plus.credits = 1;
  await configuration.save({ ...cfg, reason: "future price change" });
  gateway.payments.set(o.outTradeNo, { outTradeNo: o.outTradeNo, tradeNo: "trade-1", amountFen: 3901, status: "paid" });
  await assert.rejects(service.handleNotification({ signature: "valid", order: o.outTradeNo }), { code: "PAYMENT_MISMATCH" });
  await assert.rejects(service.handleNotification({ signature: "bad", order: o.outTradeNo }));
  gateway.payments.get(o.outTradeNo)!.amountFen = 3900;
  await Promise.all(Array.from({ length: 8 }, () => service.handleNotification({ signature: "valid", order: o.outTradeNo })));
  const a = await service.account("owner-a");
  assert.equal(a.plan, "plus"); assert.equal(a.balance.granted, 3000); assert.equal(a.rights.monthlyPrice, 39);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods WHERE order_id=$1", [o.id])).rows[0].n, 1);
  await assert.rejects(service.order("other-owner", o.id), { code: "ORDER_NOT_FOUND" });
  assert.equal((await service.adminSummary()).grossFen, 3900);
  await assert.rejects(service.assertManualGrantAllowed("owner-a"), { code: "PAID_PLAN_MANUAL_CONFLICT" });
});

test("renewals queue one anchored month and do not make future credits spendable", { skip: !url }, async t => {
  const { service, buy, reserve, settle, setTime } = await fixture(t);
  const first = await buy(); const second = await buy(); const third = await buy();
  assert.equal(first.period!.end, "2026-02-28T04:00:00.000Z");
  assert.equal(second.period!.start, first.period!.end);
  assert.equal(second.period!.end, "2026-03-31T04:00:00.000Z");
  assert.equal(third.period!.end, "2026-04-30T04:00:00.000Z");
  await reserve("call-one", 2900); await settle("call-one", 2900);
  assert.equal((await service.account("owner-a")).balance.available, 100);
  await assert.rejects(reserve("over-budget", 101), { code: "CREDIT_INSUFFICIENT", details: { requiredCredits: 101, availableCredits: 100, resetAt: first.period!.end } });
  setTime("2026-02-28T04:00:00Z");
  const renewed = await service.account("owner-a");
  assert.equal(renewed.period.id, second.period!.id); assert.equal(renewed.balance.available, 3000); assert.equal(renewed.queuedPeriods.length, 1);
});

test("annual orders price on the server, snapshot annual rights and grant exactly twelve monthly allowances", { skip: !url }, async t => {
  const { service, pool, configuration, gateway, buy } = await fixture(t);
  const legacy = await service.createOrder("monthly", { plan: "plus", requestId: "default-monthly" });
  assert.equal(legacy.billingCycle, "monthly"); assert.equal(legacy.durationMonths, 1); assert.equal(legacy.amountFen, 3900);
  await assert.rejects(service.createOrder("owner-a", { plan: "plus", requestId: "invalid-cycle", billingCycle: "weekly" as "monthly" }), { code: "ORDER_CYCLE_INVALID" });
  const o = await service.createOrder("owner-a", { plan: "plus", requestId: "annual-snapshot", billingCycle: "yearly", amountFen: 1 } as Parameters<typeof service.createOrder>[1]);
  assert.equal(o.billingCycle, "yearly"); assert.equal(o.durationMonths, 12); assert.equal(o.amountFen, 27300); assert.equal(o.credits, 3000);
  assert.equal((await service.createOrder("owner-a", { plan: "plus", requestId: "annual-again", billingCycle: "yearly" })).id, o.id);
  await assert.rejects(service.createOrder("owner-a", { plan: "plus", requestId: "annual-snapshot" }), { code: "ORDER_REQUEST_CONFLICT" });
  await assert.rejects(service.createOrder("owner-a", { plan: "plus", requestId: "conflicting-monthly" }), { code: "ORDER_PENDING_CONFLICT" });
  const cfg = await configuration.catalog(); cfg.plans.plus.yearlyPrice = 500; cfg.plans.plus.credits = 5000;
  await configuration.save({ ...cfg, reason: "Future annual price and credits" });
  gateway.payments.set(o.outTradeNo, { outTradeNo: o.outTradeNo, tradeNo: "annual-payment", amountFen: 27300, status: "paid", paidAt: "2026-01-31T04:00:00Z" });
  await Promise.all(Array.from({ length: 8 }, () => service.handleNotification({ signature: "valid", order: o.outTradeNo })));
  const account = await service.account("owner-a"), paid = await service.order("owner-a", o.id);
  assert.equal(account.rights.yearlyPrice, 273); assert.equal(account.balance.granted, 3000);
  assert.equal(account.balance.available, 3000); assert.equal(account.queuedPeriods.length, 11);
  assert.equal(account.expiresAt, "2027-01-31T04:00:00.000Z");
  assert.equal(paid.period!.start, "2026-01-31T04:00:00.000Z"); assert.equal(paid.period!.end, account.expiresAt);
  assert.equal((await service.orders("owner-a")).orders[0].period!.end, account.expiresAt);
  const periods = (await pool.query("SELECT * FROM mewa_credit_periods WHERE order_id=$1 ORDER BY period_index", [o.id])).rows;
  assert.equal(periods.length, 12); assert(periods.every(p => p.granted_micro === "3000000000"));
  assert.deepEqual(periods.map(p => p.period_index), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE owner_id='owner-a' AND kind='grant'")).rows[0].n, 12);
  const pro = await buy("pro-user", "pro", "yearly"); assert.equal(pro.amountFen, 90300); assert.equal(pro.credits, 10000);
  assert.equal((await buy("new-price", "plus", "yearly")).amountFen, 50000);
});

test("mixed monthly and annual renewals preserve Shanghai month-end anchors and never spend future allowances", { skip: !url }, async t => {
  const { service, buy, reserve, settle, pool, setTime } = await fixture(t);
  const monthly = await buy(), annual = await buy("owner-a", "plus", "yearly"), nextMonthly = await buy();
  assert.equal(annual.period!.start, monthly.period!.end);
  assert.equal(annual.period!.end, "2027-02-28T04:00:00.000Z");
  assert.equal(nextMonthly.period!.start, annual.period!.end);
  assert.equal(nextMonthly.period!.end, "2027-03-31T04:00:00.000Z");
  await reserve("month-before-annual", 3000); await settle("month-before-annual", 3000);
  await assert.rejects(reserve("future-annual-not-spendable", 1), { code: "CREDIT_INSUFFICIENT" });
  setTime("2026-02-28T04:00:00Z");
  assert.equal((await service.account("owner-a")).balance.available, 3000);
  await reserve("first-annual-month", 3000); await settle("first-annual-month", 3000);
  await assert.rejects(reserve("future-annual-month-not-spendable", 1), { code: "CREDIT_INSUFFICIENT" });
  setTime("2026-03-31T04:00:00Z");
  const next = await service.account("owner-a"); assert.equal(next.balance.available, 3000); assert.equal(next.period.end, "2026-04-30T04:00:00.000Z");
  assert.equal(next.expiresAt, nextMonthly.period!.end);
  const rows = (await pool.query("SELECT starts_at,ends_at FROM mewa_credit_periods WHERE owner_id='owner-a' ORDER BY starts_at")).rows;
  assert.equal(rows.length, 14);
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i].starts_at.toISOString(), rows[i - 1].ends_at.toISOString());
  await assert.rejects(service.createOrder("owner-a", { plan: "pro", billingCycle: "yearly", requestId: "cannot-change-plan" }), { code: "ORDER_PLAN_CHANGE_UNAVAILABLE" });
  setTime("2027-03-31T04:00:00Z"); assert.equal((await service.account("owner-a")).plan, "free");
});

test("annual payment fulfillment is atomic if inserting a later credit month fails", { skip: !url }, async t => {
  const { service, pool, gateway } = await fixture(t);
  const o = await service.createOrder("owner-a", { plan: "plus", billingCycle: "yearly", requestId: "atomic-annual" });
  gateway.payments.set(o.outTradeNo, { outTradeNo: o.outTradeNo, tradeNo: "atomic-trade", amountFen: o.amountFen, status: "paid" });
  await pool.query(`CREATE FUNCTION reject_month() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.period_index=6 THEN RAISE EXCEPTION 'fixture sixth month unavailable'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_month BEFORE INSERT ON mewa_credit_periods FOR EACH ROW EXECUTE FUNCTION reject_month();`);
  await assert.rejects(service.handleNotification({ order: o.outTradeNo, signature: "valid" }), /sixth month unavailable/);
  assert.equal((await service.order("owner-a", o.id)).status, "pending");
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger")).rows[0].n, 0);
  await pool.query("DROP TRIGGER reject_month ON mewa_credit_periods");
  await service.handleNotification({ order: o.outTradeNo, signature: "valid" });
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods")).rows[0].n, 12);
});

test("an annual term spanning leap February keeps the original Shanghai month-end anniversary", { skip: !url }, async t => {
  const { buy, pool, service, setTime } = await fixture(t);
  setTime("2028-01-30T17:23:45Z"); // January 31 in Shanghai.
  const annual = await buy("leap-year", "plus", "yearly");
  const periods = (await pool.query("SELECT starts_at,ends_at FROM mewa_credit_periods WHERE order_id=$1 ORDER BY period_index", [annual.id])).rows;
  assert.equal(periods[0].ends_at.toISOString(), "2028-02-28T17:23:45.000Z"); // February 29 in Shanghai.
  assert.equal(periods[1].ends_at.toISOString(), "2028-03-30T17:23:45.000Z");
  assert.equal(annual.period!.end, "2029-01-30T17:23:45.000Z");
  setTime("2028-02-28T17:23:45Z");
  assert.equal((await service.account("leap-year")).period.start, periods[1].starts_at.toISOString());
  assert.equal((await service.account("leap-year")).balance.available, 3000);
});

test("annual refund freezes every month, survives uncertainty, and revokes only its own twelve periods", { skip: !url }, async t => {
  const { service, pool, gateway, buy, reserve, setTime } = await fixture(t);
  const annual = await buy("owner-a", "plus", "yearly"), later = await buy();
  gateway.throwAfterRefund = true;
  const intent = { requestId: "refund-entire-year", reason: "未使用年付整单退款" };
  const refund = await service.requestRefund(annual.id, intent, "admin");
  assert.equal(refund.status, "pending"); assert.equal(refund.amountFen, 27300);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods WHERE order_id=$1 AND refund_pending", [annual.id])).rows[0].n, 12);
  await assert.rejects(reserve("refund-first-month", 1), { code: "CREDIT_REFUND_PENDING" });
  setTime("2026-02-28T04:00:00Z");
  await assert.rejects(reserve("refund-next-month", 1), { code: "CREDIT_REFUND_PENDING" });
  gateway.throwAfterRefund = false;
  await service.processPending();
  assert.equal(gateway.refundCalls, 1);
  assert.equal((await service.order("owner-a", annual.id)).status, "refunded");
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods WHERE order_id=$1 AND status='refunded' AND NOT refund_pending", [annual.id])).rows[0].n, 12);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE kind='refund'")).rows[0].n, 12);
  assert.deepEqual((await service.order("owner-a", later.id)).period, later.period);
  assert.equal((await service.order("owner-a", later.id)).status, "paid");
  await service.requestRefund(annual.id, intent, "admin");
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE kind='refund'")).rows[0].n, 12);
});

test("annual refunds reject consumption or reservations in any month and a terminal failure releases all months", { skip: !url }, async t => {
  const { service, pool, gateway, buy, reserve, settle, setTime } = await fixture(t);
  const used = await buy("used", "plus", "yearly");
  await reserve("year-early-use", 1, "used"); await settle("year-early-use", 1, "used");
  const held = await buy("held", "plus", "yearly");
  const failed = await buy("failed", "plus", "yearly");
  setTime("2026-06-30T04:00:00Z");
  await reserve("year-later-hold", 5, "held");
  for (const o of [used, held]) {
    assert.equal((await service.order(o.ownerId, o.id)).refundEligible, false);
    await assert.rejects(service.requestRefund(o.id, { requestId: `deny-refund-${o.ownerId}`, reason: "整单状态检查" }, "admin"), { code: "REFUND_INELIGIBLE" });
  }
  await assert.rejects(service.requestRefund(failed.id, { requestId: "deny-partial-year", reason: "不能部分退年费", amountFen: 3900 }, "admin"), { code: "REFUND_PARTIAL_UNSUPPORTED" });
  gateway.failRefund = true;
  assert.equal((await service.requestRefund(failed.id, { requestId: "annual-failed-refund", reason: "供应商拒绝退费" }, "admin")).status, "failed");
  const periods = (await pool.query("SELECT * FROM mewa_credit_periods WHERE order_id=$1", [failed.id])).rows;
  assert.equal(periods.length, 12); assert(periods.every(p => p.status === "active" && !p.refund_pending));
  assert.equal((await service.account("failed")).balance.available, 3000);
  assert.equal((await service.order("failed", failed.id)).status, "paid");
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE owner_id='failed' AND kind='refund'")).rows[0].n, 0);
});

test("old monthly schemas and price snapshots migrate without altering paid rights or existing periods", { skip: !url }, async t => {
  const { service, configuration, pool, buy } = await fixture(t);
  const old = await buy();
  const legacyPlans = structuredClone(PLANS) as any;
  delete legacyPlans.free.yearlyPrice; delete legacyPlans.plus.yearlyPrice;
  legacyPlans.plus.monthlyPrice = 42.5; legacyPlans.pro.yearlyPrice = 777;
  await pool.query("UPDATE mewa_plan_config SET plans=$1", [legacyPlans]);
  await pool.query(`ALTER TABLE mewa_credit_periods DROP CONSTRAINT IF EXISTS mewa_credit_periods_order_id_key;
    DROP INDEX mewa_credit_period_order_month;
    ALTER TABLE mewa_credit_periods DROP COLUMN period_index;
    ALTER TABLE mewa_credit_periods ADD CONSTRAINT mewa_credit_periods_order_id_key UNIQUE(order_id);
    ALTER TABLE mewa_commerce_orders DROP COLUMN billing_cycle;
    UPDATE mewa_commerce_orders SET snapshot=snapshot-'yearlyPrice';
    UPDATE mewa_credit_periods SET snapshot=snapshot-'yearlyPrice';`);
  await configuration.initialize(); await service.initialize();
  await configuration.initialize(); await service.initialize();
  const catalog = await configuration.catalog();
  assert.equal(catalog.revision, 2); assert.equal(catalog.plans.plus.yearlyPrice, 297.5);
  assert.equal(catalog.plans.pro.yearlyPrice, 777); assert.equal(catalog.plans.free.yearlyPrice, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_plan_config_audit")).rows[0].n, 1);
  const upgraded = await service.order("owner-a", old.id);
  assert.equal(upgraded.billingCycle, "monthly"); assert.equal(upgraded.durationMonths, 1); assert.equal(upgraded.amountFen, 3900);
  assert.deepEqual(upgraded.period, old.period);
  assert.equal((await service.account("owner-a")).rights.monthlyPrice, 39);
  assert.equal((await service.account("owner-a")).rights.yearlyPrice, 273);
  assert.equal((await pool.query("SELECT snapshot ? 'yearlyPrice' changed FROM mewa_commerce_orders WHERE id=$1", [old.id])).rows[0].changed, false);
  const annual = await buy("owner-a", "plus", "yearly");
  assert.equal(annual.amountFen, 29750); assert.equal(annual.period!.start, old.period!.end);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods WHERE order_id=$1", [old.id])).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_periods WHERE order_id=$1", [annual.id])).rows[0].n, 12);
  assert.equal((await service.requestRefund(old.id, { requestId: "refund-legacy-month", reason: "兼容旧月付退款" }, "admin")).status, "succeeded");
});

test("annual collection and full refund reconcile using the whole order amount", { skip: !url }, async t => {
  const { service, gateway, buy, setTime } = await fixture(t);
  const o = await buy("owner-a", "plus", "yearly");
  await service.requestRefund(o.id, { requestId: "annual-bill-refund", reason: "测试年付全额账单" }, "admin");
  gateway.bills = [
    { type: "payment", outTradeNo: o.outTradeNo, tradeNo: o.tradeNo!, amountFen: 27300, refundFen: 0 },
    { type: "refund", outTradeNo: o.outTradeNo, tradeNo: o.tradeNo!, amountFen: 0, refundFen: 27300 },
  ];
  setTime("2026-02-01T04:00:00Z");
  assert.equal((await service.reconcile({ date: "2026-01-31" })).status, "matched");
  const summary = await service.adminSummary(); assert.equal(summary.grossFen, 27300); assert.equal(summary.refundedFen, 27300); assert.equal(summary.netFen, 0);
});

test("concurrent reservations are bounded, unknown holds, settlements debit exactly once across month change", { skip: !url }, async t => {
  const { service, reserve, settle, setTime, pool } = await fixture(t);
  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => reserve(`concurrent-${i}`, 60)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 3);
  const accepted = results.flatMap((r, i) => r.status === "fulfilled" ? [`concurrent-${i}`] : []);
  assert.equal((await service.account("owner-a")).balance.reserved, 180);
  await settle(accepted[0], null);
  assert.equal((await service.account("owner-a")).balance.reserved, 180);
  setTime("2026-01-31T16:00:00Z");
  assert.equal((await service.account("owner-a")).balance.available, 200);
  await Promise.all(Array.from({ length: 5 }, () => settle(accepted[0], 65)));
  const row = (await pool.query("SELECT * FROM mewa_credit_periods WHERE id LIKE 'calendar:%' ORDER BY starts_at")).rows[0];
  assert.equal(Number(row.spent_micro), 65_000_000); assert.equal(Number(row.reserved_micro), 120_000_000);
  assert.equal((await service.account("owner-a")).balance.available, 200);
  await assert.rejects(settle(accepted[1], 1, "other-owner"), { code: "CREDIT_EVENT_CONFLICT" });
});

test("expired holds release once without inventing consumption or discarding unresolved records", { skip: !url }, async t => {
  const { service, reserve, settle, setTime, pool } = await fixture(t);
  await reserve("expired-unknown", 60);
  await settle("expired-unknown", null);
  await reserve("other-owner-live", 30, "owner-b");
  setTime("2026-01-31T04:29:59.999Z");
  assert.equal((await service.expireReservations("owner-a")).released, 0);
  setTime("2026-01-31T04:30:00Z");
  const results = await Promise.all(Array.from({ length: 8 }, () => service.expireReservations("owner-a")));
  assert.equal(results.reduce((n, r) => n + r.released, 0), 1);
  assert.deepEqual((await service.account("owner-a")).balance, { granted: 200, spent: 0, reserved: 0, available: 200 });
  assert.equal((await service.account("owner-b")).balance.reserved, 30);
  const r = (await pool.query("SELECT * FROM mewa_credit_reservations WHERE event_id='expired-unknown'")).rows[0];
  assert(r.released_at); assert.equal(r.settled_at, null); assert.equal(r.actual_micro, null);
  assert.equal(r.reserved_micro, "60000000", "keep the original bound for later evidence reconciliation");
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE event_id='expired-unknown' AND kind='release'")).rows[0].n, 1);
  await service.initialize();
  assert.equal((await service.expireReservations("owner-a")).released, 0, "restarts cannot release twice");
});

test("late settlement after expiry debits the original month without releasing twice", { skip: !url }, async t => {
  const { service, reserve, settle, setTime, pool } = await fixture(t);
  await reserve("late-actual", 60);
  setTime("2026-01-31T04:31:00Z");
  await service.expireReservations();
  setTime("2026-02-01T04:00:00Z");
  await Promise.all(Array.from({ length: 8 }, () => settle("late-actual", 25)));
  const original = (await pool.query("SELECT spent_micro,reserved_micro FROM mewa_credit_periods WHERE owner_id='owner-a' ORDER BY starts_at LIMIT 1")).rows[0];
  assert.deepEqual(original, { spent_micro: "25000000", reserved_micro: "0" });
  assert.deepEqual((await service.account("owner-a")).balance, { granted: 200, spent: 0, reserved: 0, available: 200 });
  const ledger = (await service.ledger("owner-a")).filter(r => r.eventId === "late-actual");
  assert.equal(ledger.filter(r => r.kind === "release").length, 1);
  assert.equal(ledger.filter(r => r.kind === "debit").length, 1);
});

test("expiry racing a real settlement preserves balances and exactly one release", { skip: !url }, async t => {
  const { service, reserve, settle, setTime } = await fixture(t);
  await reserve("expiry-race", 100);
  setTime("2026-01-31T04:31:00Z");
  await Promise.all([service.expireReservations(), settle("expiry-race", 15), service.expireReservations(), settle("expiry-race", 15)]);
  assert.deepEqual((await service.account("owner-a")).balance, { granted: 200, spent: 15, reserved: 0, available: 185 });
  const ledger = (await service.ledger("owner-a")).filter(r => r.eventId === "expiry-race");
  assert.equal(ledger.filter(r => r.kind === "release").length, 1);
  assert.equal(ledger.filter(r => r.kind === "debit").length, 1);
});

test("expired holds restore usable credits but unresolved usage still prevents a paid refund", { skip: !url }, async t => {
  const { service, buy, reserve, settle, setTime, gateway } = await fixture(t);
  const order = await buy();
  await reserve("expired-paid-use", 0);
  setTime("2026-01-31T04:31:00Z");
  await service.expireReservations();
  assert.equal((await service.account("owner-a")).balance.reserved, 0);
  assert.equal((await service.order("owner-a", order.id)).refundEligible, false);
  assert.equal((await service.orders("owner-a")).orders[0].refundEligible, false);
  assert.equal((await service.adminOrders()).orders[0].refundEligible, false);
  await assert.rejects(service.requestRefund(order.id, { requestId: "expired-refund-denied", reason: "unused" }, "admin"), { code: "REFUND_INELIGIBLE" });
  assert.equal(gateway.refundCalls, 0);
  await settle("expired-paid-use", 0);
  assert.equal((await service.order("owner-a", order.id)).refundEligible, true);
});

test("reservation maintenance runs with commerce enabled even when payments are unavailable", { skip: !url }, async t => {
  const { pool, configuration, reserve } = await fixture(t);
  await reserve("no-payment-expiry", 75);
  const service = createCommerceService(pool, configuration, { MEWA_COMMERCE_ENABLED: "true" }, null,
    { now: () => new Date("2026-01-31T04:31:00Z") });
  await service.maintenance();
  assert.equal(service.paymentAvailable, false);
  assert.equal((await service.account("owner-a")).balance.available, 200);
  assert.equal((await service.adminSummary()).unresolvedReservations, 1);
});

test("legacy holds receive deadlines on migration while completed receipts and release markers survive", { skip: !url }, async t => {
  const { pool, service, reserve, settle, setTime } = await fixture(t);
  await reserve("legacy-model-hold", 40);
  await reserve("legacy-browser-hold", 60, "owner-b");
  await pool.query("INSERT INTO mewa_usage_events VALUES('legacy-browser-hold','owner-b','browser',now(),'{}')");
  await reserve("legacy-complete", 10);
  await settle("legacy-complete", 5);
  await pool.query("ALTER TABLE mewa_credit_reservations DROP COLUMN expires_at, DROP COLUMN released_at");
  await service.initialize();
  const rows = (await pool.query("SELECT event_id,extract(epoch FROM expires_at-created_at)::int AS seconds FROM mewa_credit_reservations ORDER BY event_id")).rows;
  assert.equal(rows.find(r => r.event_id === "legacy-model-hold").seconds, 1800);
  assert.equal(rows.find(r => r.event_id === "legacy-browser-hold").seconds, 7500);
  setTime("2026-01-31T04:31:00Z");
  assert.equal((await service.expireReservations()).released, 1);
  assert.equal((await service.account("owner-a")).balance.spent, 5);
  assert.equal((await service.account("owner-b")).balance.reserved, 60);
});

test("legacy metering receipts settle after enabling commerce without a retrospective credit debit", { skip: !url }, async t => {
  const { service, pool, settle } = await fixture(t);
  const before = await service.account("owner-a");
  for (const kind of ["model", "search", "browser", "code"]) {
    for (const explicitMode of [false, true]) {
      const id = `legacy-${kind}-${explicitMode}`;
      const event = { id, ownerId: "owner-a", kind, status: "pending", ...(explicitMode ? { billingMode: "metering" } : {}) };
      await pool.query("INSERT INTO mewa_usage_events(id,owner_id,kind,started_at,event) VALUES($1,'owner-a',$2,now(),$3)", [id, kind, event]);
      await settle(id, 15);
      await settle(id, 15);
      assert.equal((await pool.query("SELECT event->>'billingMode' mode FROM mewa_usage_events WHERE id=$1", [id])).rows[0].mode, "metering");
    }
  }
  assert.deepEqual((await service.account("owner-a")).balance, before.balance);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_reservations")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger WHERE kind='debit'")).rows[0].n, 0);
});

test("missing reservations still reject commerce, contradictory, nonexistent and foreign receipts", { skip: !url }, async t => {
  const { pool, settle } = await fixture(t);
  const markers = [
    { billingMode: "commerce" },
    { priceSnapshot: null },
    { priceSnapshot: { version: "legacy-commerce-v1", input: 10, output: 10 } },
    { billingMode: "metering", priceSnapshot: null },
    { billingMode: null },
    { billingMode: "invalid" },
  ];
  for (const [index, marker] of markers.entries()) {
    const id = `missing-reservation-${index}`;
    await pool.query("INSERT INTO mewa_usage_events(id,owner_id,kind,started_at,event) VALUES($1,'owner-a','search',now(),$2)", [id, { id, ownerId: "owner-a", status: "pending", ...marker }]);
    await assert.rejects(settle(id, 6), { code: "CREDIT_RESERVATION_MISSING" });
    assert.deepEqual((await pool.query("SELECT event FROM mewa_usage_events WHERE id=$1", [id])).rows[0].event, { id, ownerId: "owner-a", status: "pending", ...marker });
  }
  await pool.query("INSERT INTO mewa_usage_events(id,owner_id,kind,started_at,event) VALUES('foreign','owner-b','search',now(),$1)", [{ id: "foreign", ownerId: "owner-b", status: "pending" }]);
  await assert.rejects(settle("foreign", 6), { code: "CREDIT_RESERVATION_MISSING" });
  await assert.rejects(settle("does-not-exist", 6), { code: "CREDIT_RESERVATION_MISSING" });
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_credit_ledger")).rows[0].n, 0);
});

test("actual overage records honest negative balance and blocks new use; zero settlement releases known failures", { skip: !url }, async t => {
  const { service, reserve, settle } = await fixture(t);
  await reserve("overshoot", 100); await settle("overshoot", 250);
  assert.equal((await service.account("owner-a")).balance.available, -50);
  await assert.rejects(reserve("blocked", 1), { code: "CREDIT_INSUFFICIENT" });
  await reserve("before-failure", 90, "owner-b"); await settle("before-failure", 0, "owner-b");
  assert.equal((await service.account("owner-b")).balance.available, 200);
});

test("refund intent survives timeout, freezes allowance, reuses provider request and revokes only its own period", { skip: !url }, async t => {
  const { service, gateway, buy, reserve, setTime } = await fixture(t);
  const first = await buy(); const second = await buy();
  gateway.throwAfterRefund = true;
  const refund = await service.requestRefund(first.id, { requestId: "refund-intent-1", reason: "unused plan" }, "help@mewa.site");
  assert.equal(refund.status, "pending"); assert.equal(gateway.refundCalls, 1);
  await assert.rejects(reserve("frozen", 1), { code: "CREDIT_REFUND_PENDING" });
  setTime("2026-01-31T04:00:11Z");
  const recovered = await service.requestRefund(first.id, { requestId: "refund-intent-1", reason: "unused plan" }, "help@mewa.site");
  assert.equal(recovered.status, "succeeded"); assert.equal(gateway.refundCalls, 1);
  assert.equal((await service.order("owner-a", first.id)).status, "refunded");
  assert.equal((await service.order("owner-a", second.id)).status, "paid");
  const a = await service.account("owner-a"); assert.equal(a.plan, "free"); assert.equal(a.queuedPeriods.length, 1); assert.equal(a.queuedPeriods[0].start, second.period!.start);
  assert.equal((await service.adminSummary()).netFen, 3900);
});

test("refund rejects partial amounts, spent periods, and unsettled reservations without touching gateway", { skip: !url }, async t => {
  const { service, gateway, buy, reserve, settle } = await fixture(t);
  const o = await buy();
  await assert.rejects(service.requestRefund(o.id, { requestId: "partial-refund", reason: "partial", amountFen: 100 }, "admin"), { code: "REFUND_PARTIAL_UNSUPPORTED" });
  await reserve("ongoing", 1);
  await assert.rejects(service.requestRefund(o.id, { requestId: "pending-refund", reason: "pending" }, "admin"), { code: "REFUND_INELIGIBLE" });
  await settle("ongoing", 0.5);
  await assert.rejects(service.requestRefund(o.id, { requestId: "consumed-refund", reason: "consumed" }, "admin"), { code: "REFUND_INELIGIBLE" });
  assert.equal(gateway.refundCalls, 0);
});

test("an unreceived refund retries its original id only after the provider query grace interval", { skip: !url }, async t => {
  const { service, gateway, buy, setTime } = await fixture(t);
  const o = await buy(); gateway.throwBeforeRefund = true;
  const input = { requestId: "unreceived-refund", reason: "unused plan" };
  assert.equal((await service.requestRefund(o.id, input, "admin")).status, "pending");
  await service.requestRefund(o.id, input, "admin"); assert.equal(gateway.refundCalls, 1);
  setTime("2026-01-31T04:00:11Z"); gateway.throwBeforeRefund = false;
  assert.equal((await service.requestRefund(o.id, input, "admin")).status, "succeeded");
  assert.equal(gateway.refundCalls, 2); assert.equal(gateway.refunds.size, 1);
});

test("initial and scheduled refund failures retain safe provider diagnostics and preserve the same refund intent", { skip: !url }, async t => {
  const { service, gateway, buy, setTime, pool, reserve } = await fixture(t);
  const o = await buy(), attempts: RefundInput[] = [];
  const originalRefund = gateway.refund.bind(gateway), originalQuery = gateway.queryRefund.bind(gateway);
  gateway.refund = async input => {
    attempts.push(input);
    throw new AlipayProviderError("alipay.trade.refund", {
      code: "40004", sub_code: "ACQ.SELLER_BALANCE_NOT_ENOUGH", sub_msg: "private provider message",
    });
  };
  const refund = await service.requestRefund(o.id, { requestId: "diagnostic-refund", reason: "unused" }, "admin");
  assert.equal(refund.status, "pending");
  setTime("2026-01-31T04:01:00Z");
  gateway.queryRefund = async () => { throw new AlipayProviderError("alipay.trade.fastpay.refund.query", undefined,
    { cause: { code: "ETIMEDOUT", message: "private transport message" } }); };
  assert.deepEqual(await service.processPending(), { checked: 1, failures: 1 });
  const audits = (await pool.query("SELECT operator,data FROM mewa_commerce_audit WHERE order_id=$1 AND action='refund_recovery_needed' ORDER BY created_at", [o.id])).rows;
  assert.equal(audits.length, 2);
  assert.deepEqual(audits.map(a => [a.operator, a.data.phase]), [["admin", "initial"], ["system", "recovery"]]);
  assert.equal(audits[0].data.provider.subCode, "ACQ.SELLER_BALANCE_NOT_ENOUGH");
  assert.equal(audits[1].data.provider.method, "alipay.trade.fastpay.refund.query");
  assert.equal(audits[1].data.provider.transportCode, "ETIMEDOUT");
  assert(audits.every(a => a.data.refundId === refund.id && a.data.providerRequestId === attempts[0].requestId
    && a.data.code === "PAYMENT_UNAVAILABLE"));
  assert.doesNotMatch(JSON.stringify(audits), /private provider|private transport/);
  assert.equal(attempts.length, 1);
  assert.equal((await service.order("owner-a", o.id)).status, "refunding");
  await assert.rejects(reserve("still-frozen", 1), { code: "CREDIT_REFUND_PENDING" });
  setTime("2026-01-31T04:02:00Z");
  gateway.queryRefund = originalQuery;
  gateway.refund = async input => { attempts.push(input); return originalRefund(input); };
  assert.deepEqual(await service.processPending(), { checked: 1, failures: 0 });
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal((await service.order("owner-a", o.id)).status, "refunded");
});

test("confirmed terminal refund failure unfreezes the paid period without revoking credits and keeps an audit code", { skip: !url }, async t => {
  const { service, gateway, buy, reserve, settle, pool } = await fixture(t);
  const o = await buy(); gateway.failRefund = true;
  const refunded = await service.requestRefund(o.id, { requestId: "terminal-refund", reason: "unused" }, "admin");
  assert.equal(refunded.status, "failed");
  assert.equal((await service.order("owner-a", o.id)).status, "paid");
  const account = await service.account("owner-a");
  assert.equal(account.plan, "plus"); assert.equal(account.balance.available, 3000);
  await reserve("after-failed-refund", 1); await settle("after-failed-refund", 0);
  assert.equal((await service.ledger("owner-a")).some(e => e.kind === "refund"), false);
  const audit = (await pool.query("SELECT data FROM mewa_commerce_audit WHERE action='refund_failed' AND order_id=$1", [o.id])).rows[0];
  assert.equal(audit.data.failureCode, "ACQ.TRADE_HAS_FINISHED");
  await assert.rejects(service.requestRefund(o.id, { requestId: "reason-too-long", reason: "a".repeat(257) }, "admin"), { code: "REFUND_REASON_REQUIRED" });
});

test("missing notification is repaired by query, expired uncertain orders do not become unpaid, late paid result still grants", { skip: !url }, async t => {
  const { service, gateway, setTime } = await fixture(t);
  const o = await service.createOrder("owner-a", { plan: "plus", requestId: "missing-notify" });
  setTime("2026-01-31T05:00:00Z"); gateway.queryUnavailable = true;
  await assert.rejects(service.refreshOrder("owner-a", o.id));
  assert.equal((await service.order("owner-a", o.id)).status, "pending");
  gateway.queryUnavailable = false;
  await service.refreshOrder("owner-a", o.id);
  assert.equal((await service.order("owner-a", o.id)).status, "closed");
  gateway.payments.set(o.outTradeNo, { outTradeNo: o.outTradeNo, tradeNo: "late-paid", amountFen: 3900, status: "paid", paidAt: "2026-01-31T04:20:00Z" });
  await service.refreshOrder("owner-a", o.id);
  assert.equal((await service.order("owner-a", o.id)).status, "paid");
  assert.equal((await service.account("owner-a")).plan, "plus");
});

test("reconciliation persists unavailable bills separately and finds financial mismatches", { skip: !url }, async t => {
  const { service, gateway, buy, setTime } = await fixture(t);
  const o = await buy(); setTime("2026-02-01T04:00:00Z");
  gateway.billUnavailable = true;
  const missing = await service.reconcile({ date: "2026-01-31" }); assert.equal(missing.status, "unavailable");
  gateway.billUnavailable = false;
  gateway.bills = [{ type: "payment", outTradeNo: o.outTradeNo, tradeNo: o.tradeNo!, amountFen: 3900, refundFen: 0 }];
  gateway.bills.push({ type: "payment", outTradeNo: "legacy_other_product", tradeNo: "other-trade", amountFen: 100, refundFen: 0 });
  assert.equal((await service.reconcile({ date: "2026-01-31" })).status, "matched");
  gateway.bills[0].amountFen = 1;
  const mismatch = await service.reconcile({ date: "2026-01-31" }); assert.equal(mismatch.status, "issues"); assert.ok(mismatch.issues.some(i => i.code === "BILL_AMOUNT_MISMATCH"));
  assert.equal((await service.reconciliationRuns()).length, 3);
  await assert.rejects(service.reconcile({ date: "2026-02-01" }), { code: "RECONCILIATION_DATE_INVALID" });
});

test("missing configuration fails purchase closed while manual grant and free allowance remain usable", { skip: !url }, async t => {
  const { pool, configuration } = await fixture(t);
  const service = createCommerceService(pool, configuration, { MEWA_COMMERCE_ENABLED: "true" }, null);
  await assert.rejects(service.createOrder("owner-a", { plan: "plus", requestId: "no-config" }), { code: "PAYMENT_UNAVAILABLE" });
  await pool.query("INSERT INTO mewa_billing_accounts VALUES('owner-b','pro',now()+interval '1 day')");
  const account = await service.account("owner-b");
  assert.equal(account.plan, "pro"); assert.equal(account.balance.available, PLANS.pro.credits); assert.equal(account.paymentAvailable, false);
});

test("zero-estimate unknown use still prevents refund, and manual grant expiry reduces allowance without resetting usage", { skip: !url }, async t => {
  const { service, buy, reserve, settle, pool, setTime } = await fixture(t);
  const purchased = await buy();
  await reserve("zero-estimate", 0);
  await settle("zero-estimate", null);
  await assert.rejects(service.requestRefund(purchased.id, { requestId: "zero-hold-refund", reason: "pending unknown" }, "admin"), { code: "REFUND_INELIGIBLE" });
  await settle("zero-estimate", 0);
  assert.equal((await service.order("owner-a", purchased.id)).refundEligible, true);
  await pool.query("INSERT INTO mewa_billing_accounts VALUES('manual','pro','2026-01-31T05:00:00Z')");
  await reserve("manual-use", 100, "manual"); await settle("manual-use", 100, "manual");
  assert.equal((await service.account("manual")).balance.available, 9900);
  setTime("2026-01-31T06:00:00Z");
  const downgraded = await service.account("manual");
  assert.equal(downgraded.plan, "free"); assert.equal(downgraded.balance.available, 100); assert.equal(downgraded.balance.spent, 100);
});

test("catalog edits refresh Free and manual calendar rights and allowance without resetting usage or holds, while purchases keep their snapshot", { skip: !url }, async t => {
  const { service, buy, reserve, settle, pool, configuration } = await fixture(t);
  const purchased = await buy("purchased");
  await pool.query("INSERT INTO mewa_billing_accounts VALUES('manual','pro','2026-02-28T05:00:00Z')");
  await reserve("free-used", 20, "free-user"); await settle("free-used", 5, "free-user");
  await reserve("free-held", 25, "free-user");
  await reserve("manual-used", 100, "manual"); await settle("manual-used", 25, "manual");
  await reserve("manual-held", 50, "manual");
  const freeBefore = await service.account("free-user");
  const manualBefore = await service.account("manual");
  const paidBefore = await service.account("purchased");
  const catalog = await configuration.catalog();
  Object.assign(catalog.plans.free, { credits: 300, code: true, browserConcurrency: 1, schedules: 2 });
  Object.assign(catalog.plans.pro, { credits: 12000, code: false, browserConcurrency: 0, schedules: 10 });
  Object.assign(catalog.plans.plus, { credits: 6000, monthlyPrice: 50, code: false, browserConcurrency: 2 });
  await configuration.save({ ...catalog, reason: "adjust complimentary entitlements" });
  const free = await service.account("free-user");
  assert.equal(free.period.id, freeBefore.period.id);
  assert.deepEqual(free.rights, catalog.plans.free);
  assert.deepEqual(free.balance, { granted: 300, spent: 5, reserved: 25, available: 270 });
  const manual = await service.account("manual");
  assert.equal(manual.period.id, manualBefore.period.id);
  assert.deepEqual(manual.rights, catalog.plans.pro);
  assert.deepEqual(manual.balance, { granted: 12000, spent: 25, reserved: 50, available: 11925 });
  const paid = await service.account("purchased");
  assert.equal(paid.period.id, purchased.period!.id);
  assert.deepEqual(paid.rights, paidBefore.rights);
  assert.deepEqual(paid.balance, paidBefore.balance);
  const grants = (owner: string) => service.ledger(owner).then(entries => entries.filter(e => e.kind === "grant"));
  assert.deepEqual((await grants("free-user")).map(e => e.credits).sort((a, b) => a - b), [100, 200]);
  assert.deepEqual((await grants("manual")).map(e => e.credits).sort((a, b) => a - b), [2000, 10000]);
  await service.account("free-user"); assert.equal((await grants("free-user")).length, 2);
  const featuresOnly = await configuration.catalog();
  featuresOnly.plans.free.code = false; featuresOnly.plans.pro.code = true;
  await configuration.save({ ...featuresOnly, reason: "feature-only complimentary update" });
  assert.equal((await service.account("free-user")).rights.code, false);
  assert.equal((await service.account("manual")).rights.code, true);
  assert.equal((await grants("free-user")).length, 2);
  assert.equal((await grants("manual")).length, 2);
  const reduced = await configuration.catalog(); reduced.plans.free.credits = 10;
  await configuration.save({ ...reduced, reason: "lower complimentary allowance" });
  await assert.rejects(reserve("blocked-after-reduction", 1, "free-user"), { code: "CREDIT_INSUFFICIENT" });
  assert.deepEqual((await service.account("free-user")).balance, { granted: 10, spent: 5, reserved: 25, available: -20 });
  assert.equal((await grants("free-user")).reduce((sum, e) => sum + e.credits, 0), 10);
});

for (const mode of ["deadline", "shutdown", "already-stopping"] as const) {
  test(`maintenance unlock remains bounded during ${mode}`, { skip: !url, timeout: 10_000 }, async t => {
    const { pool, service, gateway } = await fixture(t);
    const originals = new Map<PoolClient, PoolClient["query"]>();
    const entered = deferred<void>();
    const controller = new AbortController();
    let unlockQueries = 0, destroyed = 0;
    const intercept = (client: PoolClient) => {
      if (originals.has(client)) return;
      const original = client.query;
      originals.set(client, original);
      client.query = ((...args: unknown[]) => {
        const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
        if (text?.includes("pg_advisory_unlock(")) {
          unlockQueries++;
          entered.resolve();
          // Simulate a transport that never resolves, including its own query
          // timeout. The outer release budget/cancellation must still finish.
          return new Promise<never>(() => {});
        }
        return Reflect.apply(original, client, args);
      }) as PoolClient["query"];
    };
    const removed = () => { destroyed++; };
    pool.on("acquire", intercept);
    pool.on("remove", removed);
    if (mode === "already-stopping") gateway.downloadBill = async () => { entered.resolve(); return new Promise<never>(() => {}); };
    try {
      const running = service.maintenance({ signal: controller.signal });
      const finished = mode === "already-stopping" ? assert.rejects(running, /test cancellation/) : running;
      await entered.promise;
      if (mode !== "deadline") controller.abort(new Error("test cancellation"));
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([finished, new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error("maintenance release did not stop")), 2500); })]);
      } finally { clearTimeout(timeout); }
      assert.equal(unlockQueries, mode === "already-stopping" ? 0 : 1);
      // Pool removal completes asynchronously; wait for that observable event,
      // not a sleep, before asserting the broken session was destroyed.
      if (!destroyed) await new Promise<void>(resolve => pool.once("remove", () => resolve()));
      assert.equal(destroyed, 1);
    } finally {
      pool.removeListener("acquire", intercept);
      pool.removeListener("remove", removed);
      for (const [client, original] of originals) client.query = original;
    }
  });
}

test("maintenance confirms unlock before returning even while TCP connection close is delayed", { skip: !url, timeout: 10_000 }, async t => {
  const { pool, service, gateway, setTime } = await fixture(t);
  const delayed: (() => Promise<void>)[] = [];
  const originals = new Map<PoolClient, PoolClient["end"]>();
  const holdConnectionEnd = (client: PoolClient) => {
    if (originals.has(client)) return;
    const original = client.end.bind(client);
    originals.set(client, original);
    client.end = ((callback?: () => void) => {
      delayed.push(async () => { await original(); callback?.(); });
    }) as PoolClient["end"];
  };
  pool.on("acquire", holdConnectionEnd);
  try {
    gateway.billUnavailable = true;
    await service.maintenance();
    assert.equal(gateway.billCalls, 1);
    assert.equal(delayed.length, 1, "the maintenance socket has not been closed by the driver yet");
    const countLocks = () => pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND granted AND classid=hashtext(current_schema())::oid AND objid=hashtext('mewa-commerce-maintenance')::oid");
    assert.equal((await countLocks()).rows[0].n, 0, "maintenance must confirm server-side unlock rather than depend on asynchronous TCP close");
    setTime("2026-01-31T04:30:00Z");
    await service.maintenance();
    assert.equal(gateway.billCalls, 1);
    setTime("2026-01-31T05:01:00Z");
    gateway.billUnavailable = false;
    await service.maintenance();
    assert.equal(gateway.billCalls, 2, "the next eligible worker can acquire the lock before old sockets finish closing");
    assert.equal((await countLocks()).rows[0].n, 0);
  } finally {
    pool.removeListener("acquire", holdConnectionEnd);
    for (const [client, original] of originals) client.end = original;
    await Promise.all(delayed.map(end => end()));
  }
});

test("maintenance has a cross-instance lock, durable minute throttle and hourly unavailable-bill retry", { skip: !url }, async t => {
  const { service, gateway, setTime } = await fixture(t);
  gateway.billUnavailable = true;
  await Promise.all(Array.from({ length: 5 }, () => service.maintenance()));
  assert.equal(gateway.billCalls, 1);
  await service.maintenance(); assert.equal(gateway.billCalls, 1);
  setTime("2026-01-31T04:30:00Z");
  await service.maintenance(); assert.equal(gateway.billCalls, 1);
  setTime("2026-01-31T05:01:00Z");
  gateway.billUnavailable = false;
  await service.maintenance(); assert.equal(gateway.billCalls, 2);
  setTime("2026-01-31T07:30:00Z");
  await service.maintenance(); assert.equal(gateway.billCalls, 2);
  assert.deepEqual((await service.reconciliationRuns()).map(r => r.status), ["matched", "unavailable"]);
});

test("maintenance backfills missed payment and refund days one per tick after a multi-day outage", { skip: !url }, async t => {
  const { service, gateway, buy, setTime } = await fixture(t);
  setTime("2026-01-27T04:00:00Z"); const a = await buy("owner-a");
  setTime("2026-01-28T04:00:00Z"); const b = await buy("owner-b");
  setTime("2026-01-29T04:00:00Z");
  await service.requestRefund(a.id, { requestId: "backfill-refund", reason: "unused" }, "admin");
  gateway.billsByDate.set("2026-01-27", [{ type: "payment", outTradeNo: a.outTradeNo, tradeNo: a.tradeNo!, amountFen: a.amountFen, refundFen: 0 }]);
  gateway.billsByDate.set("2026-01-28", [{ type: "payment", outTradeNo: b.outTradeNo, tradeNo: b.tradeNo!, amountFen: b.amountFen, refundFen: 0 }]);
  gateway.billsByDate.set("2026-01-29", [{ type: "refund", outTradeNo: a.outTradeNo, tradeNo: a.tradeNo!, amountFen: 0, refundFen: a.amountFen }]);
  setTime("2026-02-01T04:00:00Z"); await service.maintenance();
  assert.deepEqual(gateway.billDates, ["2026-01-27"]);
  setTime("2026-02-01T04:01:01Z"); await service.maintenance();
  setTime("2026-02-01T04:02:02Z"); await service.maintenance();
  assert.deepEqual(gateway.billDates, ["2026-01-27", "2026-01-28", "2026-01-29"]);
  assert.ok((await service.reconciliationRuns()).every(r => r.status === "matched"));
  setTime("2026-02-01T04:03:03Z"); await service.maintenance();
  setTime("2026-02-01T07:03:03Z"); await service.maintenance();
  assert.deepEqual(gateway.billDates, ["2026-01-27", "2026-01-28", "2026-01-29", "2026-01-31"]);
});

test("a bill that arrives more than a day late remains queued instead of falling out of yesterday's window", { skip: !url }, async t => {
  const { service, gateway, buy, setTime } = await fixture(t);
  const o = await buy();
  setTime("2026-02-01T04:00:00Z"); gateway.billUnavailable = true;
  await service.maintenance();
  assert.equal((await service.reconciliationRuns())[0].status, "unavailable");
  gateway.billUnavailable = false;
  gateway.billsByDate.set("2026-01-31", [{ type: "payment", outTradeNo: o.outTradeNo, tradeNo: o.tradeNo!, amountFen: o.amountFen, refundFen: 0 }]);
  setTime("2026-02-02T04:00:00Z"); await service.maintenance();
  const latest = (await service.reconciliationRuns())[0];
  assert.equal(latest.date, "2026-01-31"); assert.equal(latest.status, "matched");
  setTime("2026-02-02T04:01:01Z"); await service.maintenance();
  assert.deepEqual(gateway.billDates, ["2026-01-31", "2026-01-31", "2026-02-01"]);
});

async function resetAccounts(pool: Pool, ids = ["owner-a", "owner-b", "new-user"]) {
  await pool.query(`CREATE TABLE mewa_accounts(id text PRIMARY KEY,email text NOT NULL,payload jsonb DEFAULT '{}');
    CREATE TABLE mewa_principals(id text PRIMARY KEY,name text NOT NULL,payload jsonb NOT NULL DEFAULT '{}')`);
  for (const id of ids) await pool.query("INSERT INTO mewa_accounts(id,email) VALUES($1,$2)", [id, `${id}@example.test`]);
  await pool.query("INSERT INTO mewa_principals(id,name,payload) VALUES($1,'测试用户',$2::jsonb)", [ids[0], JSON.stringify({ avatar: '/api/auth/avatars/' + 'a'.repeat(32) })]);
}

test("usage reset covers all current periods, preserves holds/history/future months and paid refund restrictions", { skip: !url }, async t => {
  const { pool, service, buy, reserve, settle, gateway } = await fixture(t);
  await resetAccounts(pool);
  const order = await buy("owner-a", "pro", "yearly");
  await reserve("paid-used", 20); await settle("paid-used", 12.345678);
  await reserve("still-running", 30);
  await reserve("free-used", 10, "owner-b"); await settle("free-used", 8, "owner-b");
  await pool.query("INSERT INTO mewa_usage_events VALUES('immutable','owner-a','model',now(),'{\"status\":\"measured\"}')");
  const history = (await pool.query("SELECT * FROM mewa_usage_events")).rows;
  const future = (await pool.query("SELECT * FROM mewa_credit_periods WHERE order_id=$1 AND period_index>1 ORDER BY period_index", [order.id])).rows;
  const preview = await service.usageResetPreview();
  assert.equal(preview.accounts.length, 3);
  assert.equal(preview.accounts.find(a => a.id === "owner-a")!.avatar, '/api/auth/avatars/' + 'a'.repeat(32));
  assert.equal(preview.accounts.find(a => a.id === "owner-a")!.plan, "pro");
  assert.equal(preview.accounts.find(a => a.id === "new-user")!.balance.spent, 0);
  const input = { requestId: randomUUID(), snapshotVersion: preview.version };
  const result = await service.resetUsage(input, "help@mewa.site");
  assert.equal(result.resetAccounts, 2); assert.equal(result.restoredCredits, 20.345678);
  const current = await service.account("owner-a");
  assert.equal(current.balance.spent, 0); assert.equal(current.balance.reserved, 30);
  assert.equal(current.balance.available, current.balance.granted - 30);
  assert.deepEqual(current.period, preview.accounts.find(a => a.id === "owner-a")!.period);
  assert.deepEqual((await pool.query("SELECT * FROM mewa_usage_events")).rows, history);
  assert.deepEqual((await pool.query("SELECT * FROM mewa_credit_periods WHERE order_id=$1 AND period_index>1 ORDER BY period_index", [order.id])).rows, future);
  assert.equal((await service.order("owner-a", order.id)).refundEligible, false);
  await assert.rejects(service.requestRefund(order.id, { requestId: randomUUID(), reason: "reset must not refund" }, "help@mewa.site"));
  assert.equal(gateway.refundCalls, 0);
  await settle("still-running", 17); await settle("still-running", 17);
  assert.equal((await service.account("owner-a")).balance.spent, 17);
  assert.equal((await service.account("owner-a")).balance.reserved, 0);
  assert.deepEqual(await service.resetUsage(input, "help@mewa.site"), result);
  assert.equal((await service.account("owner-a")).balance.spent, 17, "retry cannot wipe new charges");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_credit_ledger WHERE kind='reset'")).rows[0].n, 2);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_commerce_audit WHERE action='usage_reset'")).rows[0].n, 2);
  await service.initialize();
  assert.equal((await service.order("owner-a", order.id)).refundEligible, false, "migration is repeatable");
});

test("usage reset binds entitlement/cohort/generation, permits live spend changes and serializes competing admins", { skip: !url }, async t => {
  const { pool, service, reserve, settle, setTime } = await fixture(t);
  await resetAccounts(pool);
  const preview = await service.usageResetPreview();
  await reserve("during-hold", 10); await settle("during-hold", 4);
  const attempts = await Promise.allSettled([1, 2].map(() => service.resetUsage({ requestId: randomUUID(), snapshotVersion: preview.version }, "help@mewa.site")));
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  const failure = attempts.find(r => r.status === "rejected") as PromiseRejectedResult;
  assert.equal(failure.reason.code, "USAGE_RESET_STALE");
  const refreshed = await service.usageResetPreview();
  await pool.query("INSERT INTO mewa_accounts(id,email) VALUES('additional','added@example.test')");
  await assert.rejects(service.resetUsage({ requestId: randomUUID(), snapshotVersion: refreshed.version }, "help@mewa.site"), { code: "USAGE_RESET_STALE" });
  const beforeRollover = await service.usageResetPreview();
  setTime("2026-02-01T04:00:00Z");
  await assert.rejects(service.resetUsage({ requestId: randomUUID(), snapshotVersion: beforeRollover.version }, "help@mewa.site"), { code: "USAGE_RESET_STALE" });
});

test("usage reset is atomic on mid-batch failure and validates payloads", { skip: !url }, async t => {
  const { pool, service, reserve, settle } = await fixture(t);
  await resetAccounts(pool, ["owner-a", "owner-b"]);
  for (const owner of ["owner-a", "owner-b"]) { await reserve(owner, 10, owner); await settle(owner, 5, owner); }
  const preview = await service.usageResetPreview();
  await pool.query(`CREATE FUNCTION fail_second_reset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.owner_id='owner-b' AND NEW.spent_micro=0 THEN RAISE EXCEPTION 'fixture interruption'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_reset BEFORE UPDATE ON mewa_credit_periods FOR EACH ROW EXECUTE FUNCTION fail_second_reset()`);
  const input = { requestId: randomUUID(), snapshotVersion: preview.version };
  await assert.rejects(service.resetUsage(input, "help@mewa.site"), /fixture interruption/);
  assert.equal((await service.account("owner-a")).balance.spent, 5);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_usage_resets")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM mewa_credit_ledger WHERE kind='reset'")).rows[0].n, 0);
  for (const value of [null, [], {}, { ...input, amount: 100 }, { ...input, snapshotVersion: "invalid" }])
    await assert.rejects(service.resetUsage(value, "help@mewa.site"), { status: 400 });
});

test('new registration gets one seven-day Pro allowance, expires without renewing, and preserves paid/manual plans', { skip: !url }, async t => {
  const f = await fixture(t);
  await f.pool.query('CREATE TABLE mewa_accounts(id text PRIMARY KEY,payload jsonb)');
  const createdAt = Date.parse('2026-01-31T04:00:00Z');
  for (const id of ['new', 'paid', 'manual', 'old']) await f.pool.query('INSERT INTO mewa_accounts(id,payload) VALUES($1,$2)', [id, JSON.stringify({ createdAt, ...(id === 'old' ? {} : { registrationTrial: true }) })]);
  const accounts = await Promise.all(Array.from({ length: 6 }, () => f.service.account('new')));
  for (const a of accounts) { assert.equal(a.plan, 'pro'); assert.equal(a.registrationTrial, true); assert.equal(a.expiresAt, '2026-02-07T04:00:00.000Z'); assert.equal(a.balance.granted, 2333.33); assert.equal(a.rights.schedules, PLANS.pro.schedules); }
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM mewa_credit_ledger WHERE owner_id='new' AND kind='grant'")).rows[0].n, 1);
  assert.equal((await f.service.account('old')).plan, 'free');
  await f.buy('paid', 'plus'); assert.equal((await f.service.account('paid')).plan, 'plus');
  await f.pool.query("INSERT INTO mewa_billing_accounts VALUES('manual','plus',null)"); assert.equal((await f.service.account('manual')).plan, 'plus');
  f.setTime('2026-02-07T04:00:00Z'); const expired = await f.service.account('new'); assert.equal(expired.plan, 'free'); assert.equal(expired.registrationTrial, false);
  f.setTime('2026-03-01T00:00:00Z'); assert.equal((await f.service.account('new')).plan, 'free');
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM mewa_credit_periods WHERE id='registration:new'")).rows[0].n, 1);
});
