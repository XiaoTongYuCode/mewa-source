import type { Pool } from "pg";
import type {
  AccountAnalytics,
  AccountDetail,
  AccountList,
  AdminAccount,
} from "../src/admin-types.js";
import type { BillingConfiguration } from "./billing-config.js";
import type { PlanId } from "../src/billing-types.js";
import { HttpError } from "./http-error.js";

const day = 86400000;
function range(days: number) {
  if (![7, 30, 90].includes(days))
    throw new HttpError(400, "请选择 7、30 或 90 天。", "USAGE_RANGE_INVALID");
  const end = new Date();
  const today =
    Math.floor((end.getTime() + 8 * 3600000) / day) * day - 8 * 3600000;
  return {
    start: new Date(today - (days - 1) * day).toISOString(),
    end: end.toISOString(),
    today,
  };
}
const dateKey = (time: number) =>
  new Date(time + 8 * 3600000).toISOString().slice(0, 10);
const paidJoin = (enabled: boolean, at = "$2") => enabled ? `LEFT JOIN LATERAL (
  SELECT current.plan,(SELECT max(future.ends_at) FROM mewa_credit_periods future
    WHERE future.owner_id=a.id AND future.order_id IS NOT NULL AND future.status='active' AND future.ends_at>${at}) AS expires_at
  FROM mewa_credit_periods current WHERE current.owner_id=a.id AND current.order_id IS NOT NULL
    AND current.status='active' AND current.starts_at<=${at} AND current.ends_at>${at}
  ORDER BY current.starts_at DESC LIMIT 1
) paid ON true` : "";
// Match commerce.currentPeriod without creating a grant during an admin read.
// An existing trial (including an expired/refunded one) owns its original expiry.
const trialJoin = (at = "$2") => `LEFT JOIN LATERAL (
  SELECT stored.plan,stored.ends_at AS expires_at FROM mewa_credit_periods stored
  WHERE stored.id='registration:'||a.id AND stored.status='active'
    AND stored.starts_at<=${at} AND stored.ends_at>${at}
  UNION ALL
  SELECT 'pro',to_timestamp((a.payload->>'createdAt')::double precision/1000)+interval '7 days'
  WHERE a.payload->'registrationTrial'='true'::jsonb
    AND to_timestamp((a.payload->>'createdAt')::double precision/1000)<=${at}
    AND to_timestamp((a.payload->>'createdAt')::double precision/1000)+interval '7 days'>${at}
    AND NOT EXISTS(SELECT 1 FROM mewa_credit_periods stored WHERE stored.id='registration:'||a.id)
) trial ON (b.owner_id IS NULL OR b.expires_at<=${at})`;
const activeManualPlan = (at = "$2") => `CASE WHEN b.expires_at IS NULL OR b.expires_at>${at} THEN b.plan END`;
const effectivePlan = (enabled: boolean, at = "$2") =>
  `coalesce(${enabled ? "paid.plan," : ""}${activeManualPlan(at)},trial.plan,'free')`;
const accountQuery = (commerceEnabled: boolean) => `WITH activity AS (
  SELECT m.sender_id, max((m.payload->>'createdAt')::timestamptz) AS last_active,
    count(*) FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $1)::int AS messages,
    count(DISTINCT ((m.payload->>'createdAt')::timestamptz AT TIME ZONE 'Asia/Shanghai')::date)
      FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $1)::int AS active_days
  FROM mewa_messages m JOIN mewa_accounts a ON a.id=m.sender_id
  WHERE (m.payload->>'createdAt')::timestamptz <= $2 AND ($3::text IS NULL OR a.id=$3)
  GROUP BY m.sender_id
), usage AS (
  SELECT owner_id, count(*) FILTER(WHERE kind='model')::int AS requests,
    coalesce(sum(coalesce((event->'usage'->>'inputTokens')::numeric,0)+coalesce((event->'usage'->>'outputTokens')::numeric,0)),0) AS tokens,
    coalesce(sum((event->>'credits')::numeric),0) AS credits,
    count(*) FILTER(WHERE event->>'status'='measured' AND event->>'credits' IS NULL)::int AS unpriced,
    count(*) FILTER(WHERE event->>'status'!='measured')::int AS unknown
  FROM mewa_usage_events WHERE started_at >= $1 AND started_at <= $2 AND ($3::text IS NULL OR owner_id=$3) GROUP BY owner_id
), accounts AS (
  SELECT a.id,a.email,coalesce(p.name,a.email) AS name,coalesce(p.payload->>'avatar','') AS avatar,coalesce((a.payload->>'onboarded')::boolean,false) AS onboarded,
    to_timestamp((a.payload->>'createdAt')::double precision/1000) AS "createdAt", x.last_active AS "lastActiveAt",
    ${effectivePlan(commerceEnabled)} AS plan,
    coalesce(${commerceEnabled ? "paid.plan," : ""}${activeManualPlan()},trial.plan,b.plan,'free') AS "assignedPlan",
    ${commerceEnabled ? "CASE WHEN paid.plan IS NOT NULL THEN paid.expires_at ELSE coalesce(trial.expires_at,b.expires_at) END" : "coalesce(trial.expires_at,b.expires_at)"} AS "expiresAt",
    (${commerceEnabled ? "paid.plan IS NULL AND " : ""}trial.plan IS NOT NULL) AS "registrationTrial", coalesce(b.revision,0) AS revision,
    coalesce(x.active_days,0) AS "activeDays", coalesce(x.messages,0) AS messages,
    coalesce(u.requests,0) AS requests, coalesce(u.tokens,0) AS tokens, coalesce(u.credits,0) AS credits,
    coalesce(u.unpriced,0) AS unpriced, coalesce(u.unknown,0) AS unknown
  FROM mewa_accounts a LEFT JOIN mewa_principals p ON p.id=a.id
  LEFT JOIN mewa_billing_accounts b ON b.owner_id=a.id LEFT JOIN activity x ON x.sender_id=a.id LEFT JOIN usage u ON u.owner_id=a.id
  ${paidJoin(commerceEnabled)}
  ${trialJoin()}
  WHERE ($3::text IS NULL OR a.id=$3)
)`;
function asAccount(row: Record<string, any>): AdminAccount {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    lastActiveAt: row.lastActiveAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    tokens: Number(row.tokens),
    credits: Number(row.credits),
  } as AdminAccount;
}
export type AdminGrant = (
  ownerId: string,
  plan: PlanId,
  expiresAt: string | null,
  reason: string,
  expectedRevision?: number,
) => Promise<void>;

export function createAdminAccounts(
  pool: Pool,
  config: BillingConfiguration,
  grant: AdminGrant,
  commerceEnabled = false,
) {
  const query = accountQuery(commerceEnabled);
  async function list(input: {
    days: number;
    page: number;
    search: string;
    plan: string;
    activity: string;
    sort: string;
  }): Promise<AccountList> {
    const { start, end } = range(input.days);
    if (
      !Number.isSafeInteger(input.page) ||
      input.page < 1 ||
      input.page > 100000 ||
      input.search.length > 200 ||
      !["all", "free", "plus", "pro"].includes(input.plan) ||
      !["all", "active", "inactive", "pending"].includes(input.activity) ||
      !["usage", "active", "new"].includes(input.sort)
    )
      throw new HttpError(400, "用户筛选条件无效。", "ACCOUNT_FILTER_INVALID");
    const filter = `($4='' OR strpos(lower(email),lower($4))>0 OR strpos(lower(name),lower($4))>0 OR strpos(lower(id),lower($4))>0)
      AND ($5='all' OR plan=$5) AND ($6='all' OR ($6='active' AND messages>0) OR ($6='inactive' AND messages=0) OR ($6='pending' AND NOT onboarded))`;
    const order = {
      usage: "tokens DESC, requests DESC",
      active: '"lastActiveAt" DESC NULLS LAST',
      new: '"createdAt" DESC',
    }[input.sort as "usage" | "active" | "new"];
    const params = [
      start,
      end,
      null,
      input.search.trim(),
      input.plan,
      input.activity,
    ];
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const count = await client.query(
        `${query} SELECT count(*)::int AS total FROM accounts WHERE ${filter}`,
        params,
      );
      const result = await client.query(
        `${query} SELECT * FROM accounts WHERE ${filter} ORDER BY ${order},id LIMIT 20 OFFSET $7`,
        [...params, (input.page - 1) * 20],
      );
      await client.query("COMMIT");
      return {
        accounts: result.rows.map(asAccount),
        total: count.rows[0].total,
        page: input.page,
        pageSize: 20,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async function analytics(days: number): Promise<AccountAnalytics> {
    const { start, end, today } = range(days);
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const summary = (
        await client.query(
          `SELECT count(*)::int AS total,
        count(*) FILTER(WHERE to_timestamp((payload->>'createdAt')::double precision/1000) >= $1)::int AS new
        FROM mewa_accounts WHERE to_timestamp((payload->>'createdAt')::double precision/1000) <= $2`,
          [start, end],
        )
      ).rows[0];
      // Only messages sent by registered humans count as activity; scheduled/background calls do not.
      const active = (
        await client.query(
          `SELECT
        count(DISTINCT m.sender_id) FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $1)::int AS period,
        count(*) FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $1)::int AS messages,
        count(DISTINCT m.sender_id) FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $3)::int AS today,
        count(DISTINCT m.sender_id) FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $4)::int AS week,
        count(DISTINCT m.sender_id) FILTER(WHERE (m.payload->>'createdAt')::timestamptz >= $5)::int AS month
        FROM mewa_messages m JOIN mewa_accounts a ON a.id=m.sender_id
        WHERE (m.payload->>'createdAt')::timestamptz >= least($1::timestamptz,$5::timestamptz) AND (m.payload->>'createdAt')::timestamptz <= $2`,
          [
            start,
            end,
            new Date(today),
            new Date(today - 6 * day),
            new Date(today - 29 * day),
          ],
        )
      ).rows[0];
      const daily = await client.query(
        `SELECT to_char((m.payload->>'createdAt')::timestamptz AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS date,
        count(DISTINCT m.sender_id)::int AS "activeAccounts",count(*)::int AS messages
        FROM mewa_messages m JOIN mewa_accounts a ON a.id=m.sender_id
        WHERE (m.payload->>'createdAt')::timestamptz >= $1 AND (m.payload->>'createdAt')::timestamptz <= $2 GROUP BY date`,
        [start, end],
      );
      const registrations = await client.query(
        `SELECT to_char(to_timestamp((payload->>'createdAt')::double precision/1000) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS date,count(*)::int AS count
        FROM mewa_accounts WHERE to_timestamp((payload->>'createdAt')::double precision/1000) >= $1 AND to_timestamp((payload->>'createdAt')::double precision/1000) <= $2 GROUP BY date`,
        [start, end],
      );
      const plans = await client.query(
        `SELECT ${effectivePlan(commerceEnabled, "$1")} AS plan,count(*)::int AS count
        FROM mewa_accounts a LEFT JOIN mewa_billing_accounts b ON b.owner_id=a.id ${paidJoin(commerceEnabled, "$1")} ${trialJoin("$1")} GROUP BY 1`,
        [end],
      );
      await client.query("COMMIT");
      return {
        days,
        generatedAt: end,
        totalAccounts: summary.total,
        newAccounts: summary.new,
        activeToday: active.today,
        activeWeek: active.week,
        activeMonth: active.month,
        activeAccounts: active.period,
        messages: active.messages,
        daily: Array.from({ length: days }, (_, i) => {
          const date = dateKey(Date.parse(start) + i * day);
          return {
            date,
            activeAccounts: 0,
            messages: 0,
            ...daily.rows.find((r) => r.date === date),
            newAccounts:
              registrations.rows.find((r) => r.date === date)?.count ?? 0,
          };
        }),
        plans: (["free", "plus", "pro"] as const).map((plan) => ({
          plan,
          count: plans.rows.find((r) => r.plan === plan)?.count ?? 0,
        })),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async function detail(id: string, days: number): Promise<AccountDetail> {
    const { start, end } = range(days);
    const result = await pool.query(`${query} SELECT * FROM accounts`, [
      start,
      end,
      id,
    ]);
    if (!result.rowCount)
      throw new HttpError(404, "用户账号不存在。", "ACCOUNT_NOT_FOUND");
    const [usage, activity, grants] = await Promise.all([
      config.statistics(days, id),
      pool.query(
        `SELECT to_char((payload->>'createdAt')::timestamptz AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS date,count(*)::int AS messages
        FROM mewa_messages WHERE sender_id=$3 AND (payload->>'createdAt')::timestamptz >= $1 AND (payload->>'createdAt')::timestamptz <= $2 GROUP BY date`,
        [start, end, id],
      ),
      pool.query(
        "SELECT id,plan,expires_at,reason,created_at FROM mewa_billing_grants WHERE owner_id=$1 ORDER BY created_at DESC,id DESC LIMIT 30",
        [id],
      ),
    ]);
    return {
      account: asAccount(result.rows[0]),
      usage,
      activity: usage.daily.map((d) => ({
        date: d.date,
        messages: activity.rows.find((r) => r.date === d.date)?.messages ?? 0,
      })),
      grants: grants.rows.map((r) => ({
        id: r.id,
        plan: r.plan,
        expiresAt: r.expires_at?.toISOString() ?? null,
        reason: r.reason,
        createdAt: r.created_at.toISOString(),
      })),
    };
  }
  async function changePlan(id: string, body: unknown) {
    const b = body as Record<string, unknown> | null;
    if (
      !b ||
      !["free", "plus", "pro"].includes(String(b.plan)) ||
      !Number.isSafeInteger(b.revision) ||
      Number(b.revision) < 0 ||
      typeof b.reason !== "string" ||
      !b.reason.trim() ||
      b.reason.length > 300 ||
      (b.plan === "free"
        ? b.expiresAt !== null
        : typeof b.expiresAt !== "string" ||
          !/^\d{4}-\d\d-\d\dT/.test(b.expiresAt) ||
          !Number.isFinite(Date.parse(b.expiresAt)) ||
          Date.parse(b.expiresAt) <= Date.now())
    )
      throw new HttpError(
        400,
        "请选择套餐、填写有效期和变更原因。",
        "ACCOUNT_PLAN_INVALID",
      );
    if (
      !(await pool.query("SELECT 1 FROM mewa_accounts WHERE id=$1", [id]))
        .rowCount
    )
      throw new HttpError(404, "用户账号不存在。", "ACCOUNT_NOT_FOUND");
    await grant(
      id,
      b.plan as PlanId,
      b.expiresAt as string | null,
      b.reason.trim(),
      Number(b.revision),
    );
    return { saved: true };
  }
  return { list, analytics, detail, changePlan };
}
