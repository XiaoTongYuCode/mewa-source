import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { LoaderCircle, RefreshCw, RotateCcw } from "lucide-react";
import type { UsageResetAccount, UsageResetPreview, UsageResetResult } from "../admin-types";
import { Skeleton } from "../components/Skeleton";
import { api, ApiError, message, number } from "./api";
import { RequestError } from '../components/ConnectionBanner';
import "./reset.css";
import { UserAvatar } from "./UserAvatar";

const HOLD_MS = 5_000;
type Phase = "idle" | "holding" | "loading" | "success";
const date = (value: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
const placeholders: UsageResetAccount[] = Array.from({ length: 4 }, (_, i) => ({
  id: `placeholder-${i}`, name: "用户名", email: "account@example.com", plan: "free",
  period: { id: "", plan: "free", start: "2026-01-01", end: "2026-02-01" },
  balance: { spent: 40, granted: 200, reserved: 0, available: 160 },
}));

function HoldToReset({ disabled, onReset, onPhase }: { disabled: boolean; onReset(): Promise<void>; onPhase(phase: Phase): void }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const phaseRef = useRef<Phase>("idle"), timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const button = useRef<HTMLButtonElement>(null), overlay = useRef<HTMLSpanElement>(null), check = useRef<SVGPathElement>(null);
  const mounted = useRef(true), input = useRef<string | null>(null), hintId = useId();
  const change = useCallback((next: Phase) => { phaseRef.current = next; setPhase(next); onPhase(next); }, [onPhase]);
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    input.current = null;
    if (overlay.current) overlay.current.dataset.filling = "false";
    if (phaseRef.current === "holding") change("idle");
  }, [change]);
  useLayoutEffect(() => {
    const path = check.current;
    if (path) {
      const length = String(Math.ceil(path.getTotalLength()) + 1);
      path.style.strokeDasharray = length;
      path.style.strokeDashoffset = length;
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    const hidden = () => { if (document.hidden) cancel(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") cancel(); };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [cancel]);
  useEffect(() => { if (disabled) cancel(); }, [disabled, cancel]);

  function begin(source: string) {
    if (disabled || document.hidden || phaseRef.current !== "idle") return;
    input.current = source;
    const fill = overlay.current;
    if (fill) {
      // A fresh gesture always starts from zero, even during the release transition.
      fill.style.transition = "none";
      fill.dataset.filling = "false";
      void fill.offsetWidth;
      fill.style.removeProperty("transition");
      fill.dataset.filling = "true";
    }
    change("holding");
    timer.current = setTimeout(async () => {
      timer.current = null;
      if (!input.current || document.hidden || phaseRef.current !== "holding") { cancel(); return; }
      input.current = null;
      change("loading");
      // Keep the icon swap legible on a fast response; the request starts immediately.
      const settleMotion = new Promise(resolve => setTimeout(resolve, 500));
      try {
        await onReset();
        await settleMotion;
        if (mounted.current) change("success");
      } catch {
        await settleMotion;
        if (mounted.current) { change("idle"); if (fill) fill.dataset.filling = "false"; }
      }
    }, HOLD_MS);
  }
  const compact = phase === "loading" || phase === "success";
  return <div className="usage-reset-action">
    <button ref={button} className="hold-reset" data-phase={phase} style={{ "--hold-duration": `${HOLD_MS}ms` } as CSSProperties}
      aria-label={phase === "success" ? "重置完成" : phase === "loading" ? "正在重置" : "长按 5 秒重置所有用户本期已用积分"}
      aria-describedby={hintId} aria-busy={phase === "loading"} disabled={disabled || compact}
      onClick={event => event.preventDefault()} onContextMenu={event => event.preventDefault()} onBlur={cancel}
      onPointerDown={event => { if (!event.isPrimary || event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); begin(`pointer:${event.pointerId}`); }}
      onPointerUp={event => { if (input.current === `pointer:${event.pointerId}`) cancel(); }} onPointerCancel={cancel} onLostPointerCapture={cancel}
      onPointerMove={event => { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) cancel(); }}
      onKeyDown={event => { if ([" ", "Enter"].includes(event.key)) { event.preventDefault(); if (!event.repeat) begin(`key:${event.key}`); } }}
      onKeyUp={event => { if (input.current === `key:${event.key}`) { event.preventDefault(); cancel(); } }}>
      <span className="hold-reset-label" aria-hidden="true"><RotateCcw size={17} />Hold to Rest</span>
      <span ref={overlay} className="hold-reset-overlay" data-filling="false" aria-hidden="true"><RotateCcw size={17} />Hold to Rest</span>
      <span className="hold-reset-result t-icon-swap" data-state={phase === "success" ? "b" : "a"} aria-hidden="true">
        <span className="t-icon" data-icon="a"><LoaderCircle className="reset-spinner" size={22} /></span>
        <span className="t-icon" data-icon="b"><span className="t-success-check" data-state={phase === "success" ? "in" : "out"}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path ref={check} d="m5 12 4 4 10-10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </span></span>
      </span>
    </button>
    <p id={hintId} className="hold-reset-hint" aria-live="polite">{phase === "success" ? "已恢复本期积分" : phase === "loading" ? "正在重置，请稍候…" : "长按 5 秒确认，松开取消"}</p>
  </div>;
}

export function UsageReset({ onExpired }: { onExpired(): void }) {
  const [data, setData] = useState<UsageResetPreview | null>(null), [error, setError] = useState("");
  const [loading, setLoading] = useState(true), [phase, setPhase] = useState<Phase>("idle"), [revision, setRevision] = useState(0);
  const [result, setResult] = useState<UsageResetResult | null>(null);
  const pending = useRef<{ requestId: string; snapshotVersion: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    setLoading(true); setError("");
    api<UsageResetPreview>("/usage-reset").then(value => {
      if (current) { setData(value); pending.current = null; }
    }).catch(cause => {
      if (current) { if (cause instanceof ApiError && cause.status === 401) onExpired(); else setError(message(cause)); }
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [revision, onExpired]);
  async function reset() {
    if (!data) throw new Error("请先加载当前用量。");
    const body = pending.current ?? { requestId: crypto.randomUUID(), snapshotVersion: data.version };
    pending.current = body;
    setError("");
    setResult(null);
    try {
      const value = await api<UsageResetResult>("/usage-reset", body);
      if (!alive.current) return;
      setResult(value);
      // Fetch authoritative balances; old holds may have settled after the reset.
      try { const preview = await api<UsageResetPreview>("/usage-reset"); if (alive.current) setData(preview); }
      catch { if (alive.current) setError("重置已成功，用量刷新失败，请刷新查看最新余额。"); }
    } catch (cause) {
      if (alive.current) {
        if (cause instanceof ApiError && cause.status === 401) onExpired();
        else setError(message(cause));
      }
      // Keep the same request ID after uncertain transport failures. A retry
      // must never erase charges incurred since a successful first request.
      throw cause;
    }
  }
  const initial = !data && loading;
  const rows = data?.accounts ?? (initial ? placeholders : []);
  return <div className="usage-reset-page">
    <div className="page-heading"><div><h1>重置</h1><p>恢复所有用户本期已用积分，保留历史记录与任务预占。</p></div>
      <button className="icon-button outlined" aria-label="刷新当前计费区间用量" disabled={loading || phase === "loading" || phase === "holding"} onClick={() => setRevision(value => value + 1)}><RefreshCw size={18} /></button>
    </div>
    <section className="panel usage-reset-panel" aria-label="所有用户当前计费区间用量" aria-busy={loading}>
      <div className="panel-heading"><h2>当前计费区间</h2><span className="usage-reset-count">{data ? `${data.accounts.length} 位用户` : "加载中…"}</span></div>
      <Skeleton active={initial}><ul className="usage-reset-list">{rows.map(row => {
        const percent = row.balance.granted > 0 ? row.balance.spent / row.balance.granted * 100 : row.balance.spent > 0 ? 100 : 0;
        return <li key={row.id} className="usage-reset-row">
          <div className="reset-user"><UserAvatar user={row} className="reset-avatar" /><div><strong>{row.name}</strong><span>{row.email}</span></div></div>
          <div className="reset-period"><span className="reset-plan">Mewa {row.plan === "free" ? "Free" : row.plan === "plus" ? "Plus" : "Pro"}</span><span>{date(row.period.start)} – {date(row.period.end)}</span></div>
          <div className="reset-usage"><div><span>本期已用 <strong>{number(row.balance.spent, 2)}</strong> / {number(row.balance.granted, 2)} 积分</span><span>{number(percent, 1)}%</span></div>
            <div className="reset-progress" role="progressbar" aria-label={`${row.name}本期已用积分`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, percent)} aria-valuetext={`${number(row.balance.spent, 2)} / ${number(row.balance.granted, 2)} 积分`}><span style={{ width: `${Math.min(100, percent)}%` }} /></div>
          </div>
        </li>;
      })}</ul></Skeleton>
      {!loading && !rows.length && <p className="reset-empty">暂无用户</p>}
    </section>
    <HoldToReset key={revision} disabled={loading || !data?.accounts.length} onReset={reset} onPhase={setPhase} />
    {error ? <RequestError as="p" className="usage-reset-summary reset-error" message={error} /> : <p className="usage-reset-summary" role="status">{result ? `已为 ${result.resetAccounts} 位用户恢复 ${number(result.restoredCredits, 2)} 积分。` : "仅重置当前计费区间，套餐与后续周期保持不变。"}</p>}
  </div>;
}
