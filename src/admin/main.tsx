import { OfficialMessages } from "./official-messages";
import { RequestError } from "../components/ConnectionBanner";
import { Skeleton, SkeletonValue } from "../components/Skeleton";
import { skeletonSiteUsage, skeletonConfig } from "./loading-placeholders";
import {
  StrictMode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  Check,
  ChevronRight,
  CreditCard,
  LockKeyhole,
  LogOut,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  UsersRound,
  ReceiptText,
  MessageSquare,
  Activity as ActivityIcon,
} from "lucide-react";
import type {
  PlanConfiguration,
  PlanDefinition,
  PlanId,
  SiteUsage,
} from "../billing-types";
import "./style.css";
import { api, ApiError, message, number, shortNumber } from "./api";
import { Modal } from "./modal";
import { Users } from "./users";
import { Activity } from "./activity";
import { Commerce } from "./commerce";
import { UsageReset } from "./reset";

const sourceNames: Record<string, string> = {
  chat: "聊天",
  schedule: "定时任务",
  proactive: "主动检查",
  background: "后台任务",
  browser: "浏览器任务",
};
function Login({ onLogin, notice }: { onLogin(): void; notice: string }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false),
    [sending, setSending] = useState(false);
  const [error, setError] = useState(""),
    [sent, setSent] = useState(false);
  const [retryAt, setRetryAt] = useState(0),
    [now, setNow] = useState(Date.now());
  const inputRef = useRef<HTMLInputElement>(null);
  const countdown = Math.max(0, Math.ceil((retryAt - now) / 1000));
  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  async function send() {
    setSending(true);
    setError("");
    try {
      const result = await api<{ retryAfter: number }>("/code", {});
      setSent(true);
      setCode("");
      setNow(Date.now());
      setRetryAt(Date.now() + result.retryAfter * 1000);
      inputRef.current?.focus();
    } catch (cause) {
      setError(message(cause));
      if (cause instanceof ApiError && cause.retryAfter) {
        setNow(Date.now());
        setRetryAt(Date.now() + cause.retryAfter * 1000);
      }
    } finally {
      setSending(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/verify", { code });
      setCode("");
      onLogin();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login-page">
      <a href="/" className="login-brand">
        mewa<span>console</span>
      </a>
      <section className="login-card">
        <h1>管理控制台</h1>
        <p className="login-description">验证码将发送至管理员配置的邮箱。</p>
        <form onSubmit={submit}>
          <div className="code-input-row">
            <input
              ref={inputRef}
              id="admin-code"
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={(e) =>
                setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))
              }
              placeholder="6 位验证码"
              aria-label="邮箱验证码"
              aria-describedby={sent ? "code-help" : undefined}
            />
            <button
              type="button"
              className="secondary"
              onClick={send}
              disabled={sending || busy || countdown > 0}
            >
              {sending
                ? "发送中…"
                : countdown > 0
                  ? `${countdown} 秒后重发`
                  : sent
                    ? "重新发送"
                    : "获取验证码"}
            </button>
          </div>
          {sent && (
            <p id="code-help" className="code-help" role="status">
              验证码已发送
            </p>
          )}
          {(error || notice) && (
            <RequestError as="p" className="form-error" message={error || notice} />
          )}
          <button
            type="submit"
            className="primary login-submit"
            disabled={busy || sending || code.length !== 6}
          >
            {busy ? "正在验证…" : "登录"}
          </button>
        </form>
      </section>
    </main>
  );
}

type Metric = "tokens" | "credits" | "requests";
const metricNames: Record<Metric, string> = {
  tokens: "实测 Token",
  credits: "参考积分",
  requests: "模型调用",
};
function UsageChart({ data, metric }: { data: SiteUsage; metric: Metric }) {
  const id = useId().replaceAll(":", ""),
    [active, setActive] = useState<number | null>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(1000);
  useEffect(() => {
    const element = chartRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setChartWidth(Math.max(1, entry.contentRect.width)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const points = data.daily.map((row) =>
    metric === "tokens" ? row.inputTokens + row.outputTokens : row[metric],
  );
  const max = Math.max(...points, 1),
    width = chartWidth,
    height = 216,
    left = 58,
    right = 18,
    top = 18,
    bottom = 30;
  const x = (i: number) =>
    left + (i * (width - left - right)) / Math.max(1, points.length - 1);
  const y = (v: number) =>
    height - bottom - (v / max) * (height - top - bottom);
  const line = points
    .map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`)
    .join(" ");
  const area = `${line} L${x(points.length - 1)},${height - bottom} L${left},${height - bottom} Z`;
  const selected = active === null ? null : data.daily[active];
  const ticks = [
    ...new Set([
      0,
      ...(chartWidth >= 500 ? [Math.floor(points.length / 4)] : []),
      Math.floor(points.length / 2),
      ...(chartWidth >= 500 ? [Math.floor((points.length * 3) / 4)] : []),
      points.length - 1,
    ]),
  ];
  return (
    <>
      <div
        ref={chartRef}
        className="chart"
        tabIndex={0}
        role="group"
        aria-label={`${metricNames[metric]}趋势，可用左右方向键查看每日数据，按 Escape 退出。`}
        onKeyDown={(e) => {
          if (
            ["ArrowLeft", "ArrowRight", "Home", "End", "Escape"].includes(e.key)
          ) {
            e.preventDefault();
            setActive(
              e.key === "Escape"
                ? null
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? points.length - 1
                    : Math.max(
                        0,
                        Math.min(
                          points.length - 1,
                          (active ?? 0) + (e.key === "ArrowLeft" ? -1 : 1),
                        ),
                      ),
            );
          }
        }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setActive(
            Math.max(
              0,
              Math.min(
                points.length - 1,
                Math.round(
                  ((((e.clientX - rect.left) / rect.width) * width - left) /
                    (width - left - right)) *
                    (points.length - 1),
                ),
              ),
            ),
          );
        }}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
      >
        <svg
          style={{ height }}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`${data.daily[0].date} 至 ${data.daily.at(-1)!.date}的${metricNames[metric]}趋势`}
        >
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity=".22" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity=".01" />
            </linearGradient>
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((tick) => (
            <g key={tick}>
              <line
                x1={left}
                x2={width - right}
                y1={y(max * tick)}
                y2={y(max * tick)}
                className="chart-grid"
              />
              <text x={left - 12} y={y(max * tick) + 4} textAnchor="end">
                {shortNumber(max * tick)}
              </text>
            </g>
          ))}
          <path d={area} fill={`url(#${id})`} />
          <path
            d={line}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2.4"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          {ticks.map((i) => (
            <text
              key={i}
              x={x(i)}
              y={height - 4}
              textAnchor={
                i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"
              }
            >
              {data.daily[i].date.slice(5).replace("-", "/")}
            </text>
          ))}
          {active !== null && (
            <g>
              <line
                x1={x(active)}
                x2={x(active)}
                y1={top}
                y2={height - bottom}
                className="crosshair"
              />
              <circle
                cx={x(active)}
                cy={y(points[active])}
                r="4.5"
                fill="var(--accent)"
                stroke="var(--surface)"
                strokeWidth="2"
              />
            </g>
          )}
        </svg>
        {selected && active !== null && (
          <div
            className="chart-tooltip"
            style={{
              left: `${Math.max(15, Math.min(85, (x(active) / width) * 100))}%`,
            }}
          >
            <span>{selected.date}</span>
            <strong>
              <i />
              {metricNames[metric]}{" "}
              <b>{number(points[active], metric === "credits" ? 4 : 0)}</b>
            </strong>
          </div>
        )}
        <span className="sr-only" aria-live="polite">
          {selected && active !== null
            ? `${selected.date}，${metricNames[metric]} ${number(points[active], 4)}`
            : ""}
        </span>
      </div>
      <details className="chart-data">
        <summary>查看每日数据</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>实测 Token</th>
                <th>模型调用</th>
                <th>参考积分</th>
                <th>待核实</th>
              </tr>
            </thead>
            <tbody>
              {data.daily.map((d) => (
                <tr key={d.date}>
                  <td>{d.date}</td>
                  <td>{number(d.inputTokens + d.outputTokens)}</td>
                  <td>{number(d.requests)}</td>
                  <td>{number(d.credits, 4)}</td>
                  <td>{number(d.unknown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

function Usage({ onExpired }: { onExpired(): void }) {
  const [days, setDays] = useState(30),
    [metric, setMetric] = useState<Metric>("tokens");
  const [usageSnapshot, setData] = useState<SiteUsage | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const version = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      const result = await api<SiteUsage>(`/usage?days=${days}`);
      if (version === sequence.current) setData(result);
    } catch (cause) {
      if (version !== sequence.current) return;
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    } finally {
      if (version === sequence.current) setBusy(false);
    }
  }, [days, onExpired]);
  useEffect(() => {
    void load();
    return () => {
      sequence.current++;
    };
  }, [load]);
  const data = usageSnapshot ?? (!error ? skeletonSiteUsage : null);
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>使用量分析</h1>
          <p>查看模型与工具消耗，包含聊天及自动任务。</p>
        </div>
        <div className="page-actions">
          <select
            aria-label="统计时间范围"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={7}>最近 7 天</option>
            <option value={30}>最近 30 天</option>
            <option value={90}>最近 90 天</option>
          </select>
          <button
            className="icon-button outlined"
            aria-label="刷新统计"
            disabled={busy}
            onClick={() => void load()}
          >
            <RefreshCw size={17} />
          </button>
        </div>
      </header>
      {error && (
        <RequestError className="error-banner" message={error}>
          <button onClick={() => void load()}>重新加载</button>
        </RequestError>
      )}
      {data && (
        <Skeleton active={!usageSnapshot}>
          <div className="metrics" aria-label="全站用量汇总">
            {[
              [
                "实测 Token",
                number(data.totals.inputTokens + data.totals.outputTokens),
                `输入 ${shortNumber(data.totals.inputTokens)} · 输出 ${shortNumber(data.totals.outputTokens)}`,
              ],
              [
                "模型调用",
                number(data.totals.requests),
                `${number(data.totals.events)} 条用量记录`,
              ],
              [
                "用量账号",
                number(data.totals.activeAccounts),
                "包含自动任务产生的用量",
              ],
              ["参考积分", number(data.totals.credits, 2), "仅计量，不扣费"],
            ].map(([title, value, hint]) => (
              <section key={title} className="metric">
                <p>{title}</p>
                <strong>{value}</strong>
                <span>{hint}</span>
              </section>
            ))}
          </div>
          <section className="panel trend-panel">
            <div className="panel-heading">
              <div>
                <h2>用量趋势</h2>
                <p>按日汇总 · 上海时间</p>
              </div>
              <div className="segmented" aria-label="图表指标">
                {(["tokens", "requests", "credits"] as const).map((key) => (
                  <button
                    key={key}
                    aria-pressed={metric === key}
                    onClick={() => setMetric(key)}
                  >
                    {metricNames[key]}
                  </button>
                ))}
              </div>
            </div>
            {data.totals.events === 0 ? (
              <div className="empty-state">
                <BarChart3 size={28} />
                <h3>这个时间段还没有用量</h3>
                <p>产生实际调用后，趋势和统计会显示在这里。</p>
              </div>
            ) : (
              <UsageChart
                key={`${days}-${metric}`}
                data={data}
                metric={metric}
              />
            )}
            <div className="chart-foot">
              <span>
                <i className="dot" />
                实测数据
              </span>
              <span>
                更新于{" "}
                {new Date(data.generatedAt).toLocaleTimeString("zh-CN", {
                  timeZone: "Asia/Shanghai",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </div>
          </section>
          <div className="two-columns">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>模型使用</h2>
                  <p>按调用次数排序 · 最多 50 个模型</p>
                </div>
                <ArrowUpRight size={18} />
              </div>
              {data.models.length ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>模型</th>
                        <th>调用</th>
                        <th>Token</th>
                        <th>积分</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.models.map((row) => (
                        <tr key={row.model ?? "unknown"}>
                          <td>
                            <span
                              className="model-name"
                              title={row.model ?? "未知模型"}
                            >
                              {row.model ?? "未知模型"}
                            </span>
                            {row.unpriced > 0 && (
                              <small>{number(row.unpriced)} 条未定价</small>
                            )}
                          </td>
                          <td>{number(row.requests)}</td>
                          <td>{number(row.tokens)}</td>
                          <td>{row.priced ? number(row.credits, 2) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="empty-inline">暂无模型调用记录</p>
              )}
            </section>
            <section className="panel resource-panel">
              <div className="panel-heading">
                <div>
                  <h2>工具与来源</h2>
                  <p>已确认的调用及资源时间</p>
                </div>
                <ArrowDownRight size={18} />
              </div>
              <dl className="resources">
                <div>
                  <dt>联网搜索</dt>
                  <dd>
                    {number(data.totals.searchCalls)} <span>次</span>
                  </dd>
                </div>
                <div>
                  <dt>浏览器</dt>
                  <dd>
                    {number(data.totals.browserSeconds / 60, 2)}{" "}
                    <span>分钟</span>
                  </dd>
                </div>
                <div>
                  <dt>代码运行</dt>
                  <dd>
                    {number(data.totals.codeSeconds, 2)} <span>秒</span>
                  </dd>
                </div>
              </dl>
              <div className="source-list">
                {data.sources.map((row) => (
                  <div key={row.source}>
                    <span>{sourceNames[row.source] ?? row.source}</span>
                    <div className="source-track">
                      <i
                        style={{
                          width: `${(row.events / Math.max(1, data.totals.events)) * 100}%`,
                        }}
                      />
                    </div>
                    <b>{number(row.events)}</b>
                  </div>
                ))}
              </div>
            </section>
          </div>
          <section className="quality-strip" aria-label="计量状态">
            <div>
              <ShieldCheck size={17} />
              <strong>计量状态</strong>
            </div>
            <span>
              待核实 <b>{number(data.totals.unknown)}</b>
            </span>
            <span>
              未定价 <b>{number(data.totals.unpriced)}</b>
            </span>
            <span>
              执行未完成 <b>{number(data.totals.failed)}</b>
            </span>
            <p>待核实与未定价不折算为零消耗；缓存 Token 已包含在输入中。</p>
          </section>
        </Skeleton>
      )}
    </>
  );
}

const fields: {
  key: Exclude<keyof PlanDefinition, "id" | "name" | "code">;
  label: string;
  unit: string;
  min: number;
  max: number;
  step?: number;
}[] = [
  {
    key: "monthlyPrice",
    label: "月费",
    unit: "元 / 月",
    min: 0,
    max: 1000000,
    step: 0.01,
  },
  {
    key: "yearlyPrice",
    label: "年费",
    unit: "元 / 年",
    min: 0,
    max: 12000000,
    step: 0.01,
  },
  {
    key: "credits",
    label: "月度参考积分",
    unit: "积分",
    min: 1,
    max: 1000000000,
  },
  { key: "schedules", label: "生效定时任务", unit: "个", min: 0, max: 50 },
  {
    key: "intervalMinutes",
    label: "最短执行间隔",
    unit: "分钟",
    min: 5,
    max: 43200,
  },
  {
    key: "browserConcurrency",
    label: "浏览器并发",
    unit: "个",
    min: 0,
    max: 20,
  },
  {
    key: "backgroundConcurrency",
    label: "后台任务并发",
    unit: "个",
    min: 0,
    max: 20,
  },
];
function Plans({
  onExpired,
  onDirty,
}: {
  onExpired(): void;
  onDirty(dirty: boolean): void;
}) {
  const [configSnapshot, setConfig] = useState<PlanConfiguration | null>(null),
    [editing, setEditing] = useState<PlanId | null>(null),
    [error, setError] = useState(""),
    [saved, setSaved] = useState(""),
    [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setError("");
    api<PlanConfiguration>("/plans")
      .then((result) => {
        if (current) setConfig(result);
      })
      .catch((cause) => {
        if (!current) return;
        if (cause instanceof ApiError && cause.status === 401) onExpired();
        else setError(message(cause));
      });
    return () => {
      current = false;
    };
  }, [revision, onExpired]);
  const config = configSnapshot ?? (!error ? skeletonConfig : null);
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>套餐配置</h1>
          <p>定义套餐权益；用户的升级与降级在用户管理中操作。</p>
        </div>
        <span className="revision">
          <SkeletonValue active={!configSnapshot && !error}>{config ? `版本 ${config.revision}` : "—"}</SkeletonValue>
        </span>
      </header>
      {error && (
        <RequestError className="error-banner" message={error}>
          <button onClick={() => setRevision((v) => v + 1)}>重新载入</button>
        </RequestError>
      )}
      {saved && (
        <div className="success-banner" role="status">
          <Check size={17} />
          {saved}
        </div>
      )}
      {config && (
        <Skeleton active={!configSnapshot}>
          <div className="plan-grid">
            {(["free", "plus", "pro"] as const).map((id) => {
              const plan = config.plans[id];
              return (
                <section className="plan-card plan-overview" key={id}>
                  <div className="plan-top">
                    <span className={`plan-icon ${id}`}>
                      <CreditCard size={18} />
                    </span>
                    <h2>{plan.name}</h2>
                    <p>
                      {id === "free"
                        ? "基础使用"
                        : id === "plus"
                          ? "更多日常任务"
                          : "高频使用与并发"}
                    </p>
                  </div>
                  <div className="plan-price">
                    <strong>¥{number(plan.monthlyPrice, 2)}</strong>
                    <span>/ 月</span>
                  </div>
                  <dl>
                    {fields
                      .filter((f) => f.key !== "monthlyPrice")
                      .map((f) => (
                        <div key={f.key}>
                          <dt>{f.label}</dt>
                          <dd>
                            {number(plan[f.key], f.step ? 2 : 0)} <span>{f.unit}</span>
                          </dd>
                        </div>
                      ))}
                    <div>
                      <dt>代码运行</dt>
                      <dd>{plan.code ? "已开启" : "未开启"}</dd>
                    </div>
                  </dl>
                  <button className="secondary" onClick={() => setEditing(id)}>
                    编辑 {plan.name} 套餐
                  </button>
                </section>
              );
            })}
          </div>
          <p className="definition-note">
            新订单使用下单时的价格与权益，已购服务保留订单快照。额度按对应服务周期发放，套餐到期需用户手动续费。
          </p>
        </Skeleton>
      )}
      {config && editing && (
        <PlanEditor
          key={editing}
          config={config}
          id={editing}
          onExpired={onExpired}
          onDirty={onDirty}
          onClose={() => setEditing(null)}
          onSaved={(result) => {
            setConfig(result);
            setEditing(null);
            setSaved(`套餐配置已保存，版本 ${result.revision}。`);
          }}
        />
      )}
    </>
  );
}
function PlanEditor({
  config: initialConfig,
  id,
  onExpired,
  onDirty,
  onClose,
  onSaved,
}: {
  config: PlanConfiguration;
  id: PlanId;
  onExpired(): void;
  onDirty(dirty: boolean): void;
  onClose(): void;
  onSaved(config: PlanConfiguration): void;
}) {
  const [config, setConfig] = useState(initialConfig),
    [draft, setDraft] = useState(initialConfig.plans[id]),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const changes = fields
    .filter((f) => draft[f.key] !== config.plans[id][f.key])
    .map(
      (f) =>
        `${f.label}：${config.plans[id][f.key]} → ${Number.isNaN(draft[f.key]) ? "未填写" : draft[f.key]}`,
    );
  if (draft.code !== config.plans[id].code)
    changes.push(`代码运行：${draft.code ? "开启" : "关闭"}`);
  const dirty = changes.length > 0 || !!reason;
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
    try {
      const latest = await api<PlanConfiguration>("/plans");
      setConfig(latest);
      setDraft(latest.plans[id]);
      setReason("");
      setError("");
      setConflict(false);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || !changes.length || conflict) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<PlanConfiguration>(
        "/plans",
        {
          plans: { ...config.plans, [id]: draft },
          revision: config.revision,
          reason,
        },
        "PUT",
      );
      onSaved(result);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      else {
        setError(message(cause));
        setConflict(cause instanceof ApiError && cause.status === 409);
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={`编辑 ${draft.name} 套餐`}
      description="更新套餐目录。已购服务的价格与权益不变。"
      dirty={dirty}
      busy={busy}
      onClose={onClose}
    >
      {(requestClose) => (
        <form className="plan-editor" onSubmit={save}>
          <fieldset disabled={busy}>
            <legend className="sr-only">{draft.name} 套餐配置</legend>
            <div className="plan-editor-grid">
              {fields.map((f) => (
                <label
                  className="plan-field"
                  htmlFor={`${id}-${f.key}`}
                  key={f.key}
                >
                  <span>{f.label}</span>
                  <div className="number-input">
                    <input
                      id={`${id}-${f.key}`}
                      aria-label={`${draft.name} ${f.label}`}
                      type="number"
                      inputMode={f.step ? "decimal" : "numeric"}
                      required
                      min={f.min}
                      max={f.max}
                      step={f.step ?? 1}
                      disabled={id === "free" && (f.key === "monthlyPrice" || f.key === "yearlyPrice")}
                      value={Number.isNaN(draft[f.key]) ? "" : draft[f.key]}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          [f.key]:
                            e.target.value === ""
                              ? NaN
                              : Number(e.target.value),
                        })
                      }
                    />
                    <span>{f.unit}</span>
                  </div>
                </label>
              ))}
            </div>
            <label className="toggle-field">
              <span>代码运行</span>
              <input
                type="checkbox"
                role="switch"
                aria-label={`${draft.name} 代码运行`}
                checked={draft.code}
                onChange={(e) => setDraft({ ...draft, code: e.target.checked })}
              />
              <span className="toggle-track" aria-hidden="true" />
            </label>
            <label className="modal-reason" htmlFor="plan-config-reason">
              变更原因
              <textarea
                id="plan-config-reason"
                required
                maxLength={300}
                rows={2}
                placeholder="例如：调整套餐额度"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
          </fieldset>
          {!!changes.length && (
            <div className="change-preview">
              <strong>本次变更</strong>
              <ul>
                {changes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          )}
          {error && (
            <RequestError as="p" className="form-error" message={error} />
          )}
          {conflict && (
            <button
              className="secondary"
              type="button"
              disabled={busy}
              onClick={reload}
            >
              载入最新配置并重置
            </button>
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
              disabled={busy || conflict || !changes.length || !reason.trim()}
            >
              {busy ? "正在保存…" : "保存配置"}
              <Check size={16} />
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function AdminApp() {
  const [auth, setAuth] = useState<"checking" | "guest" | "ready">("checking"),
    [notice, setNotice] = useState("");
  const [page, setPage] = useState<
      "users" | "activity" | "usage" | "plans" | "commerce" | "reset" | "official"
    >("users"),
    [dirty, setDirty] = useState(false),
    [loggingOut, setLoggingOut] = useState(false);
  const expired = useCallback(() => {
    setAuth("guest");
    setNotice("登录已过期，请重新验证管理邮箱。");
  }, []);
  useEffect(() => {
    let current = true;
    api("/session")
      .then(() => {
        if (current) setAuth("ready");
      })
      .catch((cause) => {
        if (!current) return;
        if (!(cause instanceof ApiError && cause.status === 401))
          setNotice(message(cause));
        setAuth("guest");
      });
    return () => {
      current = false;
    };
  }, []);
  if (auth === "checking")
    return (
      <Skeleton><Login notice="" onLogin={() => {}} /></Skeleton>
    );
  if (auth === "guest")
    return (
      <Login
        notice={notice}
        onLogin={() => {
          setNotice("");
          setAuth("ready");
        }}
      />
    );
  const changePage = (next: typeof page) => {
    if (
      next === page ||
      (dirty && !window.confirm("离开后将丢弃未保存的修改，继续吗？"))
    )
      return;
    setPage(next);
  };
  async function logout() {
    if (dirty && !window.confirm("退出后将丢弃未保存的修改，继续吗？")) return;
    setLoggingOut(true);
    try {
      await api("/logout", {});
      setNotice("");
      setAuth("guest");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) expired();
      else setNotice(message(cause));
    } finally {
      setLoggingOut(false);
    }
  }
  return (
    <div className="admin-shell">
      <aside className="sidebar">
        <a href="/admin.html" className="brand">
          mewa<span>管理控制台</span>
        </a>
        <p className="nav-label">管理工作台</p>
        <nav aria-label="管理导航">
          <button aria-current={page === "official" ? "page" : undefined} onClick={() => changePage("official")}><MessageSquare size={18} />官方消息</button>
          <button
            aria-current={page === "users" ? "page" : undefined}
            onClick={() => changePage("users")}
          >
            <UsersRound size={18} />
            用户管理
          </button>
          <button
            aria-current={page === "activity" ? "page" : undefined}
            onClick={() => changePage("activity")}
          >
            <ActivityIcon size={18} />
            活跃度分析
          </button>
          <button
            aria-current={page === "usage" ? "page" : undefined}
            onClick={() => changePage("usage")}
          >
            <BarChart3 size={18} />
            使用量分析
          </button>
          <button
            aria-current={page === "commerce" ? "page" : undefined}
            onClick={() => changePage("commerce")}
          >
            <ReceiptText size={18} />
            交易与退款
          </button>
          <button
            aria-current={page === "plans" ? "page" : undefined}
            onClick={() => changePage("plans")}
          >
            <CreditCard size={18} />
            套餐配置
          </button>
          <button aria-current={page === "reset" ? "page" : undefined} onClick={() => changePage("reset")}><RotateCcw size={18} />重置</button>
        </nav>
        <div className="sidebar-bottom">
          <span>
            <i className="dot" />
            受保护的管理会话
          </span>
          <button onClick={() => void logout()} disabled={loggingOut}>
            <LogOut size={17} />
            {loggingOut ? "正在退出…" : "退出登录"}
          </button>
        </div>
      </aside>
      <div className="workspace-main">
        <div className="topbar">
          <span>
            控制台 <ChevronRight size={13} />{" "}
            {
              {
                official: "官方消息",
                users: "用户管理",
                activity: "活跃度分析",
                usage: "使用量分析",
                plans: "套餐配置",
                commerce: "交易与退款",
                reset: "重置",
              }[page]
            }
          </span>
          <span className="admin-tag">
            <LockKeyhole size={12} />
            管理员
          </span>
        </div>
        <main className="page-content">
          {notice && (
            <RequestError className="error-banner" message={notice} />
          )}
          {page === "official" ? (
            <OfficialMessages onExpired={expired} onDirty={setDirty} />
          ) : page === "users" ? (
            <Users onExpired={expired} onDirty={setDirty} />
          ) : page === "activity" ? (
            <Activity onExpired={expired} />
          ) : page === "usage" ? (
            <Usage onExpired={expired} />
          ) : page === "commerce" ? (
            <Commerce onExpired={expired} onDirty={setDirty} />
          ) : page === "reset" ? (
            <UsageReset onExpired={expired} />
          ) : (
            <Plans onExpired={expired} onDirty={setDirty} />
          )}
          <footer className="page-footer">
            <span>mewa console</span>
            <span>统计时区：Asia/Shanghai</span>
          </footer>
        </main>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AdminApp />
  </StrictMode>,
);
