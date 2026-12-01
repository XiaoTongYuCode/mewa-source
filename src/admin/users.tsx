import { RequestError } from "../components/ConnectionBanner";
import { Skeleton, SkeletonValue } from "../components/Skeleton";
import { skeletonUsers, skeletonUserDetail } from "./loading-placeholders";
import { useEffect, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  RefreshCw,
  Search,
  UsersRound,
} from "lucide-react";
import type {
  AccountAnalytics,
  AccountDetail,
  AccountList,
  AdminAccount,
} from "../admin-types";
import type { PlanId } from "../billing-types";
import { api, ApiError, message, number, shortNumber } from "./api";
import { Modal } from "./modal";
import { TrendChart } from "./chart";
import { UserAvatar } from "./UserAvatar";

const planName = (plan: PlanId) =>
  ({ free: "Free", plus: "Plus", pro: "Pro" })[plan];
const date = (value: string | null, time = false) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
      })
    : "—";
const localDate = (value: string) =>
  new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(0, 16);
function identity(account: AdminAccount) {
  return (
    <div className="user-identity">
      <UserAvatar user={account} />
      <span>
        <strong>{account.name}</strong>
        <small>{account.email}</small>
      </span>
    </div>
  );
}
function activityLabel(account: AdminAccount) {
  return !account.onboarded
    ? "待完善资料"
    : account.messages > 0
      ? "活跃"
      : "未活跃";
}

export function Users({
  onExpired,
  onDirty,
}: {
  onExpired(): void;
  onDirty(value: boolean): void;
}) {
  const [selected, setSelected] = useState<string | null>(null),
    [managing, setManaging] = useState<AdminAccount | null>(null),
    [saved, setSaved] = useState("");
  const [days, setDays] = useState(30),
    [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [plan, setPlan] = useState("all"),
    [activity, setActivity] = useState("all"),
    [sort, setSort] = useState("active"),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0);
  const [listSnapshot, setData] = useState<AccountList | null>(null),
    [summary, setSummary] = useState<AccountAnalytics | null>(null),
    [error, setError] = useState(""),
    [summaryError, setSummaryError] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    let current = true;
    setError("");
    const params = new URLSearchParams({
      days: String(days),
      search: query,
      plan,
      activity,
      sort,
      page: String(page),
    });
    api<AccountList>(`/accounts?${params}`)
      .then((d) => {
        if (current) setData(d);
      })
      .catch((e) => {
        if (!current) return;
        if (e instanceof ApiError && e.status === 401) onExpired();
        else setError(message(e));
      });
    return () => {
      current = false;
    };
  }, [days, query, plan, activity, sort, page, revision, onExpired]);
  useEffect(() => {
    let current = true;
    setSummaryError("");
    api<AccountAnalytics>(`/activity?days=${days}`)
      .then((d) => {
        if (current) setSummary(d);
      })
      .catch((e) => {
        if (!current) return;
        if (e instanceof ApiError && e.status === 401) onExpired();
        else setSummaryError(message(e));
      });
    return () => {
      current = false;
    };
  }, [days, revision, onExpired]);
  if (selected)
    return (
      <UserDetail
        key={selected}
        id={selected}
        days={days}
        onExpired={onExpired}
        onDirty={onDirty}
        onBack={() => setSelected(null)}
        onSaved={() => setRevision((v) => v + 1)}
      />
    );
  const data = listSnapshot ?? skeletonUsers;
  const open = (id: string) => setSelected(id);
  return (
    <>
      {managing && (
        <AccountPlanModal
          account={managing}
          onExpired={onExpired}
          onDirty={onDirty}
          onClose={() => setManaging(null)}
          onSaved={() => {
            setManaging(null);
            setSaved("套餐已更新，新权益立即生效。");
            setRevision((v) => v + 1);
          }}
        />
      )}
      {saved && (
        <div className="success-banner" role="status">
          <Check size={18} />
          {saved}
        </div>
      )}
      <header className="page-heading">
        <div>
          <h1>用户管理</h1>
          <p>查看账号与使用情况，管理每位用户的套餐。</p>
        </div>
        <div className="page-actions">
          <select
            aria-label="用户统计时间范围"
            value={days}
            onChange={(e) => {
              setDays(Number(e.target.value));
              setPage(1);
            }}
          >
            <option value={7}>最近 7 天</option>
            <option value={30}>最近 30 天</option>
            <option value={90}>最近 90 天</option>
          </select>
          <button
            className="icon-button outlined"
            aria-label="刷新用户"
            onClick={() => setRevision((v) => v + 1)}
          >
            <RefreshCw size={18} />
          </button>
        </div>
      </header>
      <Skeleton active={!summary && !summaryError}><div className="metrics user-metrics" aria-label="用户概况">
        {[
          ["注册用户", summary?.totalAccounts, "全部账号"],
          ["期间活跃", summary?.activeAccounts, `最近 ${days} 天发送过消息`],
          ["新增用户", summary?.newAccounts, `最近 ${days} 天注册`],
          [
            "Plus / Pro 权益",
            summary?.plans
              .filter((p) => p.plan !== "free")
              .reduce((sum, p) => sum + p.count, 0),
            "含购买、赠送与新用户体验",
          ],
        ].map(([label, value, hint]) => (
          <section className="metric" key={label}>
            <p>{label}</p>
            <strong>
              {typeof value === "number" ? number(value) : "—"}
              <small>人</small>
            </strong>
            <span>{hint}</span>
          </section>
        ))}
      </div>
      </Skeleton>
      {summaryError && (
        <RequestError className="error-banner" message={summaryError}>
          <button onClick={() => setRevision((v) => v + 1)}>重试</button>
        </RequestError>
      )}
      <section className="panel users-panel">
        <div className="panel-heading">
          <div className="table-title">
            <h2>用户账号</h2>
            <span className="count-badge">
              <SkeletonValue active={!listSnapshot}>{number(data.total)}</SkeletonValue>
            </span>
          </div>
          <span className="muted">活跃与用量按最近 {days} 天统计</span>
        </div>
        <div className="users-toolbar">
          <label className="search-input">
            <Search size={18} />
            <input
              aria-label="搜索用户"
              placeholder="搜索姓名、邮箱或用户 ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div className="filter-group">
            <select
              aria-label="筛选套餐"
              value={plan}
              onChange={(e) => {
                setPlan(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">全部套餐</option>
              <option value="free">Free</option>
              <option value="plus">Plus</option>
              <option value="pro">Pro</option>
            </select>
            <select
              aria-label="筛选活跃状态"
              value={activity}
              onChange={(e) => {
                setActivity(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">全部状态</option>
              <option value="active">期间活跃</option>
              <option value="inactive">期间未活跃</option>
              <option value="pending">待完善资料</option>
            </select>
            <select
              aria-label="用户排序"
              value={sort}
              onChange={(e) => {
                setSort(e.target.value);
                setPage(1);
              }}
            >
              <option value="active">最近活跃</option>
              <option value="usage">用量从高到低</option>
              <option value="new">最近注册</option>
            </select>
          </div>
        </div>
        {error ? (
          <RequestError className="error-banner" message={error}>
            <button onClick={() => setRevision((v) => v + 1)}>重新加载</button>
          </RequestError>
        ) : data.accounts.length === 0 ? (
          <div className="empty-state">
            <UsersRound size={28} />
            <h3>
              {data.total === 0 &&
              !(query || plan !== "all" || activity !== "all")
                ? "还没有注册用户"
                : "没有符合条件的用户"}
            </h3>
            <p>可调整搜索内容与筛选条件。</p>
            {(query || plan !== "all" || activity !== "all") && (
              <button
                className="secondary"
                onClick={() => {
                  setSearch("");
                  setQuery("");
                  setPlan("all");
                  setActivity("all");
                  setPage(1);
                }}
              >
                清除筛选
              </button>
            )}
          </div>
        ) : (
          <Skeleton active={!listSnapshot}><div className="table-scroll">
            <table className="users-table">
              <thead>
                <tr>
                  <th>用户</th>
                  <th>当前套餐</th>
                  <th>活跃状态</th>
                  <th>最近活跃</th>
                  <th>用量</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {data.accounts.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <button
                        className="identity-button"
                        onClick={() => open(a.id)}
                        aria-label={`查看用户 ${a.name}`}
                      >
                        {identity(a)}
                      </button>
                    </td>
                    <td>
                      <span className={`plan-badge ${a.plan}`}>
                        {planName(a.plan)}{a.registrationTrial ? " · 7 天体验" : ""}
                      </span>
                      <small>
                        {a.expiresAt && a.assignedPlan !== "free"
                          ? a.plan === "free"
                            ? "已到期"
                            : `${date(a.expiresAt)} 到期`
                          : "长期有效"}
                      </small>
                    </td>
                    <td>
                      <span
                        className={`activity-badge ${a.messages ? "active" : ""}`}
                      >
                        <i />
                        {activityLabel(a)}
                      </span>
                      <small>
                        {a.activeDays} 天活跃 · {number(a.messages)} 条消息
                      </small>
                    </td>
                    <td>
                      {a.lastActiveAt ? date(a.lastActiveAt, true) : "尚未发言"}
                      <small>{date(a.createdAt)} 注册</small>
                    </td>
                    <td>
                      <strong className="usage-value">
                        {shortNumber(a.tokens)} <small>Token</small>
                      </strong>
                      <small>{number(a.requests)} 次模型调用</small>
                    </td>
                    <td>
                      <button
                        className="text-button"
                        onClick={() => setManaging(a)}
                        aria-label={`变更 ${a.name} 的套餐`}
                      >
                        管理
                        <ArrowUpRight size={16} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div></Skeleton>
        )}
        {(!error || listSnapshot) && (
          <Skeleton active={!listSnapshot}><div className="pagination">
            <span>共 {number(data.total)} 位用户</span>
            <div>
              <span>
                第 {page} / {Math.max(1, Math.ceil(data.total / data.pageSize))}{" "}
                页
              </span>
              <button
                className="icon-button outlined"
                aria-label="上一页"
                disabled={page === 1}
                onClick={() => setPage((v) => v - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <button
                className="icon-button outlined"
                aria-label="下一页"
                disabled={page * data.pageSize >= data.total}
                onClick={() => setPage((v) => v + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div></Skeleton>
        )}
      </section>
      <p className="definition-note">
        活跃以用户发送消息为准；用量包含该账号的聊天、定时任务与后台任务。
      </p>
    </>
  );
}

function UserDetail({
  id,
  days,
  onExpired,
  onDirty,
  onBack,
  onSaved,
}: {
  id: string;
  days: number;
  onExpired(): void;
  onDirty(dirty: boolean): void;
  onBack(): void;
  onSaved(): void;
}) {
  const [detailSnapshot, setData] = useState<AccountDetail | null>(null),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0),
    [editing, setEditing] = useState(false),
    [saved, setSaved] = useState("");
  const [metric, setMetric] = useState<"tokens" | "messages" | "requests">(
    "tokens",
  );
  useEffect(() => {
    let current = true;
    setError("");
    api<AccountDetail>(`/accounts/${encodeURIComponent(id)}?days=${days}`)
      .then((d) => {
        if (current) setData(d);
      })
      .catch((e) => {
        if (!current) return;
        if (e instanceof ApiError && e.status === 401) onExpired();
        else setError(message(e));
      });
    return () => {
      current = false;
    };
  }, [id, days, revision, onExpired]);
  const data = detailSnapshot ?? skeletonUserDetail;
  const refresh = () => setRevision((v) => v + 1);
  const labels = {
    tokens: "实测 Token",
    messages: "用户消息",
    requests: "模型调用",
  };
  return (
    <>
      <button className="back-button" onClick={onBack}>
        <ArrowLeft size={17} />
        返回用户列表
      </button>
      {saved && (
        <div className="success-banner" role="status">
          <Check size={18} />
          {saved}
        </div>
      )}
      {error ? (
        <RequestError className="error-banner" message={error}>
          <button onClick={refresh}>重新载入</button>
        </RequestError>
      ) : (
        <Skeleton active={!detailSnapshot}>
          <header className="user-detail-heading">
            <div>
              {identity(data.account)}
              <p>
                用户 ID：<span className="account-id">{data.account.id}</span>
              </p>
            </div>
            <span
              className={`activity-badge ${data.account.messages ? "active" : ""}`}
            >
              <i />
              {activityLabel(data.account)}
            </span>
          </header>
          <div className="user-detail-layout">
            <div className="detail-main">
              <div className="metrics detail-metrics">
                {[
                  ["活跃天数", data.account.activeDays, "天"],
                  ["发送消息", data.account.messages, "条"],
                  ["模型调用", data.account.requests, "次"],
                ].map(([label, value, unit]) => (
                  <section className="metric" key={label}>
                    <p>{label}</p>
                    <strong>
                      {number(Number(value))}
                      <small>{unit}</small>
                    </strong>
                    <span>最近 {days} 天</span>
                  </section>
                ))}
              </div>
              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h2>个人使用趋势</h2>
                    <p>最近 {days} 天 · 上海时间</p>
                  </div>
                  <div className="segmented">
                    {(["tokens", "messages", "requests"] as const).map((m) => (
                      <button
                        key={m}
                        aria-pressed={metric === m}
                        onClick={() => setMetric(m)}
                      >
                        {labels[m]}
                      </button>
                    ))}
                  </div>
                </div>
                <TrendChart
                  key={metric}
                  label={labels[metric]}
                  points={data.usage.daily.map((d) => ({
                    date: d.date,
                    value:
                      metric === "tokens"
                        ? d.inputTokens + d.outputTokens
                        : metric === "messages"
                          ? (data.activity.find((a) => a.date === d.date)
                              ?.messages ?? 0)
                          : d.requests,
                  }))}
                />
              </section>
              <section className="panel detail-usage">
                <div className="panel-heading">
                  <div>
                    <h2>用量明细</h2>
                    <p>包含此账号的自动任务</p>
                  </div>
                  <span className="muted">
                    {number(data.account.tokens)} Token
                  </span>
                </div>
                {data.usage.models.length ? (
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>模型</th>
                          <th>调用次数</th>
                          <th>Token</th>
                          <th>参考积分</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.usage.models.map((m) => (
                          <tr key={m.model}>
                            <td>
                              {m.model}
                              <small>
                                {m.unpriced ? `${m.unpriced} 条未定价` : ""}
                              </small>
                            </td>
                            <td>{number(m.requests)}</td>
                            <td>{number(m.tokens)}</td>
                            <td>{m.priced ? number(m.credits, 2) : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="empty-inline">此期间没有模型调用</p>
                )}
                <div className="detail-resources">
                  <div>
                    <span>联网搜索</span>
                    <strong>{number(data.usage.totals.searchCalls)} 次</strong>
                  </div>
                  <div>
                    <span>浏览器</span>
                    <strong>
                      {number(data.usage.totals.browserSeconds / 60, 1)} 分钟
                    </strong>
                  </div>
                  <div>
                    <span>代码运行</span>
                    <strong>
                      {number(data.usage.totals.codeSeconds, 1)} 秒
                    </strong>
                  </div>
                </div>
                <p className="panel-note">
                  待核实 {data.account.unknown} 条 · 未定价{" "}
                  {data.account.unpriced} 条。参考积分仅计量，不扣费。
                </p>
              </section>
              <section className="panel history-panel">
                <div className="panel-heading">
                  <div>
                    <h2>套餐变更记录</h2>
                    <p>最近 30 条变更</p>
                  </div>
                </div>
                {data.grants.length ? (
                  <ol className="grant-history">
                    {data.grants.map((g) => (
                      <li key={g.id}>
                        <span className={`plan-badge ${g.plan}`}>
                          {planName(g.plan)}
                        </span>
                        <div>
                          <strong>
                            {g.expiresAt
                              ? `有效至 ${date(g.expiresAt, true)}`
                              : "长期有效"}
                          </strong>
                          <p>{g.reason}</p>
                          <small>{date(g.createdAt, true)}</small>
                        </div>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-inline">尚无套餐变更，默认使用 Free。</p>
                )}
              </section>
            </div>
            <aside className="detail-aside">
              <section className="panel account-facts">
                <div className="panel-heading">
                  <h2>账号信息</h2>
                </div>
                <dl>
                  <div>
                    <dt>账号状态</dt>
                    <dd>
                      {data.account.onboarded ? "已完成注册" : "待完善资料"}
                    </dd>
                  </div>
                  <div>
                    <dt>注册时间</dt>
                    <dd>{date(data.account.createdAt, true)}</dd>
                  </div>
                  <div>
                    <dt>最近活跃</dt>
                    <dd>
                      {data.account.lastActiveAt
                        ? date(data.account.lastActiveAt, true)
                        : "尚未发言"}
                    </dd>
                  </div>
                </dl>
              </section>
              <section className="panel account-plan-summary">
                <div className="panel-heading">
                  <h2>用户套餐</h2>
                  <CreditCard size={18} />
                </div>
                <div className="current-plan">
                  <span className={`plan-badge ${data.account.plan}`}>
                    {planName(data.account.plan)}
                  </span>
                  <span>
                    {data.account.plan === "free"
                      ? "长期有效"
                      : `${date(data.account.expiresAt, true)} 到期`}
                  </span>
                </div>
                <button className="secondary" onClick={() => setEditing(true)}>
                  变更套餐
                </button>
              </section>
              {editing && (
                <AccountPlanModal
                  account={data.account}
                  onExpired={onExpired}
                  onDirty={onDirty}
                  onClose={() => setEditing(false)}
                  onSaved={() => {
                    setEditing(false);
                    setSaved("套餐已更新，新权益立即生效。");
                    refresh();
                    onSaved();
                  }}
                />
              )}
            </aside>
          </div>
        </Skeleton>
      )}
    </>
  );
}
function AccountPlanModal({
  account: initialAccount,
  onExpired,
  onDirty,
  onClose,
  onSaved,
}: {
  account: AdminAccount;
  onExpired(): void;
  onDirty(dirty: boolean): void;
  onClose(): void;
  onSaved(): void;
}) {
  const [account, setAccount] = useState(initialAccount),
    [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    onDirty(dirty);
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      onDirty(false);
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty, onDirty]);
  async function reload() {
    setBusy(true);
    setError("");
    try {
      const detail = await api<AccountDetail>(
        `/accounts/${encodeURIComponent(account.id)}`,
      );
      setAccount(detail.account);
      setDirty(false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="变更用户套餐"
      description={`${account.name} · ${account.email}`}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
    >
      {(requestClose) => (
        <>
          {error && (
            <RequestError as="p" className="form-error" message={error} />
          )}
          <PlanChange
            key={account.revision}
            account={account}
            onDirty={setDirty}
            onBusy={setBusy}
            onExpired={onExpired}
            onReload={reload}
            onSaved={onSaved}
            onCancel={requestClose}
          />
        </>
      )}
    </Modal>
  );
}
function PlanChange({
  account,
  onBusy,
  onDirty,
  onExpired,
  onReload,
  onSaved,
  onCancel,
}: {
  account: AdminAccount;
  onBusy(busy: boolean): void;
  onDirty(dirty: boolean): void;
  onExpired(): void;
  onReload(): void;
  onSaved(): void;
  onCancel(): void;
}) {
  const [plan, setPlan] = useState<PlanId>(account.plan),
    [expires, setExpires] = useState(
      account.plan !== "free" && account.expiresAt
        ? localDate(account.expiresAt)
        : "",
    ),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const originalExpiry =
    account.plan !== "free" && account.expiresAt
      ? localDate(account.expiresAt)
      : "";
  const changed =
    plan !== account.plan || (plan !== "free" && expires !== originalExpiry);
  useEffect(() => {
    onDirty(changed || !!reason);
    return () => onDirty(false);
  }, [changed, reason, onDirty]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !changed || conflict) return;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      await api(
        `/accounts/${encodeURIComponent(account.id)}/plan`,
        {
          plan,
          expiresAt:
            plan === "free"
              ? null
              : new Date(`${expires}:00+08:00`).toISOString(),
          reason,
          revision: account.revision,
        },
        "PUT",
      );
      onSaved();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else {
        setError(message(cause));
        setConflict(cause instanceof ApiError && cause.status === 409);
      }
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }
  return (
    <section className="plan-change">
      <div className="current-plan">
        <span className={`plan-badge ${account.plan}`}>
          {planName(account.plan)}{account.registrationTrial ? " · 7 天体验" : ""}
        </span>
        <span>
          {account.plan === "free"
            ? account.assignedPlan === "free"
              ? "长期有效"
              : "原付费套餐已到期"
            : date(account.expiresAt, true) + " 到期"}
        </span>
      </div>
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <legend className="sr-only">变更用户套餐</legend>
          <label htmlFor="user-plan">
            变更为
            <select
              id="user-plan"
              aria-label="变更为"
              autoFocus
              value={plan}
              onChange={(e) => setPlan(e.target.value as PlanId)}
            >
              <option value="free">Free</option>
              <option value="plus">Plus</option>
              <option value="pro">Pro</option>
            </select>
          </label>
          {plan !== "free" && (
            <label htmlFor="user-plan-expiry">
              有效期至 · 上海时间
              <input
                id="user-plan-expiry"
                type="datetime-local"
                required
                value={expires}
                min={localDate(new Date(Date.now() + 60000).toISOString())}
                onChange={(e) => setExpires(e.target.value)}
              />
            </label>
          )}
          <label htmlFor="user-plan-reason">
            变更原因
            <textarea
              id="user-plan-reason"
              required
              maxLength={300}
              rows={3}
              placeholder="例如：升级套餐或延长试用"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
        </fieldset>
        {changed && (
          <div className="change-preview">
            <span>本次变更</span>
            <strong>
              {planName(account.plan)} → {planName(plan)}
            </strong>
            <p>
              {plan === "free"
                ? "立即恢复 Free 权益，结束当前付费套餐。"
                : expires
                  ? `有效至 ${expires.replace("T", " ")}，到期恢复 Free。`
                  : "请设置套餐有效期。"}
            </p>
          </div>
        )}
        {error && (
          <RequestError as="p" className="form-error" message={error} />
        )}
        {conflict && (
          <button type="button" className="secondary" onClick={onReload}>
            载入最新套餐
          </button>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            className="primary"
            type="submit"
            disabled={
              busy ||
              conflict ||
              !changed ||
              !reason.trim() ||
              (plan !== "free" && !expires)
            }
          >
            {busy ? "正在保存…" : "保存套餐变更"}
            <Check size={16} />
          </button>
        </div>
        <p className="muted form-hint">
          立即生效，保留变更记录。此操作不产生扣款。
        </p>
      </form>
    </section>
  );
}
