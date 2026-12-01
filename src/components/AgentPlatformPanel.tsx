import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { skeletonDate } from "./loading-placeholders";
import { t, getLocale } from '../lib/i18n';
import { useLocale, tr } from '../lib/use-locale';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowClockwise, CalendarBlank, CaretDown, CheckCircle, EnvelopeSimple, LinkSimple, Play, Stop, WarningCircle } from '@phosphor-icons/react';
import type { AgentToolCapability } from '../agent-details-types';
import { useAgentApprovals } from './AgentApprovals';
import { request, userFacingError } from '../lib/client';
import './agent-platform-panel.css';

interface PanelProps { agentId: string; viewerId: string; section?: 'all' | 'approvals' }
interface PlatformStatus { enabled: boolean; reason?: string; modelConfigured?: boolean; capabilities?: AgentToolCapability[] }
export interface GoogleStatus { configured: boolean; connected: boolean; email?: string; scopes: string[]; capabilities?: AgentToolCapability[] }
interface EventTime { date?: string; dateTime?: string }
interface CalendarEvent { summary?: string; description?: string; location?: string; start?: EventTime; end?: EventTime; attendees?: { email: string }[] }
export interface Proposal {
  id: string; agentId: string; kind: 'mail.send' | 'calendar.create' | 'calendar.update'; status: string;
  payload: { from?: string; to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body?: string; messageId?: string; calendarId?: string; eventId?: string; event?: CalendarEvent; previous?: CalendarEvent; sendUpdates?: string };
  result?: { error?: string; draftId?: string; messageId?: string } | null; expiresAt: string; createdAt: string;
}
interface Task { id: string; instruction: string; status: string; result?: string | Record<string, unknown> | null; error?: string | null; parent_id?: string | null; resultTruncated?: boolean; created_at: string; reserved_tokens?: number; token_budget?: number }
const skeletonProposal: Proposal = { id: 'skeleton', agentId: '', kind: 'mail.send', status: 'pending', payload: { subject: '邮件主题', to: ['name@example.com'] }, createdAt: skeletonDate, expiresAt: '2099-01-01T00:00:00.000Z' };
const GOOGLE = '/agent-platform/google';
const LABELS: Record<string, string> = { pending: '等待确认', approved: '已批准', executing: '正在执行', completed: '已完成', failed: '失败', uncertain: '结果待核实', rejected: '已拒绝', expired: '已过期', queued: '排队中', created: '排队中', retry: '等待重试', running: '进行中', cancelled: '已取消', canceled: '已取消', cancelling: '正在取消', waiting: '等待子任务', waiting_children: '等待子任务' };
const ACTIVE = new Set(['pending', 'queued', 'created', 'retry', 'running', 'waiting', 'waiting_children']);
function timestamp(value: string | undefined) {
  if (!value) return t("时间未知");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? t("时间未知") : new Intl.DateTimeFormat(getLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}
function eventTime(value?: EventTime) {
  if (value?.date) return t("{0}（全天）", { 0: value.date });
  if (value?.dateTime && Number.isFinite(Date.parse(value.dateTime))) return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value.dateTime));
  return t("未提供");
}

// Remounting by both identities prevents even one frame of previous-owner data on a switch.
export function AgentPlatformPanel(props: PanelProps) {
  useLocale(); return props.section === 'approvals' ? <ApprovalSection agentId={props.agentId} viewerId={props.viewerId} /> : <ScopedPlatformPanel key={JSON.stringify([props.viewerId, props.agentId])} {...props} />; }

function ScopedPlatformPanel({ agentId, viewerId }: PanelProps) {
  useLocale();
  const headingId = useId();
  const alive = useRef(false), generation = useRef(0), fetching = useRef<number | null>(null), mutation = useRef(false);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [actionError, setActionError] = useState(''), [notice, setNotice] = useState('');
  const actorQuery = `actorId=${encodeURIComponent(viewerId)}`, tasksPath = `/agents/${encodeURIComponent(agentId)}/tasks`;
  const refresh = useCallback(async () => {
    if (!alive.current || mutation.current || fetching.current === generation.current) return;
    const token = generation.current; fetching.current = token;
    const results = await Promise.allSettled([
      request<GoogleStatus>(`${GOOGLE}/status?${actorQuery}`),
      request<{ tasks: Task[] }>(`${tasksPath}?${actorQuery}`),
    ]);
    if (alive.current && token === generation.current) {
      const [connection, work] = results;
      if (connection.status === 'fulfilled') setGoogle(connection.value);
      if (work.status === 'fulfilled') setTasks(work.value.tasks.filter(task => !task.parent_id && ACTIVE.has(task.status)));
      setError(results.some(result => result.status === 'rejected') ? t("连接或工作进展暂时无法加载。") : '');
    }
    if (fetching.current === token) fetching.current = null;
  }, [actorQuery, tasksPath]);
  useEffect(() => {
    alive.current = true; void refresh();
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(update, 30_000);
    document.addEventListener('visibilitychange', update);
    return () => { alive.current = false; generation.current++; window.clearInterval(timer); document.removeEventListener('visibilitychange', update); };
  }, [refresh]);
  async function change<T>(key: string, action: () => Promise<T>, complete?: (result: T) => void) {
    if (!alive.current || mutation.current) return;
    mutation.current = true; generation.current++; setBusy(key); setActionError(''); setNotice('');
    try { const result = await action(); if (alive.current) complete?.(result); }
    catch (cause) { if (alive.current) setActionError(userFacingError(cause, t("操作暂时未完成，请稍后重试。"))); }
    finally { mutation.current = false; if (alive.current) { setBusy(''); void refresh(); } }
  }
  return <div className="agent-platform-panel agent-platform-compact">
    {(actionError || error) && <RequestError className="agent-platform-message error" message={actionError || error}><button type="button" disabled={!!busy} onClick={() => void refresh()}>{t("重试")}</button></RequestError>}
    {notice && <p className="agent-platform-note" role="status">{notice}</p>}
    <section className="agent-platform-section" aria-labelledby={`${headingId}-google`}>
      <header><EnvelopeSimple size={19} aria-hidden="true" /><h3 id={`${headingId}-google`}>{t("Google")}</h3><span className="agent-detail-badge">{google?.connected ? t("已连接") : t("邮件与日历")}</span></header>
      {google?.connected && <p className="agent-platform-account">{google.email}</p>}
      <p className="agent-platform-note">{t("连接 Gmail 与日历。发送邮件、修改日程前仍会请你确认。")}</p>
      {google && !google.configured ? <p className="agent-platform-note">{t("Google 连接暂未开放。")}</p> : <div className="agent-platform-actions">
        <button className="agent-detail-button primary" type="button" disabled={!!busy || !google} onClick={() => void change('connect', () => request<{ authorizationUrl: string }>(`${GOOGLE}/connect`, { all: true, actorId: viewerId }), result => {
          const url = new URL(result.authorizationUrl);
          if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') throw new Error('Invalid OAuth URL');
          window.location.assign(url.href);
        })}><LinkSimple size={16} aria-hidden="true" />{busy === 'connect' ? t("正在跳转…") : google?.connected ? t("重新连接 Google") : t("连接 Google")}</button>
        {google?.connected && <button className="agent-detail-button" type="button" disabled={!!busy} onClick={() => void change('revoke', () => request<{ message?: string }>(`${GOOGLE}/revoke`, { actorId: viewerId }), result => setNotice(result.message || t("Google 连接已断开。")))}>{busy === 'revoke' ? t("正在断开…") : t("断开")}</button>}
      </div>}
    </section>
    {tasks.length > 0 && <section className="agent-platform-section" aria-labelledby={`${headingId}-tasks`}>
      <header><h3 id={`${headingId}-tasks`}>{t("正在进行")}</h3><span className="agent-detail-badge">{tasks.length}</span></header>
      <p className="agent-platform-note">{t("完成后会在聊天中告诉你。")}</p>
      {tasks.map(task => <article className="agent-platform-task" key={task.id}>
        <p className="agent-platform-work-title">{task.instruction}</p>
        <div className="agent-platform-actions"><span className="agent-platform-note">{t(['waiting', 'waiting_children'].includes(task.status) ? '进行中' : LABELS[task.status] ?? '进行中')}</span><button className="agent-detail-button" type="button" disabled={!!busy} aria-label={t("停止：{0}", { 0: task.instruction })} onClick={() => void change(task.id, () => request(`${tasksPath}/${encodeURIComponent(task.id)}/cancel`, { actorId: viewerId }), () => setNotice(t("已请求停止。")))}>{t("停止")}</button></div>
      </article>)}
    </section>}
  </div>;
}


function EventReview({ event, update = false }: { event: CalendarEvent; update?: boolean }) {
  useLocale();
  return <dl className="agent-platform-review">
    <dt>{t("标题")}</dt><dd>{event.summary || t("无标题")}</dd>
    <dt>{t("开始")}</dt><dd>{eventTime(event.start)}</dd><dt>{t("结束")}</dt><dd>{eventTime(event.end)}{event.end?.date ? t("，不包含此日期") : ''}</dd>
    <dt>{t("地点")}</dt><dd>{event.location ?? (update ? t("保持原值") : t("未设置"))}</dd>
    <dt>{t("参加人")}</dt><dd>{event.attendees === undefined ? update ? t("保持原值") : t("无") : event.attendees.map(a => a.email).join('、') || t("无")}</dd>
    <dt>{t("说明")}</dt><dd className="agent-platform-prewrap">{event.description ?? (update ? t("保持原值") : t("无"))}</dd>
  </dl>;
}

function ApprovalSection({ agentId, viewerId }: Pick<PanelProps, 'agentId' | 'viewerId'>) {
  useLocale();
  const state = useAgentApprovals(agentId, viewerId);
  const headingId = useId();
  if (!state) return null;
  const { pending, proposals, loading, busy, error, notice, connected, google } = state;
  const initialLoading = loading && !proposals.length;
  const pendingIds = new Set(pending.map(item => item.id));
  const history = proposals.filter(item => !pendingIds.has(item.id));
  const card = (proposal: Proposal) => <ProposalCard key={proposal.id} proposal={proposal} agentName={state.agentName} busy={busy} disabled={Boolean(busy) || loading || !connected} canApprove={Boolean(google?.connected)} onDecision={decision => void state.decide(proposal.id, decision)} />;
  return <div className="agent-platform-panel agent-review-panel" aria-busy={loading}>
    {error ? <RequestError className="agent-detail-error" message={t(error)}><button type="button" onClick={() => void state.refresh()}>{t("重试")}</button></RequestError> : null}
    {notice ? <p className="agent-platform-note" role="status">{t(notice)}</p> : null}
    <section aria-labelledby={`${headingId}-pending`}>
      <h3 id={`${headingId}-pending`}>{t("需要审核")}</h3>
      <Skeleton active={initialLoading}>{initialLoading || pending.length ? <div className="agent-review-pending-list">{(initialLoading ? [skeletonProposal] : pending).map(card)}</div> : <p className="agent-review-empty">{t("没有需要审核的任务")}</p>}</Skeleton>
      {pending.length > 0 && !google?.connected ? <p className="agent-platform-note">{t("连接 Google 后可以允许执行；也可以直接拒绝。")}</p> : null}
    </section>
    <section aria-labelledby={`${headingId}-history`}>
      <h3 id={`${headingId}-history`}>{t("审核记录")}</h3>
      {history.length ? <div className="agent-review-history-list">{history.map(card)}</div> : <p className="agent-review-empty">{t("审核过的任务会显示在这里")}</p>}
    </section>
  </div>;
}

function ProposalCard({ proposal, agentName = t("伙伴"), busy, disabled, canApprove = true, onDecision }: { proposal: Proposal; agentName?: string; busy: string; disabled: boolean; canApprove?: boolean; onDecision: (decision: 'approve' | 'reject') => void }) {
  useLocale();
  const p = proposal.payload, mail = proposal.kind === 'mail.send', expired = Date.parse(proposal.expiresAt) <= Date.now();
  const pending = proposal.status === 'pending' && !expired;
  const status = proposal.status === 'pending' && expired ? 'expired' : proposal.status;
  const action = mail ? t("发送邮件") : proposal.kind === 'calendar.create' ? t("创建日程") : t("修改日程");
  const title = mail ? p.subject || t("无主题邮件") : p.event?.summary || action;
  const description = mail ? t("{0}想要发送“{1}”{2}。", { 0: agentName, 1: title, 2: p.to?.length ? t("给 {0}", { 0: p.to.join('、') }) : '' }) : t("{0}想要{1}“{2}”。", { 0: agentName, 1: action, 2: title });
  const icon = mail ? <EnvelopeSimple size={20} aria-hidden="true" /> : <CalendarBlank size={20} aria-hidden="true" />;
  const body = <>    <div className="agent-platform-proposal-body">
      <p className="agent-platform-note">{mail ? t("发送邮件") : proposal.kind === 'calendar.create' ? t("创建日程") : t("修改日程")} · {timestamp(proposal.createdAt)}</p>
      {mail ? <>
        <dl className="agent-platform-review"><dt>{t("发件人")}</dt><dd>{p.from}</dd><dt>{t("收件人")}</dt><dd>{p.to?.join('、')}</dd>{p.cc?.length ? <><dt>{t("抄送")}</dt><dd>{p.cc.join('、')}</dd></> : null}{p.bcc?.length ? <><dt>{t("密送")}</dt><dd>{p.bcc.join('、')}</dd></> : null}<dt>{t("主题")}</dt><dd>{p.subject}</dd></dl>
        <pre className="agent-platform-output" tabIndex={0} aria-label={t("待发送邮件正文")}>{p.body}</pre>
      </> : <>
        <p className="agent-platform-note">{tr("日历：{0}", { 0: p.calendarId === 'primary' ? t("主日历") : p.calendarId })}</p>
        {p.event ? <EventReview event={p.event} update={proposal.kind === 'calendar.update'} /> : null}
        <p className={`agent-platform-note ${p.sendUpdates === 'all' ? 'agent-platform-invitation' : ''}`}>{p.sendUpdates === 'all' ? t("执行后会向参加人发送日程邀请或更新。") : t("本次不发送日程邀请或更新通知。")}</p>
        {p.previous ? <details className="agent-platform-previous"><summary>{t("查看修改前内容")}</summary><EventReview event={p.previous} /></details> : null}
      </>}
      {proposal.result?.error ? <p className="agent-platform-note error">{proposal.result.error}</p> : null}
      {proposal.status === 'uncertain' ? <div className="agent-platform-uncertain"><p>{t("执行结果尚未确认，系统不会自动重试。请先到 Google 检查，避免重复发送或创建。")}</p><a href={mail ? 'https://mail.google.com/' : 'https://calendar.google.com/'} target="_blank" rel="noopener noreferrer">{mail ? t("打开 Gmail") : t("打开 Google 日历")}</a>{p.messageId ? <p>{t("邮件标识：")}<code>{p.messageId}</code></p> : p.eventId ? <p>{t("日程标识：")}<code>{p.eventId}</code></p> : null}</div> : null}
      {pending ? <p className="agent-platform-note">{tr("{0} 前有效，请核对内容后允许执行。", { 0: timestamp(proposal.expiresAt) })}</p> : null}
    </div>
  </>;
  if (pending) return <article className="agent-review-card">
    <div className="agent-review-question">{icon}<h4>{tr("允许{0}{1}？", { 0: agentName, 1: action })}</h4></div>
    <details className="agent-review-disclosure">
      <summary aria-label={t("查看审核详情：{0}", { 0: title })}><span>{description}</span><CaretDown size={16} aria-hidden="true" /></summary>
      {body}
    </details>
    <div className="agent-review-actions">
      <button className="agent-detail-button primary" type="button" disabled={disabled || !canApprove} onClick={() => onDecision('approve')}>{busy === `approve:${proposal.id}` ? t("正在执行…") : t("允许")}</button>
      <button className="agent-detail-button" type="button" disabled={disabled} onClick={() => onDecision('reject')}>{busy === `reject:${proposal.id}` ? t("正在拒绝…") : t("拒绝")}</button>
    </div>
  </article>;
  return <details className="agent-review-history" open={status === 'uncertain' || status === 'failed' ? true : undefined}>
    <summary><span className="agent-review-history-icon">{icon}</span><span className="agent-review-history-copy"><strong>{action}</strong><span>{description}</span><small>{t(LABELS[status] ?? status)} · <time dateTime={proposal.createdAt}>{timestamp(proposal.createdAt)}</time></small></span><CaretDown size={14} aria-hidden="true" /></summary>
    {body}
  </details>;
}
