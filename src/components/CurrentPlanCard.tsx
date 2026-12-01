import { Skeleton } from "./Skeleton";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "@phosphor-icons/react";
import type { BillingOverview } from "../billing-types";
import { request } from "../lib/client";
import { t } from "../lib/i18n";
import { useLocale } from "../lib/use-locale";
import { BurningArt } from "./BurningArt";
import "./CurrentPlanCard.css";

export interface CurrentPlanCardProps {
  ownerId: string;
  onManage(): void;
}

export function CurrentPlanCard({ ownerId, onManage }: CurrentPlanCardProps) {
  const surface = useRef<HTMLElement>(null);
  const locale = useLocale();
  const [snapshot, setSnapshot] = useState<{ ownerId: string; overview: BillingOverview | null; failed: boolean } | null>(null);
  useEffect(() => {
    let disposed = false, pending = false;
    async function refresh() {
      if (!ownerId || pending || disposed) return;
      pending = true;
      try {
        const overview = await request<BillingOverview>(`/billing?actorId=${encodeURIComponent(ownerId)}`);
        if (!disposed) setSnapshot({ ownerId, overview, failed: false });
      } catch {
        if (!disposed) setSnapshot(current => ({ ownerId, overview: current?.ownerId === ownerId ? current.overview : null, failed: true }));
      } finally { pending = false; }
    }
    void refresh();
    const focused = () => { if (!document.hidden) void refresh(); };
    window.addEventListener("focus", focused);
    return () => { disposed = true; window.removeEventListener("focus", focused); };
  }, [ownerId]);
  // Do not expose the previous owner's plan during an account switch.
  const current = snapshot?.ownerId === ownerId ? snapshot : null;
  const overview = current?.overview;
  const commerce = overview?.commerce?.enabled ? overview.commerce : null;
  const plan = commerce?.rights ?? (overview ? overview.plans[overview.plan] : null);
  const queuedEnd = commerce?.queuedPeriods.reduce<string | null>((latest, period) => !latest || Date.parse(period.end) > Date.parse(latest) ? period.end : latest, null);
  const expiresAt = queuedEnd ?? commerce?.expiresAt ?? overview?.expiresAt;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const credits = (value: number) => value > 0 && value < 0.01 ? `<${number.format(0.01)}` : number.format(value);
  const refreshAt = commerce?.period.end ?? overview?.period.end;
  const revealed = Boolean(plan || current?.failed);
  const date = (value: string) => new Intl.DateTimeFormat(locale, { timeZone: "Asia/Shanghai", year: "numeric", month: "short", day: "numeric" }).format(new Date(value));
  return <article ref={surface} className={`current-plan-card${revealed ? " is-revealed" : ""}`}
    data-state={revealed ? current?.failed && !overview ? "error" : "ready" : "loading"}
    aria-label={t("当前套餐")} aria-busy={!revealed}>
    <Skeleton active={!revealed}>
    <div className="current-plan-layout">
      <BurningArt src="/images/plan-afterburner.webp" className="current-plan-art" surface={surface} />
      <div className="current-plan-copy">
        <p className="current-plan-label">{t("当前套餐")}</p>
        <h3 className="current-plan-name">{plan ? `Mewa ${plan.name}` : current?.failed ? t("套餐暂时无法读取") : "Mewa Free"}</h3>
        <p className="current-plan-credits">
          {plan && commerce ? <>
            <span>{t("本期已用 {0} / {1} 积分", { 0: credits(commerce.balance.spent), 1: credits(commerce.balance.granted) })}</span>
          </> : plan && overview ? <span>{t("本月参考用量 {0} 积分（不扣费）", { 0: credits(overview.totals.credits) })}</span> : "\u00a0"}
        </p>
        <p className="current-plan-expiry">{plan ? <>{plan.id === "free"
          ? t("基础套餐长期有效")
          : expiresAt ? t("权益有效至 {0}", { 0: date(expiresAt) }) : t("套餐未设置到期日")}
          {refreshAt && <> · {t("下次积分更新：{0}", { 0: date(refreshAt) })}</>}
        </> : "\u00a0"}</p>
        <button type="button" className="current-plan-manage" onClick={onManage}><span>{t("管理套餐")}</span><ArrowUpRight size={17} aria-hidden="true" /></button>
        {current?.failed && overview && <p className="current-plan-error" role="status">{t("套餐暂时无法读取")}</p>}
      </div>
    </div>
    </Skeleton>
  </article>;
}
