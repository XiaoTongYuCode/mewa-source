import { Router } from "express";
import type { AdminCodeSender } from "./admin-auth.js";
import { createBillingConfiguration } from "./billing-config.js";
import { createBillingAdminRouter } from "./billing-admin.js";
import { createCommerceService, CREDIT_RESERVATION_TTL_MS } from "./commerce.js";
import { createAlipayGateway, type PaymentGateway } from "./alipay.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  PLANS,
  type PlanId,
  type PlanDefinition,
  type ModelRate,
  type ModelUsage,
  type UsageEvent,
  type UsageKind,
  type UsageScope,
  type BillingOverview,
  type PendingUsageReceipt,
  type UsageReconciliationInput,
} from "../src/billing-types.js";
import { HttpError } from "./http-error.js";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const count = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
/** Provider totals include cache/reasoning subsets; never add those twice. Missing is not zero. */
export function normalizeModelUsage(value: unknown): ModelUsage | null {
  const raw = record(value);
  if (
    !raw ||
    raw.cache_read_input_tokens !== undefined ||
    raw.cache_creation_input_tokens !== undefined
  )
    return null;
  const input = raw.prompt_tokens ?? raw.input_tokens,
    output = raw.completion_tokens ?? raw.output_tokens;
  if (!count(input) || !count(output)) return null;
  const cache =
    record(raw.prompt_tokens_details ?? raw.input_tokens_details)
      ?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    0;
  const reasoning = record(
    raw.completion_tokens_details ?? raw.output_tokens_details,
  )?.reasoning_tokens;
  const details = record(raw.input_tokens_details);
  const writes = details?.cache_write_tokens;
  const writeDetails = record(details?.cache_write_tokens_details);
  const shortWrites = writeDetails?.ttl_30m_tokens, longWrites = writeDetails?.ttl_12h_tokens;
  if (
    !count(cache) ||
    cache > input ||
    (reasoning !== undefined && (!count(reasoning) || reasoning > output)) ||
    (writes !== undefined && (!count(writes) || writes + cache > input)) ||
    (writeDetails !== undefined && (!count(shortWrites) || !count(longWrites) || shortWrites + longWrites !== writes))
  )
    return null;
  return {
    inputTokens: input,
    cachedInputTokens: cache,
    outputTokens: output,
    reasoningTokens: reasoning === undefined ? null : (reasoning as number),
    ...(writes !== undefined ? { cacheWriteTokens: writes as number } : {}),
    ...(writeDetails ? { cacheWrite30mTokens: shortWrites as number, cacheWrite12hTokens: longWrites as number } : {}),
  };
}
export function modelRates(env: NodeJS.ProcessEnv): Record<string, ModelRate> {
  if (!env.MEWA_MODEL_RATES_JSON?.trim()) return {};
  const parsed = record(JSON.parse(env.MEWA_MODEL_RATES_JSON));
  if (!parsed)
    throw new Error("MEWA_MODEL_RATES_JSON must be a model-to-rate object");
  const result: Record<string, ModelRate> = Object.create(null);
  for (const [model, value] of Object.entries(parsed)) {
    const r = record(value);
    if (
      !model ||
      model.length > 200 ||
      !r ||
      !["input", "cachedInput", "output"].every(
        (k) =>
          typeof r[k] === "number" &&
          Number.isFinite(r[k]) &&
          Number(r[k]) >= 0 &&
          Number(r[k]) <= 100000,
      ) ||
      ['cacheWrite30m', 'cacheWrite12h'].some(k => r[k] !== undefined && (typeof r[k] !== 'number' || !Number.isFinite(r[k]) || Number(r[k]) < 0 || Number(r[k]) > 100000)) ||
      Number(r.cachedInput) > Number(r.input) ||
      typeof r.version !== "string" ||
      !/^[a-zA-Z0-9._-]{1,64}$/.test(r.version)
    )
      throw new Error("Invalid MEWA_MODEL_RATES_JSON rate");
    result[model] = r as unknown as ModelRate;
  }
  return result;
}
export function priceModel(usage: ModelUsage, rate?: ModelRate): number | null {
  if (!rate) return null;
  const writes = usage.cacheWriteTokens ?? 0;
  if (writes && (usage.cacheWrite30mTokens === undefined || usage.cacheWrite12hTokens === undefined ||
      usage.cacheWrite30mTokens > 0 && rate.cacheWrite30m === undefined || usage.cacheWrite12hTokens > 0 && rate.cacheWrite12h === undefined)) return null;
  // Yuan / million tokens -> credits, rounded to one millionth of a credit.
  return (
    Math.round(
      ((usage.inputTokens - usage.cachedInputTokens - writes) * rate.input +
        usage.cachedInputTokens * rate.cachedInput +
        (usage.cacheWrite30mTokens ?? 0) * (rate.cacheWrite30m ?? 0) +
        (usage.cacheWrite12hTokens ?? 0) * (rate.cacheWrite12h ?? 0) +
        usage.outputTokens * rate.output) *
        100,
    ) / 1e6
  );
}
/** Plan a smaller request after admission fails; reserve() remains the atomic authority. */
export function affordableModelReservation(rate: ModelRate | undefined, availableCredits: number,
  requested: { inputTokens: number; outputTokens: number }) {
  if (!rate || !Number.isFinite(availableCredits) || availableCredits <= 0) return null;
  const inputCost = Math.max(rate.input, rate.cacheWrite30m ?? 0, rate.cacheWrite12h ?? 0) * 100;
  const outputCost = rate.output * 100;
  // Work in microcredits and leave one microcredit for price rounding.
  const available = Math.floor(availableCredits * 1e6) - 1;
  const minimumOutput = Math.min(1024, requested.outputTokens);
  const affordableOutput = outputCost ? Math.floor((available - requested.inputTokens * inputCost) / outputCost) : requested.outputTokens;
  if (requested.inputTokens * inputCost <= available && affordableOutput >= minimumOutput)
    return { inputTokens: requested.inputTokens, outputTokens: Math.min(requested.outputTokens, affordableOutput) };
  const inputTokens = inputCost ? Math.min(requested.inputTokens, Math.floor((available - minimumOutput * outputCost) / inputCost)) : requested.inputTokens;
  if (inputTokens <= 256 || available < minimumOutput * outputCost) return null;
  return { inputTokens, outputTokens: minimumOutput };
}
export function billingPeriod(now: Date) {
  // Natural calendar month in Asia/Shanghai during the metering phase.
  const local = new Date(now.getTime() + 8 * 3600000);
  const year = local.getUTCFullYear(),
    month = local.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1) - 8 * 3600000).toISOString(),
    end: new Date(Date.UTC(year, month + 1, 1) - 8 * 3600000).toISOString(),
  };
}
export const isPlan = (value: unknown): value is PlanId =>
  typeof value === "string" && Object.hasOwn(PLANS, value);
/** Trusted, enforced execution bounds, never a price supplied by a browser client. */
export type UsageReservation =
  | { inputTokens: number; outputTokens: number }
  | { quantity: number };
export function isBillingLimitError(value: unknown): value is { code: string; message?: string; error?: unknown; details?: Record<string, unknown> } {
  const code = record(value)?.code;
  return typeof code === "string" && ["CREDIT_INSUFFICIENT", "CREDIT_REFUND_PENDING", "MODEL_UNPRICED", "USAGE_ALREADY_STARTED"].includes(code);
}
export function assertSchedulePlan(
  plan: PlanId | PlanDefinition,
  activeCount: number,
  intervalMinutes?: number,
) {
  const rights = typeof plan === "string" ? PLANS[plan] : plan;
  if (activeCount >= rights.schedules)
    throw new HttpError(
      403,
      "当前套餐的生效定时任务数量已达上限，请暂停其他任务或升级套餐。",
      "PLAN_SCHEDULE_LIMIT",
    );
  if (intervalMinutes !== undefined && intervalMinutes < rights.intervalMinutes)
    throw new HttpError(
      403,
      "这个执行频率超出当前套餐权益，请调整间隔或升级套餐。",
      "PLAN_SCHEDULE_INTERVAL",
    );
}
export function createBillingService(
  pool: Pool,
  env: NodeJS.ProcessEnv = process.env,
  options: { sendAdminCode?: AdminCodeSender; paymentGateway?: PaymentGateway | null } = {},
) {
  const rates = modelRates(env);
  const configuration = createBillingConfiguration(pool);
  const commerce = createCommerceService(pool, configuration, env,
    options.paymentGateway === undefined ? createAlipayGateway(env) : options.paymentGateway);
  async function initialize() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('mewa-billing-schema'))",
      );
      await client.query(`CREATE TABLE IF NOT EXISTS mewa_billing_accounts (
        owner_id text PRIMARY KEY, plan text NOT NULL CHECK(plan IN ('free','plus','pro')), expires_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
        ALTER TABLE mewa_billing_accounts ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
        CREATE TABLE IF NOT EXISTS mewa_billing_grants (
        id uuid PRIMARY KEY, owner_id text NOT NULL, plan text NOT NULL, expires_at timestamptz, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
        CREATE TABLE IF NOT EXISTS mewa_usage_events (
        id text PRIMARY KEY, owner_id text NOT NULL, kind text NOT NULL, started_at timestamptz NOT NULL, event jsonb NOT NULL);
        CREATE TABLE IF NOT EXISTS mewa_usage_reconciliations (
        id uuid PRIMARY KEY, event_id text NOT NULL UNIQUE, owner_id text NOT NULL, operator text NOT NULL,
        reason text NOT NULL, evidence text NOT NULL, previous_event jsonb NOT NULL, resolved_event jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
        CREATE INDEX IF NOT EXISTS mewa_usage_owner_period ON mewa_usage_events(owner_id,started_at DESC,id DESC);`);
      await configuration.initialize(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await commerce.initialize();
  }
  async function account(ownerId: string) {
    const account = await commerce.readAccount(ownerId);
    return { plan: account.plan, expiresAt: account.expiresAt, registrationTrial: account.registrationTrial };
  }
  async function entitlements(ownerId: string) {
    const account = await commerce.readAccount(ownerId);
    return { plan: account.plan, expiresAt: account.expiresAt, rights: account.rights };
  }
  async function assertFeature(
    ownerId: string,
    feature: "browser" | "code" | "background",
  ) {
    const { rights } = await entitlements(ownerId);
    if (
      !(feature === "browser"
        ? rights.browserConcurrency
        : feature === "code"
          ? rights.code
          : rights.backgroundConcurrency)
    )
      throw new HttpError(
        403,
        "当前套餐不包含此功能，请在“套餐与用量”中查看权益。",
        "PLAN_FEATURE_REQUIRED",
      );
    return rights;
  }
  async function begin(
    scope: UsageScope,
    kind: UsageKind,
    model: string | null = null,
    id = randomUUID() as string,
    reservation?: UsageReservation,
  ) {
    if (!scope.ownerId || !scope.runId)
      throw new Error("Usage requires a trusted payer and run");
    const rate =
      model && Object.hasOwn(rates, model) ? rates[model] : undefined;
    let maxCredits = 0;
    if (commerce.enabled) {
      if (kind === "model") {
        if (!rate) throw new HttpError(503, "此模型尚未配置计费价格，请选择其他模型。", "MODEL_UNPRICED");
        if (!reservation || !("inputTokens" in reservation) || !count(reservation.inputTokens) || !count(reservation.outputTokens))
          throw new Error("A model request requires an enforced token bound");
        maxCredits = priceModel({ inputTokens: reservation.inputTokens, cachedInputTokens: 0, outputTokens: reservation.outputTokens, reasoningTokens: null }, { ...rate, input: Math.max(rate.input, rate.cacheWrite30m ?? 0, rate.cacheWrite12h ?? 0) })!;
      } else {
        const quantity = kind === "search" ? 1 : reservation && "quantity" in reservation ? reservation.quantity : undefined;
        if (quantity === undefined || !Number.isFinite(quantity) || quantity < 0)
          throw new Error("A tool request requires an enforced resource bound");
        maxCredits = kind === "search" ? 6 : quantity / (kind === "browser" ? 6 : 10);
      }
    }
    const event: UsageEvent = {
      ...scope,
      id,
      kind,
      model,
      status: "pending",
      outcome: null,
      usage: null,
      quantity: null,
      credits: null,
      rateVersion: rate?.version ?? (kind === "model" ? null : "tools-v1"),
      startedAt: new Date().toISOString(),
      finishedAt: null,
      billingMode: commerce.enabled ? "commerce" : "metering",
      ...(commerce.enabled ? { priceSnapshot: rate ?? null } : {}),
    };
    // Recover expired holds even when this new request is subsequently rejected.
    // A browser session can legitimately outlive the ordinary request lease.
    await commerce.expireReservations(scope.ownerId);
    const leaseMs = kind === "browser" && reservation && "quantity" in reservation
      ? Math.max(CREDIT_RESERVATION_TTL_MS, Math.ceil(reservation.quantity * 1000) + 5 * 60_000)
      : CREDIT_RESERVATION_TTL_MS;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Reserve and create the durable receipt together. A duplicate receipt must
      // never authorize a second physical request against the first reservation.
      await commerce.reserve(client, event, maxCredits, leaseMs);
      const inserted = await client.query(
        "INSERT INTO mewa_usage_events(id,owner_id,kind,started_at,event) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id",
        [id, scope.ownerId, kind, event.startedAt, JSON.stringify(event)],
      );
      if (commerce.enabled && !inserted.rowCount)
        throw new HttpError(409, "此用量请求已经开始，不能重复执行。", "USAGE_ALREADY_STARTED");
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    let finished = false, lastRenewal = Date.now();
    let renewing: Promise<unknown> | undefined;
    return {
      /** Called only when the provider actually returns headers/stream bytes. */
      async renew() {
        if (finished || !commerce.enabled || Date.now() - lastRenewal < 60_000) return;
        if (renewing) return renewing;
        lastRenewal = Date.now();
        renewing = commerce.renewReservation(id, scope.ownerId).finally(() => { renewing = undefined; });
        return renewing;
      },
      async finish(input: {
        usage?: unknown;
        quantity?: number;
        failed?: boolean;
        /** Only for a known failure before any provider action was dispatched. */
        notStarted?: boolean;
      }) {
        finished = true;
        const usage =
          kind === "model" ? normalizeModelUsage(input.usage) : null;
        const quantity =
          kind !== "model" &&
          typeof input.quantity === "number" &&
          Number.isFinite(input.quantity) &&
          input.quantity >= 0
            ? Math.round(input.quantity * 1000) / 1000
            : null;
        const measured = kind === "model" ? usage !== null : quantity !== null;
        const credits = input.notStarted ? 0 : usage
          ? priceModel(usage, rate)
          : quantity === null
            ? null
            : kind === "search"
              ? quantity * 6
              : kind === "browser"
                ? quantity / 6
                : quantity / 10;
        const result = {
          status: input.notStarted || measured ? "measured" : "unknown",
          outcome: input.failed ? "failed" : "success",
          usage,
          quantity,
          credits: credits === null ? null : Math.round(credits * 1e6) / 1e6,
          finishedAt: new Date().toISOString(),
        };
        await settleReceipt(id, scope.ownerId, result);
      },
    };
  }
  async function settleReceipt(id: string, ownerId: string, result: { credits: number | null; [key: string]: unknown }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Match the commerce lock order (owner, then receipt) to avoid deadlocks.
      if (commerce.enabled) await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext($1))", [`billing-grant:${ownerId}`]);
      const updated = await client.query(
        `UPDATE mewa_usage_events SET event=event || $3::jsonb WHERE id=$1 AND owner_id=$2 AND
          (event->>'status'='pending' OR (event->>'status'='unknown' AND $4 AND EXISTS(
            SELECT 1 FROM mewa_credit_reservations r WHERE r.event_id=$1 AND r.owner_id=$2
              AND r.released_at IS NOT NULL AND r.settled_at IS NULL))) RETURNING id`,
        [id, ownerId, JSON.stringify(result), result.credits !== null],
      );
      if (updated.rowCount) await commerce.settle(client, id, ownerId, result.credits);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async function finishBrowser(
    ownerId: string,
    sessionId: string,
    failed = false,
    endedAt = Date.now(),
  ) {
    const id = `browser:${sessionId}`;
    const row = (
      await pool.query(
        "SELECT event FROM mewa_usage_events WHERE id=$1 AND owner_id=$2 AND event->>'status'='pending'",
        [id, ownerId],
      )
    ).rows[0];
    if (!row) return;
    const finishedAt = Math.max(Date.parse(row.event.startedAt), Math.min(Date.now(), endedAt));
    const seconds = (finishedAt - Date.parse(row.event.startedAt)) / 1000;
    await settleReceipt(id, ownerId, {
          status: "measured",
          outcome: failed ? "failed" : "success",
          quantity: seconds,
          credits: Math.round((seconds / 6) * 1e6) / 1e6,
          finishedAt: new Date(finishedAt).toISOString(),
        });
  }
  async function unresolvedUsage(ownerId?: string): Promise<PendingUsageReceipt[]> {
    if (!commerce.enabled) return [];
    const rows = (await pool.query(`SELECT u.event,r.reserved_micro,r.expires_at,r.released_at FROM mewa_usage_events u
      JOIN mewa_credit_reservations r ON r.event_id=u.id AND r.owner_id=u.owner_id
      WHERE r.settled_at IS NULL AND u.event->>'status' IN ('pending','unknown')
      ${ownerId ? "AND u.owner_id=$1" : ""} ORDER BY u.started_at ASC LIMIT 100`, ownerId ? [ownerId] : [])).rows;
    return rows.map(({ event, reserved_micro, expires_at, released_at }) => ({
      id: event.id, ownerId: event.ownerId, kind: event.kind, model: event.model,
      startedAt: event.startedAt, status: event.status, reservedCredits: released_at ? 0 : Number(reserved_micro) / 1e6,
      reservationExpiresAt: new Date(expires_at).toISOString(), reservationReleasedAt: released_at ? new Date(released_at).toISOString() : null,
      reconcilable: !!released_at || event.status === "unknown" || Date.parse(event.startedAt) <= Date.now() - 86_400_000,
    }));
  }
  async function reconcileUsage(ownerId: string, eventId: string, input: UsageReconciliationInput, operator = "system") {
    if (!commerce.enabled) throw new HttpError(409, "当前未启用额度扣减。", "COMMERCE_DISABLED");
    if (!ownerId || !eventId || typeof input.reason !== "string" || input.reason.trim().length < 4 || input.reason.length > 300
      || typeof input.evidence !== "string" || input.evidence.trim().length < 8 || input.evidence.length > 2000
      || (input.noCharge !== undefined && typeof input.noCharge !== "boolean"))
      throw new HttpError(400, "请填写核实理由和供应商记录等依据。", "USAGE_RECONCILIATION_INVALID");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext($1))", [`billing-grant:${ownerId}`]);
      const row = (await client.query(`SELECT u.event,r.reserved_micro,r.released_at FROM mewa_usage_events u
        JOIN mewa_credit_reservations r ON r.event_id=u.id AND r.owner_id=u.owner_id
        WHERE u.id=$1 AND u.owner_id=$2 AND r.settled_at IS NULL FOR UPDATE OF u,r`, [eventId, ownerId])).rows[0];
      const previous = row?.event as UsageEvent | undefined;
      if (!previous || !["pending", "unknown"].includes(previous.status))
        throw new HttpError(409, "此记录已结算或不存在，请刷新后重试。", "USAGE_RECONCILIATION_CONFLICT");
      if (previous.status === "pending" && !row.released_at && Date.parse(previous.startedAt) > Date.now() - 86_400_000)
        throw new HttpError(409, "此请求可能仍在执行，24 小时后仍未结束才可人工核实。", "USAGE_STILL_RUNNING");
      let actual: number, quantity: number | null = null, usage: ModelUsage | null = null;
      if (input.noCharge) {
        if (input.usage !== undefined || input.quantity !== undefined) throw new HttpError(400, "确认未计费时无需填写用量。", "USAGE_RECONCILIATION_INVALID");
        actual = 0; quantity = previous.kind === "model" ? null : 0;
      } else if (previous.kind === "model") {
        usage = normalizeModelUsage(input.usage);
        const rate = previous.priceSnapshot;
        if (!usage || !rate || input.quantity !== undefined) throw new HttpError(400, "请填写完整的模型输入、输出及缓存用量。", "USAGE_RECONCILIATION_INVALID");
        actual = priceModel(usage, rate)!;
      } else {
        if (input.usage !== undefined || typeof input.quantity !== "number" || !Number.isFinite(input.quantity) || input.quantity < 0
          || (previous.kind === "search" && !Number.isSafeInteger(input.quantity)))
          throw new HttpError(400, "请填写非负用量；搜索用量为整数次数。", "USAGE_RECONCILIATION_INVALID");
        quantity = Math.round(input.quantity * 1000) / 1000;
        actual = Math.round((previous.kind === "search" ? quantity * 6 : quantity / (previous.kind === "browser" ? 6 : 10)) * 1e6) / 1e6;
      }
      const micro = Math.round(actual * 1e6);
      if (!Number.isSafeInteger(micro) || BigInt(micro) > BigInt(row.reserved_micro))
        throw new HttpError(409, "核实金额超出预占额度，请复核供应商记录，不可直接修改。", "USAGE_RECONCILIATION_OVER_LIMIT");
      const resolved: UsageEvent = { ...previous, status: "measured", outcome: input.noCharge ? "failed" : previous.outcome ?? "success",
        usage, quantity, credits: actual, finishedAt: previous.finishedAt ?? new Date().toISOString() };
      await commerce.settle(client, eventId, ownerId, actual);
      await client.query("UPDATE mewa_usage_events SET event=$3::jsonb WHERE id=$1 AND owner_id=$2", [eventId, ownerId, JSON.stringify(resolved)]);
      await client.query(`INSERT INTO mewa_usage_reconciliations(id,event_id,owner_id,operator,reason,evidence,previous_event,resolved_event)
        VALUES($1,$2,$3,$8,$4,$5,$6::jsonb,$7::jsonb)`, [randomUUID(), eventId, ownerId, input.reason.trim(), input.evidence.trim(), JSON.stringify(previous), JSON.stringify(resolved), operator]);
      await client.query("COMMIT");
      return resolved;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async function overview(
    ownerId: string,
    cursor?: string,
  ): Promise<BillingOverview> {
    let boundary: { at: string; id: string } | null = null;
    if (cursor) {
      try {
        boundary = JSON.parse(Buffer.from(cursor, "base64url").toString());
      } catch {
        /* handled below */
      }
      if (
        !boundary ||
        typeof boundary.at !== "string" ||
        !Number.isFinite(Date.parse(boundary.at)) ||
        typeof boundary.id !== "string" ||
        boundary.id.length > 100
      )
        throw new HttpError(400, "用量分页参数无效。", "USAGE_CURSOR_INVALID");
    }
    const commerceAccount = commerce.enabled ? await commerce.readAccount(ownerId) : null;
    const period = commerceAccount?.period ?? billingPeriod(new Date());
    const [a, summary, history] = await Promise.all([
      commerceAccount ? Promise.resolve({ plan: commerceAccount.plan, expiresAt: commerceAccount.expiresAt, registrationTrial: commerceAccount.registrationTrial }) : account(ownerId),
      pool.query(
        `SELECT
      count(*) FILTER (WHERE kind='model')::int AS requests,
      count(*) FILTER (WHERE event->>'status'!='measured')::int AS unknown,
      count(*) FILTER (WHERE event->>'status'='measured' AND event->>'credits' IS NULL)::int AS unpriced,
      coalesce(sum((event->'usage'->>'inputTokens')::numeric),0) AS input,
      coalesce(sum((event->'usage'->>'cachedInputTokens')::numeric),0) AS cached,
      coalesce(sum((event->'usage'->>'outputTokens')::numeric),0) AS output,
      coalesce(sum((event->>'credits')::numeric),0) AS credits,
      coalesce(sum((event->>'quantity')::numeric) FILTER(WHERE kind='search'),0) AS search,
      coalesce(sum((event->>'quantity')::numeric) FILTER(WHERE kind='code'),0) AS code,
      coalesce(sum((event->>'quantity')::numeric) FILTER(WHERE kind='browser'),0) AS browser
      FROM mewa_usage_events WHERE owner_id=$1 AND started_at >= $2 AND started_at < $3`,
        [ownerId, period.start, period.end],
      ),
      pool.query(
        `SELECT event FROM mewa_usage_events WHERE owner_id=$1 AND started_at >= $2 AND started_at < $3
      ${boundary ? "AND (started_at,id) < ($4::timestamptz,$5)" : ""} ORDER BY started_at DESC,id DESC LIMIT 31`,
        [
          ownerId,
          period.start,
          period.end,
          ...(boundary ? [boundary.at, boundary.id] : []),
        ],
      ),
    ]);
    const s = summary.rows[0],
      events = history.rows.slice(0, 30).map((row) => row.event as UsageEvent),
      last = events.at(-1);
    return {
      mode: commerce.enabled ? "commerce" : "metering",
      ...(commerceAccount ? { commerce: commerceAccount } : {}),
      plans: (await configuration.catalog()).plans,
      ...a,
      period,
      totals: {
        requests: s.requests,
        unknown: s.unknown,
        unpriced: s.unpriced,
        inputTokens: Number(s.input),
        cachedInputTokens: Number(s.cached),
        outputTokens: Number(s.output),
        credits: Number(s.credits),
        searchCalls: Number(s.search),
        codeSeconds: Number(s.code),
        browserSeconds: Number(s.browser),
      },
      events,
      rates,
      hasMore: history.rows.length > 30,
      nextCursor:
        history.rows.length > 30 && last
          ? Buffer.from(
              JSON.stringify({ at: last.startedAt, id: last.id }),
            ).toString("base64url")
          : null,
    };
  }
  async function grant(
    ownerId: string,
    plan: PlanId,
    expiresAt: string | null,
    reason: string,
    expectedRevision?: number,
  ) {
    if (
      !isPlan(plan) ||
      !ownerId ||
      !reason.trim() ||
      reason.length > 300 ||
      (plan !== "free" &&
        (!expiresAt ||
          !Number.isFinite(Date.parse(expiresAt)) ||
          Date.parse(expiresAt) <= Date.now()))
    )
      throw new Error("A paid grant requires a future expiry and audit reason");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // All grant writers, including the CLI, share this lock even before an account has a billing row.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext($1))",
        [`billing-grant:${ownerId}`],
      );
      await commerce.assertManualGrantAllowed(ownerId, client);
      const current = (
        await client.query(
          "SELECT revision FROM mewa_billing_accounts WHERE owner_id=$1",
          [ownerId],
        )
      ).rows[0];
      if (
        expectedRevision !== undefined &&
        expectedRevision !== (current?.revision ?? 0)
      )
        throw new HttpError(
          409,
          "该用户的套餐已被修改，请重新载入后再提交。",
          "ACCOUNT_PLAN_CONFLICT",
        );
      await client.query(
        "INSERT INTO mewa_billing_accounts(owner_id,plan,expires_at) VALUES($1,$2,$3) ON CONFLICT(owner_id) DO UPDATE SET plan=excluded.plan,expires_at=excluded.expires_at,updated_at=now(),revision=mewa_billing_accounts.revision+1",
        [ownerId, plan, plan === "free" ? null : expiresAt],
      );
      await client.query(
        "INSERT INTO mewa_billing_grants(id,owner_id,plan,expires_at,reason) VALUES($1,$2,$3,$4,$5)",
        [
          randomUUID(),
          ownerId,
          plan,
          plan === "free" ? null : expiresAt,
          reason,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  const adminMessagesRouter = Router();
  return {
    adminMessagesRouter,
    initialize,
    account,
    entitlements,
    configuration,
    commerce,
    adminRouter: createBillingAdminRouter(pool, configuration, env, grant, options.sendAdminCode, commerce, { unresolvedUsage, reconcileUsage }, adminMessagesRouter),
    assertFeature,
    begin,
    modelBudget: (model: string, available: number, requested: { inputTokens: number; outputTokens: number }) => affordableModelReservation(rates[model], available, requested),
    overview,
    grant,
    finishBrowser,
    unresolvedUsage,
    reconcileUsage,
  };
}
export type BillingService = ReturnType<typeof createBillingService>;
