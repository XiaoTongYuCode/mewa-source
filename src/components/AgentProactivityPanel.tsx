import { RequestError } from "./ConnectionBanner";
import { Skeleton, SkeletonValue } from "./Skeleton";
import { t, getLocale } from '../lib/i18n';
import { useLocale, tr } from '../lib/use-locale';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowClockwise, CaretDown, CheckCircle, Clock, Moon, Sparkle, WarningCircle } from '@phosphor-icons/react';
import { request, userFacingError } from '../lib/client';
import './agent-proactivity-panel.css';

interface PanelProps { agentId: string; viewerId: string }
type CheckTime = string | number;
interface WakeEvent {
  id: string;
  kind: string;
  status: 'pending' | 'running' | 'ready' | 'completed' | 'quiet' | 'failed' | 'cancelled';
  occurredAt: CheckTime;
  finishedAt?: CheckTime;
  result?: { reason?: string; text?: string };
}
type WorkStatus = 'active' | 'waiting' | 'paused' | 'blocked' | 'completed' | 'cancelled';
type WorkAction = 'pause' | 'resume' | 'cancel';
interface WorkItem {
  id: string;
  title: string;
  status: WorkStatus;
  revision: number;
  updatedAt: CheckTime;
  nextReviewAt?: CheckTime;
  lastOutcome?: string;
  reason?: string;
  taskHistory: { status: string; result?: string; error?: string }[];
}
interface ProactivitySnapshot {
  policy: {
    enabled: boolean;
    timezone: string;
    quietStart: number;
    quietEnd: number;
    nextReviewAt: CheckTime;
    lastCheckedAt?: CheckTime;
    lastCheckReason?: string;
    creditBlock?: { since: number };
  };
  tickSeconds: number;
  modelConfigured: boolean;
  schedulerEnabled?: boolean;
  events: WakeEvent[];
  watches: { id: string; source: string; status: string; lastError?: string; nextPollAt?: CheckTime }[];
  works: WorkItem[];
}

const EVENT_LABELS: Record<string, string> = {
  heartbeat: '主动关注', reaction: '表情反馈', sticker: '表情贴图',
  connector: '连接动态', schedule: '定时任务', scheduled: '定时任务',
  background: '后台任务', task_completed: '后台任务',
};
const WORK_LABELS: Record<WorkStatus, string> = {
  active: '进行中', waiting: '等待', paused: '已暂停', blocked: '需处理', completed: '已完成', cancelled: '已取消',
};
const WORK_ACTION_LABELS: Record<WorkAction, string> = { pause: '暂停', resume: '恢复', cancel: '取消' };
const WORK_REASONS: Record<string, string> = {
  '已恢复；当前步骤已经结束，请先明确 advance 下一步再启动任务': '已恢复，将根据已有进展继续跟进。',
  '已恢复，继续当前未完成步骤': '已恢复，将继续跟进。',
  '后台步骤已结束，等待根据结果决定下一步': '正在查看已有结果，决定接下来怎么推进。',
  '关联后台任务已取消，需要主人决定下一步': '工作已中断，你可以恢复或取消。',
  '连续三次后台步骤失败，已停止自动重试': '多次尝试未成功，已暂停重试。你可以恢复或取消。',
  '当前后台步骤已完成，等待评估整个工作': '已有新结果，正在评估整体进展。',
  '当前后台步骤未完成': '这次尝试未能完成。',
};
function millis(value: CheckTime | undefined) {
  return value === undefined ? 0 : typeof value === 'number' ? value : Date.parse(value);
}
function timestamp(value: CheckTime | undefined, timezone?: string) {
  const time = millis(value);
  if (!Number.isFinite(time) || time <= 0) return t("尚未检查");
  const options: Intl.DateTimeFormatOptions = { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  try { return new Intl.DateTimeFormat(getLocale(), { ...options, timeZone: timezone }).format(time); }
  catch { return new Intl.DateTimeFormat(getLocale(), options).format(time); }
}
function checkLabel(event: WakeEvent) {
  switch (event.status) {
    case 'quiet': return t("已检查，无需打扰");
    case 'completed': return event.result?.text?.trim() ? t("已在聊天中更新") : t("已回应");
    case 'failed': return t("这次检查未完成");
    case 'cancelled': return t("本次关注已结束");
    case 'running': return t("正在查看");
    case 'ready': return t("正在整理结果");
    default: return t("等待查看");
  }
}
function latestCheckLabel(snapshot: ProactivitySnapshot, event?: WakeEvent) {
  const { policy } = snapshot;
  if (event && (['pending', 'running', 'ready'].includes(event.status)
    || millis(event.finishedAt ?? event.occurredAt) >= millis(policy.lastCheckedAt))) return checkLabel(event);
  // Only product-owned summaries are shown here. Model explanations and event
  // content stay out of this small status surface.
  if (policy.lastCheckReason === '安静时段') return t("安静时段，暂不打扰");
  if (policy.lastCheckReason === '正在聊天，暂不主动打扰') return t("正在聊天，稍后再关注");
  if (policy.lastCheckReason === '等待复查时间') return t("等待下一次关注");
  if (policy.lastCheckReason === '已安排一次检查') return t("正在关注最新进展");
  return policy.lastCheckedAt ? t("已检查，无需打扰") : t("有值得关注的进展时，会在聊天里告诉你");
}

function WorkCard({ work, timezone, saving, pendingAction, onAction }: {
  work: WorkItem; timezone?: string; saving: boolean; pendingAction?: WorkAction;
  onAction(work: WorkItem, action: WorkAction): void;
}) {
  useLocale();
  const terminal = work.status === 'completed' || work.status === 'cancelled';
  const reason = work.reason ? WORK_REASONS[work.reason] ? t(WORK_REASONS[work.reason]) : work.reason : '';
  const outcome = work.lastOutcome ? WORK_REASONS[work.lastOutcome] ? t(WORK_REASONS[work.lastOutcome]) : work.lastOutcome : '';
  const history = [...(work.taskHistory ?? [])].reverse()
    .filter(task => task.result?.trim() || task.error?.trim()).slice(0, 3);
  const actions: WorkAction[] = terminal ? [] : work.status === 'paused' || work.status === 'blocked' ? ['resume', 'cancel'] : ['pause', 'cancel'];
  return <li className={`agent-work-card is-${work.status}`}>
    <div className="agent-work-title"><h5>{work.title}</h5><span className="agent-work-status">{t(WORK_LABELS[work.status])}</span></div>
    {outcome && <p className="agent-work-outcome">{outcome}</p>}
    {!terminal && reason && reason !== outcome && <p className="agent-work-reason">{reason}</p>}
    {!terminal && work.nextReviewAt && <p className="agent-work-review">{t("下次关注")}{" "}<time>{timestamp(work.nextReviewAt, timezone)}</time></p>}
    {history.length > 0 && <details className="agent-work-progress">
      <summary><span>{t("近期进展")}</span><CaretDown size={12} className="agent-proactivity-chevron" aria-hidden="true" /></summary>
      <ol>{history.map((task, index) => <li key={index}><span>{task.status === 'completed' ? t("已取得结果") : task.status === 'cancelled' ? t("已停止") : t("遇到问题")}</span><p>{task.result || task.error}</p></li>)}</ol>
    </details>}
    {actions.length > 0 && <div className="agent-work-actions">{actions.map(action => <button type="button" key={action}
      disabled={saving} aria-label={`${t(WORK_ACTION_LABELS[action])}「${work.title}」`}
      onClick={() => onAction(work, action)}>{pendingAction === action ? t("{0}中…", { 0: t(WORK_ACTION_LABELS[action]) }) : t(WORK_ACTION_LABELS[action])}</button>)}</div>}
  </li>;
}

// The owner-only parent mounts this surface. Remount for either identity so a
// new account or companion never renders the previous private snapshot.
export function AgentProactivityPanel(props: PanelProps) {
  useLocale();
  return <ScopedProactivityPanel key={JSON.stringify([props.viewerId, props.agentId])} {...props} />;
}

function ScopedProactivityPanel({ agentId, viewerId }: PanelProps) {
  useLocale();
  const headingId = useId();
  const alive = useRef(false), fetching = useRef<number | null>(null), mutation = useRef(false), generation = useRef(0);
  const [snapshot, setSnapshot] = useState<ProactivitySnapshot | null>(null);
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [pendingWork, setPendingWork] = useState<{ id: string; action: WorkAction } | null>(null);
  const [loadError, setLoadError] = useState(''), [actionError, setActionError] = useState(''), [notice, setNotice] = useState('');
  const path = `/agents/${encodeURIComponent(agentId)}/proactivity`;
  const actorQuery = `actorId=${encodeURIComponent(viewerId)}`;

  const refresh = useCallback(async () => {
    if (!alive.current || fetching.current === generation.current || mutation.current) return;
    const token = generation.current;
    fetching.current = token;
    try {
      const result = await request<ProactivitySnapshot>(`${path}?${actorQuery}`);
      if (alive.current && token === generation.current) { setSnapshot(result); setLoadError(''); }
    } catch (cause) {
      if (alive.current && token === generation.current) setLoadError(userFacingError(cause, t("主动关注的状态暂时无法加载。")));
    } finally {
      if (fetching.current === token) fetching.current = null;
      if (alive.current && token === generation.current) setLoading(false);
    }
  }, [path, actorQuery]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(update, 10_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      alive.current = false;
      generation.current++;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [refresh]);

  async function toggle() {
    if (!alive.current || !snapshot || mutation.current) return;
    mutation.current = true;
    const token = ++generation.current;
    const enabled = !snapshot.policy.enabled;
    setSaving(true); setActionError(''); setNotice('');
    try {
      const result = await request<ProactivitySnapshot>(path, { enabled, actorId: viewerId }, 'PATCH');
      if (alive.current && token === generation.current) {
        setSnapshot(result); setLoadError('');
        setNotice(result.policy.enabled ? t("已启用主动关注。") : t("已暂停主动关注。"));
      }
    } catch (cause) {
      if (alive.current && token === generation.current) setActionError(userFacingError(cause, t("设置未能保存，请稍后重试。")));
    } finally {
      mutation.current = false;
      if (alive.current && token === generation.current) { setSaving(false); void refresh(); }
    }
  }

  async function updateWork(work: WorkItem, action: WorkAction) {
    if (!alive.current || mutation.current) return;
    mutation.current = true;
    const token = ++generation.current;
    setSaving(true); setPendingWork({ id: work.id, action }); setActionError(''); setNotice('');
    try {
      const result = await request<{ work: WorkItem }>(`/agents/${encodeURIComponent(agentId)}/work/${encodeURIComponent(work.id)}`,
        { actorId: viewerId, revision: work.revision, action }, 'PATCH');
      if (alive.current && token === generation.current) {
        setSnapshot(current => current && ({ ...current, works: (current.works ?? []).map(item => item.id === result.work.id ? result.work : item) }));
        setLoadError(''); setNotice(t(action === 'pause' ? '已暂停「{0}」。' : action === 'resume' ? '已恢复「{0}」。' : '已取消「{0}」。', { 0: result.work.title }));
      }
    } catch (cause) {
      if (alive.current && token === generation.current) setActionError(userFacingError(cause, t("这项工作暂时无法更新，请稍后重试。")));
    } finally {
      mutation.current = false;
      if (alive.current && token === generation.current) { setSaving(false); setPendingWork(null); void refresh(); }
    }
  }

  const initialLoading = loading && !snapshot;
  const displaySnapshot: ProactivitySnapshot | null = snapshot ?? (initialLoading ? {
    policy: { enabled: true, timezone: 'Asia/Shanghai', quietStart: 23, quietEnd: 8, nextReviewAt: 0, lastCheckedAt: 1 },
    tickSeconds: 0, modelConfigured: true, events: [], watches: [], works: [],
  } : null);
  const recentEvents = [...new Map((displaySnapshot?.events ?? []).map(event => [event.id, event])).values()]
    .sort((a, b) => millis(b.finishedAt ?? b.occurredAt) - millis(a.finishedAt ?? a.occurredAt));
  const events = recentEvents.slice(0, 5);
  const latestEvent = events[0];
  const currentEvent = recentEvents.find(event => ['pending', 'running', 'ready'].includes(event.status)) ?? latestEvent;
  const policy = displaySnapshot?.policy;
  const latestAt = Math.max(millis(policy?.lastCheckedAt) || 0, millis(latestEvent?.finishedAt ?? latestEvent?.occurredAt) || 0);
  const paused = policy?.enabled === false;
  const unconfigured = displaySnapshot?.modelConfigured === false;
  const watchNeedsAttention = displaySnapshot?.watches.some(watch => watch.status === 'error' || watch.status === 'disconnected');
  const works = [...(displaySnapshot?.works ?? [])].sort((a, b) => millis(b.updatedAt) - millis(a.updatedAt));
  const openWorks = works.filter(work => work.status !== 'completed' && work.status !== 'cancelled');
  const endedWorks = works.filter(work => work.status === 'completed' || work.status === 'cancelled');
  const renderWork = (work: WorkItem) => <WorkCard key={work.id} work={work} timezone={policy?.timezone} saving={saving}
    pendingAction={pendingWork?.id === work.id ? pendingWork.action : undefined} onAction={(item, action) => void updateWork(item, action)} />;
  const quietTime = policy && Number.isInteger(policy.quietStart) && Number.isInteger(policy.quietEnd)
    && policy.quietStart !== policy.quietEnd
    ? `${String(policy.quietStart).padStart(2, '0')}:00–${String(policy.quietEnd).padStart(2, '0')}:00`
    : null;

  return <section className="agent-proactivity" aria-labelledby={headingId}>
    <header className="agent-proactivity-heading">
      <div><Sparkle size={18} aria-hidden="true" /><h3 id={headingId}>{t("主动关注")}</h3></div>
      <button type="button" className="agent-proactivity-switch" role="switch" aria-checked={policy?.enabled ?? false}
        aria-label={t("主动关注")} aria-describedby={`${headingId}-description`} disabled={!snapshot || saving}
        onClick={() => void toggle()}>
        <span className="agent-proactivity-switch-label"><SkeletonValue active={initialLoading}>{saving && !pendingWork ? t("保存中") : paused ? t("已暂停") : t("已启用")}</SkeletonValue></span>
        <span className="agent-proactivity-switch-track" aria-hidden="true"><i /></span>
      </button>
    </header>
    <p className="agent-proactivity-description" id={`${headingId}-description`}>{t("留意约定和你希望关注的应用动态，有值得告诉你的新进展才联系你。")}</p>
    {!paused && quietTime && <p className="agent-proactivity-scope">{t("安静时段")} {quietTime}</p>}
    {!paused && policy?.creditBlock && <p className="agent-proactivity-error" role="status">{t('积分不足，主动关注和点子整理正在等待额度恢复。已有成果仍会保留。')}</p>}
    {!paused && !policy?.creditBlock && (unconfigured || displaySnapshot?.schedulerEnabled === false) && <p className="agent-proactivity-error" role="status">{t('伙伴暂时无法进行后台检查，请稍后再试。')}</p>}
    {!!(loadError || actionError) && <RequestError className="agent-proactivity-error" message={actionError || loadError}>{loadError && <button type="button" disabled={saving} onClick={() => void refresh()}>{t("重试")}</button>}</RequestError>}
    <span className="agent-proactivity-announcement" role="status">{t(notice)}</span>
    {openWorks.length > 0 && <section className="agent-work-list" aria-labelledby={`${headingId}-work`}><header><h4 id={`${headingId}-work`}>{t("持续跟进")}</h4><span>{openWorks.length}</span></header><ul>{openWorks.map(renderWork)}</ul></section>}
  </section>;
}
