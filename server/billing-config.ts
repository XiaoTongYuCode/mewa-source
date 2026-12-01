import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  PLANS,
  type PlanCatalog,
  type PlanConfiguration,
  type SiteUsage,
  type SiteUsageTotals,
} from "../src/billing-types.js";
import { HttpError } from "./http-error.js";

export function validatePlans(value: unknown): PlanCatalog {
  const invalid = () =>
    new HttpError(400, "套餐配置无效，请检查数值范围。", "PLAN_CONFIG_INVALID");
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== "free,plus,pro"
  )
    throw invalid();
  const plans = value as PlanCatalog;
  const bounds = {
    monthlyPrice: [0, 1000000],
    yearlyPrice: [0, 12000000],
    credits: [1, 1000000000],
    schedules: [0, 50],
    intervalMinutes: [5, 43200],
    browserConcurrency: [0, 20],
    backgroundConcurrency: [0, 20],
  };
  for (const id of ["free", "plus", "pro"] as const) {
    const plan = plans[id];
    if (
      !plan ||
      typeof plan !== "object" ||
      Object.keys(plan).sort().join() !==
        Object.keys(PLANS[id]).sort().join() ||
      plan.id !== id ||
      plan.name !== PLANS[id].name ||
      typeof plan.code !== "boolean"
    )
      throw invalid();
    for (const [key, [min, max]] of Object.entries(bounds)) {
      const n = plan[key as keyof typeof bounds];
      if (
        typeof n !== "number" ||
        !Number.isFinite(n) ||
        n < min ||
        n > max ||
        ((key === "monthlyPrice" || key === "yearlyPrice")
          ? Math.abs(n * 100 - Math.round(n * 100)) > 1e-6
          : !Number.isSafeInteger(n))
      )
        throw invalid();
    }
  }
  if (plans.free.monthlyPrice !== 0 || plans.free.yearlyPrice !== 0) throw invalid();
  return structuredClone(plans);
}

// Use the same predicates for totals and daily points; cached tokens are a subset of input.
const aggregate = `count(*)::int AS events, count(DISTINCT owner_id)::int AS "activeAccounts",
 count(*) FILTER(WHERE kind='model')::int AS requests,
 coalesce(sum((event->'usage'->>'inputTokens')::numeric),0) AS "inputTokens",
 coalesce(sum((event->'usage'->>'outputTokens')::numeric),0) AS "outputTokens",
 coalesce(sum((event->'usage'->>'cachedInputTokens')::numeric),0) AS "cachedInputTokens",
 coalesce(sum((event->>'credits')::numeric),0) AS credits,
 count(*) FILTER(WHERE event->>'status'!='measured')::int AS unknown,
 count(*) FILTER(WHERE event->>'status'='measured' AND event->>'credits' IS NULL)::int AS unpriced,
 count(*) FILTER(WHERE event->>'outcome'='failed')::int AS failed,
 coalesce(sum((event->>'quantity')::numeric) FILTER(WHERE kind='search'),0) AS "searchCalls",
 coalesce(sum((event->>'quantity')::numeric) FILTER(WHERE kind='browser'),0) AS "browserSeconds",
 coalesce(sum((event->>'quantity')::numeric) FILTER(WHERE kind='code'),0) AS "codeSeconds"`;
const totals = (row: Record<string, unknown>): SiteUsageTotals =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([k]) => k !== "date")
      .map(([k, v]) => [k, Number(v)]),
  ) as unknown as SiteUsageTotals;

export function createBillingConfiguration(pool: Pool) {
  async function initialize(db: Pick<Pool, "query"> = pool) {
    await db.query(`CREATE TABLE IF NOT EXISTS mewa_plan_config (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), revision integer NOT NULL, plans jsonb NOT NULL, updated_at timestamptz);
      CREATE TABLE IF NOT EXISTS mewa_plan_config_audit (
      id uuid PRIMARY KEY, revision integer NOT NULL, plans jsonb NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS mewa_admin_sessions (token_hash text PRIMARY KEY, auth_tag text NOT NULL, expires_at timestamptz NOT NULL);
      ALTER TABLE mewa_admin_sessions ADD COLUMN IF NOT EXISTS auth_tag text NOT NULL DEFAULT '';
      ALTER TABLE mewa_admin_sessions DROP COLUMN IF EXISTS password_tag;
      CREATE TABLE IF NOT EXISTS mewa_admin_challenges (token_hash text PRIMARY KEY, code_hash text NOT NULL, expires_at timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS mewa_admin_mail_limit (singleton boolean PRIMARY KEY CHECK(singleton), next_send_at timestamptz NOT NULL, window_start timestamptz NOT NULL, sends integer NOT NULL);
      CREATE TABLE IF NOT EXISTS mewa_admin_login_limits (key text PRIMARY KEY, attempts integer NOT NULL, window_start timestamptz NOT NULL);
      CREATE INDEX IF NOT EXISTS mewa_usage_period ON mewa_usage_events(started_at);`);
    await db.query(
      "INSERT INTO mewa_plan_config(singleton,revision,plans) VALUES(true,1,$1) ON CONFLICT DO NOTHING",
      [JSON.stringify(PLANS)],
    );
    // Upgrade only the editable catalog. Existing purchased snapshots remain
    // immutable, and an explicitly configured annual price is never replaced.
    await db.query(`WITH migrated AS (
      UPDATE mewa_plan_config SET plans=(
        SELECT jsonb_object_agg(key,CASE WHEN value ? 'yearlyPrice' THEN value
          ELSE value || jsonb_build_object('yearlyPrice',round((value->>'monthlyPrice')::numeric*7,2)) END)
        FROM jsonb_each(plans)), revision=revision+1,updated_at=now()
      WHERE EXISTS(SELECT 1 FROM jsonb_each(plans) WHERE NOT (value ? 'yearlyPrice'))
      RETURNING revision,plans
    ) INSERT INTO mewa_plan_config_audit(id,revision,plans,reason)
      SELECT $1,revision,plans,'新增年付价格，按当前月价的七个月设置初始值' FROM migrated`, [randomUUID()]);
  }
  async function catalog(): Promise<PlanConfiguration> {
    const row = (
      await pool.query("SELECT * FROM mewa_plan_config WHERE singleton=true")
    ).rows[0];
    return {
      revision: row.revision,
      plans: row.plans,
      updatedAt: row.updated_at?.toISOString() ?? null,
    };
  }
  async function save(input: unknown): Promise<PlanConfiguration> {
    const body = input as {
      revision?: unknown;
      plans?: unknown;
      reason?: unknown;
    } | null;
    if (
      !body ||
      !Number.isSafeInteger(body.revision) ||
      typeof body.reason !== "string" ||
      !body.reason.trim() ||
      body.reason.length > 300
    )
      throw new HttpError(
        400,
        "请填写变更原因并读取最新配置。",
        "PLAN_CONFIG_INVALID",
      );
    const plans = validatePlans(body.plans);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        "UPDATE mewa_plan_config SET revision=revision+1,plans=$1,updated_at=now() WHERE singleton=true AND revision=$2 RETURNING *",
        [JSON.stringify(plans), body.revision],
      );
      if (!result.rowCount)
        throw new HttpError(
          409,
          "配置已被更新，请重新载入后再保存。",
          "PLAN_CONFIG_CONFLICT",
        );
      const row = result.rows[0];
      await client.query(
        "INSERT INTO mewa_plan_config_audit(id,revision,plans,reason) VALUES($1,$2,$3,$4)",
        [randomUUID(), row.revision, JSON.stringify(plans), body.reason.trim()],
      );
      await client.query("COMMIT");
      return {
        revision: row.revision,
        plans,
        updatedAt: row.updated_at.toISOString(),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async function statistics(
    days: number,
    ownerId: string | null = null,
  ): Promise<SiteUsage> {
    if (![7, 30, 90].includes(days))
      throw new HttpError(
        400,
        "请选择 7、30 或 90 天。",
        "USAGE_RANGE_INVALID",
      );
    const now = new Date(),
      day = 86400000;
    const today =
      Math.floor((now.getTime() + 8 * 3600000) / day) * day - 8 * 3600000;
    const start = new Date(today - (days - 1) * day).toISOString(),
      end = now.toISOString();
    // A single MVCC snapshot prevents a receipt settling between chart and totals queries.
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const all = await client.query(
        `SELECT ${aggregate} FROM mewa_usage_events WHERE started_at >= $1 AND started_at <= $2 AND ($3::text IS NULL OR owner_id=$3)`,
        [start, end, ownerId],
      );
      const daily = await client.query(
        `SELECT to_char(started_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS date, ${aggregate}
        FROM mewa_usage_events WHERE started_at >= $1 AND started_at <= $2 AND ($3::text IS NULL OR owner_id=$3) GROUP BY date ORDER BY date`,
        [start, end, ownerId],
      );
      const models = await client.query(
        `SELECT event->>'model' AS model, count(*)::int AS requests,
        coalesce(sum((event->'usage'->>'inputTokens')::numeric + (event->'usage'->>'outputTokens')::numeric),0) AS tokens,
        coalesce(sum((event->>'credits')::numeric),0) AS credits,
        count(*) FILTER(WHERE event->>'status'='measured' AND event->>'credits' IS NULL)::int AS unpriced,
        count(*) FILTER(WHERE event->>'credits' IS NOT NULL)::int AS priced
        FROM mewa_usage_events WHERE started_at >= $1 AND started_at <= $2 AND ($3::text IS NULL OR owner_id=$3) AND kind='model' GROUP BY event->>'model' ORDER BY requests DESC, model LIMIT 50`,
        [start, end, ownerId],
      );
      const sources = await client.query(
        `SELECT event->>'source' AS source,count(*)::int AS events,coalesce(sum((event->>'credits')::numeric),0) AS credits
        FROM mewa_usage_events WHERE started_at >= $1 AND started_at <= $2 AND ($3::text IS NULL OR owner_id=$3) GROUP BY event->>'source' ORDER BY events DESC, source`,
        [start, end, ownerId],
      );
      await client.query("COMMIT");
      const zero = Object.fromEntries(
        Object.keys(totals(all.rows[0])).map((k) => [k, 0]),
      ) as unknown as SiteUsageTotals;
      return {
        days,
        start,
        end,
        generatedAt: end,
        totals: totals(all.rows[0]),
        daily: Array.from({ length: days }, (_, i) => {
          const date = new Date(Date.parse(start) + i * day + 8 * 3600000)
            .toISOString()
            .slice(0, 10);
          const row = daily.rows.find((r) => r.date === date);
          return { ...(row ? totals(row) : zero), date };
        }),
        models: models.rows.map((r) => ({
          ...r,
          tokens: Number(r.tokens),
          credits: Number(r.credits),
        })),
        sources: sources.rows.map((r) => ({
          ...r,
          credits: Number(r.credits),
        })),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return { initialize, catalog, save, statistics };
}
export type BillingConfiguration = ReturnType<
  typeof createBillingConfiguration
>;
