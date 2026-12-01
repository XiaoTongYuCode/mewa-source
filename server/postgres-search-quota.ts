import { Pool } from "pg";
import { SearchQuotaError } from "./search-quota.js";

const unavailable = () => new SearchQuotaError("SEARCH_QUOTA_UNAVAILABLE", "搜索用量记录无法保存，已停止请求；请管理员检查 PostgreSQL。");
const exhausted = () => new SearchQuotaError("SEARCH_QUOTA_EXHAUSTED", "本项目本月豆包免费搜索次数已用完，已停止请求。下月自动恢复；未切换到其他付费搜索。");

/** Reservations commit before network dispatch and are never refunded after ambiguous failures. */
export function createPostgresSearchQuota(options: { pool?: Pool; connectionString?: string }) {
  if (!options.pool && !options.connectionString?.trim()) throw unavailable();
  const owned = !options.pool;
  const pool = options.pool ?? new Pool({ connectionString: options.connectionString, max: 2, connectionTimeoutMillis: 15000, statement_timeout: 15000, application_name: "mewa-search-quota", allowExitOnIdle: true });
  if (owned) pool.on("error", () => console.error("Mewa search quota database connection error"));
  let initialization: Promise<void> | undefined;
  let closed = false;
  const initialize = () => initialization ??= (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('mewa-search-quota-schema'))");
      await client.query(`CREATE TABLE IF NOT EXISTS mewa_search_usage (
        provider text NOT NULL, month text NOT NULL, request_count integer NOT NULL CHECK(request_count >= 0),
        last_reserved_at timestamptz NOT NULL, PRIMARY KEY(provider, month)
      )`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  })().catch(() => { initialization = undefined; throw unavailable(); });

  return {
    async reserve(limit: number, now: Date) {
      if (!Number.isInteger(limit) || limit < 0 || limit > 500 || !Number.isFinite(now.getTime()))
        throw new SearchQuotaError("SEARCH_QUOTA_CONFIG", "豆包免费搜索月上限必须为 0–500 的整数。");
      if (!limit) throw exhausted();
      if (closed) throw unavailable();
      const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).formatToParts(now);
      const month = `${parts.find(part => part.type === "year")!.value}-${parts.find(part => part.type === "month")!.value}`;
      try {
        await initialize();
        // ON CONFLICT takes the monthly row lock before checking its current count.
        // Independent instances therefore share exactly the same finite allowance.
        const reserved = await pool.query(`INSERT INTO mewa_search_usage(provider,month,request_count,last_reserved_at)
          VALUES('doubao-global',$1,1,$2) ON CONFLICT(provider,month) DO UPDATE
          SET request_count=mewa_search_usage.request_count+1,last_reserved_at=excluded.last_reserved_at
          WHERE mewa_search_usage.request_count<$3 RETURNING request_count`, [month, now.toISOString(), limit]);
        if (!reserved.rowCount) throw exhausted();
      } catch (error) {
        if (error instanceof SearchQuotaError) throw error;
        throw unavailable();
      }
    },
    async close() { if (closed) return; closed = true; if (owned) await pool.end(); },
  };
}
