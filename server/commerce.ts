import { createHash, randomUUID } from "node:crypto";
import type { UsageResetPreview, UsageResetResult } from "../src/admin-types.js";
import type { Pool, PoolClient } from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import type { BillingConfiguration } from "./billing-config.js";
import type { PaymentGateway, PaymentResult, RefundResult } from "./alipay.js";
import { AlipayProviderError } from "./alipay.js";
import type { PlanDefinition, PlanId } from "../src/billing-types.js";
import type {
  CommerceAccount, CommerceOrder, CommerceOrders, CommerceRefund,
  CommerceLedgerEntry, CommerceSummary, CommerceReconciliation,
  CommercePeriod, PaidPlanId, ReconciliationIssue, BillingCycle,
} from "../src/commerce-types.js";
import { HttpError } from "./http-error.js";

const MICRO = 1_000_000;
type QueryClient = Pick<PoolClient, "query">;
export const COMMERCE_MAINTENANCE_TIMEOUT_MS = 20_000;
// Model streams renew this lease only on actual upstream response activity.
// A parent task has a separate reservation for each physical model request.
export const CREDIT_RESERVATION_TTL_MS = 30 * 60_000;
const periodSelection = `SELECT p.*,EXISTS(SELECT 1 FROM mewa_credit_reservations r
  WHERE r.period_id=p.id AND r.settled_at IS NULL) AS unresolved_usage FROM mewa_credit_periods p`;
const policy = "仅支持整单完全未使用、所有月份均无待结算用量且服务尚未结束的套餐全额退款；年付会撤销全部 12 个月，其他订单的服务日期不变。";
const iso = (value: Date | string): string => new Date(value).toISOString();
const credits = (value: string | bigint | number): number => Number(value) / MICRO;
const micro = (value: number): bigint => {
  const n = Math.round(value * MICRO);
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(n))
    throw new HttpError(400, "额度数值无效。", "CREDIT_AMOUNT_INVALID");
  return BigInt(n);
};
const requestId = (value: string): string => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(value))
    throw new HttpError(400, "请求标识无效，请刷新后重试。", "COMMERCE_REQUEST_INVALID");
  return value;
};
const dateString = (date: Date): string => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
export function servicePeriodEnd(start: Date, anchorDay = new Date(start.getTime() + 8 * 3600000).getUTCDate()): Date {
  const local = new Date(start.getTime() + 8 * 3600000);
  const last = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 2, 0)).getUTCDate();
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, Math.min(anchorDay, last), local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(), local.getUTCMilliseconds()) - 8 * 3600000);
}
function calendarPeriod(now: Date) {
  const d = new Date(now.getTime() + 8 * 3600000);
  return { start: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 8 * 3600000), end: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 8 * 3600000) };
}
type OrderRow = {
  id: string; owner_id: string; out_trade_no: string; trade_no: string | null;
  plan: PaidPlanId; snapshot: PlanDefinition; amount_fen: number; config_revision: number;
  billing_cycle: BillingCycle;
  status: CommerceOrder["status"]; created_at: Date; expires_at: Date; paid_at: Date | null;
  checkout_url: string | null; refunded_fen: number;
};
type PeriodRow = {
  id: string; owner_id: string; order_id: string | null; plan: PlanId; snapshot: PlanDefinition;
  starts_at: Date; ends_at: Date; anchor_day: number; granted_micro: string;
  spent_micro: string; reserved_micro: string; reset_total_micro: string; status: "active" | "refunded"; refund_pending: boolean;
  period_index: number;
  unresolved_usage?: boolean;
};
type RefundRow = {
  id: string; order_id: string; request_id: string; provider_request_id: string; amount_fen: number;
  status: "pending" | "succeeded" | "failed"; reason: string; created_at: Date; attempted_at?: Date | null;
};
const periodDto = (p: PeriodRow): CommercePeriod => ({ id: p.id, plan: p.plan, start: iso(p.starts_at), end: iso(p.ends_at) });
const refundDto = (r: RefundRow): CommerceRefund => ({ id: r.id, orderId: r.order_id, requestId: r.request_id, amountFen: r.amount_fen, status: r.status, reason: r.reason, createdAt: iso(r.created_at) });
const durationMonths = (row: OrderRow): 1 | 12 => row.billing_cycle === "yearly" ? 12 : 1;
const orderedPeriods = (periods: PeriodRow[]) => [...periods].sort((a, b) => a.starts_at.getTime() - b.starts_at.getTime());
function orderPeriod(periods: PeriodRow[]): CommercePeriod | null {
  const sorted = orderedPeriods(periods);
  return sorted.length ? { ...periodDto(sorted[0]), end: iso(sorted[sorted.length - 1].ends_at) } : null;
}

export function createCommerceService(
  pool: Pool,
  configuration: BillingConfiguration,
  env: NodeJS.ProcessEnv,
  gateway: PaymentGateway | null,
  options: { now?: () => Date } = {},
) {
  const enabled = env.MEWA_COMMERCE_ENABLED === "true";
  const now = options.now ?? (() => new Date());
  const paymentAvailable = enabled && Boolean(gateway?.available);
  const reconciliationDays = Number(env.MEWA_COMMERCE_RECONCILIATION_DAYS ?? 3660);
  if (!Number.isSafeInteger(reconciliationDays) || reconciliationDays < 1 || reconciliationDays > 3660)
    throw new Error("MEWA_COMMERCE_RECONCILIATION_DAYS must be an integer from 1 to 3660");
  // Cancellation is scoped to this worker, never to concurrent checkout/notify
  // requests. Every SQL boundary checks it; an in-flight statement is allowed
  // to finish under the pool's 15-second timeout before rollback/release.
  const maintenanceScope = new AsyncLocalStorage<AbortSignal>();
  function checkMaintenance() { maintenanceScope.getStore()?.throwIfAborted(); }
  async function checked<T>(work: () => Promise<T>): Promise<T> {
    checkMaintenance();
    const result = await work();
    checkMaintenance();
    return result;
  }
  const queryDb = (text: string, values?: unknown[]) => checked(() => pool.query(text, values));
  function checkedClient(client: QueryClient): QueryClient {
    return { query: ((text: string, values?: unknown[]) => checked(() => client.query(text, values))) as QueryClient["query"] };
  }
  function providerRequest<T>(request: () => Promise<T>): Promise<T> {
    checkMaintenance();
    const signal = maintenanceScope.getStore();
    if (!signal) return request();
    return new Promise<T>((resolve, reject) => {
      const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      // Provider operations already have bounded transport timeouts. Cancel our
      // wait, discard late results and recover the persisted intent next run.
      Promise.resolve().then(() => { signal.throwIfAborted(); return request(); }).then(
        value => { signal.removeEventListener("abort", abort); if (signal.aborted) reject(signal.reason); else resolve(value); },
        error => { signal.removeEventListener("abort", abort); reject(error); },
      );
    });
  }
  function requireEnabled(payment = false) {
    if (!enabled) throw new HttpError(503, "购买暂未开放。", "COMMERCE_DISABLED");
    if (payment && !paymentAvailable) throw new HttpError(503, "支付暂未配置完成，请稍后再试。", "PAYMENT_UNAVAILABLE");
  }
  async function ownerLock(client: QueryClient, ownerId: string) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext($1))", [`billing-grant:${ownerId}`]);
  }
  async function transaction<T>(operation: (client: QueryClient) => Promise<T>, readOnly = false): Promise<T> {
    checkMaintenance();
    const client = await pool.connect();
    try { checkMaintenance(); await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN"); const result = await operation(checkedClient(client)); checkMaintenance(); await client.query("COMMIT"); return result; }
    catch (error) {
      await client.query("ROLLBACK");
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === "23505" && pg.constraint === "mewa_commerce_orders_trade_no_key")
        throw new HttpError(409, "支付交易已关联其他订单。", "PAYMENT_DUPLICATE");
      throw error;
    }
    finally { client.release(); }
  }
  async function initialize() {
    await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('mewa-commerce-schema'))");
      await client.query(`
        CREATE TABLE IF NOT EXISTS mewa_commerce_orders (
          id uuid PRIMARY KEY, owner_id text NOT NULL, out_trade_no text NOT NULL UNIQUE,
          trade_no text UNIQUE, plan text NOT NULL CHECK(plan IN ('plus','pro')), snapshot jsonb NOT NULL,
          amount_fen integer NOT NULL CHECK(amount_fen>0), config_revision integer NOT NULL,
          status text NOT NULL CHECK(status IN ('pending','paid','closed','refunding','refunded')),
          created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, paid_at timestamptz,
          checkout_url text, refunded_fen integer NOT NULL DEFAULT 0 CHECK(refunded_fen>=0));
        ALTER TABLE mewa_commerce_orders ADD COLUMN IF NOT EXISTS last_checked_at timestamptz;
        ALTER TABLE mewa_commerce_orders ADD COLUMN IF NOT EXISTS billing_cycle text NOT NULL DEFAULT 'monthly' CHECK(billing_cycle IN ('monthly','yearly'));
        CREATE INDEX IF NOT EXISTS mewa_commerce_order_owner ON mewa_commerce_orders(owner_id,created_at DESC);
        CREATE TABLE IF NOT EXISTS mewa_commerce_order_requests (
          owner_id text NOT NULL, request_id text NOT NULL, order_id uuid NOT NULL REFERENCES mewa_commerce_orders(id),
          PRIMARY KEY(owner_id,request_id));
        CREATE TABLE IF NOT EXISTS mewa_credit_periods (
          id text PRIMARY KEY, owner_id text NOT NULL, order_id uuid REFERENCES mewa_commerce_orders(id),
          plan text NOT NULL, snapshot jsonb NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
          anchor_day integer NOT NULL CHECK(anchor_day BETWEEN 1 AND 31),
          granted_micro bigint NOT NULL CHECK(granted_micro>=0), spent_micro bigint NOT NULL DEFAULT 0 CHECK(spent_micro>=0),
          reserved_micro bigint NOT NULL DEFAULT 0 CHECK(reserved_micro>=0),
          status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','refunded')), refund_pending boolean NOT NULL DEFAULT false,
          CHECK(ends_at>starts_at));
        ALTER TABLE mewa_credit_periods ADD COLUMN IF NOT EXISTS period_index smallint NOT NULL DEFAULT 1 CHECK(period_index BETWEEN 1 AND 12);
        ALTER TABLE mewa_credit_periods ADD COLUMN IF NOT EXISTS reset_total_micro bigint NOT NULL DEFAULT 0 CHECK(reset_total_micro>=0);
        ALTER TABLE mewa_credit_periods DROP CONSTRAINT IF EXISTS mewa_credit_periods_order_id_key;
        CREATE UNIQUE INDEX IF NOT EXISTS mewa_credit_period_order_month ON mewa_credit_periods(order_id,period_index);
        CREATE INDEX IF NOT EXISTS mewa_credit_period_owner ON mewa_credit_periods(owner_id,starts_at,ends_at);
        CREATE TABLE IF NOT EXISTS mewa_credit_reservations (
          event_id text PRIMARY KEY, owner_id text NOT NULL, period_id text NOT NULL REFERENCES mewa_credit_periods(id),
          reserved_micro bigint NOT NULL CHECK(reserved_micro>=0), actual_micro bigint CHECK(actual_micro>=0),
          created_at timestamptz NOT NULL, settled_at timestamptz);
        ALTER TABLE mewa_credit_reservations ADD COLUMN IF NOT EXISTS expires_at timestamptz;
        ALTER TABLE mewa_credit_reservations ADD COLUMN IF NOT EXISTS released_at timestamptz;
        UPDATE mewa_credit_reservations r SET expires_at=created_at + CASE
          WHEN EXISTS(SELECT 1 FROM mewa_usage_events u WHERE u.id=r.event_id AND u.kind='browser')
            THEN interval '125 minutes' ELSE interval '30 minutes' END WHERE expires_at IS NULL;
        ALTER TABLE mewa_credit_reservations ALTER COLUMN expires_at SET NOT NULL;
        CREATE INDEX IF NOT EXISTS mewa_credit_reservation_expiry ON mewa_credit_reservations(expires_at,owner_id)
          WHERE settled_at IS NULL AND released_at IS NULL;
        CREATE INDEX IF NOT EXISTS mewa_credit_reservation_unresolved_period ON mewa_credit_reservations(period_id)
          WHERE settled_at IS NULL;
        CREATE TABLE IF NOT EXISTS mewa_credit_ledger (
          id uuid PRIMARY KEY, owner_id text NOT NULL, period_id text NOT NULL REFERENCES mewa_credit_periods(id),
          event_id text, kind text NOT NULL CHECK(kind IN ('grant','reserve','release','debit','refund')),
          amount_micro bigint NOT NULL, created_at timestamptz NOT NULL);
        CREATE INDEX IF NOT EXISTS mewa_credit_ledger_owner ON mewa_credit_ledger(owner_id,created_at DESC);
        ALTER TABLE mewa_credit_ledger DROP CONSTRAINT IF EXISTS mewa_credit_ledger_kind_check;
        ALTER TABLE mewa_credit_ledger ADD CONSTRAINT mewa_credit_ledger_kind_check CHECK(kind IN ('grant','reserve','release','debit','refund','reset'));
        CREATE TABLE IF NOT EXISTS mewa_usage_resets (
          request_id text PRIMARY KEY, sequence bigserial UNIQUE, snapshot_version text NOT NULL,
          operator text NOT NULL, created_at timestamptz NOT NULL, result jsonb NOT NULL);
        CREATE TABLE IF NOT EXISTS mewa_commerce_refunds (
          id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES mewa_commerce_orders(id), request_id text NOT NULL,
          provider_request_id text NOT NULL UNIQUE, amount_fen integer NOT NULL CHECK(amount_fen>0),
          status text NOT NULL CHECK(status IN ('pending','succeeded','failed')), reason text NOT NULL, operator text NOT NULL,
          created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, UNIQUE(order_id,request_id));
        ALTER TABLE mewa_commerce_refunds ADD COLUMN IF NOT EXISTS last_checked_at timestamptz;
        ALTER TABLE mewa_commerce_refunds ADD COLUMN IF NOT EXISTS attempted_at timestamptz;
        ALTER TABLE mewa_commerce_refunds ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;
        CREATE UNIQUE INDEX IF NOT EXISTS mewa_commerce_refund_live ON mewa_commerce_refunds(order_id) WHERE status!='failed';
        CREATE TABLE IF NOT EXISTS mewa_commerce_reconciliations (
          id uuid PRIMARY KEY, date text NOT NULL, status text NOT NULL, checked_orders integer NOT NULL,
          issues jsonb NOT NULL, created_at timestamptz NOT NULL);
        CREATE INDEX IF NOT EXISTS mewa_commerce_reconciliation_date ON mewa_commerce_reconciliations(date,created_at DESC);
        CREATE INDEX IF NOT EXISTS mewa_commerce_paid_date ON mewa_commerce_orders(paid_at) WHERE paid_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS mewa_commerce_refund_date ON mewa_commerce_refunds(confirmed_at) WHERE confirmed_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS mewa_commerce_reconciliation_attempts (date text PRIMARY KEY, attempted_at timestamptz NOT NULL);
        CREATE TABLE IF NOT EXISTS mewa_commerce_audit (
          id uuid PRIMARY KEY, order_id uuid, operator text NOT NULL, action text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL);
        CREATE TABLE IF NOT EXISTS mewa_commerce_maintenance (
          singleton boolean PRIMARY KEY CHECK(singleton), last_recovery_at timestamptz, last_reconciliation_at timestamptz);
        INSERT INTO mewa_commerce_maintenance(singleton) VALUES(true) ON CONFLICT DO NOTHING;
      `);
    });
  }
  async function append(client: QueryClient, p: PeriodRow, kind: CommerceLedgerEntry["kind"], amount: bigint, eventId: string | null = null) {
    await client.query("INSERT INTO mewa_credit_ledger(id,owner_id,period_id,event_id,kind,amount_micro,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)", [randomUUID(), p.owner_id, p.id, eventId, kind, amount.toString(), now()]);
  }
  async function audit(client: QueryClient, orderId: string | null, operator: string, action: string, data: unknown) {
    await client.query("INSERT INTO mewa_commerce_audit VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(), orderId, operator, action, JSON.stringify(data), now()]);
  }
  async function currentPeriod(client: QueryClient, ownerId: string, persist = true): Promise<PeriodRow> {
    const at = now();
    // Read views project the same effective allowance without granting credits
    // or taking the account write lock. Reserve/settle still use durable rows.
    const projected = (id: string, plan: PlanId, snapshot: PlanDefinition, start: Date, end: Date): PeriodRow => ({
      id, owner_id: ownerId, order_id: null, plan, snapshot, starts_at: start, ends_at: end,
      anchor_day: 1, granted_micro: micro(snapshot.credits).toString(), spent_micro: "0", reserved_micro: "0",
      reset_total_micro: "0", status: "active", refund_pending: false, period_index: 1,
    });
    let p = (await client.query("SELECT * FROM mewa_credit_periods WHERE owner_id=$1 AND order_id IS NOT NULL AND status='active' AND starts_at<=$2 AND ends_at>$2 ORDER BY starts_at DESC LIMIT 1", [ownerId, at])).rows[0] as PeriodRow | undefined;
    if (p) return p;
    const manual = (await client.query("SELECT plan,expires_at FROM mewa_billing_accounts WHERE owner_id=$1", [ownerId])).rows[0];
    const plan: PlanId = manual && (!manual.expires_at || manual.expires_at > at) ? manual.plan : "free";
    const catalog = (await client.query("SELECT plans FROM mewa_plan_config WHERE singleton=true")).rows[0];
    // Only accounts created by the new registration flow qualify. Existing paid
    // purchases and explicit administrator grants always take precedence.
    if (!manual || (manual.expires_at && manual.expires_at <= at)) {
      const trialId = `registration:${ownerId}`;
      const existing = (await client.query("SELECT * FROM mewa_credit_periods WHERE id=$1", [trialId])).rows[0] as PeriodRow | undefined;
      if (existing && existing.status === 'active' && existing.starts_at <= at && existing.ends_at > at) return existing;
      if (!existing) {
        const table = (await client.query("SELECT to_regclass(quote_ident(current_schema()) || '.mewa_accounts') AS name")).rows[0];
        const registered = table.name ? (await client.query("SELECT payload FROM mewa_accounts WHERE id=$1", [ownerId])).rows[0]?.payload : undefined;
        const start = registered?.createdAt, end = start + 7 * 86_400_000;
        if (registered?.registrationTrial === true && Number.isSafeInteger(start) && start <= at.getTime() && end > at.getTime()) {
          const trial: PlanDefinition = { ...catalog.plans.pro, credits: Math.round(catalog.plans.pro.credits * 7 / 30 * 100) / 100 };
          const amount = micro(trial.credits);
          if (!persist) return projected(trialId, "pro", trial, new Date(start), new Date(end));
          const gifted = (await client.query("INSERT INTO mewa_credit_periods(id,owner_id,plan,snapshot,starts_at,ends_at,anchor_day,granted_micro) VALUES($1,$2,'pro',$3,$4,$5,1,$6) RETURNING *", [trialId, ownerId, JSON.stringify(trial), new Date(start), new Date(end), amount.toString()])).rows[0] as PeriodRow;
          await append(client, gifted, "grant", amount);
          return gifted;
        }
      }
    }
    const snapshot: PlanDefinition = catalog.plans[plan];
    const bounds = calendarPeriod(at);
    // One non-purchased allowance per calendar month, even after a manual plan change.
    const id = `calendar:${ownerId}:${iso(bounds.start)}`;
    p = (await client.query("SELECT * FROM mewa_credit_periods WHERE id=$1", [id])).rows[0] as PeriodRow | undefined;
    if (p) {
      const previous = p.snapshot;
      const changed = (Object.keys(snapshot) as (keyof PlanDefinition)[])
        .some(key => snapshot[key] !== previous[key]);
      if (p.plan !== plan || changed) {
        // Free and manual grants follow current catalog rights. A tier or catalog
        // change adjusts this month's allowance without resetting usage or holds.
        // Purchased periods returned above keep the original order snapshot.
        const allowance = micro(snapshot.credits);
        const delta = allowance - BigInt(p.granted_micro);
        if (!persist) return { ...p, plan, snapshot, granted_micro: allowance.toString() };
        const updated = (await client.query("UPDATE mewa_credit_periods SET plan=$2,snapshot=$3,granted_micro=$4 WHERE id=$1 RETURNING *", [p.id, plan, JSON.stringify(snapshot), allowance.toString()])).rows[0] as PeriodRow;
        if (delta !== 0n) await append(client, updated, "grant", delta);
        return updated;
      }
      return p;
    }
    const amount = micro(snapshot.credits);
    if (!persist) return projected(id, plan, snapshot, bounds.start, bounds.end);
    p = (await client.query("INSERT INTO mewa_credit_periods(id,owner_id,plan,snapshot,starts_at,ends_at,anchor_day,granted_micro) VALUES($1,$2,$3,$4,$5,$6,1,$7) RETURNING *", [id, ownerId, plan, JSON.stringify(snapshot), bounds.start, bounds.end, amount.toString()])).rows[0] as PeriodRow;
    await append(client, p, "grant", amount);
    return p;
  }
  async function accountView(ownerId: string, persist: boolean): Promise<CommerceAccount> {
    return transaction(async (client) => {
      if (persist) await ownerLock(client, ownerId);
      const p = await currentPeriod(client, ownerId, persist);
      const queued = (await client.query("SELECT * FROM mewa_credit_periods WHERE owner_id=$1 AND order_id IS NOT NULL AND status='active' AND starts_at>$2 ORDER BY starts_at", [ownerId, now()])).rows as PeriodRow[];
      const manual = (await client.query("SELECT expires_at FROM mewa_billing_accounts WHERE owner_id=$1", [ownerId])).rows[0];
      const grant = BigInt(p.granted_micro), spent = BigInt(p.spent_micro), reserved = BigInt(p.reserved_micro);
      return { enabled, paymentAvailable, plan: p.plan, rights: { ...p.snapshot, yearlyPrice: p.snapshot.yearlyPrice ?? Math.round(p.snapshot.monthlyPrice * 700) / 100 },
        registrationTrial: p.id.startsWith("registration:"),
        expiresAt: p.id.startsWith("registration:") ? iso(p.ends_at) : p.order_id ? iso(queued.length ? queued[queued.length - 1].ends_at : p.ends_at) : (p.plan !== "free" && manual?.expires_at ? iso(manual.expires_at) : null),
        period: periodDto(p), balance: { granted: credits(grant), reserved: credits(reserved), spent: credits(spent), available: p.refund_pending ? 0 : credits(grant - spent - reserved) }, queuedPeriods: queued.map(periodDto) };
    }, !persist);
  }
  /** Explicit initialization/synchronization command, used by grant notifications. */
  const account = (ownerId: string) => accountView(ownerId, true);
  /** Read-only display/feature view; a paid action must still reserve atomically. */
  const readAccount = (ownerId: string) => accountView(ownerId, false);
  async function resetLock(client: QueryClient) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('mewa-usage-reset'))");
  }
  async function resetSnapshot(client: QueryClient) {
    const identities = (await client.query(`SELECT a.id,a.email,coalesce(p.name,a.email) AS name,coalesce(p.payload->>'avatar','') AS avatar
      FROM mewa_accounts a LEFT JOIN mewa_principals p ON p.id=a.id ORDER BY a.id`)).rows as { id: string; name: string; email: string; avatar?: string }[];
    const periods: PeriodRow[] = [];
    for (const identity of identities) {
      await ownerLock(client, identity.id);
      periods.push(await currentPeriod(client, identity.id));
    }
    const generation = (await client.query("SELECT coalesce(max(sequence),0)::text AS n FROM mewa_usage_resets")).rows[0].n;
    // Live usage and holds may change during the five-second gesture. The token
    // binds the account cohort, entitlement periods and last reset, not a stale balance.
    const version = createHash("sha256").update(JSON.stringify([generation, periods.map(p =>
      [p.owner_id, p.id, p.plan, p.granted_micro, p.reset_total_micro, p.refund_pending])])).digest("hex");
    const preview: UsageResetPreview = { version, generatedAt: iso(now()), accounts: identities.map((identity, i) => {
      const p = periods[i], granted = BigInt(p.granted_micro), spent = BigInt(p.spent_micro), reserved = BigInt(p.reserved_micro);
      return { ...identity, plan: p.plan, period: periodDto(p), balance: {
        granted: credits(granted), spent: credits(spent), reserved: credits(reserved), available: p.refund_pending ? 0 : credits(granted - spent - reserved),
      } };
    }) };
    return { periods, preview };
  }
  async function usageResetPreview(): Promise<UsageResetPreview> {
    requireEnabled();
    return transaction(async client => { await resetLock(client); return (await resetSnapshot(client)).preview; });
  }
  async function resetUsage(input: unknown, operator: string): Promise<UsageResetResult> {
    requireEnabled();
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["requestId", "snapshotVersion"].includes(key)))
      throw new HttpError(400, "重置请求无效。", "USAGE_RESET_INVALID");
    const body = input as { requestId: string; snapshotVersion: string };
    const id = requestId(body.requestId);
    if (typeof body.snapshotVersion !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotVersion))
      throw new HttpError(400, "请先加载当前用量。", "USAGE_RESET_INVALID");
    return transaction(async client => {
      await resetLock(client);
      const previous = (await client.query("SELECT snapshot_version,result FROM mewa_usage_resets WHERE request_id=$1", [id])).rows[0];
      if (previous) {
        if (previous.snapshot_version !== body.snapshotVersion) throw new HttpError(409, "请求标识已被使用，请刷新。", "USAGE_RESET_CONFLICT");
        return previous.result as UsageResetResult;
      }
      // Registration cannot change the target cohort halfway through the batch.
      await client.query("LOCK TABLE mewa_accounts IN SHARE MODE");
      const { periods, preview } = await resetSnapshot(client);
      if (preview.version !== body.snapshotVersion) throw new HttpError(409, "用户、计费周期或重置记录已变化，请刷新用量后重试。", "USAGE_RESET_STALE");
      let restored = 0n, resetAccounts = 0;
      for (const p of periods) {
        const spent = BigInt(p.spent_micro);
        if (spent === 0n) continue;
        await client.query("UPDATE mewa_credit_periods SET spent_micro=0,reset_total_micro=reset_total_micro+$2 WHERE id=$1", [p.id, spent.toString()]);
        await append(client, p, "reset", spent, id);
        await audit(client, p.order_id, operator, "usage_reset", { requestId: id, ownerId: p.owner_id, periodId: p.id, restoredMicro: spent.toString(), reservedMicro: p.reserved_micro });
        restored += spent; resetAccounts++;
      }
      const result: UsageResetResult = { requestId: id, resetAt: iso(now()), totalAccounts: periods.length, resetAccounts, restoredCredits: credits(restored) };
      await client.query("INSERT INTO mewa_usage_resets(request_id,snapshot_version,operator,created_at,result) VALUES($1,$2,$3,$4,$5)", [id, body.snapshotVersion, operator, now(), JSON.stringify(result)]);
      return result;
    });
  }
  async function expireReservations(ownerId?: string) {
    if (!enabled) return { released: 0 };
    const at = now();
    // Bounded work, no network calls, and the same owner lock as reserve/settle.
    // Expiry releases spendable credits; it does not invent a zero-cost receipt.
    const owners = (await queryDb(`SELECT DISTINCT owner_id FROM (
      SELECT owner_id FROM mewa_credit_reservations WHERE settled_at IS NULL AND released_at IS NULL
        AND expires_at<=$1 ${ownerId ? "AND owner_id=$2" : ""} ORDER BY expires_at,event_id LIMIT 100
      ) due ORDER BY owner_id`, ownerId ? [at, ownerId] : [at])).rows;
    let released = 0;
    for (const owner of owners) {
      released += await transaction(async client => {
        await ownerLock(client, owner.owner_id);
        const rows = (await client.query(`UPDATE mewa_credit_reservations SET released_at=$2
          WHERE event_id IN (SELECT event_id FROM mewa_credit_reservations WHERE owner_id=$1
            AND settled_at IS NULL AND released_at IS NULL AND expires_at<=$2
            ORDER BY expires_at,event_id LIMIT 100) RETURNING *`, [owner.owner_id, at])).rows;
        for (const r of rows) {
          const p = (await client.query("UPDATE mewa_credit_periods SET reserved_micro=reserved_micro-$2 WHERE id=$1 RETURNING *", [r.period_id, r.reserved_micro])).rows[0] as PeriodRow;
          await append(client, p, "release", BigInt(r.reserved_micro), r.event_id);
        }
        return rows.length;
      });
    }
    return { released };
  }
  async function reserve(client: QueryClient, event: { id: string; ownerId: string; kind: string; startedAt: string }, maxCredits: number, leaseMs = CREDIT_RESERVATION_TTL_MS) {
    if (!enabled) return;
    // Even a zero-priced operation retains a tiny hold until its result is known.
    // Otherwise an unresolved zero estimate would allow a refund to race settlement.
    const amount = micro(maxCredits) || 1n;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < CREDIT_RESERVATION_TTL_MS || leaseMs > 3 * 3600_000)
      throw new Error("Invalid credit reservation lease");
    await ownerLock(client, event.ownerId);
    const previous = (await client.query("SELECT owner_id FROM mewa_credit_reservations WHERE event_id=$1", [event.id])).rows[0];
    if (previous) {
      if (previous.owner_id !== event.ownerId) throw new HttpError(409, "用量标识已被使用。", "CREDIT_EVENT_CONFLICT");
      return;
    }
    const p = await currentPeriod(client, event.ownerId);
    // A feature precheck may have completed before an administrator revoked
    // the plan. Recheck physical tool capabilities inside the same owner lock
    // as the reservation; a display snapshot cannot authorize dispatch.
    if (event.kind === "code" && !p.snapshot.code || event.kind === "browser" && !p.snapshot.browserConcurrency)
      throw new HttpError(403, "当前套餐不包含此功能，请在“套餐与用量”中查看权益。", "PLAN_FEATURE_REQUIRED");
    if (p.refund_pending) throw new HttpError(409, "套餐退款处理中，请等待处理完成。", "CREDIT_REFUND_PENDING");
    if (BigInt(p.granted_micro) - BigInt(p.spent_micro) - BigInt(p.reserved_micro) < amount)
      throw new HttpError(402, "当前周期额度不足，请等待下个周期或购买套餐。", "CREDIT_INSUFFICIENT", { requiredCredits: credits(amount), availableCredits: credits(BigInt(p.granted_micro) - BigInt(p.spent_micro) - BigInt(p.reserved_micro)), resetAt: iso(p.ends_at) });
    const createdAt = now();
    await client.query("INSERT INTO mewa_credit_reservations(event_id,owner_id,period_id,reserved_micro,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6)", [event.id, event.ownerId, p.id, amount.toString(), createdAt, new Date(createdAt.getTime() + leaseMs)]);
    await client.query("UPDATE mewa_credit_periods SET reserved_micro=reserved_micro+$2 WHERE id=$1", [p.id, amount.toString()]);
    await append(client, p, "reserve", amount, event.id);
  }
  async function renewReservation(eventId: string, ownerId: string) {
    if (!enabled) return false;
    return transaction(async client => {
      await ownerLock(client, ownerId);
      const at = now();
      const updated = await client.query(`UPDATE mewa_credit_reservations SET expires_at=greatest(expires_at,$3)
        WHERE event_id=$1 AND owner_id=$2 AND settled_at IS NULL AND released_at IS NULL AND expires_at>$4
          AND EXISTS(SELECT 1 FROM mewa_usage_events u WHERE u.id=$1 AND u.owner_id=$2 AND u.event->>'status'='pending')`,
      [eventId, ownerId, new Date(at.getTime() + CREDIT_RESERVATION_TTL_MS), at]);
      return !!updated.rowCount;
    });
  }
  async function settle(client: QueryClient, eventId: string, ownerId: string, actualCredits: number | null) {
    if (!enabled || actualCredits === null) return;
    const amount = micro(actualCredits);
    await ownerLock(client, ownerId);
    const reservation = (await client.query("SELECT * FROM mewa_credit_reservations WHERE event_id=$1", [eventId])).rows[0];
    if (!reservation) {
      // Receipts started before commerce was enabled must remain metering-only.
      // Older commerce receipts always have priceSnapshot (null for tools), so
      // missing reservations on those receipts still fail closed. Persist the
      // explicit mode when settling an older metering receipt for the first time.
      const legacy = await client.query(`UPDATE mewa_usage_events
        SET event=jsonb_set(event,'{billingMode}','"metering"'::jsonb)
        WHERE id=$1 AND owner_id=$2 AND NOT (event ? 'priceSnapshot')
          AND (NOT (event ? 'billingMode') OR event->>'billingMode'='metering')
        RETURNING id`, [eventId, ownerId]);
      if (legacy.rowCount) return;
      throw new HttpError(409, "用量没有对应的预占记录，需人工核实。", "CREDIT_RESERVATION_MISSING");
    }
    if (reservation.owner_id !== ownerId) throw new HttpError(409, "用量归属不一致。", "CREDIT_EVENT_CONFLICT");
    if (reservation.settled_at) return;
    const p = (await client.query("SELECT * FROM mewa_credit_periods WHERE id=$1", [reservation.period_id])).rows[0] as PeriodRow;
    await client.query("UPDATE mewa_credit_reservations SET actual_micro=$2,settled_at=$3 WHERE event_id=$1", [eventId, amount.toString(), now()]);
    const held = reservation.released_at ? 0n : BigInt(reservation.reserved_micro);
    await client.query("UPDATE mewa_credit_periods SET reserved_micro=reserved_micro-$2,spent_micro=spent_micro+$3 WHERE id=$1", [p.id, held.toString(), amount.toString()]);
    if (!reservation.released_at) await append(client, p, "release", held, eventId);
    await append(client, p, "debit", amount, eventId);
  }
  async function assertManualGrantAllowed(ownerId: string, client?: QueryClient) {
    if (!enabled) return;
    const check = async (db: QueryClient) => {
      await ownerLock(db, ownerId);
      const exists = (await db.query("SELECT 1 FROM mewa_credit_periods WHERE owner_id=$1 AND order_id IS NOT NULL AND status='active' AND ends_at>$2 UNION ALL SELECT 1 FROM mewa_commerce_orders WHERE owner_id=$1 AND status='pending' LIMIT 1", [ownerId, now()])).rowCount;
      if (exists) throw new HttpError(409, "该用户已有付费周期，请通过订单处理权益变更。", "PAID_PLAN_MANUAL_CONFLICT");
    };
    return client ? check(client) : transaction(check);
  }
  function eligibility(row: OrderRow, periods: PeriodRow[]) {
    if (row.status !== "paid") return "仅已支付订单可申请退款。";
    if (periods.length !== durationMonths(row)) return "订单服务周期不完整，请先核实。";
    if (periods.some(p => p.status !== "active") || periods.every(p => p.ends_at <= now())) return "套餐周期已结束或已撤销。";
    if (periods.some(p => p.refund_pending)) return "此订单已在退款处理中。";
    if (periods.some(p => BigInt(p.spent_micro) + BigInt(p.reset_total_micro) !== 0n)) return "此订单已有额度消费，不符合未使用全额退款规则。";
    if (periods.some(p => BigInt(p.reserved_micro) !== 0n || p.unresolved_usage)) return "此订单有待结算用量，请先核实用量。";
    return null;
  }
  function orderDto(row: OrderRow, periods: PeriodRow[] = []): CommerceOrder {
    const reason = eligibility(row, periods);
    return { id: row.id, ownerId: row.owner_id, outTradeNo: row.out_trade_no, tradeNo: row.trade_no,
      plan: row.plan, planName: row.snapshot.name, amountFen: row.amount_fen, credits: row.snapshot.credits,
      billingCycle: row.billing_cycle ?? "monthly", durationMonths: durationMonths(row),
      status: row.status, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at), paidAt: row.paid_at ? iso(row.paid_at) : null,
      period: orderPeriod(periods), checkoutUrl: row.status === "pending" && row.expires_at > now() ? row.checkout_url : null,
      refundedFen: row.refunded_fen, refundEligible: reason === null, refundIneligibleReason: reason, refundPolicy: policy };
  }
  async function order(ownerId: string, id: string): Promise<CommerceOrder> {
    const row = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE id::text=$1 AND owner_id=$2", [id, ownerId])).rows[0] as OrderRow | undefined;
    if (!row) throw new HttpError(404, "订单不存在。", "ORDER_NOT_FOUND");
    const periods = (await queryDb(`${periodSelection} WHERE p.order_id=$1 ORDER BY p.starts_at`, [row.id])).rows as PeriodRow[];
    return orderDto(row, periods);
  }
  async function createOrder(ownerId: string, input: { plan: PaidPlanId; requestId: string; billingCycle?: BillingCycle }): Promise<CommerceOrder> {
    requireEnabled(true); requestId(input.requestId);
    if (input.plan !== "plus" && input.plan !== "pro") throw new HttpError(400, "请选择付费套餐。", "ORDER_PLAN_INVALID");
    const billingCycle = input.billingCycle === undefined ? "monthly" : input.billingCycle;
    if (billingCycle !== "monthly" && billingCycle !== "yearly") throw new HttpError(400, "请选择月付或年付。", "ORDER_CYCLE_INVALID");
    const id = await transaction(async (client) => {
      await ownerLock(client, ownerId);
      const old = (await client.query("SELECT order_id FROM mewa_commerce_order_requests WHERE owner_id=$1 AND request_id=$2", [ownerId, input.requestId])).rows[0];
      if (old) {
        const prior = (await client.query("SELECT plan,billing_cycle FROM mewa_commerce_orders WHERE id=$1", [old.order_id])).rows[0];
        if (prior.plan !== input.plan || prior.billing_cycle !== billingCycle) throw new HttpError(409, "此请求已用于其他套餐或付费周期。", "ORDER_REQUEST_CONFLICT");
        return old.order_id as string;
      }
      const latest = (await client.query("SELECT plan FROM mewa_credit_periods WHERE owner_id=$1 AND order_id IS NOT NULL AND status='active' AND ends_at>$2 ORDER BY ends_at DESC LIMIT 1", [ownerId, now()])).rows[0];
      const manual = (await client.query("SELECT plan,expires_at FROM mewa_billing_accounts WHERE owner_id=$1", [ownerId])).rows[0];
      if (latest && latest.plan !== input.plan) throw new HttpError(409, "当前付费周期仅支持续期同一套餐，请在周期结束后购买其他套餐。", "ORDER_PLAN_CHANGE_UNAVAILABLE");
      if (!latest && manual?.plan !== undefined && manual.plan !== "free" && (!manual.expires_at || manual.expires_at > now()))
        throw new HttpError(409, "当前有管理员授予的套餐，请在权益结束后购买。", "ORDER_MANUAL_PLAN_CONFLICT");
      const pending = (await client.query("SELECT id,plan,billing_cycle FROM mewa_commerce_orders WHERE owner_id=$1 AND status='pending' AND expires_at>$2 ORDER BY created_at LIMIT 1", [ownerId, now()])).rows[0];
      let orderId: string;
      if (pending) {
        if (pending.plan !== input.plan || pending.billing_cycle !== billingCycle) throw new HttpError(409, "已有其他套餐或付费周期待支付，请先完成或等待订单关闭。", "ORDER_PENDING_CONFLICT");
        orderId = pending.id;
      } else {
        const catalog = (await client.query("SELECT * FROM mewa_plan_config WHERE singleton=true")).rows[0];
        const snapshot: PlanDefinition = catalog.plans[input.plan];
        const amount = Math.round((billingCycle === "yearly" ? snapshot.yearlyPrice : snapshot.monthlyPrice) * 100);
        if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpError(503, "套餐价格尚未配置。", "ORDER_PRICE_UNAVAILABLE");
        orderId = randomUUID();
        await client.query("INSERT INTO mewa_commerce_orders(id,owner_id,out_trade_no,plan,snapshot,amount_fen,config_revision,status,created_at,expires_at,billing_cycle) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10)",
          [orderId, ownerId, `mewa_${orderId.replaceAll("-", "")}`, input.plan, JSON.stringify(snapshot), amount, catalog.revision, now(), new Date(now().getTime() + 30 * 60000), billingCycle]);
      }
      await client.query("INSERT INTO mewa_commerce_order_requests VALUES($1,$2,$3)", [ownerId, input.requestId, orderId]);
      return orderId;
    });
    const current = await order(ownerId, id);
    if (current.status === "pending" && Date.parse(current.expiresAt) > now().getTime() && !current.checkoutUrl) {
      const checkout = await gateway!.checkout({ id: current.id, outTradeNo: current.outTradeNo, amountFen: current.amountFen, subject: `Mewa ${current.planName} ${current.billingCycle === "yearly" ? "一年" : "一个月"}套餐`, expiresAt: current.expiresAt });
      await queryDb("UPDATE mewa_commerce_orders SET checkout_url=$2 WHERE id=$1 AND status='pending'", [id, checkout.url]);
    }
    return order(ownerId, id);
  }
  async function applyPayment(result: PaymentResult) {
    const row = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE out_trade_no=$1", [result.outTradeNo])).rows[0] as OrderRow | undefined;
    if (!row) throw new HttpError(404, "支付订单不存在。", "PAYMENT_ORDER_UNKNOWN");
    await transaction(async (client) => {
      await ownerLock(client, row.owner_id);
      const current = (await client.query("SELECT * FROM mewa_commerce_orders WHERE id=$1 FOR UPDATE", [row.id])).rows[0] as OrderRow;
      if (current.amount_fen !== result.amountFen || (current.trade_no && current.trade_no !== result.tradeNo)) throw new HttpError(409, "支付金额或交易标识不一致，需核实。", "PAYMENT_MISMATCH");
      if (result.status !== "paid") {
        if (result.status === "closed" && current.status === "pending") await client.query("UPDATE mewa_commerce_orders SET status='closed' WHERE id=$1", [row.id]);
        return;
      }
      if (!result.tradeNo) throw new HttpError(409, "支付交易标识缺失。", "PAYMENT_MISMATCH");
      if (["paid", "refunding", "refunded"].includes(current.status)) return;
      const duplicate = (await client.query("SELECT id FROM mewa_commerce_orders WHERE trade_no=$1 AND id!=$2", [result.tradeNo, row.id])).rowCount;
      if (duplicate) throw new HttpError(409, "支付交易已关联其他订单。", "PAYMENT_DUPLICATE");
      const paidAt = result.paidAt ? new Date(result.paidAt) : now();
      if (!Number.isFinite(paidAt.getTime()) || paidAt.getTime() > now().getTime() + 60000) throw new HttpError(409, "支付时间无效。", "PAYMENT_MISMATCH");
      const previous = (await client.query("SELECT * FROM mewa_credit_periods WHERE owner_id=$1 AND order_id IS NOT NULL AND status='active' ORDER BY ends_at DESC LIMIT 1", [row.owner_id])).rows[0] as PeriodRow | undefined;
      let start = previous && previous.ends_at > paidAt ? previous.ends_at : paidAt;
      const anchor = previous && previous.ends_at > paidAt ? previous.anchor_day : new Date(start.getTime() + 8 * 3600000).getUTCDate();
      const periods: PeriodRow[] = [];
      for (let month = 1; month <= durationMonths(current); month++) {
        const end = servicePeriodEnd(start, anchor);
        const p = (await client.query("INSERT INTO mewa_credit_periods(id,owner_id,order_id,plan,snapshot,starts_at,ends_at,anchor_day,granted_micro,period_index) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *", [`purchase:${row.id}${month === 1 ? "" : `:${month}`}`, row.owner_id, row.id, current.plan, JSON.stringify(current.snapshot), start, end, anchor, micro(current.snapshot.credits).toString(), month])).rows[0] as PeriodRow;
        // Persist each month's immutable allowance; it is only spendable once
        // starts_at is reached, never as one annual balance paid out upfront.
        await append(client, p, "grant", micro(current.snapshot.credits));
        periods.push(p);
        start = end;
      }
      await client.query("UPDATE mewa_commerce_orders SET status='paid',trade_no=$2,paid_at=$3 WHERE id=$1", [row.id, result.tradeNo, paidAt]);
      await audit(client, row.id, "alipay", "payment_confirmed", { tradeNo: result.tradeNo, amountFen: result.amountFen, billingCycle: current.billing_cycle, durationMonths: durationMonths(current), period: orderPeriod(periods) });
    });
  }
  async function handleNotification(fields: Record<string, string>) {
    requireEnabled(true);
    const result = await gateway!.verifyNotification(fields);
    await applyPayment(result);
  }
  async function refreshOrder(ownerId: string, id: string) {
    requireEnabled(true);
    const current = await order(ownerId, id);
    if (current.status === "refunded") return current;
    const result = await providerRequest(() => gateway!.query(current.outTradeNo));
    if (result) await applyPayment(result);
    if (current.status === "pending" && Date.parse(current.expiresAt) <= now().getTime()) {
      if (result?.status === "pending") {
        // Closing is a provider operation. Query afterward handles payment winning the race.
        await providerRequest(() => gateway!.close(current.outTradeNo));
        const closed = await providerRequest(() => gateway!.query(current.outTradeNo));
        if (closed) await applyPayment(closed);
      } else if (!result) {
        await transaction(async (client) => {
          await ownerLock(client, ownerId);
          await client.query("UPDATE mewa_commerce_orders SET status='closed' WHERE id=$1 AND status='pending'", [id]);
        });
      }
    }
    return order(ownerId, id);
  }
  async function list(input: { ownerId?: string; page?: number; search?: string; status?: string }): Promise<CommerceOrders> {
    const page = input.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new HttpError(400, "页码无效。", "ORDER_PAGE_INVALID");
    const status = input.status || null;
    if (status && !["pending", "paid", "closed", "refunding", "refunded"].includes(status)) throw new HttpError(400, "订单状态无效。", "ORDER_STATUS_INVALID");
    const query = `FROM mewa_commerce_orders WHERE ($1::text IS NULL OR owner_id=$1) AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR strpos(owner_id,$3)>0 OR strpos(out_trade_no,$3)>0 OR strpos(coalesce(trade_no,''),$3)>0)`;
    const args = [input.ownerId ?? null, status, input.search?.trim().slice(0, 200) || null];
    const all = await queryDb(`SELECT * ${query} ORDER BY created_at DESC,id DESC LIMIT 25 OFFSET $4`, [...args, (page - 1) * 25]);
    const count = await queryDb(`SELECT count(*)::int AS n ${query}`, args);
    const periods = all.rows.length ? (await queryDb(`${periodSelection} WHERE p.order_id=ANY($1::uuid[])`, [all.rows.map(r => r.id)])).rows as PeriodRow[] : [];
    return { orders: all.rows.map(r => orderDto(r as OrderRow, periods.filter(p => p.order_id === r.id))), total: count.rows[0].n, page, pageSize: 25 };
  }
  const orders = (ownerId: string, input: { page?: number } = {}) => list({ ownerId, ...input });
  const adminOrders = (input: { page?: number; search?: string; status?: string } = {}) => list(input);
  async function applyRefund(refund: RefundRow, result: RefundResult) {
    const orderRow = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE id=$1", [refund.order_id])).rows[0] as OrderRow;
    if (result.requestId !== refund.provider_request_id || result.amountFen !== refund.amount_fen || (result.tradeNo && result.tradeNo !== orderRow.trade_no)) throw new HttpError(409, "退款结果与请求不一致，需核实。", "REFUND_MISMATCH");
    await transaction(async (client) => {
      await ownerLock(client, orderRow.owner_id);
      const current = (await client.query("SELECT * FROM mewa_commerce_refunds WHERE id=$1", [refund.id])).rows[0] as RefundRow;
      if (current.status === "succeeded") return;
      if (result.status === "pending") return;
      if (current.status === "failed") return;
      const periods = (await client.query("SELECT * FROM mewa_credit_periods WHERE order_id=$1", [refund.order_id])).rows as PeriodRow[];
      if (periods.length !== durationMonths(orderRow)) throw new HttpError(409, "退款订单服务周期不完整，请先核实。", "REFUND_PERIODS_INVALID");
      const refundedAt = (result as RefundResult & { refundedAt?: string }).refundedAt;
      const confirmedAt = refundedAt ? new Date(refundedAt) : now();
      if (!Number.isFinite(confirmedAt.getTime()) || confirmedAt.getTime() > now().getTime() + 60000) throw new HttpError(409, "退款时间无效。", "REFUND_MISMATCH");
      await client.query("UPDATE mewa_commerce_refunds SET status=$2,updated_at=$3,confirmed_at=$4 WHERE id=$1", [refund.id, result.status, now(), result.status === "succeeded" ? confirmedAt : null]);
      await client.query("UPDATE mewa_credit_periods SET refund_pending=false,status=$2 WHERE order_id=$1", [refund.order_id, result.status === "succeeded" ? "refunded" : "active"]);
      await client.query("UPDATE mewa_commerce_orders SET status=$2,refunded_fen=$3 WHERE id=$1", [refund.order_id, result.status === "succeeded" ? "refunded" : "paid", result.status === "succeeded" ? refund.amount_fen : 0]);
      if (result.status === "succeeded") for (const p of periods) await append(client, p, "refund", BigInt(p.granted_micro));
      await audit(client, refund.order_id, "alipay", `refund_${result.status}`, { refundId: refund.id, amountFen: result.amountFen, failureCode: result.failureCode ?? null });
    });
  }
  async function recoverRefund(refund: RefundRow, firstAttempt = false) {
    const o = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE id=$1", [refund.order_id])).rows[0] as OrderRow;
    const input = { outTradeNo: o.out_trade_no, tradeNo: o.trade_no!, requestId: refund.provider_request_id, amountFen: refund.amount_fen, reason: refund.reason };
    const claimed = await transaction(async client => {
      await ownerLock(client, o.owner_id);
      const current = (await client.query("SELECT * FROM mewa_commerce_refunds WHERE id=$1", [refund.id])).rows[0] as RefundRow;
      if (current.status !== "pending" || (current.attempted_at && now().getTime() - current.attempted_at.getTime() < 10000)) return false;
      await client.query("UPDATE mewa_commerce_refunds SET attempted_at=$2 WHERE id=$1", [refund.id, now()]);
      return true;
    });
    if (!claimed) return;
    // The first call sends the persisted intent. Recovery waits at least ten seconds,
    // queries first, and replays the SAME request/amount when Alipay reports no success.
    // Missing refund_status is not a terminal failure (official refund.query contract).
    const existing = firstAttempt ? null : await providerRequest(() => gateway!.queryRefund(input));
    await applyRefund(refund, existing?.status === "succeeded" ? existing : await providerRequest(() => gateway!.refund(input)));
  }
  async function recordRefundRecovery(refund: RefundRow, error: unknown, operator: string, phase: "initial" | "recovery") {
    await transaction(client => audit(client, refund.order_id, operator, "refund_recovery_needed", {
      refundId: refund.id, providerRequestId: refund.provider_request_id, phase,
      code: error instanceof HttpError ? error.code : "PROVIDER_UNAVAILABLE",
      ...(error instanceof AlipayProviderError ? { provider: error.diagnostics } : {}),
    }));
  }
  async function requestRefund(orderId: string, input: { requestId: string; reason: string; amountFen?: number }, operator: string): Promise<CommerceRefund> {
    requireEnabled(true); requestId(input.requestId);
    if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 256 || !operator)
      throw new HttpError(400, "请填写退款原因。", "REFUND_REASON_REQUIRED");
    const row = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE id::text=$1", [orderId])).rows[0] as OrderRow | undefined;
    if (!row) throw new HttpError(404, "订单不存在。", "ORDER_NOT_FOUND");
    let firstAttempt = false;
    const refund = await transaction(async (client) => {
      await ownerLock(client, row.owner_id);
      const prior = (await client.query("SELECT * FROM mewa_commerce_refunds WHERE order_id=$1 AND request_id=$2", [row.id, input.requestId])).rows[0] as RefundRow | undefined;
      if (prior) {
        if ((input.amountFen !== undefined && input.amountFen !== prior.amount_fen) || input.reason.trim() !== prior.reason) throw new HttpError(409, "退款请求参数已发生变化，请使用原请求重试。", "REFUND_REQUEST_CONFLICT");
        return prior;
      }
      const current = (await client.query("SELECT * FROM mewa_commerce_orders WHERE id=$1", [row.id])).rows[0] as OrderRow;
      const periods = (await client.query(`${periodSelection} WHERE p.order_id=$1`, [row.id])).rows as PeriodRow[];
      const issue = eligibility(current, periods);
      if (issue) throw new HttpError(409, issue, "REFUND_INELIGIBLE");
      if (input.amountFen !== undefined && input.amountFen !== current.amount_fen) throw new HttpError(400, "当前仅支持未使用套餐全额退款，不支持部分退款。", "REFUND_PARTIAL_UNSUPPORTED");
      const id = randomUUID();
      firstAttempt = true;
      const created = (await client.query("INSERT INTO mewa_commerce_refunds(id,order_id,request_id,provider_request_id,amount_fen,status,reason,operator,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'pending',$6,$7,$8,$8) RETURNING *", [id, row.id, input.requestId, `refund_${id.replaceAll("-", "")}`, current.amount_fen, input.reason.trim(), operator, now()])).rows[0] as RefundRow;
      await client.query("UPDATE mewa_credit_periods SET refund_pending=true WHERE order_id=$1", [row.id]);
      await client.query("UPDATE mewa_commerce_orders SET status='refunding' WHERE id=$1", [row.id]);
      await audit(client, row.id, operator, "refund_requested", { refundId: id, amountFen: current.amount_fen, reason: input.reason.trim() });
      return created;
    });
    if (refund.status === "pending") {
      try { await recoverRefund(refund, firstAttempt); }
      catch (error) {
        // A timeout is uncertain, not a failed refund. The durable intent remains frozen for recovery.
        await recordRefundRecovery(refund, error, operator, firstAttempt ? "initial" : "recovery");
      }
    }
    return refundDto((await queryDb("SELECT * FROM mewa_commerce_refunds WHERE id=$1", [refund.id])).rows[0] as RefundRow);
  }
  async function processPending(options: { deadline?: number; limit?: number } = {}) {
    if (!paymentAvailable) return { checked: 0, failures: 0 };
    const deadline = options.deadline ?? Date.now() + 20000;
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    let checked = 0, failures = 0;
    // One fair queue across payments and refunds prevents one failed category starving the other.
    const work = (await queryDb(`SELECT 'order' AS kind,id,owner_id,last_checked_at,created_at FROM mewa_commerce_orders WHERE status='pending'
      UNION ALL SELECT 'refund' AS kind,id,NULL AS owner_id,last_checked_at,created_at FROM mewa_commerce_refunds WHERE status='pending'
      ORDER BY last_checked_at NULLS FIRST,created_at LIMIT $1`, [limit])).rows;
    for (const item of work) {
      checkMaintenance();
      if (Date.now() >= deadline) break;
      if (item.kind === "order") {
        await queryDb("UPDATE mewa_commerce_orders SET last_checked_at=$2 WHERE id=$1", [item.id, now()]);
        try { await refreshOrder(item.owner_id, item.id); } catch { checkMaintenance(); failures++; }
      } else {
        await queryDb("UPDATE mewa_commerce_refunds SET last_checked_at=$2 WHERE id=$1", [item.id, now()]);
        const r = (await queryDb("SELECT * FROM mewa_commerce_refunds WHERE id=$1", [item.id])).rows[0] as RefundRow;
        try { await recoverRefund(r); }
        catch (error) {
          checkMaintenance();
          await recordRefundRecovery(r, error, "system", "recovery");
          failures++;
        }
      }
      checked++;
    }
    return { checked, failures };
  }
  async function ledger(ownerId: string): Promise<CommerceLedgerEntry[]> {
    const result = await queryDb("SELECT * FROM mewa_credit_ledger WHERE owner_id=$1 ORDER BY created_at DESC,id DESC LIMIT 200", [ownerId]);
    return result.rows.map(r => ({ id: r.id, periodId: r.period_id, eventId: r.event_id, kind: r.kind, credits: credits(r.amount_micro), createdAt: iso(r.created_at) }));
  }
  async function adminSummary(): Promise<CommerceSummary> {
    const row = (await queryDb(`SELECT count(*) FILTER(WHERE paid_at IS NOT NULL)::int AS paid,
      count(*) FILTER(WHERE status='pending')::int AS pending, coalesce(sum(amount_fen) FILTER(WHERE paid_at IS NOT NULL),0) AS gross,
      coalesce(sum(refunded_fen),0) AS refunded FROM mewa_commerce_orders`)).rows[0];
    const pending = (await queryDb("SELECT count(*)::int AS n FROM mewa_commerce_refunds WHERE status='pending'")).rows[0].n;
    const unresolved = (await queryDb("SELECT count(*)::int AS n FROM mewa_credit_reservations WHERE settled_at IS NULL")).rows[0].n;
    const issues = (await queryDb("SELECT coalesce(sum(jsonb_array_length(issues)),0)::int AS n FROM (SELECT DISTINCT ON(date) issues FROM mewa_commerce_reconciliations ORDER BY date,created_at DESC) AS latest")).rows[0].n;
    return { paidOrders: row.paid, pendingOrders: row.pending, grossFen: Number(row.gross), refundedFen: Number(row.refunded), netFen: Number(row.gross) - Number(row.refunded), pendingRefunds: pending, unresolvedReservations: unresolved, reconciliationIssues: issues };
  }
  async function reconcile(input: { date?: string } = {}, recoveryAlreadyRun = false): Promise<CommerceReconciliation> {
    requireEnabled(true);
    const date = input.date ?? dateString(new Date(now().getTime() - 86400000));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00+08:00`)) || dateString(new Date(`${date}T00:00:00+08:00`)) !== date || date >= dateString(now())) throw new HttpError(400, "请选择已经结束的账单日期。", "RECONCILIATION_DATE_INVALID");
    const issues: ReconciliationIssue[] = [];
    const issue = (orderId: string | null, code: string, detail: string) => issues.push({ id: randomUUID(), orderId, code, detail });
    const recovery = recoveryAlreadyRun ? { failures: 0 } : await processPending();
    if (recovery.failures) issue(null, "RECOVERY_INCOMPLETE", `${recovery.failures} 笔支付或退款仍需重试查询。`);
    let status: CommerceReconciliation["status"] = "matched", checkedOrders = 0;
    try {
      const bill = await providerRequest(() => gateway!.downloadBill(date));
      if (bill.date !== date) throw new Error("Bill date mismatch");
      const grouped = new Map<string, { tradeNo: string; paid: number; refunded: number }>();
      for (const r of bill.rows) {
        checkMaintenance();
        // An existing merchant app may also sell unrelated products.
        if (!r.outTradeNo.startsWith("mewa_")) continue;
        const key = r.outTradeNo;
        const prior = grouped.get(key) ?? { tradeNo: r.tradeNo, paid: 0, refunded: 0 };
        if (prior.tradeNo !== r.tradeNo) issue(null, "BILL_IDENTITY_CONFLICT", `账单订单 ${key} 关联多个交易号。`);
        if (r.type === "refund") prior.refunded += r.refundFen;
        else prior.paid += r.amountFen;
        grouped.set(key, prior);
      }
      const dayStart = new Date(`${date}T00:00:00+08:00`), dayEnd = new Date(dayStart.getTime() + 86400000);
      const expected = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE paid_at >=$1 AND paid_at<$2", [dayStart, dayEnd])).rows as OrderRow[];
      for (const [outTradeNo, totals] of grouped) {
        let o = (await queryDb("SELECT * FROM mewa_commerce_orders WHERE out_trade_no=$1", [outTradeNo])).rows[0] as OrderRow | undefined;
        checkedOrders++;
        if (!o) { issue(null, "BILL_ORDER_UNKNOWN", `支付宝账单订单 ${outTradeNo} 未找到本地记录。`); continue; }
        if (totals.tradeNo !== o.trade_no) issue(o.id, "BILL_TRADE_MISMATCH", "账单交易号与本地记录不一致。");
        if (totals.paid && totals.paid !== o.amount_fen) issue(o.id, "BILL_AMOUNT_MISMATCH", "账单收款金额与订单快照不一致。");
        if (totals.paid && !o.paid_at) issue(o.id, "BILL_PAYMENT_UNCONFIRMED", "账单已收款，本地仍未确认，需查询补单。");
        const refunds = (await queryDb("SELECT coalesce(sum(amount_fen),0)::int AS n FROM mewa_commerce_refunds WHERE order_id=$1 AND status='succeeded' AND confirmed_at >=$2 AND confirmed_at<$3", [o.id, dayStart, dayEnd])).rows[0].n;
        if (totals.refunded !== refunds) issue(o.id, "BILL_REFUND_MISMATCH", "当日账单退款与本地确认记录不一致，可能需要核实退款时间或外部退款。");
      }
      for (const o of expected) if (!grouped.get(o.out_trade_no)?.paid) issue(o.id, "BILL_PAYMENT_MISSING", "本地记录当日已支付，支付宝当日账单没有对应收款。");
      const expectedRefunds = (await queryDb("SELECT DISTINCT o.id,o.out_trade_no FROM mewa_commerce_orders o JOIN mewa_commerce_refunds r ON r.order_id=o.id WHERE r.status='succeeded' AND r.confirmed_at >=$1 AND r.confirmed_at<$2", [dayStart, dayEnd])).rows;
      for (const o of expectedRefunds) if (!grouped.get(o.out_trade_no)?.refunded) issue(o.id, "BILL_REFUND_MISSING", "本地当日确认退款，账单无对应退款，请核实实际入账日期。");
    } catch (error) {
      checkMaintenance();
      status = "unavailable";
      issue(null, "BILL_UNAVAILABLE", error instanceof HttpError ? error.message : "账单暂不可用，未将缺失账单视作零交易。");
    }
    if (status !== "unavailable" && issues.length) status = "issues";
    const result: CommerceReconciliation = { id: randomUUID(), date, status, checkedOrders, issues, createdAt: now().toISOString() };
    await queryDb("INSERT INTO mewa_commerce_reconciliations VALUES($1,$2,$3,$4,$5,$6)", [result.id, date, status, checkedOrders, JSON.stringify(issues), result.createdAt]);
    return result;
  }
  async function reconciliationRuns(): Promise<CommerceReconciliation[]> {
    const rows = (await queryDb("SELECT * FROM mewa_commerce_reconciliations ORDER BY created_at DESC LIMIT 30")).rows;
    return rows.map(r => ({ id: r.id, date: r.date, status: r.status, checkedOrders: r.checked_orders, issues: r.issues, createdAt: iso(r.created_at) }));
  }
  async function runMaintenance() {
    if (!enabled) return;
    // Session lock is only for this background worker, never an account/business lock.
    // Reserve one pool connection while network work uses the remaining pool capacity.
    checkMaintenance();
    const client = await pool.connect();
    const db = checkedClient(client);
    let locked = false;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtext(current_schema()),hashtext('mewa-commerce-maintenance')) AS locked")).rows[0].locked;
      checkMaintenance();
      if (!locked) return;
      const at = now();
      const state = (await db.query("SELECT * FROM mewa_commerce_maintenance WHERE singleton=true")).rows[0];
      if (state.last_recovery_at && at.getTime() - state.last_recovery_at.getTime() < 60000) return;
      await db.query("UPDATE mewa_commerce_maintenance SET last_recovery_at=$1 WHERE singleton=true", [at]);
      await expireReservations();
      if (!paymentAvailable) return;
      await processPending();
      const local = new Date(at.getTime() + 8 * 3600000);
      if (local.getUTCHours() < 9) return;
      const today = new Date(`${dateString(at)}T00:00:00+08:00`);
      const earliest = new Date(today.getTime() - reconciliationDays * 86400000);
      const yesterday = dateString(new Date(today.getTime() - 86400000));
      const retryBefore = new Date(at.getTime() - 3600000);
      // Backfill real business dates rather than generating every calendar day.
      // Creation dates also catch a payment whose notification/query was missed.
      // An unavailable report remains a candidate after it stops being "yesterday".
      const pendingDate = (await db.query(`WITH business_dates AS (
          SELECT to_char(created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS date FROM mewa_commerce_orders WHERE created_at >=$1 AND created_at<$2
          UNION SELECT to_char(paid_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') FROM mewa_commerce_orders WHERE paid_at >=$1 AND paid_at<$2
          UNION SELECT to_char(confirmed_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') FROM mewa_commerce_refunds WHERE confirmed_at >=$1 AND confirmed_at<$2
          UNION SELECT date FROM mewa_commerce_reconciliations WHERE date >=$3 AND date<=$4
          UNION SELECT $4::text
        ) SELECT dates.date FROM business_dates dates
        LEFT JOIN LATERAL (SELECT status,created_at FROM mewa_commerce_reconciliations WHERE date=dates.date ORDER BY created_at DESC LIMIT 1) report ON true
        LEFT JOIN mewa_commerce_reconciliation_attempts attempt ON attempt.date=dates.date
        WHERE (report.status IS NULL OR (report.status!='matched' AND report.created_at<=$5))
          AND (attempt.attempted_at IS NULL OR attempt.attempted_at<=$5)
        ORDER BY dates.date LIMIT 1`, [earliest, today, dateString(earliest), yesterday, retryBefore])).rows[0];
      if (!pendingDate) return;
      const date: string = pendingDate.date;
      // Persist per-date attempts before network I/O. Different missing dates can
      // catch up each minute, while crashes or late bills retry a date hourly.
      await db.query("INSERT INTO mewa_commerce_reconciliation_attempts(date,attempted_at) VALUES($1,$2) ON CONFLICT(date) DO UPDATE SET attempted_at=excluded.attempted_at", [date, at]);
      await db.query("UPDATE mewa_commerce_maintenance SET last_reconciliation_at=$1 WHERE singleton=true", [at]);
      await reconcile({ date }, true);
    } finally {
      const signal = maintenanceScope.getStore();
      if (locked && !signal?.aborted) {
        // pool.release(true) starts an asynchronous TCP close; it does not
        // confirm that PostgreSQL has released this session lock. A healthy
        // worker must acknowledge unlock before another invocation can start.
        const releaseSignal = AbortSignal.any([AbortSignal.timeout(1000), ...(signal ? [signal] : [])]);
        try {
          await maintenanceScope.run(releaseSignal, () => providerRequest(() => client.query(
            "SELECT pg_advisory_unlock(hashtext(current_schema()),hashtext('mewa-commerce-maintenance'))",
          )));
        } catch { /* Cancellation or a broken connection falls back to destruction. */ }
      }
      // Never issue more SQL after cancellation. Destroying this dedicated
      // connection also covers an uncertain acquisition or failed unlock.
      client.release(true);
    }
  }
  async function maintenance(options: { signal?: AbortSignal; deadline?: number } = {}) {
    if (!enabled) return;
    const controller = new AbortController();
    const stop = () => controller.abort(options.signal?.reason);
    const budget = Math.max(0, Math.min(COMMERCE_MAINTENANCE_TIMEOUT_MS, (options.deadline ?? Infinity) - Date.now()));
    const timer = setTimeout(() => controller.abort(new DOMException("Commerce maintenance deadline reached", "TimeoutError")), budget);
    timer.unref();
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) stop();
    if (budget === 0) controller.abort(new DOMException("Commerce maintenance deadline reached", "TimeoutError"));
    try { await maintenanceScope.run(controller.signal, runMaintenance); }
    finally { clearTimeout(timer); options.signal?.removeEventListener("abort", stop); }
  }

  return { enabled, paymentAvailable, initialize, account, readAccount, usageResetPreview, resetUsage, reserve, settle, expireReservations, renewReservation, assertManualGrantAllowed, createOrder, order, orders, refreshOrder, handleNotification, requestRefund, processPending, maintenance, adminOrders, adminSummary, ledger, reconcile, reconciliationRuns };
}
export type CommerceService = ReturnType<typeof createCommerceService>;
