import { RequestError } from "../components/ConnectionBanner";
import { Skeleton } from "../components/Skeleton";
import { skeletonAnalytics } from "./loading-placeholders";
import { useEffect, useState } from "react";
import { RefreshCw, UsersRound } from "lucide-react";
import type { AccountAnalytics } from "../admin-types";
import { api, ApiError, message, number } from "./api";
import { TrendChart } from "./chart";

export function Activity({ onExpired }: { onExpired(): void }) {
  const [days, setDays] = useState(30),
    [revision, setRevision] = useState(0),
    [snapshot, setData] = useState<AccountAnalytics | null>(null),
    [error, setError] = useState("");
  const [metric, setMetric] = useState<
    "activeAccounts" | "newAccounts" | "messages"
  >("activeAccounts");
  const labels = {
    activeAccounts: "活跃用户",
    newAccounts: "新增用户",
    messages: "用户消息",
  };
  useEffect(() => {
    let current = true;
    setError("");
    api<AccountAnalytics>(`/activity?days=${days}`)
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
  }, [days, revision, onExpired]);
  const data = snapshot ?? skeletonAnalytics;
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>活跃度分析</h1>
          <p>了解用户是否回来，以及如何使用 mewa。</p>
        </div>
        <div className="page-actions">
          <select
            aria-label="活跃度时间范围"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={7}>最近 7 天</option>
            <option value={30}>最近 30 天</option>
            <option value={90}>最近 90 天</option>
          </select>
          <button
            className="icon-button outlined"
            aria-label="刷新活跃度"
            onClick={() => setRevision((v) => v + 1)}
          >
            <RefreshCw size={18} />
          </button>
        </div>
      </header>
      {error ? (
        <RequestError className="error-banner" message={error}>
          <button onClick={() => setRevision((v) => v + 1)}>重试</button>
        </RequestError>
      ) : (
        <Skeleton active={!snapshot}>
          <div className="metrics">
            {[
              ["今日活跃", data.activeToday, "今天发送过消息"],
              ["近 7 天活跃", data.activeWeek, "最近 7 个自然日"],
              ["近 30 天活跃", data.activeMonth, "最近 30 个自然日"],
              ["期间新增", data.newAccounts, `最近 ${days} 天注册`],
            ].map(([label, value, hint]) => (
              <section className="metric" key={label}>
                <p>{label}</p>
                <strong>
                  {number(Number(value))}
                  <small>人</small>
                </strong>
                <span>{hint}</span>
              </section>
            ))}
          </div>
          <section className="panel">
            <div className="panel-heading">
              <div>
                <h2>用户活跃趋势</h2>
                <p>按日去重 · 仅统计用户发送的消息</p>
              </div>
              <div className="segmented">
                {(["activeAccounts", "newAccounts", "messages"] as const).map(
                  (m) => (
                    <button
                      key={m}
                      aria-pressed={m === metric}
                      onClick={() => setMetric(m)}
                    >
                      {labels[m]}
                    </button>
                  ),
                )}
              </div>
            </div>
            <TrendChart
              key={`${days}-${metric}`}
              points={data.daily.map((d) => ({
                date: d.date,
                value: d[metric],
              }))}
              label={labels[metric]}
            />
          </section>
          <div className="two-columns">
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>参与情况</h2>
                  <p>
                    最近 {days} 天 · 共 {number(data.totalAccounts)} 位注册用户
                  </p>
                </div>
                <UsersRound size={20} />
              </div>
              <div className="engagement-grid">
                <div>
                  <span>期间活跃率</span>
                  <strong>
                    {data.totalAccounts
                      ? number(
                          (data.activeAccounts / data.totalAccounts) * 100,
                          1,
                        )
                      : 0}
                    <small>%</small>
                  </strong>
                  <p>{number(data.activeAccounts)} 位用户发过消息</p>
                </div>
                <div>
                  <span>人均消息</span>
                  <strong>
                    {data.activeAccounts
                      ? number(data.messages / data.activeAccounts, 1)
                      : 0}
                    <small>条</small>
                  </strong>
                  <p>按期间活跃用户计算</p>
                </div>
              </div>
              <p className="panel-note">
                活跃记录来自已保存的用户消息，不包含只登录未发言的访问，也不把自动任务计为活跃。
              </p>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h2>当前套餐分布</h2>
                  <p>已到期的付费套餐按 Free 统计</p>
                </div>
              </div>
              <div className="plan-distribution">
                {data.plans.map((p) => (
                  <div key={p.plan}>
                    <span className={`plan-badge ${p.plan}`}>
                      {p.plan === "free"
                        ? "Free"
                        : p.plan === "plus"
                          ? "Plus"
                          : "Pro"}
                    </span>
                    <div className="source-track">
                      <i
                        style={{
                          width: `${data.totalAccounts ? (p.count / data.totalAccounts) * 100 : 0}%`,
                        }}
                      />
                    </div>
                    <strong>
                      {number(p.count)} <small>人</small>
                    </strong>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </Skeleton>
      )}
    </>
  );
}
