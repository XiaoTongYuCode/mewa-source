import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { skeletonWorkspace } from "./loading-placeholders";
import { FilledSelect } from './FilledSelect';
import { t, getLocale } from '../lib/i18n';
import { useLocale, tr } from '../lib/use-locale';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowClockwise, ArrowUpRight, CalendarBlank, CaretDown, Check, CheckCircle, Clock, Fingerprint, Heart, Info, ListBullets, Pause, PencilSimple, Play, PlayCircle, Plus, ShieldCheck, Toolbox, Trash, UserPlus, WarningCircle, X } from '@phosphor-icons/react';
import type { Principal } from '../types';
import type { AgentActivityRecord, AgentActivityStatus, AgentApproval, AgentIdentity, AgentSchedule, AgentScheduleInput, AgentScheduleSpec, AgentWorkspace } from '../agent-details-types';
import { ApiRequestError, request, userFacingError } from '../lib/client';
import { useAgentApprovals } from './AgentApprovals';
import { AgentPresence } from './AgentPresence';
import { Avatar } from './Avatar';
import { Modal } from './Modal';
import { useCompactLayout } from '../lib/use-compact-layout';
import { AgentToolsWorkspace } from './AgentToolsWorkspace';
import { AgentPlatformPanel } from './AgentPlatformPanel';
import { AgentProactivityPanel } from './AgentProactivityPanel';
import './agent-details.css';

export type { AgentTab as AgentDetailsTab } from '../lib/app-route';
import type { AgentTab as AgentDetailsTab } from '../lib/app-route';
type IdentityField = 'mainPrompt' | 'soul' | 'memory';
type RecordDetail = { kind: 'activity' | 'approval' | 'schedule'; id: string };
interface AgentDetailsPanelProps {
  principal: Principal;
  viewerId: string;
  connected: boolean;
  conversationId?: string;
  tab: AgentDetailsTab;
  onTabChange(tab: AgentDetailsTab): void;
  revision?: number;
  isFriend?: boolean;
  requestPending?: boolean;
  onClose: () => void;
  onEditProfile: () => void;
  onChat: () => void | Promise<void>;
  onAdd?: () => void | Promise<void>;
  onMutated?: () => void;
}
const TABS = [
  { id: 'activity', label: '动态', icon: ListBullets },
  { id: 'approvals', label: '审核', icon: ShieldCheck },
  { id: 'upcoming', label: '即将到来', icon: Clock },
  { id: 'identity', label: '身份', icon: Fingerprint },
  { id: 'tools', label: '工具与文件', icon: Toolbox },
] as const;
const DOCUMENTS: Record<IdentityField, { title: string; description: string; limit: number; empty: string }> = {
  mainPrompt: { title: '身份 · IDENTITY.md', description: '记录伙伴的名字、特质、相处氛围和标志。每次与你私聊时都会读取，帮助它保持连贯的身份。你可以随时编辑。', limit: 8000, empty: '一起发现伙伴是谁，写下它的名字、特质和表达方式。' },
  soul: { title: 'SOUL', description: '伙伴正在成为有个性、有判断的存在。这里记录它的价值观与相处习惯；如果有所改变，它应告诉你。你可以随时编辑。', limit: 8000, empty: "You're not a chatbot. You're becoming someone." },
  memory: { title: '记忆', description: '聊天时记下明确的偏好与约定，每天也会安静整理一次。你可以修改、清空，或请伙伴忘记。', limit: 12000, empty: 'Facts / Preferences / Commitments：只留下明确、稳定、值得记住的内容。' },
};
const ACTIVITY_STATUS: Record<AgentActivityStatus, string> = { queued: '等待开始', running: '进行中', completed: '已完成', failed: '未完成', cancelled: '已取消', waiting_approval: '等待你确认' };
const APPROVAL_STATUS = { pending: '等待确认', approved: '已允许', rejected: '已拒绝', expired: '已过期' };
const LIST_BATCH = 30;
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
function timestamp(value: string | null | undefined, timezone?: string) {
  if (!value || Number.isNaN(Date.parse(value))) return t("暂无");
  return new Intl.DateTimeFormat(getLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(timezone ? { timeZone: timezone } : {}) }).format(new Date(value));
}
function dayLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (day === today) return t("今天");
  if (day === today - 86400000) return t("昨天");
  return new Intl.DateTimeFormat(getLocale(), { year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric', month: 'long', day: 'numeric' }).format(date);
}
function documentDate(value: string | null) {
  if (!value || Number.isNaN(Date.parse(value))) return t("暂无");
  const date = new Date(value);
  return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short' }).format(date);
}
function scheduleLabel(schedule: AgentScheduleSpec) {
  if (schedule.kind === 'daily') return t("每天 {0}", { 0: schedule.time });
  if (schedule.kind === 'once') return timestamp(schedule.runAt, schedule.timezone);
  const minutes = schedule.minutes;
  if (minutes % 1440 === 0) return t("每 {0} 天", { 0: minutes / 1440 });
  if (minutes % 60 === 0) return t("每 {0} 小时", { 0: minutes / 60 });
  return t("每 {0} 分钟", { 0: minutes });
}
function countLabel(value: number) { return new Intl.NumberFormat(getLocale()).format(value); }
function StatusIcon({ status }: { status: AgentActivityStatus }) {
  useLocale();
  if (status === 'completed') return <CheckCircle size={18} />;
  if (status === 'failed') return <WarningCircle size={18} />;
  if (status === 'waiting_approval') return <ShieldCheck size={18} />;
  if (status === 'cancelled') return <X size={18} />;
  return <Clock size={18} />;
}
function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  useLocale();
  return <div className="agent-detail-empty"><div className="agent-detail-empty-icon">{icon}</div><h3>{title}</h3><p>{children}</p>{action}</div>;
}
function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  useLocale();
  return <RequestError className="agent-detail-error" message={t(message)} icon={<WarningCircle size={17} />}>{onRetry && <button type="button" onClick={onRetry}>{t("重试")}</button>}</RequestError>;
}
function MoreButton({ total, shown, onMore }: { total: number; shown: number; onMore: () => void }) {
  useLocale();
  return total > shown ? <button className="agent-detail-more" type="button" onClick={onMore}>{t("加载更多")}{" "}<span>{tr("还有 {0} 条", { 0: countLabel(total - shown) })}</span><CaretDown size={14} /></button> : null;
}

export function AgentDetailsPanel({ principal, viewerId, connected, conversationId, tab, onTabChange: setTab, revision, isFriend, requestPending, onClose, onEditProfile, onChat, onAdd, onMutated }: AgentDetailsPanelProps) {
  useLocale();
  const own = principal.ownerId === viewerId;
  const panel = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(typeof document === 'undefined' ? null : document.activeElement as HTMLElement);
  const scope = `${viewerId}:${principal.id}`;
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [saved, setSaved] = useState<{ scope: string; workspace: AgentWorkspace } | null>(null);
  const workspaceData = saved?.scope === scope && own ? saved.workspace : null;
  const approvals = useAgentApprovals(principal.id, viewerId);
  const [loading, setLoading] = useState(own);
  const workspace = workspaceData ?? (loading && own ? skeletonWorkspace : null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const fetching = useRef(false);
  const requestGeneration = useRef(0);
  const isMobile = useCompactLayout();
  const live = useRef(true);
  const [shown, setShown] = useState(LIST_BATCH);
  const [editDocument, setEditDocument] = useState<{ field: IdentityField; value: string; revision: number } | null>(null);
  const [editSchedule, setEditSchedule] = useState<AgentSchedule | 'new' | null>(null);
  const [recordDetail, setRecordDetail] = useState<RecordDetail | null>(null);
  const [dirty, setDirty] = useState(false);
  const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
  const [deleteScheduleId, setDeleteScheduleId] = useState<string | null>(null);
  const uniqueId = useId();
  const path = `/agents/${encodeURIComponent(principal.id)}`;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const refresh = useCallback(async (visible = false) => {
    if (!own || fetching.current || pending.current) return;
    fetching.current = true;
    if (visible) setLoading(true);
    const requestScope = scope;
    const generation = requestGeneration.current;
    try {
      const result = await request<AgentWorkspace>(`${path}/workspace?actorId=${encodeURIComponent(viewerId)}`);
      if (live.current && currentScope.current === requestScope && requestGeneration.current === generation) { setSaved({ scope: requestScope, workspace: result }); setError(''); }
    } catch (cause) {
      if (live.current && currentScope.current === requestScope && requestGeneration.current === generation) setError(userFacingError(cause, t("伙伴的记录暂时打不开，请稍后再试。")));
    } finally {
      fetching.current = false;
      if (live.current && currentScope.current === requestScope) setLoading(false);
    }
  }, [own, path, scope, viewerId]);

  useEffect(() => {
    live.current = true;
    panel.current?.focus();
    return () => { live.current = false; if (returnFocus.current?.isConnected) returnFocus.current.focus(); };
  }, []);
  useEffect(() => { void refresh(true); }, [refresh]);
  useEffect(() => { if (revision !== undefined) void refresh(); }, [revision, refresh]);
  useEffect(() => {
    if (!recordDetail || !workspace) return;
    const records = recordDetail.kind === 'activity' ? workspace.activities : recordDetail.kind === 'approval' ? workspace.approvals : workspace.schedules;
    if (!records.some(item => item.id === recordDetail.id)) setRecordDetail(null);
  }, [recordDetail, workspace]);
  useEffect(() => {
    if (!own) return;
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(update, 5000);
    document.addEventListener('visibilitychange', update);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', update); };
  }, [own, refresh]);

  function navigate(action: () => void) {
    if (pending.current) return;
    if (dirty) { setDiscardAction(() => action); return; }
    action();
  }
  function clearEditor() { setEditDocument(null); setEditSchedule(null); setDirty(false); setDiscardAction(null); setError(''); }
  async function mutate(suffix: string, body: object, method = 'POST') {
    if (pending.current || !own) return false;
    pending.current = true; requestGeneration.current++; setBusy(true); setError('');
    const requestScope = scope;
    try {
      const result = await request<AgentWorkspace>(`${path}${suffix}`, { ...body, actorId: viewerId }, method);
      if (!live.current || currentScope.current !== requestScope) return false;
      setSaved({ scope: requestScope, workspace: result });
      onMutated?.();
      return true;
    } catch (cause) {
      if (live.current && currentScope.current === requestScope) {
        setError(cause instanceof ApiRequestError && cause.code === 'REVISION_CONFLICT'
          ? t("内容已在另一处更新。你的修改仍保留，请载入最新内容后再试。")
          : userFacingError(cause, t("这次修改没有保存，请稍后再试。")));
        if (cause instanceof ApiRequestError && cause.status === 409) {
          try {
            const latest = await request<AgentWorkspace>(`${path}/workspace?actorId=${encodeURIComponent(viewerId)}`);
            if (live.current && currentScope.current === requestScope) setSaved({ scope: requestScope, workspace: latest });
          } catch { /* Keep the original conflict and the user's draft. */ }
        }
      }
      return false;
    } finally {
      pending.current = false;
      if (live.current && currentScope.current === requestScope) setBusy(false);
    }
  }
  async function publicAction(action: () => void | Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { await action(); }
    catch (cause) { if (live.current) setError(userFacingError(cause, t("暂时无法开始聊天，请稍后再试。"))); }
    finally { pending.current = false; if (live.current) setBusy(false); }
  }
  function openDocument(field: IdentityField) {
    if (!workspace) return;
    setEditDocument({ field, value: workspace.identity[field], revision: workspace.identity.revision });
    setError('');
  }
  const pendingApprovals = own ? approvals?.pending.length ?? 0 : 0;
  const approvalService = approvals?.pending.every(item => item.kind === 'mail.send') ? 'Gmail' : approvals?.pending.every(item => item.kind !== 'mail.send') ? t("Google 日历") : 'Google';
  const editing = editDocument !== null || editSchedule !== null;
  const editorTitle = editDocument ? t(DOCUMENTS[editDocument.field].title) : editSchedule === 'new' ? t("新建定时任务") : t("编辑定时任务");
  const discardNotice = discardAction && <div className="agent-detail-discard" role="alert"><p>{t("放弃尚未保存的修改？")}</p><div><button type="button" className="agent-detail-button" onClick={() => setDiscardAction(null)}>{t("继续编辑")}</button><button type="button" className="agent-detail-button danger" onClick={() => { const action = discardAction; setDirty(false); setDiscardAction(null); action(); }}>{t("放弃修改")}</button></div></div>;

  const content = <aside ref={panel} tabIndex={-1} className="agent-details-panel" aria-label={t("{0} 的伙伴详情", { 0: principal.name })} onKeyDown={event => {
    if (event.key === 'Tab' && isMobile && !editing && !recordDetail && !event.defaultPrevented) {
      const targets = Array.from(panel.current?.querySelectorAll<HTMLElement>('button, input, textarea, select, a[href], summary, [tabindex]') ?? []).filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && !element.closest('[inert]') && element.getClientRects().length > 0);
      const first = targets[0], last = targets[targets.length - 1];
      if (!first) { event.preventDefault(); panel.current?.focus(); }
      else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) { event.preventDefault(); first.focus(); }
    }
    if (event.key === 'Escape' && !editing && !recordDetail && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); navigate(() => editing ? clearEditor() : closeRef.current()); }
  }}>
    <div className="agent-detail-topbar"><button type="button" className="agent-detail-icon" aria-label={t("关闭伙伴详情")} title={t("关闭")} onClick={() => navigate(onClose)}><X size={20} /></button></div>
    <header className="agent-detail-profile">
      <div className="agent-detail-avatar"><Avatar principal={principal} size={100} conversationId={conversationId} />{own && <button type="button" className="agent-detail-avatar-edit" aria-label={t("编辑伙伴外观和名字")} title={t("编辑伙伴外观和名字")} onClick={() => navigate(onEditProfile)}><PencilSimple size={16} /></button>}</div>
      <h2>{principal.name}</h2>
      {pendingApprovals > 0 ? <span className="agent-detail-review-status"><Info size={15} weight="fill" aria-hidden="true" />{t("需要审核 ·")}{" "}{approvalService}</span> : <AgentPresence principal={principal} />}
    </header>
    {own && <div className="agent-detail-tabs" role="tablist" aria-label={t("伙伴详情栏目")}>{TABS.map((item, index) => {
      const Icon = item.icon;
      return <button key={item.id} id={`${uniqueId}-${item.id}`} role="tab" type="button" tabIndex={tab === item.id ? 0 : -1} aria-selected={tab === item.id} aria-controls={`${uniqueId}-content`} aria-label={t(item.label)} title={t(item.label)} className={tab === item.id ? 'selected' : ''} onClick={() => navigate(() => { clearEditor(); setTab(item.id); setShown(LIST_BATCH); })} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
        navigate(() => { clearEditor(); setTab(TABS[next].id); setShown(LIST_BATCH); document.getElementById(`${uniqueId}-${TABS[next].id}`)?.focus(); });
      }}><Icon size={19} />{item.id === 'approvals' && pendingApprovals > 0 && <span className="agent-detail-tab-dot" aria-label={t("{0} 项待确认", { 0: pendingApprovals })} />}</button>;
    })}</div>}
    <div className="agent-detail-scroll" id={`${uniqueId}-content`} role={own ? 'tabpanel' : undefined} aria-labelledby={own ? `${uniqueId}-${tab}` : undefined}>
      {error && !editing && !recordDetail && <ErrorNotice message={t(error)} onRetry={() => void refresh(true)} />}
      {!editing && discardNotice}
      {!own ? <div className="agent-detail-public"><p>{principal.bio || t("每一次聊天，都是新的开始。")}</p>{!!principal.capabilities?.length && <div className="agent-detail-capabilities">{principal.capabilities.map(item => <span key={item}>{item}</span>)}</div>}{isFriend ? <button type="button" className="agent-detail-button primary full-width" disabled={busy} onClick={() => void publicAction(onChat)}>{t("聊一聊")}</button> : <button type="button" className="agent-detail-button primary full-width" disabled={busy || requestPending || !onAdd} onClick={() => onAdd && void publicAction(onAdd)}><UserPlus size={17} />{requestPending ? t("等待主人同意") : t("添加伙伴")}</button>}</div>

      : !workspace ? <EmptyState icon={<WarningCircle size={24} />} title={t("暂时无法读取记录")}>{t("请检查连接后重试。")}</EmptyState>
      : <Skeleton active={loading && !workspaceData}>
        {tab === 'upcoming' && <div className="agent-detail-section-heading"><h3>{t(TABS.find(item => item.id === tab)!.label)}</h3><button type="button" className="agent-detail-icon" aria-label={t("新建定时任务")} title={t("新建定时任务")} disabled={busy} onClick={() => { setEditSchedule('new'); setError(''); }}><Plus size={18} /></button></div>}
        {tab === 'activity' ? <>{workspace.activities.length ? <div className="agent-detail-timeline">{workspace.activities.slice(0, shown).map((item, index, items) => <div key={item.id}>{(index === 0 || dayLabel(items[index - 1].createdAt) !== dayLabel(item.createdAt)) && <h4 className="agent-detail-day">{dayLabel(item.createdAt)}</h4>}<ActivityRow item={item} onOpen={() => setRecordDetail({ kind: 'activity', id: item.id })} /></div>)}<MoreButton total={workspace.activities.length} shown={shown} onMore={() => setShown(value => value + LIST_BATCH)} /></div> : <EmptyState icon={<ListBullets size={24} />} title={t("还没有动态")}>{t("完成的任务、重要进展和需要你处理的事情会出现在这里。")}</EmptyState>}</>
          : tab === 'approvals' ? <AgentPlatformPanel agentId={principal.id} viewerId={viewerId} section="approvals" />
          : tab === 'upcoming' ? <>{workspace.schedules.length ? <div className="agent-detail-records">{workspace.schedules.slice(0, shown).map(item => <ScheduleRow key={item.id} item={item} onOpen={() => setRecordDetail({ kind: 'schedule', id: item.id })} busy={busy} confirmingDelete={deleteScheduleId === item.id} onEdit={() => { setEditSchedule(item); setError(''); }} onToggle={() => mutate(`/schedules/${encodeURIComponent(item.id)}`, { revision: item.revision, status: item.status === 'active' ? 'paused' : 'active' }, 'PATCH')} onRun={() => mutate(`/schedules/${encodeURIComponent(item.id)}/run`, { revision: item.revision })} onDelete={() => setDeleteScheduleId(item.id)} onCancelDelete={() => setDeleteScheduleId(null)} onConfirmDelete={async () => { if (await mutate(`/schedules/${encodeURIComponent(item.id)}`, { revision: item.revision }, 'DELETE')) setDeleteScheduleId(null); }} />)}<MoreButton total={workspace.schedules.length} shown={shown} onMore={() => setShown(value => value + LIST_BATCH)} /></div> : <EmptyState icon={<CalendarBlank size={24} />} title={t("把想做的事交给时间")}>{t("设一个提醒，或让伙伴定期陪你回顾。任务会在指定时间开始。")}</EmptyState>}{!workspace.schedules.length && <button type="button" className="agent-detail-button primary full-width" onClick={() => setEditSchedule('new')}><Plus size={17} />{t("新建定时任务")}</button>}</>
          : tab === 'tools' ? <><AgentProactivityPanel agentId={principal.id} viewerId={viewerId} /><AgentToolsWorkspace workspace={workspace} agentId={principal.id} viewerId={viewerId} busy={busy} onDeleteFile={(id, revision) => mutate(`/files/${encodeURIComponent(id)}`, { revision }, 'DELETE')} /></>
          : <div className="agent-detail-identity">
              <div className="agent-detail-personality">
                <div><h4>{principal.name}</h4><p>{principal.bio}</p></div>
                <button type="button" className="agent-detail-icon" title={t("编辑主提示词")} aria-label={t("编辑主提示词")} onClick={() => openDocument('mainPrompt')}><PencilSimple size={17} /></button>
              </div>
              <div className="agent-document-grid">{(['soul', 'memory'] as const).map(field =>
                <button key={field} type="button" className={`agent-document-card ${field}`} onClick={() => openDocument(field)}>
                  <span className="agent-document-title">{t(DOCUMENTS[field].title)}</span>
                  <span className="agent-document-description">{t("请谨慎访问")}</span>
                  <span className="agent-document-footer"><time>{documentDate(field === 'memory' ? workspace.identity.memoryUpdatedAt : workspace.identity.updatedAt)}</time><Heart size={21} weight="fill" aria-hidden="true" /></span>
                </button>
              )}</div>
            </div>}
      </Skeleton>}
    </div>
  </aside>;
  return <>
    {isMobile ? <Modal title={t("{0} 的伙伴详情", { 0: principal.name })} className="agent-profile-sheet" header={<></>} onClose={() => navigate(onClose)}>{content}</Modal> : content}
    {own && workspace && editing && createPortal(<Modal title={editorTitle} className="agent-editor-dialog" onClose={() => navigate(clearEditor)}>
      {error && <ErrorNotice message={t(error)} />}
      {discardNotice}
        {editDocument ? <IdentityEditor field={editDocument.field} initialValue={editDocument.value} initialRevision={editDocument.revision} latest={workspace.identity} busy={busy} onDirty={setDirty} onReload={() => { const field = editDocument.field; setEditDocument({ field, value: workspace.identity[field], revision: workspace.identity.revision }); setDirty(false); setError(''); }} onSave={async value => { if (await mutate('/identity', { revision: editDocument.revision, [editDocument.field]: value }, 'PATCH')) clearEditor(); }} />
          : editSchedule ? <ScheduleEditor key={editSchedule === 'new' ? 'new' : `${editSchedule.id}:${editSchedule.revision}`} schedule={editSchedule === 'new' ? undefined : editSchedule} busy={busy} latest={editSchedule === 'new' ? undefined : workspace.schedules.find(item => item.id === editSchedule.id)} onDirty={setDirty} onReload={next => { setEditSchedule(next); setDirty(false); setError(''); }} onSave={async input => { const suffix = editSchedule === 'new' ? '/schedules' : `/schedules/${encodeURIComponent(editSchedule.id)}`; const body = editSchedule === 'new' ? input : { ...input, revision: editSchedule.revision, ...(editSchedule.status === 'completed' ? { status: 'active' } : {}) }; if (await mutate(suffix, body, editSchedule === 'new' ? 'POST' : 'PATCH')) clearEditor(); }} />
          : null}
    </Modal>, document.body)}
    {own && workspace && recordDetail && <RecordDetailModal detail={recordDetail} workspace={workspace} busy={busy} error={t(error)} onClose={() => { setRecordDetail(null); setError(''); }} onDecide={(id, decision) => mutate(`/approvals/${encodeURIComponent(id)}`, { decision })} />}
  </>;
}

function ActivityRow({ item, onOpen }: { item: AgentActivityRecord; onOpen: () => void }) {
  useLocale();
  return <button type="button" className={`agent-activity-row ${item.status}`} onClick={onOpen} aria-haspopup="dialog"><span className="agent-record-icon"><StatusIcon status={item.status} /></span><span className="agent-record-copy"><strong>{item.title}</strong><span>{item.summary || t(ACTIVITY_STATUS[item.status])}</span><time dateTime={item.createdAt}>{new Intl.DateTimeFormat(getLocale(), { hour: 'numeric', minute: '2-digit' }).format(new Date(item.createdAt))}</time></span></button>;
}
function ApprovalRow({ item, onOpen }: { item: AgentApproval; onOpen: () => void }) {
  useLocale();
  const pending = item.status === 'pending' && Date.parse(item.expiresAt) > Date.now();
  const status = item.status === 'pending' && !pending ? 'expired' : item.status;
  return <article className={`agent-approval-card ${pending ? 'is-pending' : ''}`}><header><span className="agent-record-icon"><ShieldCheck size={18} /></span><div><h4>{item.title}</h4><span className={`agent-detail-badge ${status}`}>{t(APPROVAL_STATUS[status])}</span></div></header><p>{item.summary}</p><button type="button" className="agent-record-open" onClick={onOpen} aria-haspopup="dialog">{t("查看具体操作")}{" "}<ArrowUpRight size={15} /></button><small>{pending ? t("请于 {0} 前确认", { 0: timestamp(item.expiresAt) }) : `${t(APPROVAL_STATUS[status])} · ${timestamp(item.decidedAt ?? item.createdAt)}`}</small></article>;
}
function RecordDetailModal({ detail, workspace, busy, error, onClose, onDecide }: { detail: RecordDetail; workspace: AgentWorkspace; busy: boolean; error: string; onClose: () => void; onDecide: (id: string, decision: 'approved' | 'rejected') => Promise<boolean> }) {
  useLocale();
  const approvalContent = useRef<HTMLDivElement>(null);
  async function decide(id: string, decision: 'approved' | 'rejected') {
    if (await onDecide(id, decision)) {
      // Decision buttons disappear after completion; keep keyboard focus in the dialog.
      approvalContent.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
    }
  }
  const activity = detail.kind === 'activity' ? workspace.activities.find(item => item.id === detail.id) : undefined;
  const approval = detail.kind === 'approval' ? workspace.approvals.find(item => item.id === detail.id) : undefined;
  const schedule = detail.kind === 'schedule' ? workspace.schedules.find(item => item.id === detail.id) : undefined;
  const item = activity || approval || schedule;
  if (!item) return null;
  const pendingApproval = approval?.status === 'pending' && Date.parse(approval.expiresAt) > Date.now();
  const approvalStatus = approval?.status === 'pending' && !pendingApproval ? 'expired' : approval?.status;
  return createPortal(<Modal title={item.title} className="agent-record-dialog" onClose={onClose}>
    {error && <ErrorNotice message={t(error)} />}
    {activity && <div className="agent-record-detail">
      <span className={`agent-detail-badge ${activity.status}`}><StatusIcon status={activity.status} />{t(ACTIVITY_STATUS[activity.status])}</span>
      <p className="agent-preserve-lines">{activity.summary || t("暂无补充说明。")}</p>
      <dl><dt>{t("创建时间")}</dt><dd>{timestamp(activity.createdAt)}</dd><dt>{t("最近更新")}</dt><dd>{timestamp(activity.updatedAt)}</dd></dl>
    </div>}
    {approval && <div ref={approvalContent} className="agent-record-detail">
      <span className={`agent-detail-badge ${approvalStatus}`}>{t(APPROVAL_STATUS[approvalStatus!])}</span>
      <p>{approval.summary}</p><h3>{approval.proposal.title}</h3><p className="agent-preserve-lines">{approval.proposal.prompt}</p>
      <dl><dt>{t("执行时间")}</dt><dd>{scheduleLabel(approval.proposal.schedule)}</dd><dt>{t("时区")}</dt><dd>{approval.proposal.schedule.timezone}</dd><dt>{t("执行范围")}</dt><dd>{t("你与伙伴的私聊")}</dd><dt>{pendingApproval ? t("确认期限") : t("最近更新")}</dt><dd>{timestamp(pendingApproval ? approval.expiresAt : approval.decidedAt ?? approval.createdAt)}</dd></dl>
      {pendingApproval && <div className="agent-approval-actions"><button type="button" className="agent-detail-button" disabled={busy} onClick={() => void decide(approval.id, 'rejected')}>{t("拒绝")}</button><button type="button" className="agent-detail-button primary" disabled={busy} onClick={() => void decide(approval.id, 'approved')}><Check size={16} />{t("允许此操作")}</button></div>}
    </div>}
    {schedule && <div className="agent-record-detail">
      <span className={`agent-detail-badge ${schedule.status}`}>{schedule.running ? t("正在进行") : schedule.status === 'active' ? t("已安排") : schedule.status === 'paused' ? t("已暂停") : t("已完成")}</span>
      <p className="agent-preserve-lines">{schedule.prompt}</p>
      <dl><dt>{t("执行时间")}</dt><dd>{scheduleLabel(schedule.schedule)}</dd><dt>{t("时区")}</dt><dd>{schedule.schedule.timezone}</dd>{schedule.status === 'active' && <><dt>{t("下次执行")}</dt><dd>{timestamp(schedule.nextRunAt, schedule.schedule.timezone)}</dd></>}{schedule.lastRunAt && <><dt>{t("上次执行")}</dt><dd>{timestamp(schedule.lastRunAt, schedule.schedule.timezone)}{schedule.lastRunStatus && ` · ${t(ACTIVITY_STATUS[schedule.lastRunStatus])}`}</dd></>}</dl>
    </div>}
  </Modal>, document.body);
}
function ScheduleRow({ item, onOpen, busy, confirmingDelete, onEdit, onToggle, onRun, onDelete, onCancelDelete, onConfirmDelete }: { item: AgentSchedule; onOpen: () => void; busy: boolean; confirmingDelete: boolean; onEdit: () => void; onToggle: () => Promise<boolean>; onRun: () => Promise<boolean>; onDelete: () => void; onCancelDelete: () => void; onConfirmDelete: () => Promise<void> }) {
  useLocale();
  return <article className="agent-schedule-card"><header><span className="agent-record-icon"><CalendarBlank size={18} /></span><div><h4>{item.title}</h4><span className={`agent-detail-badge ${item.status}`}>{item.running ? t("正在进行") : item.status === 'active' ? t("已安排") : item.status === 'paused' ? t("已暂停") : t("已完成")}</span></div></header><p>{scheduleLabel(item.schedule)}<span className="agent-detail-timezone">{item.schedule.timezone}</span></p>{item.status === 'active' && <p className="agent-detail-next-run">{tr("下次 · {0}", { 0: timestamp(item.nextRunAt, item.schedule.timezone) })}</p>}<button type="button" className="agent-record-open" onClick={onOpen} aria-haspopup="dialog">{t("任务内容")}{" "}<ArrowUpRight size={15} /></button>{confirmingDelete ? <div className="agent-schedule-delete"><p>{t("删除后将不再执行此任务。")}</p><div><button className="agent-detail-button" type="button" disabled={busy} onClick={onCancelDelete}>{t("保留")}</button><button className="agent-detail-button danger" type="button" disabled={busy} onClick={() => void onConfirmDelete()}>{t("删除任务")}</button></div></div> : <div className="agent-schedule-actions"><button type="button" className="agent-detail-icon" title={t("试运行（保留原安排）")} aria-label={t("试运行 {0}", { 0: item.title })} disabled={busy || item.running} onClick={() => void onRun()}><PlayCircle size={18} /></button><button type="button" className="agent-detail-icon" title={t("编辑任务")} aria-label={t("编辑 {0}", { 0: item.title })} disabled={busy || item.running} onClick={onEdit}><PencilSimple size={17} /></button>{item.status !== 'completed' && <button type="button" className="agent-detail-icon" title={item.status === 'active' ? t("暂停任务") : t("继续任务")} aria-label={`${item.status === 'active' ? t("暂停") : t("继续")} ${item.title}`} disabled={busy || item.running} onClick={() => void onToggle()}>{item.status === 'active' ? <Pause size={17} /> : <Play size={17} />}</button>}<button type="button" className="agent-detail-icon" title={t("删除任务")} aria-label={t("删除 {0}", { 0: item.title })} disabled={busy || item.running} onClick={onDelete}><Trash size={17} /></button></div>}</article>;
}

function IdentityEditor({ field, initialValue, initialRevision, latest, busy, onDirty, onReload, onSave }: { field: IdentityField; initialValue: string; initialRevision: number; latest: AgentIdentity; busy: boolean; onDirty: (value: boolean) => void; onReload: () => void; onSave: (value: string) => Promise<void> }) {
  useLocale();
  const [viewLatest, setViewLatest] = useState(false);
  const [value, setValue] = useState(initialValue);
  useEffect(() => { setValue(initialValue); }, [initialValue, initialRevision]);
  const config = DOCUMENTS[field];
  const changed = value !== initialValue;
  const conflict = latest.revision !== initialRevision;
  const count = Array.from(value).length;
  return <form className="agent-detail-form" onSubmit={event => { event.preventDefault(); if (!busy && changed && !conflict && count <= config.limit) void onSave(value); }}><p className="agent-detail-description">{t(config.description)}</p><label className="agent-detail-field"><span className="visually-hidden">{t(config.title)}</span><textarea disabled={busy} autoFocus rows={14} value={value} maxLength={config.limit} placeholder={t(config.empty)} onChange={event => { setValue(event.target.value); onDirty(event.target.value !== initialValue); }} /></label><div className="agent-detail-editor-meta"><small>{tr("更新于 {0}", { 0: timestamp(field === 'memory' ? latest.memoryUpdatedAt : latest.updatedAt) })}</small><span>{countLabel(count)} / {countLabel(config.limit)}</span></div>{conflict && <div className="agent-detail-conflict" role="status"><p>{t("已有更新版本。你的修改保留在上方，可先复制留存，再载入最新内容。")}</p><button type="button" className="agent-record-open" onClick={() => setViewLatest(true)} aria-haspopup="dialog">{t("查看最新内容")}{" "}<ArrowUpRight size={15} /></button>{viewLatest && createPortal(<Modal title={t("最新{0}", { 0: t(config.title) })} className="agent-record-dialog" onClose={() => setViewLatest(false)}><p className="agent-preserve-lines">{latest[field] || t("内容为空。")}</p></Modal>, document.body)}<button type="button" className="agent-detail-button" onClick={onReload}><ArrowClockwise size={16} />{t("载入最新内容")}</button></div>}<button type="submit" className="agent-detail-button primary full-width modal-footer-action" disabled={busy || !changed || conflict || count > config.limit}>{busy ? t("正在保存…") : t("保存修改")}</button></form>;
}
function localDateTime(value?: string, zone = timeZone()) {
  const date = value ? new Date(value) : new Date(Date.now() + 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}
// Resolve a wall-clock value in the selected IANA zone and reject nonexistent DST times.
function zonedInstant(wall: string, zone: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(wall);
  if (!match) throw new Error(t("请选择执行时间。"));
  const target = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5]);
  let result = target;
  for (let i = 0; i < 4; i++) {
    const rendered = localDateTime(new Date(result).toISOString(), zone);
    const actual = Date.parse(`${rendered}:00Z`);
    const delta = target - actual;
    result += delta;
    if (!delta) break;
  }
  if (localDateTime(new Date(result).toISOString(), zone) !== wall) throw new Error(t("这个时间在所选时区不存在，请换一个时间。"));
  return new Date(result).toISOString();
}
function ScheduleEditor({ schedule, latest, busy, onDirty, onReload, onSave }: { schedule?: AgentSchedule; latest?: AgentSchedule; busy: boolean; onDirty: (value: boolean) => void; onReload: (value: AgentSchedule) => void; onSave: (value: AgentScheduleInput) => Promise<void> }) {
  useLocale();
  const [title, setTitle] = useState(schedule?.title ?? '');
  const [prompt, setPrompt] = useState(schedule?.prompt ?? '');
  const [kind, setKind] = useState<AgentScheduleSpec['kind']>(schedule?.schedule.kind ?? 'once');
  const [zone, setZone] = useState(schedule?.schedule.timezone ?? timeZone());
  const [minutes, setMinutes] = useState(schedule?.schedule.kind === 'interval' ? String(schedule.schedule.minutes) : '60');
  const [at, setAt] = useState(localDateTime(schedule?.schedule.kind === 'once' ? schedule.schedule.runAt : undefined, schedule?.schedule.timezone));
  const [daily, setDaily] = useState(schedule?.schedule.kind === 'daily' ? schedule.schedule.time : '09:00');
  const [error, setError] = useState('');
  const initialRevision = useRef(schedule?.revision);
  const conflict = !!schedule && (!latest || latest.revision !== initialRevision.current);
  const valid = title.trim().length > 0 && prompt.trim().length > 0 && zone.trim().length > 0;
  function change() { onDirty(true); setError(''); }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!valid || busy || conflict) return;
    try {
      const timezone = zone.trim();
      new Intl.DateTimeFormat(getLocale(), { timeZone: timezone }).format();
      let next: AgentScheduleSpec;
      if (kind === 'once') {
        const runAt = zonedInstant(at, timezone);
        if (Date.parse(runAt) <= Date.now()) throw new Error(t("请选择一个未来的时间。"));
        next = { kind, runAt, timezone };
      } else if (kind === 'daily') {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(daily)) throw new Error(t("请选择每天执行的时间。"));
        next = { kind, time: daily, timezone };
      } else {
        const every = Number(minutes);
        if (!Number.isInteger(every) || every < 1 || every > 10080) throw new Error(t("间隔请填写 1 至 10080 分钟。"));
        next = { kind, minutes: every, timezone };
      }
      await onSave({ title: title.trim(), prompt: prompt.trim(), schedule: next });
    } catch (cause) { setError(cause instanceof RangeError ? t("请填写有效时区，例如 Asia/Shanghai。") : cause instanceof Error ? cause.message : t("请检查任务内容和执行时间。")); }
  }
  return <form className="agent-detail-form" onSubmit={event => void save(event)}><label className="agent-detail-field"><span>{t("任务名称")}</span><input disabled={busy} autoFocus value={title} maxLength={80} placeholder={t("例如：每天回顾学习进度")} onChange={event => { setTitle(event.target.value); change(); }} /></label><label className="agent-detail-field"><span>{t("让伙伴做什么")}</span><textarea disabled={busy} value={prompt} rows={5} maxLength={4000} placeholder={t("写下到时需要伙伴做的事…")} onChange={event => { setPrompt(event.target.value); change(); }} /></label><label className="agent-detail-field"><span>{t("重复方式")}</span><FilledSelect<AgentScheduleSpec["kind"]> aria-label={t("重复方式")} disabled={busy} value={kind} onChange={value => { setKind(value); change(); }} options={[{ value: "once", label: t("仅一次") }, { value: "daily", label: t("每天") }, { value: "interval", label: t("固定间隔") }]} /></label>{kind === 'once' ? <label className="agent-detail-field"><span>{t("执行时间")}</span><input disabled={busy} type="datetime-local" value={at} onChange={event => { setAt(event.target.value); change(); }} /></label> : kind === 'daily' ? <label className="agent-detail-field"><span>{t("每天几点")}</span><input disabled={busy} type="time" value={daily} onChange={event => { setDaily(event.target.value); change(); }} /></label> : <label className="agent-detail-field"><span>{t("间隔（分钟）")}</span><input disabled={busy} type="number" min={1} max={10080} step={1} value={minutes} onChange={event => { setMinutes(event.target.value); change(); }} /></label>}<label className="agent-detail-field"><span>{t("执行时区")}</span><input disabled={busy} value={zone} list="agent-timezones" spellCheck={false} onChange={event => { setZone(event.target.value); change(); }} /><datalist id="agent-timezones"><option value="Asia/Shanghai" /><option value="Asia/Tokyo" /><option value="Europe/London" /><option value="America/New_York" /><option value="America/Los_Angeles" /><option value="UTC" /></datalist></label><p className="agent-detail-description">{t("按此时区安排执行，需要 Mewa 服务持续运行。伙伴可使用已启用的查询工具，并把结果发到你的私聊；不会修改记忆、文件或再创建任务。")}</p>{error && <ErrorNotice message={t(error)} />}{conflict && <div className="agent-detail-conflict" role="status"><p>{latest ? t("任务已在另一处更新，请载入最新内容后再编辑。") : t("这个任务已被删除。你填写的内容仍保留在上方。")}</p>{latest && <button type="button" className="agent-detail-button" onClick={() => onReload(latest)}>{t("载入最新内容")}</button>}</div>}<button type="submit" className="agent-detail-button primary full-width modal-footer-action" disabled={!valid || busy || conflict}>{busy ? t("正在保存…") : schedule?.status === 'completed' ? t("重新安排任务") : schedule ? t("保存任务") : t("创建任务")}</button></form>;
}
