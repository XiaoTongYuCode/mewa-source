import { RequestError } from "../components/ConnectionBanner";
import { Skeleton, SkeletonValue } from "../components/Skeleton";
import { skeletonCommerce } from "./loading-placeholders";
import { skeletonOrders } from "../components/loading-placeholders";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  ReceiptText,
  RefreshCw,
  Search,
  Undo2,
} from "lucide-react";
import type {
  CommerceOrder,
  CommerceOrders,
  CommerceOrderStatus,
  CommerceReconciliation,
  CommerceRefund,
  CommerceSummary,
} from "../commerce-types";
import { api, ApiError, message, number } from "./api";
import { Modal } from "./modal";
import { UnresolvedUsage } from "./commerce-usage";

const money = (fen: number) =>
  new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" }).format(
    fen / 100,
  );
const date = (value: string, time = true) =>
  new Date(value).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
const statusNames: Record<CommerceOrderStatus, string> = {
  pending: "待付款",
  paid: "已付款",
  closed: "已关闭",
  refunding: "退款处理中",
  refunded: "已退款",
};
function Status({ status }: { status: CommerceOrderStatus }) {
  return (
    <span className={`transaction-status transaction-${status}`}>
      {statusNames[status]}
    </span>
  );
}

export function Commerce({
  onExpired,
  onDirty,
}: {
  onExpired(): void;
  onDirty(value: boolean): void;
}) {
  const [summarySnapshot, setSummary] = useState<CommerceSummary | null>(null),
    [ordersSnapshot, setData] = useState<CommerceOrders | null>(null);
  const [history, setHistory] = useState<CommerceReconciliation[]>([]);
  const [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [status, setStatus] = useState("");
  const [page, setPage] = useState(1),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  const [selected, setSelected] = useState<CommerceOrder | null>(null),
    [reconciling, setReconciling] = useState(false);
  const [revision, setRevision] = useState(0),
    [notice, setNotice] = useState("");
  const [historyError, setHistoryError] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const handleError = useCallback(
    (cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    },
    [onExpired],
  );
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    const parameters = new URLSearchParams({
      search: query,
      status,
      page: String(page),
    });
    Promise.all([
      api<CommerceSummary>("/commerce/summary"),
      api<CommerceOrders>(`/commerce/orders?${parameters}`),
    ])
      .then(([nextSummary, orders]) => {
        if (current) {
          setSummary(nextSummary);
          setData(orders);
        }
      })
      .catch((cause) => {
        if (current) handleError(cause);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [query, status, page, revision, handleError]);
  useEffect(() => {
    let current = true;
    setHistoryError("");
    api<CommerceReconciliation[]>("/commerce/reconciliation")
      .then((result) => {
        if (current) setHistory(result);
      })
      .catch((cause) => {
        if (!current) return;
        if (cause instanceof ApiError && cause.status === 401) onExpired();
        else setHistoryError(message(cause));
      });
    return () => {
      current = false;
    };
  }, [revision, onExpired]);
  const summary = summarySnapshot ?? (loading ? skeletonCommerce : null);
  const data = ordersSnapshot ?? (loading ? skeletonOrders : null);
  const refresh = () => setRevision((value) => value + 1);
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>交易与退款</h1>
          <p>管理套餐订单、手动续费与支付宝对账。</p>
        </div>
        <div className="transaction-heading-actions">
          <button className="secondary" onClick={() => setReconciling(true)}>
            <FileCheck2 size={17} />
            对账
          </button>
          <button
            className="icon-button outlined"
            aria-label="刷新交易数据"
            disabled={loading}
            onClick={refresh}
          >
            <RefreshCw size={18} />
          </button>
        </div>
      </header>
      {error && (
        <RequestError className="error-banner" message={error}>
          <button onClick={refresh}>重新载入</button>
        </RequestError>
      )}
      {notice && (
        <div className="success-banner" role="status">
          <Check size={17} />
          {notice}
        </div>
      )}
      {summary && (
        <Skeleton active={!summarySnapshot}>
          <section
            className="metrics transaction-metrics"
            aria-label="累计交易概览"
          >
            <div className="metric">
              <p>累计实收</p>
              <strong>{money(summary.grossFen)}</strong>
              <span>{number(summary.paidOrders)} 笔已付款订单</span>
            </div>
            <div className="metric">
              <p>已退款</p>
              <strong>{money(summary.refundedFen)}</strong>
              <span>{number(summary.pendingRefunds)} 笔退款处理中</span>
            </div>
            <div className="metric">
              <p>退款后净收款</p>
              <strong>{money(summary.netFen)}</strong>
              <span>累计实收减已确认退款</span>
            </div>
            <div className="metric">
              <p>待处理对账差异</p>
              <strong>{number(summary.reconciliationIssues)}</strong>
              <span>
                {number(summary.unresolvedReservations)} 笔用量待核实（含已释放预占）
              </span>
            </div>
          </section>
          <p className="transaction-summary-note">
            以上为平台累计交易记录，非支付宝结算入账金额。另有{" "}
            {number(summary.pendingOrders)} 笔待付款订单。
          </p>
        </Skeleton>
      )}
      <section className="panel transaction-panel" aria-label="套餐订单">
        <div className="panel-heading">
          <div className="table-title">
            <h2>套餐订单</h2>
            {data && <span className="count-badge"><SkeletonValue active={!ordersSnapshot}>{number(data.total)}</SkeletonValue></span>}
          </div>
        </div>
        <div className="users-toolbar">
          <label className="search-input">
            <Search size={17} />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索订单号或用户账号"
              aria-label="搜索订单"
            />
          </label>
          <select
            value={status}
            aria-label="订单状态"
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(statusNames).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <Skeleton active={!ordersSnapshot && loading}><div className="table-scroll" aria-busy={loading}>
          <table className="transaction-table">
            <thead>
              <tr>
                <th>订单 / 用户</th>
                <th>套餐</th>
                <th>金额</th>
                <th>状态</th>
                <th>创建时间</th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data?.orders.map((order) => (
                <tr key={order.id}>
                  <td>
                    <strong>{order.outTradeNo}</strong>
                    <small className="transaction-owner">{order.ownerId}</small>
                  </td>
                  <td>
                    {order.planName}
                    <small>{order.billingCycle === "yearly" ? "一年" : "一个月"}</small>
                  </td>
                  <td>
                    {money(order.amountFen)}
                    {order.refundedFen > 0 && (
                      <small>已退 {money(order.refundedFen)}</small>
                    )}
                  </td>
                  <td>
                    <Status status={order.status} />
                  </td>
                  <td>{date(order.createdAt)}</td>
                  <td>
                    <button
                      className="transaction-detail-button"
                      onClick={() => setSelected(order)}
                    >
                      查看
                      <ChevronRight size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div></Skeleton>
        {data && data.orders.length === 0 && (
          <div className="transaction-empty">
            <ReceiptText size={25} />
            <p>{query || status ? "没有符合条件的订单" : "还没有套餐订单"}</p>
            <span>
              {query || status
                ? "试试其他订单号或筛选条件。"
                : "用户购买套餐后，订单会显示在这里。"}
            </span>
          </div>
        )}
        {data && data.total > data.pageSize && (
          <div className="transaction-pagination">
            <span>共 {number(data.total)} 笔订单</span>
            <button
              className="icon-button"
              aria-label="上一页订单"
              disabled={loading || page <= 1}
              onClick={() => setPage((value) => value - 1)}
            >
              <ChevronLeft size={17} />
            </button>
            <span>
              {data.page} / {Math.ceil(data.total / data.pageSize)}
            </span>
            <button
              className="icon-button"
              aria-label="下一页订单"
              disabled={loading || page * data.pageSize >= data.total}
              onClick={() => setPage((value) => value + 1)}
            >
              <ChevronRight size={17} />
            </button>
          </div>
        )}
      </section>
      <section
        className="panel transaction-reconciliation"
        aria-label="对账记录"
      >
        <div className="panel-heading">
          <div>
            <h2>对账记录</h2>
            <p>按上海时间核对支付宝账单与本地订单。</p>
          </div>
          <button className="secondary" onClick={() => setReconciling(true)}>
            发起对账
          </button>
        </div>
        {historyError && (
          <RequestError className="transaction-inline-error" message={historyError}>
            <button onClick={refresh}>重试</button>
          </RequestError>
        )}
        {!historyError && history.length === 0 && (
          <p className="panel-note">
            还没有对账记录。可在弹窗中选择日期，核对支付与退款结果。
          </p>
        )}
        {history.map((run) => (
          <details className="transaction-reconciliation-row" key={run.id}>
            <summary>
              <span>
                <strong>{run.date}</strong>
                <small>
                  {date(run.createdAt)} · 核对 {number(run.checkedOrders)} 笔
                </small>
              </span>
              <span
                className={`reconciliation-result reconciliation-${run.status}`}
              >
                {run.status === "matched"
                  ? "账单一致"
                  : run.status === "unavailable"
                    ? "账单暂不可用"
                    : `${run.issues.length} 项差异`}
              </span>
              <ChevronRight size={16} />
            </summary>
            <div className="transaction-reconciliation-details">
              {run.issues.length ? (
                <ul>
                  {run.issues.map((issue) => (
                    <li key={issue.id}>
                      <strong>{issue.detail}</strong>
                      {issue.orderId && <small>订单 {issue.orderId}</small>}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>
                  {run.status === "matched"
                    ? "本次核对未发现差异。"
                    : "账单尚未取得，请稍后重新对账。"}
                </p>
              )}
            </div>
          </details>
        ))}
      </section>
      <UnresolvedUsage
        revision={revision}
        onExpired={onExpired}
        onDirty={onDirty}
        onChanged={refresh}
      />
      {selected && (
        <OrderModal
          key={selected.id}
          initialOrder={selected}
          onClose={() => setSelected(null)}
          onExpired={onExpired}
          onDirty={onDirty}
          onChanged={(order, text) => {
            setSelected(order);
            setNotice(text);
            refresh();
          }}
        />
      )}
      {reconciling && (
        <ReconciliationModal
          onClose={() => setReconciling(false)}
          onExpired={onExpired}
          onFinished={(result) => {
            setNotice(
              result.status === "matched"
                ? `${result.date} 对账完成，账单一致。`
                : result.status === "unavailable"
                  ? `${result.date} 账单暂不可用，请稍后重试。`
                  : `${result.date} 对账完成，发现 ${result.issues.length} 项差异。`,
            );
            refresh();
          }}
        />
      )}
    </>
  );
}

function OrderModal({
  initialOrder,
  onClose,
  onExpired,
  onDirty,
  onChanged,
}: {
  initialOrder: CommerceOrder;
  onClose(): void;
  onExpired(): void;
  onDirty(value: boolean): void;
  onChanged(order: CommerceOrder, notice: string): void;
}) {
  const [order, setOrder] = useState(initialOrder),
    [refund, setRefund] = useState(false);
  const [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [reason, setReason] = useState(""),
    [confirmed, setConfirmed] = useState(false),
    [result, setResult] = useState<CommerceRefund | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [attempted, setAttempted] = useState(false);
  const lock = useRef(false),
    mounted = useRef(false);
  const dirty = refund && !!reason && !result;
  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const latest = await api<CommerceOrder>(
        `/commerce/orders/${encodeURIComponent(initialOrder.id)}`,
      );
      if (mounted.current) setOrder(latest);
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [initialOrder.id, onExpired]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !confirmed || !reason.trim() || !order.refundEligible)
      return;
    lock.current = true;
    setBusy(true);
    setError("");
    setAttempted(true);
    try {
      const response = await api<CommerceRefund>(
        `/commerce/orders/${encodeURIComponent(order.id)}/refund`,
        {
          requestId,
          reason: reason.trim(),
          amountFen: order.amountFen - order.refundedFen,
        },
      );
      if (!mounted.current) return;
      setResult(response);
      setRefund(false);
      setReason("");
      setConfirmed(false);
      const latest = await api<CommerceOrder>(
        `/commerce/orders/${encodeURIComponent(order.id)}`,
      );
      if (!mounted.current) return;
      setOrder(latest);
      onChanged(
        latest,
        response.status === "succeeded"
          ? `订单 ${order.outTradeNo} 已退款 ${money(response.amountFen)}。`
          : response.status === "failed"
            ? "退款未成功，请查看订单详情。"
            : "退款申请已记录，等待支付宝确认。",
      );
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Modal
      title={refund ? "确认退款" : "订单详情"}
      description={order.outTradeNo}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
    >
      {(requestClose) => (
        <>
          <div className="transaction-detail-total">
            <Status status={order.status} />
            <strong>{money(order.amountFen)}</strong>
            <p>{order.planName} · {order.billingCycle === "yearly" ? "一年" : "一个月"}</p>
          </div>
          <dl className="transaction-detail-fields">
            <div>
              <dt>用户账号</dt>
              <dd>{order.ownerId}</dd>
            </div>
            <div>
              <dt>支付宝交易号</dt>
              <dd>{order.tradeNo ?? "尚未付款"}</dd>
            </div>
            <div>
              <dt>创建时间</dt>
              <dd>{date(order.createdAt)}</dd>
            </div>
            {order.paidAt && (
              <div>
                <dt>付款时间</dt>
                <dd>{date(order.paidAt)}</dd>
              </div>
            )}
            <div>
              <dt>每月积分</dt>
              <dd>{number(order.credits, 2)}</dd>
            </div>
            {order.period && (
              <div>
                <dt>服务周期</dt>
                <dd>
                  {date(order.period.start, false)} –{" "}
                  {date(order.period.end, false)}
                </dd>
              </div>
            )}
            {order.refundedFen > 0 && (
              <div>
                <dt>已退款金额</dt>
                <dd>{money(order.refundedFen)}</dd>
              </div>
            )}
          </dl>
          {result && (
            <div
              className={
                result.status === "failed"
                  ? "transaction-refund-warning"
                  : "transaction-refund-result"
              }
              role="status"
            >
              {result.status === "succeeded"
                ? `退款完成：${money(result.amountFen)}`
                : result.status === "failed"
                  ? "退款未成功，请核对支付宝结果。"
                  : "退款已提交，等待支付宝确认。"}
            </div>
          )}
          {refund ? (
            <form className="transaction-refund-form" onSubmit={submit}>
              <div className="transaction-refund-warning">
                <strong>
                  退还 {money(order.amountFen - order.refundedFen)}
                </strong>
                <p>
                  确认退款后，撤销此订单对应的服务周期与积分。其他有效订单保留。本操作向支付宝发起原路退款。
                </p>
              </div>
              <p className="transaction-policy">{order.refundPolicy}</p>
              <label htmlFor="commerce-refund-reason">
                退款原因
                <textarea
                  id="commerce-refund-reason"
                  value={reason}
                  disabled={busy || attempted}
                  required
                  maxLength={256}
                  rows={3}
                  placeholder="填写用户申请或售后处理原因"
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
              <label className="transaction-refund-confirm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy || attempted}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <span>已确认退款金额及权益撤销影响</span>
              </label>
              {error && (
                <RequestError as="p" className="form-error" message={error} />
              )}
              {attempted && error && (
                <p className="transaction-policy">
                  重试会继续查询或处理同一笔退款，不会创建新的退款申请。
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={requestClose}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={
                    busy ||
                    loading ||
                    !confirmed ||
                    !reason.trim() ||
                    !order.refundEligible
                  }
                >
                  {busy
                    ? "正在处理…"
                    : attempted
                      ? "重试同一笔退款"
                      : `确认退款 ${money(order.amountFen - order.refundedFen)}`}
                </button>
              </div>
            </form>
          ) : (
            <>
              {!order.refundEligible && (
                <p className="transaction-policy">
                  {order.refundIneligibleReason ?? order.refundPolicy}
                </p>
              )}
              {error && (
                <RequestError as="p" className="form-error" message={error} />
              )}
              <div className="modal-actions">
                <button
                  className="secondary"
                  disabled={loading}
                  onClick={() => void refresh()}
                >
                  <RefreshCw size={16} />
                  <SkeletonValue active={loading}>刷新订单</SkeletonValue>
                </button>
                <button
                  className="primary"
                  disabled={
                    loading ||
                    !order.refundEligible ||
                    result?.status === "pending"
                  }
                  onClick={() => {
                    if (result?.status === "failed") {
                      setRequestId(crypto.randomUUID());
                      setAttempted(false);
                      setResult(null);
                    }
                    setRefund(true);
                    setError("");
                  }}
                >
                  <Undo2 size={16} />
                  整单退款
                </button>
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  );
}

function ReconciliationModal({
  onClose,
  onExpired,
  onFinished,
}: {
  onClose(): void;
  onExpired(): void;
  onFinished(result: CommerceReconciliation): void;
}) {
  const yesterday = new Date(Date.now() + 8 * 3600000 - 86400000)
    .toISOString()
    .slice(0, 10);
  const [selectedDate, setSelectedDate] = useState(yesterday),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [result, setResult] = useState<CommerceReconciliation | null>(null);
  const lock = useRef(false),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const response = await api<CommerceReconciliation>(
        "/commerce/reconcile",
        { date: selectedDate },
      );
      if (!mounted.current) return;
      setResult(response);
      onFinished(response);
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Modal
      title="支付宝对账"
      description="核对指定日期的支付与退款账单。"
      busy={busy}
      onClose={onClose}
    >
      <form className="transaction-reconcile-form" onSubmit={submit}>
        <label htmlFor="reconciliation-date">
          账单日期
          <input
            type="date"
            id="reconciliation-date"
            required
            max={yesterday}
            value={selectedDate}
            disabled={busy}
            onChange={(event) => {
              setSelectedDate(event.target.value);
              setResult(null);
            }}
          />
        </label>
        <p className="transaction-policy">
          按上海时间选择已结束的日期。账单尚未生成时，可以稍后重试。
        </p>
        {result && (
          <section
            className={`transaction-reconcile-result reconciliation-${result.status}`}
            aria-live="polite"
          >
            <h3>
              {result.status === "matched"
                ? "账单一致"
                : result.status === "unavailable"
                  ? "账单暂不可用"
                  : "发现对账差异"}
            </h3>
            <p>已核对 {number(result.checkedOrders)} 笔订单</p>
            {result.issues.length > 0 && (
              <ul>
                {result.issues.map((issue) => (
                  <li key={issue.id}>{issue.detail}</li>
                ))}
              </ul>
            )}
          </section>
        )}
        {error && (
          <RequestError as="p" className="form-error" message={error} />
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={onClose}
          >
            关闭
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || !selectedDate}
          >
            <FileCheck2 size={16} />
            {busy ? "正在对账…" : "开始对账"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
