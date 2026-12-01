import { RequestError } from "./ConnectionBanner";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, RefreshCw, ChevronDown, Info } from "lucide-react";
import { type BillingOverview, type UsageEvent } from "../billing-types";
import { appRouter, type BillingRoute, type BillingTab, type UsageFilter } from "../lib/app-route";
import { request, userFacingError } from "../lib/client";
import { t } from "../lib/i18n";
import { useLocale } from "../lib/use-locale";
import "./billing-page.css";
import { Skeleton, SkeletonValue } from "./Skeleton";
import { skeletonBilling } from "./loading-placeholders";
import { CommercePanel } from "./CommercePanel";
import { FilledSelect } from "./FilledSelect";

export function BillingPage({
  viewerId,
  route,
  onBack,
}: {
  viewerId: string;
  route: BillingRoute;
  onBack(): void;
}) {
  const locale = useLocale();
  const [snapshot, setData] = useState<BillingOverview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const { tab, filter, cycle: billingCycle } = route;
  const setTab = (tab: BillingTab) => appRouter().navigate({ ...route, tab, orderId: null });
  const setFilter = (filter: UsageFilter) => appRouter().navigate({ ...route, filter });
  const setBillingCycle = (cycle: BillingRoute["cycle"]) => appRouter().navigate({ ...route, cycle });
  const [commerceRefresh, setCommerceRefresh] = useState(0);
  const plansTab = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false),
    sequence = useRef(0);
  const number = (value: number, digits = 2) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(
      value,
    );
  const date = (value: string, time = false) =>
    new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
      timeZone: "Asia/Shanghai",
    }).format(new Date(value));
  const load = useCallback(
    async (cursor?: string) => {
      const version = ++sequence.current;
      setBusy(true);
      setError("");
      try {
        const result = await request<BillingOverview>(
          `/billing?actorId=${encodeURIComponent(viewerId)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        if (!mounted.current || version !== sequence.current) return;
        setData((previous) =>
          cursor && previous?.period.start === result.period.start
            ? {
                ...result,
                events: [
                  ...new Map(
                    [...previous.events, ...result.events].map((event) => [
                      event.id,
                      event,
                    ]),
                  ).values(),
                ],
              }
            : result,
        );
      } catch (cause) {
        if (mounted.current && version === sequence.current)
          setError(
            userFacingError(cause, t("套餐与用量暂时不可用，请稍后重试。")),
          );
      } finally {
        if (mounted.current && version === sequence.current) setBusy(false);
      }
    },
    [viewerId],
  );
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      sequence.current++;
    };
  }, [load]);
  const initialLoading = !snapshot && busy;
  const data = snapshot ?? (initialLoading ? skeletonBilling : null);
  const plan = data && data.plans[data.plan];
  const commerceEnabled = data?.mode === "commerce";
  const kindLabel = (kind: UsageEvent["kind"]) =>
    ({
      model: t("AI 对话"),
      browser: t("浏览器"),
      code: t("代码运行"),
      search: t("联网搜索"),
    })[kind];
  const sourceLabel = (source: UsageEvent["source"]) =>
    ({
      chat: t("聊天"),
      schedule: t("定时任务"),
      proactive: t("主动检查"),
      background: t("后台任务"),
      browser: t("浏览器任务"),
    })[source];
  const quantities = (event: UsageEvent) =>
    event.usage
      ? `${number(event.usage.inputTokens + event.usage.outputTokens, 0)} tokens`
      : event.quantity === null
        ? "—"
        : event.kind === "search"
          ? t("{0} 次调用", { 0: number(event.quantity) })
          : t("{0} 秒", { 0: number(event.quantity) });
  const events =
    data?.events.filter((event) => filter === "all" || event.kind === filter) ??
    [];
  const intervalLabel = (minutes: number) =>
    minutes >= 60
      ? t("{0} 小时", { 0: minutes / 60 })
      : t("{0} 分钟", { 0: minutes });
  const notices = data
    ? [
        data.totals.unpriced > 0 &&
          t("{0} 条未定价", { 0: data.totals.unpriced }),
        data.totals.unknown > 0 &&
          t("{0} 条待核实", { 0: data.totals.unknown }),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <main className="social-view billing-page" aria-labelledby="billing-title">
      <div className="billing-content">
        <header className="billing-header">
          <button
            className="billing-icon-button"
            aria-label={t("返回")}
            title={t("返回聊天")}
            onClick={onBack}
          >
            <ArrowLeft size={20} />
          </button>
          <h1 id="billing-title">{t("套餐与用量")}</h1>
          <button
            className="billing-icon-button billing-refresh"
            aria-label={t("刷新用量")}
            title={t("刷新用量")}
            disabled={busy}
            onClick={() => {
              setCommerceRefresh((value) => value + 1);
              void load();
            }}
          >
            <RefreshCw size={18} />
          </button>
        </header>
        <div
          className="billing-tabs"
          role="tablist"
          aria-label={t("套餐与用量")}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
              return;
            event.preventDefault();
            const tabs: (typeof tab)[] = commerceEnabled
              ? ["usage", "plans", "orders", "explanation"]
              : ["usage", "plans", "explanation"];
            const next =
              event.key === "Home"
                ? tabs[0]
                : event.key === "End"
                  ? tabs[tabs.length - 1]
                  : tabs[
                      (tabs.indexOf(tab) +
                        (event.key === "ArrowRight" ? 1 : tabs.length - 1)) %
                        tabs.length
                    ];
            setTab(next);
            event.currentTarget
              .querySelector<HTMLButtonElement>(`#${next}-tab`)
              ?.focus();
          }}
        >
          <button
            id="usage-tab"
            role="tab"
            tabIndex={tab === "usage" ? 0 : -1}
            aria-selected={tab === "usage"}
            aria-controls="billing-panel"
            onClick={() => setTab("usage")}
          >
            {t("用量概览")}
          </button>
          <button
            id="plans-tab"
            ref={plansTab}
            role="tab"
            tabIndex={tab === "plans" ? 0 : -1}
            aria-selected={tab === "plans"}
            aria-controls="billing-panel"
            onClick={() => setTab("plans")}
          >
            {t("套餐权益")}
          </button>
          {commerceEnabled && (
            <button
              id="orders-tab"
              role="tab"
              tabIndex={tab === "orders" ? 0 : -1}
              aria-selected={tab === "orders"}
              aria-controls="billing-panel"
              onClick={() => setTab("orders")}
            >
              {t("购买记录")}
            </button>
          )}
          <button
            id="explanation-tab"
            role="tab"
            tabIndex={tab === "explanation" ? 0 : -1}
            aria-selected={tab === "explanation"}
            aria-controls="billing-panel"
            onClick={() => setTab("explanation")}
          >
            {t("计量说明")}
          </button>
        </div>
        {error && (
          <RequestError className="billing-error" message={error}>
            <button disabled={busy} onClick={() => void load()}>
              {t("重试")}
            </button>
          </RequestError>
        )}
        <section
          aria-busy={busy}
          id="billing-panel"
          role="tabpanel"
          aria-labelledby={`${tab}-tab`}
          tabIndex={0}
        >
          <Skeleton active={initialLoading}>
          {tab === "plans" && data && (
            <div className="billing-plans-toolbar">
              <div
                className="billing-cycle-switch"
                role="group"
                aria-label={t("付款周期")}
              >
                {(["monthly", "yearly"] as const).map((cycle) => (
                  <button
                    key={cycle}
                    type="button"
                    aria-pressed={billingCycle === cycle}
                    onClick={() => setBillingCycle(cycle)}
                  >
                    {cycle === "monthly" ? t("月付") : t("年付")}
                  </button>
                ))}
              </div>
            </div>
          )}
          {commerceEnabled && data && (
            <CommercePanel
              key={viewerId}
              initialAccount={snapshot?.commerce}
              accountLoading={initialLoading}
              refreshKey={commerceRefresh}
              viewerId={viewerId}
              plans={data.plans}
              view={tab}
              billingCycle={billingCycle}
              route={route}
              onChanged={() => void load()}
              onViewPlans={() => {
                setTab("plans");
                plansTab.current?.focus();
              }}
            />
          )}
          {tab === "usage" && data && plan && (
            <>
              <section
                className={`billing-overview ${commerceEnabled ? "billing-usage-only" : ""}`}
                aria-label={t("本月用量")}
              >
                <div className="billing-overview-heading">
                  <div className="billing-account-plan">
                    {commerceEnabled ? (
                      <span className="billing-usage-title">
                        {t("本期使用情况")}
                      </span>
                    ) : (
                      <span className="billing-badge">{plan.name}</span>
                    )}
                    {data.registrationTrial && <span className="billing-badge">{t("新用户 7 天 Pro 体验，到期不自动扣费")}</span>}
                    {!commerceEnabled &&
                      data.expiresAt &&
                      Date.parse(data.expiresAt) > Date.now() && (
                        <span>
                          {t("{0} 到期", { 0: date(data.expiresAt) })}
                        </span>
                      )}
                  </div>
                  <span className="billing-period">
                    {date(data.period.start)} –{" "}
                    {date(
                      new Date(Date.parse(data.period.end) - 1).toISOString(),
                    )}
                  </span>
                </div>
                {!commerceEnabled && (
                  <div className="billing-balance">
                    <div className="billing-balance-label">{t("参考积分")}</div>
                    <div className="billing-amount">
                      {number(data.totals.credits)}
                      <span> / {number(plan.credits, 0)}</span>
                    </div>
                    <div
                      className="billing-progress"
                      role="progressbar"
                      aria-label={t("参考积分")}
                      aria-valuemin={0}
                      aria-valuemax={plan.credits}
                      aria-valuenow={Math.min(
                        data.totals.credits,
                        plan.credits,
                      )}
                    >
                      <i
                        style={{
                          width: `${Math.min(100, (data.totals.credits / Math.max(1, plan.credits)) * 100)}%`,
                        }}
                      />
                    </div>
                    <p className="billing-metering-label">
                      {t("仅计量，不扣费 · 月度额度仅供参考")}
                    </p>
                    {notices && (
                      <p className="billing-notice" role="status">
                        <Info size={14} />
                        <span>
                          {notices}
                          {t("，暂不计入积分")}
                        </span>
                      </p>
                    )}
                  </div>
                )}
                <dl className="billing-metrics">
                  <div>
                    <dt>{t("实测 token")}</dt>
                    <dd>
                      {number(
                        data.totals.inputTokens + data.totals.outputTokens,
                        0,
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("浏览器时长")}</dt>
                    <dd>
                      {number(data.totals.browserSeconds / 60)}
                      <span>{t("分钟")}</span>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("代码运行")}</dt>
                    <dd>
                      {number(data.totals.codeSeconds)}
                      <span>{t("秒")}</span>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("联网搜索")}</dt>
                    <dd>
                      {number(data.totals.searchCalls, 0)}
                      <span>{t("次")}</span>
                    </dd>
                  </div>
                </dl>
              </section>
              <section className="billing-history">
                <div className="billing-section-heading">
                  <h2>{t("用量明细")}</h2>
                  <FilledSelect
                    className="billing-usage-filter"
                    aria-label={t("筛选用量类型")}
                    value={filter}
                    onChange={setFilter}
                    options={[
                      { value: "all", label: t("全部类型") },
                      ...(["model", "search", "browser", "code"] as const).map(kind => ({ value: kind, label: kindLabel(kind) })),
                    ]}
                  />
                </div>
                {events.length === 0 ? (
                  <div className="billing-empty">
                    {data.events.length
                      ? t(
                          data.hasMore
                            ? "已加载记录中没有此类型，可加载更多继续查看"
                            : "没有符合筛选的记录",
                        )
                      : t("还没有用量记录")}
                  </div>
                ) : (
                  <div className="billing-event-list">
                    {events.map((event) => (
                      <details key={event.id} className="billing-event">
                        <summary>
                          <div className="billing-event-name">
                            <strong>
                              {kindLabel(event.kind)}
                              {event.outcome === "failed" && (
                                <span className="billing-failed">
                                  {t("未完成")}
                                </span>
                              )}
                            </strong>
                            <span>
                              {sourceLabel(event.source)} ·{" "}
                              {date(event.startedAt, true)}
                            </span>
                          </div>
                          <div className="billing-event-quantity">
                            {quantities(event)}
                            <span>
                              {event.status !== "measured"
                                ? t("用量待核实")
                                : event.credits === null
                                  ? t("尚未定价")
                                  : t("{0} 积分", {
                                      0: number(event.credits, 4),
                                    })}
                            </span>
                          </div>
                          <ChevronDown className="billing-chevron" size={16} />
                        </summary>
                        <dl>
                          {event.usage && (
                            <>
                              <div>
                                <dt>{t("输入 token")}</dt>
                                <dd>{number(event.usage.inputTokens, 0)}</dd>
                              </div>
                              <div>
                                <dt>{t("输出 token")}</dt>
                                <dd>{number(event.usage.outputTokens, 0)}</dd>
                              </div>
                              <div>
                                <dt>{t("缓存输入 token")}</dt>
                                <dd>
                                  {number(event.usage.cachedInputTokens, 0)}
                                </dd>
                              </div>
                              <div>
                                <dt>{t("推理 token")}</dt>
                                <dd>
                                  {event.usage.reasoningTokens === null
                                    ? t("供应商未提供")
                                    : number(event.usage.reasoningTokens, 0)}
                                </dd>
                              </div>
                            </>
                          )}
                          {event.model && (
                            <div>
                              <dt>{t("调用模型")}</dt>
                              <dd>{event.model}</dd>
                            </div>
                          )}
                          <div>
                            <dt>{t("执行状态")}</dt>
                            <dd>
                              {event.outcome === null
                                ? t("待核实")
                                : event.outcome === "failed"
                                  ? t("未完成")
                                  : t("已完成")}
                            </dd>
                          </div>
                          <div>
                            <dt>{t("任务编号")}</dt>
                            <dd>{event.runId}</dd>
                          </div>
                          <div>
                            <dt>{t("价格版本")}</dt>
                            <dd>{event.rateVersion ?? t("尚未定价")}</dd>
                          </div>
                        </dl>
                      </details>
                    ))}
                  </div>
                )}
                {data.hasMore && (
                  <button
                    className="billing-load-more"
                    disabled={busy}
                    onClick={() => void load(data.nextCursor!)}
                  >
                    <SkeletonValue active={busy}>{t("加载更多")}</SkeletonValue>
                  </button>
                )}
              </section>
            </>
          )}
          {tab === "plans" && data && !commerceEnabled && (
            <>
              <div className="billing-plans">
                {[data.plans.free, data.plans.plus, data.plans.pro].map(
                  (item) => (
                    <article
                      key={item.id}
                      className={`billing-plan ${item.id === data?.plan ? "current" : ""}`}
                    >
                      <div className="billing-plan-title">
                        <h2>{item.name}</h2>
                        {item.id === data?.plan && (
                          <span>
                            <Check size={13} />
                            {t("当前套餐")}
                          </span>
                        )}
                      </div>
                      <p className="billing-plan-price">
                        <span className="billing-currency">¥</span>
                        {number(
                          billingCycle === "yearly" && item.id !== "free"
                            ? item.yearlyPrice / 12
                            : item.monthlyPrice,
                        )}
                        <span> / {t("月")}</span>
                      </p>
                      <p className="billing-plan-price-note">
                        {item.id !== "free" && billingCycle === "yearly" ? (
                          <>
                            <span>
                              {t("每年 ¥{0}", { 0: number(item.yearlyPrice) })}
                            </span>
                            {item.monthlyPrice > 0 &&
                              item.yearlyPrice < item.monthlyPrice * 12 && (
                                <span className="billing-plan-saving">
                                  {t("省 {0}%", {
                                    0: Math.round(
                                      (1 -
                                        item.yearlyPrice /
                                          (item.monthlyPrice * 12)) *
                                        100,
                                    ),
                                  })}
                                </span>
                              )}
                          </>
                        ) : item.id !== "free" ? (
                          t("按月付款")
                        ) : (
                          t("基础套餐，无需购买")
                        )}
                      </p>
                      <dl className="billing-plan-features">
                        <div>
                          <dt>{t("每月积分")}</dt>
                          <dd>{number(item.credits, 0)}</dd>
                        </div>
                        <div>
                          <dt>{t("定时任务")}</dt>
                          <dd>{number(item.schedules, 0)}</dd>
                        </div>
                        <div>
                          <dt>{t("最短间隔")}</dt>
                          <dd>{intervalLabel(item.intervalMinutes)}</dd>
                        </div>
                        <div>
                          <dt>{t("浏览器并发")}</dt>
                          <dd>
                            {item.browserConcurrency ? (
                              number(item.browserConcurrency, 0)
                            ) : (
                              <span aria-label={t("不包含")}>—</span>
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>{t("代码运行")}</dt>
                          <dd>
                            {item.code ? (
                              <Check size={16} aria-label={t("支持")} />
                            ) : (
                              <span aria-label={t("不包含")}>—</span>
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>{t("后台并发")}</dt>
                          <dd>
                            {item.backgroundConcurrency ? (
                              number(item.backgroundConcurrency, 0)
                            ) : (
                              <span aria-label={t("不包含")}>—</span>
                            )}
                          </dd>
                        </div>
                      </dl>
                    </article>
                  ),
                )}
              </div>
              <p className="billing-purchase-note billing-purchase-availability">
                {t("在线购买暂未开放")}
              </p>
            </>
          )}
          {tab === "explanation" && (
            <div className="billing-explanation">
              <div className="billing-explanation-body">
                <section>
                  <h2>{t("积分与结算")}</h2>
                  <p>
                    {commerceEnabled
                      ? t("所有伙伴共用账户积分。任务开始时会暂时锁定一部分积分，完成后按实际用量扣除，多余部分自动退回可用余额。")
                      : t("当前仅记录用量，不扣费。所有伙伴的用量合并统计，每月按上海时间重新开始统计。")}
                  </p>
                  {commerceEnabled && <p>{t("“任务预占”不是已消费的积分。用量尚未确认时会继续保留预占，核实后再结算。")}</p>}
                </section>
                <section>
                  <h2>{t("用量如何计算")}</h2>
                  <p>{t("100 积分对应 ¥1 的用量价值，用于统一计算各项消耗。AI 对话按实际输入、输出量和模型单价计算，缓存输入与推理用量不会重复计费。")}</p>
                  <ul>
                    <li>{t("浏览器：10 积分/分钟，按实际占用秒数累计，会话结束后结算。")}</li>
                    <li>{t("代码运行：1 积分/10 秒，按实际秒数累计，包含启动和清理时间。")}</li>
                    <li>{t("联网搜索：6 积分/次，只计算已确认完成的调用。")}</li>
                  </ul>
                  <p>{t("定时任务触发本身不收费，执行时产生的对话、搜索等用量按上述规则计算。同时运行的任务数量还取决于当时的服务容量。")}</p>
                  {data && Object.keys(data.rates).length > 0 ? (
                    <details className="billing-model-rates">
                      <summary>{t("查看模型单价")}</summary>
                      {Object.entries(data.rates).map(([model, rate]) => (
                        <p key={model}>
                          <strong>{model}</strong> ·{" "}
                          {t("每百万 token：输入 ¥{0}，缓存输入 ¥{1}，输出 ¥{2}", {
                            0: rate.input,
                            1: rate.cachedInput,
                            2: rate.output,
                          })}
                        </p>
                      ))}
                    </details>
                  ) : (
                    <p>
                      {commerceEnabled
                        ? t(
                            "未配置价格的模型暂不可使用，避免产生无法核算的费用。",
                          )
                        : t("模型单价尚未配置时，只展示实测 token，不折算积分。")}
                    </p>
                  )}
                </section>
                <section>
                  <h2>{t("有效期与续费")}</h2>
                  {commerceEnabled && <p>{t("月付和年付套餐都按月发放积分，仅限当期使用，不结转到下期。年付一次购买 12 个月服务，积分仍逐月更新。具体服务到期日可在购买记录中查看。")}</p>}
                  <p>{t("Free 套餐长期有效。付费服务到期后恢复 Free，已有聊天和成果会保留。")}</p>
                </section>
                {commerceEnabled && <section>
                  <h2>{t("退款政策")}</h2>
                  <p>{t("已支付订单在服务期尚未结束、整单完全未使用且没有待结算用量时，可申请全额退款。已有积分消费、仍有任务预占或服务已结束的订单，暂不支持退款。")}</p>
                  <p>{t("目前仅支持整单退款，不支持部分退款或按剩余月份退款。年付退款需全部 12 个月均未使用，退款成功后会撤销这 12 个月的权益；其他订单的服务日期不变。")}</p>
                  <p>{t("申请退款请联系 help@mewa.site，提供订单编号和退款原因。退款处理期间，该订单的积分会暂时冻结；处理结果可在“购买记录”中查看。")}</p>
                </section>}
              </div>
            </div>
          )}
          </Skeleton>
        </section>
      </div>
    </main>
  );
}
