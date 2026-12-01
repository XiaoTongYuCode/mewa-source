import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { skeletonAccount, skeletonOrders } from "./loading-placeholders";
import { appRouter, type BillingRoute } from "../lib/app-route";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Clock3,
  RefreshCw,
  X,
} from "lucide-react";
import type { PlanCatalog } from "../billing-types";
import type {
  BillingCycle,
  CommerceAccount,
  CommerceOrder,
  CommerceOrders,
  PaidPlanId,
} from "../commerce-types";
import { request, userFacingError } from "../lib/client";
import { t } from "../lib/i18n";
import { useLocale } from "../lib/use-locale";
import { paymentUrl, preparePaymentWindow } from "../lib/payment-window";
import { SuccessCheck } from "./SuccessCheck";
import "./commerce-panel.css";

const statusText = (status: CommerceOrder["status"]) =>
  ({
    pending: t("待付款"),
    paid: t("已付款"),
    closed: t("已关闭"),
    refunding: t("退款处理中"),
    refunded: t("已退款"),
  })[status];

function CommerceModal({
  title,
  busy,
  children,
  onClose,
}: {
  title: string;
  busy: boolean;
  children: ReactNode;
  onClose(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    titleId = useId();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      document.body.style.overflow = overflow;
      previous?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="commerce-modal"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const nodes = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]',
          ),
        ].filter((element) => element.getClientRects().length > 0);
        const first = nodes[0],
          last = nodes.at(-1);
        if (!first || !last) {
          event.preventDefault();
          return;
        }
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      <header className="commerce-modal-heading">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="billing-icon-button"
          aria-label={t("关闭弹窗")}
          disabled={busy}
          onClick={onClose}
        >
          <X size={20} />
        </button>
      </header>
      <div className="commerce-modal-body">{children}</div>
    </dialog>
  );
}

export function CommercePanel({
  initialAccount,
  accountLoading = false,
  viewerId,
  plans,
  view,
  onChanged,
  onViewPlans,
  refreshKey,
  billingCycle,
  route,
}: {
  viewerId: string;
  refreshKey: number;
  plans: PlanCatalog;
  initialAccount?: CommerceAccount;
  accountLoading?: boolean;
  view: "usage" | "plans" | "orders" | "explanation";
  billingCycle: BillingCycle;
  route: BillingRoute;
  onChanged(): void;
  onViewPlans(): void;
}) {
  const locale = useLocale();
  const [ordersData, setOrders] = useState<CommerceOrders | null>(null);
  const page = route.page;
  const setPage = (page: number) => appRouter().navigate({ ...route, page, orderId: null });
  const [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  const [selectedPlan, setSelectedPlan] = useState<PaidPlanId | null>(null);
  const [selectedCycle, setSelectedCycle] = useState<BillingCycle>(billingCycle);
  const [orderData, setSelectedOrder] = useState<CommerceOrder | null>(
    null,
  );
  const selectedOrder = orderData?.id === route.orderId ? orderData : null;
  const [mutating, setMutating] = useState(false),
    [modalError, setModalError] = useState("");
  const [checking, setChecking] = useState(false);
  const mounted = useRef(false),
    generation = useRef(0),
    mutationLock = useRef(false),
    checkLock = useRef(false);
  const purchaseKeys = useRef<
    Partial<Record<`${PaidPlanId}:${BillingCycle}`, string>>
  >({});
  const pendingPaymentWindow = useRef<ReturnType<typeof preparePaymentWindow> | null>(null);
  useEffect(() => () => {
    pendingPaymentWindow.current?.close();
    pendingPaymentWindow.current = null;
  }, []);
  const selectedId = useRef<string | null>(null);
  const selectedStatus = useRef<CommerceOrder["status"] | null>(null);
  selectedId.current = selectedOrder?.id ?? null;
  selectedStatus.current = selectedOrder?.status ?? null;
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;
  const scope = `actorId=${encodeURIComponent(viewerId)}`;
  const number = (value: number, digits = 2) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
  const money = (fen: number) =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "CNY",
    }).format(fen / 100);
  const date = (value: string, time = false) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
    }).format(new Date(value));
  const load = useCallback(
    async (quiet = false) => {
      const version = ++generation.current;
      setError("");
      if (view !== "orders") { setLoading(false); return; }
      if (!quiet) setLoading(true);
      try {
        const nextOrders = await request<CommerceOrders>(`/commerce/orders?${scope}&page=${page}`);
        if (!mounted.current || version !== generation.current) return;
        setOrders(nextOrders);
      } catch (cause) {
        if (mounted.current && version === generation.current)
          setError(
            userFacingError(cause, t("暂时无法读取套餐购买信息，请重试。")),
          );
      } finally {
        if (mounted.current && version === generation.current)
          setLoading(false);
      }
    },
    [scope, page, view],
  );
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      generation.current++;
    };
  }, [load, refreshKey]);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void load(true);
        changedRef.current();
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);
  const refreshOrder = useCallback(
    async (id: string, quiet = false) => {
      if (checkLock.current) return;
      checkLock.current = true;
      if (!quiet) setChecking(true);
      try {
        const order = await request<CommerceOrder>(
          `/commerce/orders/${encodeURIComponent(id)}/refresh?${scope}`,
          {},
        );
        if (!mounted.current || selectedId.current !== id) return;
        if (selectedStatus.current !== order.status) {
          void load(true);
          changedRef.current();
        }
        setSelectedOrder(order);
        if (order.status !== "pending")
          delete purchaseKeys.current[`${order.plan}:${order.billingCycle}`];
        setModalError("");
      } catch (cause) {
        if (mounted.current && selectedId.current === id)
          setModalError(
            userFacingError(cause, t("支付状态暂时未更新，请稍后重试。")),
          );
      } finally {
        checkLock.current = false;
        if (mounted.current) setChecking(false);
      }
    },
    [scope, load],
  );
  useEffect(() => {
    const id = route.orderId;
    if (!id) return;
    let current = true;
    request<CommerceOrder>(
      `/commerce/orders/${encodeURIComponent(id)}?${scope}`,
    )
      .then((order) => {
        if (!current) return;
        setSelectedOrder(order);
        selectedId.current = order.id;
        selectedStatus.current = order.status;
        void refreshOrder(order.id);
      })
      .catch((cause) => {
        if (current)
          setError(
            userFacingError(cause, t("无法读取这笔订单，请从购买记录中查看。")),
          );
      });
    return () => {
      current = false;
    };
  }, [route.orderId, scope, refreshOrder]);
  useEffect(() => {
    if (
      !selectedOrder ||
      !["pending", "refunding"].includes(selectedOrder.status)
    )
      return;
    const id = selectedOrder.id;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshOrder(id, true);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [selectedOrder?.id, selectedOrder?.status, refreshOrder]);
  useEffect(() => { setSelectedPlan(null); setModalError(""); }, [view, route.orderId]);
  function openPlan(plan: PaidPlanId) {
    setSelectedOrder(null);
    setSelectedPlan(plan);
    setSelectedCycle(billingCycle);
    setModalError("");
  }
  function closeModal() {
    if (mutationLock.current) return;
    setSelectedOrder(null);
    setSelectedPlan(null);
    setModalError("");
    if (route.orderId) appRouter().navigate({ ...route, orderId: null });
  }
  async function purchase() {
    if (!selectedPlan || mutationLock.current) return;
    mutationLock.current = true;
    setMutating(true);
    setModalError("");
    const plan = selectedPlan;
    const purchaseRoute = appRouter().snapshot();
    const key = `${plan}:${selectedCycle}` as const;
    purchaseKeys.current[key] ??= crypto.randomUUID();
    const paymentWindow = preparePaymentWindow(
      t("正在打开支付宝…"),
      t("订单创建后将自动跳转，请稍候。"),
    );
    pendingPaymentWindow.current = paymentWindow;
    try {
      const order = await request<CommerceOrder>(`/commerce/orders?${scope}`, {
        plan,
        billingCycle: selectedCycle,
        requestId: purchaseKeys.current[key],
      });
      if (!mounted.current || appRouter().snapshot() !== purchaseRoute) return;
      setSelectedOrder(order);
      setSelectedPlan(null);
      appRouter().navigate({ ...route, tab: "orders", orderId: order.id });
      if (order.status !== "pending") delete purchaseKeys.current[key];
      void load(true);
      changedRef.current();
      const checkout = order.status === "pending" && Date.parse(order.expiresAt) > Date.now()
        ? paymentUrl(order.checkoutUrl)
        : null;
      if (checkout) paymentWindow.navigate(checkout);
    } catch (cause) {
      if (mounted.current)
        setModalError(
          userFacingError(cause, t("订单暂时未创建成功，请重试。")),
        );
    } finally {
      paymentWindow.close();
      if (pendingPaymentWindow.current === paymentWindow) pendingPaymentWindow.current = null;
      mutationLock.current = false;
      if (mounted.current) setMutating(false);
    }
  }
  function openOrder(order: CommerceOrder) {
    setSelectedPlan(null);
    setSelectedOrder(order);
    setModalError("");
    appRouter().navigate({ ...route, tab: "orders", orderId: order.id });
  }
  // Billing's overview already contains this exact account snapshot. Orders
  // load only in their tab and never gate rendering the available balance.
  const initialLoading = !initialAccount && accountLoading;
  const account = initialAccount ?? (initialLoading ? skeletonAccount : null);
  const remainingPercent = account && account.balance.granted > 0
    ? Math.min(100, Math.max(0, account.balance.available / account.balance.granted * 100)) : 0;
  const orders = ordersData ?? (loading ? skeletonOrders : null);
  const paidPeriods = account
    ? [account.period, ...account.queuedPeriods].filter(
        (period) =>
          period.plan !== "free" && Date.parse(period.end) > Date.now(),
      )
    : [];
  const paidPlan = paidPeriods[0]?.plan;
  const canPurchase = (plan: PaidPlanId) =>
    Boolean(account?.paymentAvailable && (!paidPlan || paidPlan === plan));
  const pendingOrder = selectedOrder?.status === "pending";
  const checkout = pendingOrder ? paymentUrl(selectedOrder.checkoutUrl) : null;
  const orderExpired = Boolean(
    selectedOrder && Date.parse(selectedOrder.expiresAt) <= Date.now(),
  );
  const chosen = selectedPlan ? plans[selectedPlan] : null;
  const durationLabel = (months: number) =>
    months === 12 ? t("一年") : t("一个月");
  return (
    <div className={`commerce-panel commerce-view-${view}`}>
      {error && (
        <RequestError className="billing-error" message={error}>
          <button disabled={loading} onClick={() => void load()}>
            {t("重试")}
          </button>
        </RequestError>
      )}
      <Skeleton active={initialLoading || (view === "orders" && !ordersData && loading)}>
      {view === "usage" && account && (
        <section className="commerce-balance-card" aria-label={t("账户额度")}>
          <header className="commerce-balance-heading">
            <div className="commerce-plan-identity">
              <span className="commerce-plan-mark"><img src="/brand/icon.svg" width="28" height="14" alt="" /></span>
              <strong>mewa <span>{account.rights.name}</span></strong>
            </div>
            <button type="button" className="commerce-balance-upgrade" onClick={onViewPlans}>
              {account.plan === "pro" ? t("管理套餐") : t("升级套餐")}<ChevronRight size={16} />
            </button>
          </header>
          <div className="commerce-balance-main">
            <div className="commerce-balance-copy">
              <p>{t("可用积分")}</p>
              <strong>{number(account.balance.available)}</strong>
              <p className="commerce-balance-cycle"><Clock3 size={13} /><span>{date(account.period.start)} – {date(account.period.end)}</span></p>
            </div>
            <div className="commerce-balance-percentage">
              <strong>{number(remainingPercent, 1)}<span>%</span></strong>
              <span>{t("剩余额度")}</span>
            </div>
          </div>
          <div className="commerce-balance-meter" role="progressbar" aria-label={t("可用积分占本期额度的比例")}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={remainingPercent}>
            {Array.from({ length: 64 }, (_, i) => <i key={i} data-filled={i < Math.round(remainingPercent / 100 * 64)} />)}
          </div>
          <dl className="commerce-credit-breakdown">
            <div>
              <dt>{t("本期额度")}</dt>
              <dd>{number(account.balance.granted)}</dd>
            </div>
            <div>
              <dt>{t("已使用")}</dt>
              <dd>{number(account.balance.spent)}</dd>
            </div>
            <div>
              <dt>{t("任务预占")}</dt>
              <dd>{number(account.balance.reserved)}</dd>
            </div>
          </dl>
          {!!account.queuedPeriods.length && (
            <div className="commerce-renewal-note">
              <Check size={16} />
              <span>
                {t("已续期至 {0}，下一周期开始时发放新额度。", {
                  0: date(account.queuedPeriods.at(-1)!.end),
                })}
              </span>
            </div>
          )}
          <p className="commerce-footnote commerce-balance-note">
            {t("运行中的任务会预占积分，结束后按实际用量结算。")}
          </p>
        </section>
      )}
      {view === "plans" && (
        <>
          <div className="billing-plans">
            {[plans.free, plans.plus, plans.pro].map((plan) => (
              <article
                key={plan.id}
                className={`billing-plan ${plan.id === account?.plan ? "current" : ""}`}
              >
                <div className="billing-plan-title">
                  <h2>{plan.name}</h2>
                  {plan.id === account?.plan && (
                    <span>
                      <Check size={13} />
                      {t("当前套餐")}
                    </span>
                  )}
                </div>
                <p className="billing-plan-price">
                  <span className="billing-currency">¥</span>
                  {number(
                    billingCycle === "yearly" && plan.id !== "free"
                      ? plan.yearlyPrice / 12
                      : plan.monthlyPrice,
                  )}
                  <span> / {t("月")}</span>
                </p>
                <p className="billing-plan-price-note">
                  {plan.id !== "free" && billingCycle === "yearly" ? (
                    <>
                      <span>
                        {t("每年 ¥{0}", { 0: number(plan.yearlyPrice) })}
                      </span>
                      {plan.monthlyPrice > 0 &&
                        plan.yearlyPrice < plan.monthlyPrice * 12 && (
                          <span className="billing-plan-saving">
                            {t("省 {0}%", {
                              0: Math.round(
                                (1 -
                                  plan.yearlyPrice / (plan.monthlyPrice * 12)) *
                                  100,
                              ),
                            })}
                          </span>
                        )}
                    </>
                  ) : plan.id !== "free" ? (
                    t("按月付款")
                  ) : null}
                </p>
                <dl className="billing-plan-features">
                  <div>
                    <dt>{t("每月积分")}</dt>
                    <dd>{number(plan.credits)}</dd>
                  </div>
                  <div>
                    <dt>{t("定时任务")}</dt>
                    <dd>{number(plan.schedules)}</dd>
                  </div>
                  <div>
                    <dt>{t("最短间隔")}</dt>
                    <dd>
                      {plan.intervalMinutes >= 60
                        ? t("{0} 小时", { 0: plan.intervalMinutes / 60 })
                        : t("{0} 分钟", { 0: plan.intervalMinutes })}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("浏览器并发")}</dt>
                    <dd>
                      {plan.browserConcurrency
                        ? number(plan.browserConcurrency)
                        : t("不包含")}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("代码运行")}</dt>
                    <dd>{plan.code ? t("支持") : t("不包含")}</dd>
                  </div>
                  <div>
                    <dt>{t("后台并发")}</dt>
                    <dd>
                      {plan.backgroundConcurrency
                        ? number(plan.backgroundConcurrency)
                        : t("不包含")}
                    </dd>
                  </div>
                </dl>
                {plan.id !== "free" ? (
                  <button
                    className="commerce-primary commerce-plan-button"
                    disabled={!canPurchase(plan.id)}
                    onClick={() => openPlan(plan.id as PaidPlanId)}
                  >
                    {billingCycle === "yearly"
                      ? paidPlan === plan.id
                        ? t("续费一年")
                        : t("购买一年")
                      : paidPlan === plan.id
                        ? t("续费一个月")
                        : t("购买一个月")}
                    <ArrowUpRight size={16} />
                  </button>
                ) : (
                  <p className="commerce-free-caption">
                    {t("基础套餐，无需购买")}
                  </p>
                )}
              </article>
            ))}
          </div>
          {!account?.paymentAvailable && (
            <p className="billing-purchase-note billing-purchase-availability">
              {t("在线购买暂未开放")}
            </p>
          )}
        </>
      )}
      {view === "orders" && (
        <section className="commerce-order-section" aria-label={t("购买记录")}>
          {orders && orders.orders.length === 0 ? (
            <div className="commerce-empty">
              <CreditCard size={26} />
              <h3>{t("还没有购买记录")}</h3>
              <p>{t("购买套餐后，可以在这里查看付款与服务周期。")}</p>
            </div>
          ) : (
            <div className="commerce-orders">
              {orders?.orders.map((order) => (
                <button
                  className="commerce-order-row"
                  key={order.id}
                  onClick={() => void openOrder(order)}
                >
                  <span className="commerce-order-icon">
                    <CreditCard size={18} />
                  </span>
                  <span className="commerce-order-name">
                    <strong>
                      {order.planName} · {durationLabel(order.durationMonths)}
                    </strong>
                    <small>{date(order.createdAt, true)}</small>
                  </span>
                  <span className="commerce-order-amount">
                    <strong>{money(order.amountFen)}</strong>
                    <span
                      className={`commerce-status commerce-status-${order.status}`}
                    >
                      {statusText(order.status)}
                    </span>
                  </span>
                  <ChevronRight size={17} />
                </button>
              ))}
            </div>
          )}
          {orders && orders.total > orders.pageSize && (
            <div className="commerce-pagination">
              <span>{t("共 {0} 笔订单", { 0: orders.total })}</span>
              <button
                className="billing-icon-button"
                aria-label={t("上一页")}
                disabled={loading || page <= 1}
                onClick={() => setPage(page - 1)}
              >
                <ChevronLeft size={18} />
              </button>
              <span>
                {orders.page} / {Math.ceil(orders.total / orders.pageSize)}
              </span>
              <button
                className="billing-icon-button"
                aria-label={t("下一页")}
                disabled={loading || page * orders.pageSize >= orders.total}
                onClick={() => setPage(page + 1)}
              >
                <ChevronRight size={18} />
              </button>
            </div>
          )}
        </section>
      )}
      </Skeleton>
      {(chosen || selectedOrder) && (
        <CommerceModal
          title={chosen ? t("确认购买") : t("订单详情")}
          busy={mutating}
          onClose={closeModal}
        >
          {chosen && (
            <>
              <div className="commerce-checkout-product">
                <span className="commerce-order-icon">
                  <CreditCard size={22} />
                </span>
                <div>
                  <h3>{chosen.name}</h3>
                  <p>
                    {t("{0} · 每月 {1} 积分", {
                      0: durationLabel(selectedCycle === "yearly" ? 12 : 1),
                      1: number(chosen.credits),
                    })}
                  </p>
                </div>
                <strong>
                  {money(
                    Math.round(
                      (selectedCycle === "yearly"
                        ? chosen.yearlyPrice
                        : chosen.monthlyPrice) * 100,
                    ),
                  )}
                </strong>
              </div>
              <div className="commerce-checkout-note">
                <p>
                  {paidPlan
                    ? t("本次购买将在已购服务结束后顺延{0}，每月发放新额度。", {
                        0: durationLabel(selectedCycle === "yearly" ? 12 : 1),
                      })
                    : t("付款确认后开通{0}服务，积分每月发放，当期有效。", {
                        0: durationLabel(selectedCycle === "yearly" ? 12 : 1),
                      })}
                </p>
                <p>
                  {t(
                    "套餐完全未使用且没有任务预占时，可联系 help@mewa.site 申请整单退款。",
                  )}
                </p>
              </div>
              {modalError && (
                <RequestError as="p" className="commerce-error" message={modalError} />
              )}
              <div className="commerce-modal-actions">
                <button
                  className="commerce-secondary"
                  disabled={mutating}
                  onClick={closeModal}
                >
                  {t("取消")}
                </button>
                <button
                  className="commerce-primary"
                  disabled={mutating || !canPurchase(chosen.id as PaidPlanId)}
                  onClick={() => void purchase()}
                >
                  {mutating ? t("正在创建订单…") : t("创建订单并支付")}
                  <ArrowUpRight size={16} />
                </button>
              </div>
            </>
          )}
          {selectedOrder && (
            <>
              <div className="commerce-order-total">
                {selectedOrder.status === "paid" && (
                  <SuccessCheck
                    className="commerce-paid-check"
                    replayKey={selectedOrder.id}
                  />
                )}
                <span
                  className={`commerce-status commerce-status-${selectedOrder.status}`}
                  role="status"
                >
                  {statusText(selectedOrder.status)}
                </span>
                <strong>{money(selectedOrder.amountFen)}</strong>
                <p>
                  {selectedOrder.planName} ·{" "}
                  {durationLabel(selectedOrder.durationMonths)}
                </p>
              </div>
              <dl className="commerce-order-details">
                <div>
                  <dt>{t("订单编号")}</dt>
                  <dd>{selectedOrder.outTradeNo}</dd>
                </div>
                <div>
                  <dt>{t("创建时间")}</dt>
                  <dd>{date(selectedOrder.createdAt, true)}</dd>
                </div>
                <div>
                  <dt>{t("每月积分")}</dt>
                  <dd>{number(selectedOrder.credits)}</dd>
                </div>
                {selectedOrder.period && (
                  <div>
                    <dt>{t("服务周期")}</dt>
                    <dd>
                      {date(selectedOrder.period.start)} –{" "}
                      {date(selectedOrder.period.end)}
                    </dd>
                  </div>
                )}
                {pendingOrder && (
                  <div>
                    <dt>{t("支付截止")}</dt>
                    <dd>{date(selectedOrder.expiresAt, true)}</dd>
                  </div>
                )}
                {selectedOrder.refundedFen > 0 && (
                  <div>
                    <dt>{t("已退款金额")}</dt>
                    <dd>{money(selectedOrder.refundedFen)}</dd>
                  </div>
                )}
              </dl>
              {pendingOrder && (
                <p className="commerce-footnote">
                  {orderExpired
                    ? t("支付时限已到，请刷新状态后查看结果。")
                    : t("在支付宝完成付款后返回此处，页面会自动更新。")}
                </p>
              )}
              {!pendingOrder && (
                <p className="commerce-footnote">
                  {t("退款咨询请联系 help@mewa.site，并提供订单编号。")}
                </p>
              )}
              {modalError && (
                <RequestError as="p" className="commerce-error" message={modalError} />
              )}
              <div className="commerce-modal-actions">
                <button
                  className="commerce-secondary"
                  disabled={checking}
                  onClick={() => void refreshOrder(selectedOrder.id)}
                >
                  <RefreshCw size={16} />
                  {checking ? t("正在查询…") : t("刷新状态")}
                </button>
                {checkout && !orderExpired && (
                  <a
                    className="commerce-primary"
                    href={checkout}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t("前往支付宝付款")}
                    <ArrowUpRight size={16} />
                  </a>
                )}
              </div>
              {pendingOrder && !checkout && !orderExpired && (
                <p className="commerce-error" role="status">
                  {t("付款入口暂时不可用，请刷新状态后重试。")}
                </p>
              )}
            </>
          )}
        </CommerceModal>
      )}
    </div>
  );
}
