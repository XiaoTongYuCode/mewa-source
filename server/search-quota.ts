import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class SearchQuotaError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Immutable request slots: exclusive creation shares the budget across processes and restarts. */
export function reserveSearchRequest(directory: string, limit: number, now: Date) {
  if (!Number.isInteger(limit) || limit < 0 || limit > 500) {
    throw new SearchQuotaError("SEARCH_QUOTA_CONFIG", "豆包免费搜索月上限必须为 0–500 的整数。");
  }
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit" }).formatToParts(now);
  const month = `${parts.find(part => part.type === "year")!.value}-${parts.find(part => part.type === "month")!.value}`;
  const monthlyDirectory = join(directory, month);
  try {
    mkdirSync(monthlyDirectory, { recursive: true, mode: 0o700 });
    for (let slot = 1; slot <= limit; slot++) {
      let descriptor: number;
      try { descriptor = openSync(join(monthlyDirectory, `${slot}.json`), "wx", 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") continue; throw error; }
      // Count ambiguous failures too: once a request may have reached the service, never refund it.
      try { writeFileSync(descriptor, JSON.stringify({ reservedAt: now.toISOString() })); fsyncSync(descriptor); }
      finally { closeSync(descriptor); }
      return;
    }
  } catch {
    throw new SearchQuotaError("SEARCH_QUOTA_UNAVAILABLE", "搜索用量记录无法保存，已停止请求；请管理员检查持久化目录。");
  }
  throw new SearchQuotaError("SEARCH_QUOTA_EXHAUSTED", "本项目本月豆包免费搜索次数已用完，已停止请求。下月自动恢复；未切换到其他付费搜索。");
}
