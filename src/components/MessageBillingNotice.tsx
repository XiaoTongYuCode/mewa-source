import type { MessageBillingNotice as BillingNotice } from "../types";
import { appRouter, billingRoute, chatRoute, routeHref } from "../lib/app-route";
import { t } from "../lib/i18n";
import { useLocale } from "../lib/use-locale";

export function MessageBillingNotice({ notice, conversationId }: { notice: BillingNotice; conversationId: string }) {
  const locale = useLocale();
  const resetTime = notice.resetAt ? Date.parse(notice.resetAt) : NaN;
  const resetLabel = Number.isFinite(resetTime)
    ? new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(resetTime)
    : undefined;
  const route = billingRoute(routeHref(chatRoute(conversationId)));
  return <p>
    {resetLabel ? t("当前可用额度不足以完成本次请求。额度将在 {0} 恢复，您也可以", { 0: resetLabel }) : t("当前可用额度不足以完成本次请求。您可以等待额度恢复，或")}{" "}
    <a href={routeHref(route)} onClick={event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); appRouter().navigate(route);
    }}>{t("升级套餐")}</a>
  </p>;
}
