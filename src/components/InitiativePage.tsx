import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { skeletonIdeas, skeletonGoals } from "./loading-placeholders";
import { useCallback, useEffect, useRef, useState, type ReactNode, type CSSProperties } from 'react';
import Dropdown from 'antd/es/dropdown';
import { ArrowUpRight, MoreHorizontal, ChevronRight, Heart, UsersRound, DollarSign, BriefcaseBusiness, Palette, Laptop, SquareCheck, Circle, WandSparkles, ThumbsUp, ThumbsDown, FileText, CheckCircle2, PanelLeft } from 'lucide-react';
import { ideaComponents, type AgentIdea, type GoalItem } from '../initiative-types';
import type { IdeaCard, GoalCard, ListPage } from '../list-types';
import { goalGroups } from '../lib/goal-presentation';
import type { Bootstrap, Principal, Conversation } from '../types';
import { ApiRequestError, isQueryCancelled, request, userFacingError } from '../lib/client';
import { pollWhenVisible } from '../lib/query-cache-polling';
import { getLocale, t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { appRouter } from '../lib/app-route';
import { Modal } from './Modal';
import { useCompactLayout } from '../lib/use-compact-layout';
import { useMotionPresence } from '../lib/use-motion-presence';
import { Avatar } from './Avatar';
import './initiative.css';

type View = 'ideas' | 'goals';
export type InitiativeChatSession = { conversation: Conversation; title: string; startMessageId?: string };
type Props = { view: View; actorId: string; data: Bootstrap; onOpenChat(id: string): Promise<void>;
  threadId?: string;
  startChat(agentId: string, title: string, message?: string, requestId?: string, options?: { purpose?: 'goal' | 'task'; category?: string; conversation?: Conversation }): Promise<InitiativeChatSession>;
  renderChat(session: InitiativeChatSession, onClose: () => void): ReactNode };
type MenuItem = { label: string; onClick(): void; disabled?: boolean; icon?: ReactNode; divider?: boolean };
const labels: Record<GoalItem['status'], string> = { active: '进行中', waiting: '等待下一次检查', paused: '已暂停', blocked: '需要帮助', completed: '已完成', cancelled: '已取消' };
const date = (value: string) => new Date(value).toLocaleString(getLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const categories = [
  { label: '健康', icon: Heart, hint: '例如：根据我的时间和已有装备，安排每周运动计划' },
  { label: '人际关系', icon: UsersRound, hint: '例如：为一次久违的见面准备邀请草稿和时间安排' },
  { label: '金融', icon: DollarSign, hint: '例如：整理我提供的订阅账单，找出可以减少的支出' },
  { label: '职业', icon: BriefcaseBusiness, hint: '例如：研究一个工作方向，整理所需技能和行动计划' },
  { label: '兴趣', icon: Palette, hint: '例如：为想学的兴趣安排一个循序渐进的练习计划' },
  { label: '效率提升', icon: Laptop, hint: '例如：整理项目资料，做一份容易查找的目录' },
  { label: '其他', icon: SquareCheck, hint: '告诉伙伴你想完成什么，以及怎样才算完成' },
];
const ideaGroups: Record<AgentIdea['category'], string> = { work: '效率提升', life: '生活', learning: '学习与兴趣', relationships: '人际关系', other: '其他' };
function MoreMenu({ label, items, placement = 'bottomRight' }: { label: string; items: MenuItem[]; placement?: 'bottomLeft' | 'bottomRight' }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const compact = useCompactLayout();
  if (compact) return <>
    <button ref={trigger} className="initiative-more" aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><MoreHorizontal size={21} /></button>
    {open && <Modal title={label} className="mobile-action-sheet" onClose={() => setOpen(false)}><div className="sheet-actions">{items.map((item, index) => <button key={index} disabled={item.disabled} className={item.divider ? 'sheet-action-divider' : ''} onClick={() => { setOpen(false); item.onClick(); }}>{item.icon}<span>{item.label}</span></button>)}</div></Modal>}
  </>;
  return <Dropdown placement={placement} trigger={['click']} open={open} onOpenChange={setOpen} autoFocus
    getPopupContainer={node => node.closest<HTMLElement>('[role="dialog"]') ?? document.body}
    classNames={{ root: 'initiative-menu' }}
    menu={{ items: items.flatMap((item, key) => [
      ...(item.divider ? [{ type: 'divider' as const, key: `divider-${key}` }] : []),
      { key: String(key), label: item.label, icon: item.icon, disabled: item.disabled, onClick: () => { setOpen(false); trigger.current?.focus(); item.onClick(); } },
    ]), onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); setOpen(false); trigger.current?.focus(); } } }}>
    <button ref={trigger} className="initiative-more" aria-label={label} aria-haspopup="menu" aria-expanded={open}><MoreHorizontal size={19} /></button>
  </Dropdown>;
}

export function InitiativePage(props: Props) {
  useLocale();
  const agents = props.data.principals.filter(p => p.kind === 'agent' && p.ownerId === props.actorId);
  const [selected, setSelected] = useState(agents[0]?.id ?? '');
  const agent = agents.find(p => p.id === selected) ?? agents[0];
  const [session, setSession] = useState<InitiativeChatSession | null>(null);
  const [chatVisible, setChatVisible] = useState(false);
  const [width, setWidth] = useState(50);
  const [chatError, setChatError] = useState('');
  const [chatPending, setChatPending] = useState(false);
  const chatLock = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const alive = useRef(true), scope = useRef(agent?.id);
  scope.current = agent?.id;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!props.threadId) { setChatVisible(false); return; }
    const conversation = props.data.conversations.find(c => c.id === props.threadId && c.thread && c.ownerId === props.actorId);
    if (conversation) { setSelected(conversation.memberIds.find(id => id !== props.actorId)!); setSession({ conversation, title: conversation.name }); setChatVisible(true); }
  }, [props.threadId, props.data.conversations, props.actorId]);
  const closeChat = () => { setChatVisible(false); appRouter().navigate({ view: props.view }); };
  async function startChat(agentId: string, title: string, message?: string, requestId?: string, options?: Parameters<Props['startChat']>[4]) {
    if (chatLock.current) throw new Error(t('正在开始…'));
    chatLock.current = true; setChatPending(true); setChatError('');
    try {
      const next = await props.startChat(agentId, title, message, requestId, options);
      if (alive.current && scope.current === agentId) { setSession(next); setChatVisible(true); appRouter().navigate({ view: props.view, threadId: next.conversation.id }); }
      return next;
    } finally { chatLock.current = false; if (alive.current) setChatPending(false); }
  }
  const split = chatVisible && !!session;
  return <div ref={root} className={`initiative-workspace ${split ? 'is-split' : ''}`} style={{ '--initiative-chat-width': `${width}%` } as CSSProperties}>
    {split && <>
      <section className="initiative-chat-panel" aria-label={t('目标聊天')}>
        {props.renderChat(session, closeChat)}
      </section>
      <div className="initiative-divider" role="separator" aria-label={t('调整面板大小')} aria-orientation="vertical" tabIndex={0} aria-valuemin={35} aria-valuemax={65} aria-valuenow={width}
        onKeyDown={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) { e.preventDefault(); setWidth(w => e.key === 'Home' ? 35 : e.key === 'End' ? 65 : Math.max(35, Math.min(65, w + (e.key === 'ArrowLeft' ? -2 : 2)))); } }}
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); e.preventDefault(); }}
        onPointerMove={e => { if (!e.currentTarget.hasPointerCapture(e.pointerId)) return; const bounds = root.current!.getBoundingClientRect(); setWidth(Math.max(35, Math.min(65, (e.clientX - bounds.left) / bounds.width * 100))); }}
        onPointerUp={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }} />
    </>}
    <main className={`initiative-page initiative-page--${props.view}`}>
      {agent && <button className="initiative-panel-toggle initiative-more" disabled={chatPending} aria-label={t(split ? '最大化' : '打开并排聊天')} title={t(split ? '最大化' : '打开并排聊天')}
        onClick={() => { if (split) closeChat(); else if (session) { setChatVisible(true); appRouter().navigate({ view: props.view, threadId: session.conversation.id }); } else void startChat(agent.id, agent.name).catch(e => { if (alive.current) setChatError(userFacingError(e, t('暂时没能开始，请检查后重试。'))); }); }}><PanelLeft size={20} strokeWidth={1.5} /></button>}
      <div className="initiative-content">
        {chatError && <RequestError as="p" className="initiative-error" message={chatError} />}
        <header className="initiative-heading"><h1>{props.view === 'ideas' ? t('点子') : t('目标')}</h1>
          {agent && agents.length > 1 && <label className="initiative-agent"><Avatar principal={agent} size={28} />
            <select aria-label={t('选择伙伴')} value={agent.id} onChange={e => { setSelected(e.target.value); setSession(null); closeChat(); }}>{agents.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
        </header>
        {agent ? <InitiativeContent key={`${props.actorId}:${agent.id}:${props.view}`} {...props} startChat={startChat} agent={agent} /> : <p className="initiative-empty">{t('先认识你的 AI 伙伴，再一起想想下一步。')}</p>}
      </div>
    </main>
  </div>;
}

function InitiativeContent({ view, actorId, agent, data, startChat, onOpenChat }: Props & { agent: Principal }) {
  const [ideas, setIdeas] = useState<(AgentIdea | IdeaCard)[]>([]);
  const [attention, setAttention] = useState<import('../initiative-types').IdeaAttention>();
  const [goals, setGoals] = useState<(GoalItem | GoalCard)[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [creating, setCreating] = useState<(typeof categories)[number] | null>(null);
  const [history, setHistory] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null), [loadingMore, setLoadingMore] = useState(false);
  const listVersion = useRef<string | undefined>(undefined), listScope = useRef('');
  const lock = useRef(false), generation = useRef(0), alive = useRef(true);
  const reading = useRef<number | null>(null), controller = useRef<AbortController | null>(null), needsRefresh = useRef(false);
  const createRequest = useRef<{ category: string; id: string } | null>(null);
  const [notice, setNotice] = useState('');
  const base = `/agents/${encodeURIComponent(agent.id)}`;
  const load = useCallback(async () => {
    if (reading.current === generation.current) return;
    const version = ++generation.current;
    reading.current = version;
    try {
      const result = await request<ListPage<AgentIdea | IdeaCard | GoalItem | GoalCard> & { attention?: import('../initiative-types').IdeaAttention }>(`${base}/${view === 'ideas' ? 'ideas' : 'work'}?actorId=${encodeURIComponent(actorId)}&limit=20${view === 'goals' ? `&overview=true&history=${history}` : ''}`, undefined, 'GET', { signal: controller.current?.signal });
      if (!alive.current || version !== generation.current) return;
      const scope = `${actorId}:${base}:${view}:${history}`;
      const unchanged = result.contentVersion && listVersion.current === result.contentVersion && listScope.current === scope;
      if (view === 'ideas') { if (!unchanged) setIdeas(result.items as (AgentIdea | IdeaCard)[]); setAttention(result.attention); } else if (!unchanged) setGoals(result.items as (GoalItem | GoalCard)[]);
      if (!unchanged) setNextCursor(result.nextCursor ?? null);
      listVersion.current = result.contentVersion; listScope.current = scope;
      setError('');
    } catch (cause) { if (alive.current && version === generation.current && !isQueryCancelled(cause)) setError(userFacingError(cause, t('暂时没能加载，请重试。'))); }
    finally {
      if (reading.current === version) reading.current = null;
      if (alive.current && version === generation.current) {
        setLoading(false);
        if (needsRefresh.current && !lock.current && !document.hidden) { needsRefresh.current = false; void load(); }
      }
    }
  }, [actorId, base, view, history]);
  useEffect(() => {
    alive.current = true; controller.current = new AbortController();
    const stop = pollWhenVisible(() => { if (!lock.current) return load(); }, 30_000);
    return () => { alive.current = false; generation.current++; controller.current?.abort(); stop(); };
  }, [load]);
  const lastSavedMessage = data.messages.filter(m => !m.generating && !m.deletedAt).at(-1)?.id;
  const observedMessage = useRef(lastSavedMessage);
  useEffect(() => {
    if (observedMessage.current === lastSavedMessage) return;
    observedMessage.current = lastSavedMessage;
    if (!document.hidden && !lock.current) {
      if (reading.current === generation.current) needsRefresh.current = true;
      else void load();
    }
  }, [lastSavedMessage, load]);
  async function run(action: () => Promise<unknown>) {
    if (lock.current) return false;
    lock.current = true; generation.current++; setPending(true); setError('');
    try { await action(); if (alive.current) await load(); return true; }
    catch (cause) { if (alive.current) { const conflict = cause instanceof ApiRequestError && cause.status === 409; if (conflict) await load(); if (alive.current) setError(conflict ? t('内容已有更新，已刷新。请检查后重试。') : userFacingError(cause, t('暂时没能完成，请再试一次。'))); } return false; }
    finally { lock.current = false; if (alive.current) setPending(false); }
  }
  async function loadMore() {
    if (!nextCursor || loadingMore || reading.current !== null || lock.current) return;
    const version = generation.current; reading.current = version; setLoadingMore(true);
    let stale = false;
    try {
      const result = await request<ListPage<IdeaCard | GoalCard>>(`${base}/${view === 'ideas' ? 'ideas' : 'work'}?actorId=${encodeURIComponent(actorId)}&limit=20&cursor=${encodeURIComponent(nextCursor)}${view === 'goals' ? `&overview=true&history=${history}` : ''}`, undefined, 'GET', { signal: controller.current?.signal });
      if (!alive.current || version !== generation.current) return;
      if (view === 'ideas') setIdeas(items => [...new Map([...items, ...result.items as IdeaCard[]].map(item => [item.id, item])).values()]);
      else setGoals(items => [...new Map([...items, ...result.items as GoalCard[]].map(item => [item.id, item])).values()]);
      setNextCursor(result.nextCursor); setError('');
    } catch (cause) {
      if (alive.current && version === generation.current && !isQueryCancelled(cause)) {
        stale = cause instanceof ApiRequestError && cause.code === 'PAGE_STALE';
        if (!stale) setError(userFacingError(cause, t('暂时没能加载，请重试。')));
      }
    } finally {
      if (reading.current === version) reading.current = null;
      if (alive.current) { setLoadingMore(false); if (stale) await load(); }
    }
  }
  async function startGoal() {
    if (!creating) return;
    const category = creating.label;
    if (createRequest.current?.category !== category) createRequest.current = { category, id: crypto.randomUUID() };
    const success = await run(() => startChat(agent.id, t('设定{0}目标', { 0: t(category) }), t('我想设定一个{0}目标', { 0: t(category) }), createRequest.current!.id, { purpose: 'goal', category: t(category) }));
    if (success && alive.current) { setCreating(null); createRequest.current = null; }
  }
  const visibleIdeas = loading ? skeletonIdeas : ideas;
  const reviewIdeas = () => run(async () => {
    await request(`${base}/ideas/refresh`, { actorId, requestId: crypto.randomUUID() });
    if (alive.current) setNotice('');
  });
  const attentionMessage = attention?.status === 'credits' ? '积分不足，点子整理正在等待额度恢复。'
    : attention?.status === 'paused' ? '主动关注已暂停，恢复后会继续整理点子。'
    : attention?.status === 'unavailable' ? '伙伴暂时无法整理点子，请稍后再试。'
    : attention?.status === 'reviewing' ? '正在回顾聊过的事，合适的点子会出现在这里。' : '';
  const canReview = attention?.status === 'ready';
  const groups = goalGroups(loading ? skeletonGoals : goals, history);
  const updateGoal = (goal: GoalItem | GoalCard, input: Record<string, unknown>) => run(() => {
    if (!goal.schedule) return request(`${base}/work/${encodeURIComponent(goal.id)}`, { actorId, revision: goal.revision, ...input }, 'PATCH');
    const { action, title, instruction } = input;
    const patch = action === 'edit' ? { title, prompt: instruction }
      : action === 'pause' || action === 'resume' ? { status: action === 'pause' ? 'paused' : 'active' }
      : action === 'cancel' ? {} : { action };
    return request(`${base}/schedules/${encodeURIComponent(goal.schedule.id)}`, { actorId, revision: goal.schedule.revision, ...patch }, action === 'cancel' ? 'DELETE' : 'PATCH');
  });
  return <>
    {view === 'ideas' && !loading && ideas.length > 0 && <div className="initiative-page-menu"><MoreMenu label={t('点子选项')} items={[
      { label: t('回顾聊过的事'), disabled: pending || !canReview, onClick: () => void reviewIdeas() },
    ]} /></div>}
    {view === 'goals' && <div className="initiative-page-menu"><MoreMenu label={t('目标选项')} items={[
      { label: t(history ? '显示进行中的目标' : '显示已结束的目标'), onClick: () => setHistory(!history) },
      { label: t('创建目标'), onClick: () => setCreating(categories.at(-1)!) },
    ]} /></div>}
    {notice && <p className="initiative-notice" role="status">{notice}</p>}
    {error && <RequestError className="initiative-error" message={error}><button disabled={pending} onClick={() => void load()}>{t('重新加载')}</button></RequestError>}
    {view === 'ideas' ? <Skeleton active={loading}>
      {!loading && attentionMessage && <p className="initiative-notice" role="status">{t(attentionMessage)}</p>}
      {!loading && !ideas.length && !error && <div className="initiative-empty"><h2>{t('好点子，来自对你的了解')}</h2><p>{t('伙伴会把聊过的目标、兴趣和未完成的事串起来，持续整理有依据的建议。你不用一直发消息；有值得及时知道的进展，它会来告诉你。')}</p>
        {canReview && <button className="initiative-text-button" disabled={pending} onClick={() => void reviewIdeas()}>{t('回顾聊过的事')}<ArrowUpRight size={16} /></button>}
        {attention?.status === 'new' && <button className="initiative-text-button" disabled={pending} onClick={() => void run(() => onOpenChat(agent.id))}>{t('和伙伴聊聊')}<ArrowUpRight size={16} /></button>}
      </div>}
      {Object.entries(ideaGroups).map(([category, label]) => {
        const items = visibleIdeas.filter(idea => idea.category === category); if (!items.length) return null;
        return <section className="initiative-idea-group" aria-label={t(label)} key={category}>
          <h2 className="initiative-section-heading">{t(label)}</h2>
          {items.map(idea => <IdeaRow key={idea.id} idea={idea} pending={pending} reveal={!loading}
            loadDetail={signal => request<{ item: AgentIdea }>(`${base}/ideas/${encodeURIComponent(idea.id)}?actorId=${encodeURIComponent(actorId)}`, undefined, 'GET', { signal }).then(result => result.item)}
            onAccept={ids => run(async () => {
              const result = await request<{ conversation: Conversation }>(`${base}/ideas/${encodeURIComponent(idea.id)}/accept`, { actorId, revision: idea.revision, componentIds: ids });
              setNotice(t('已开始，可在目标中查看进展。'));
              await startChat(agent.id, idea.title, undefined, undefined, { conversation: result.conversation });
            })}
            onMoreLike={() => run(async () => { await request(`${base}/ideas/${encodeURIComponent(idea.id)}/more-like`, { actorId, revision: idea.revision }); setNotice(t('已记住你的偏好，之后会优先留意类似内容。')); })}
            onDismiss={() => run(() => request(`${base}/ideas/${encodeURIComponent(idea.id)}/dismiss`, { actorId, revision: idea.revision }))} />)}
        </section>;
      })}
    </Skeleton> : <>
      {!loading && !groups.length && !error && <p className="initiative-goals-intro">{t('选择一个类别，告诉伙伴你想达成什么。我们会一起制定计划，并随进展调整。')}</p>}
      {history && groups.length > 0 && <p className="initiative-history-label">{t('已结束')}</p>}
      {groups.map(group => <section key={group.kind} className={`initiative-goal-group initiative-goal-group--${group.kind}`} aria-label={t(group.kind === 'tracking' ? '追踪' : '目标')}>
      <h2 className={`initiative-section-heading initiative-group-heading ${history ? 'is-history' : ''}`}><span className="initiative-group-dot" aria-hidden="true"><Circle size={9} fill="currentColor" /></span>{t(group.kind === 'tracking' ? '追踪' : '目标')}</h2>
      <Skeleton active={loading}><div className="initiative-list">{group.items.map(goal => <GoalRow key={goal.id} goal={goal} pending={pending}
        loadDetail={signal => request<{ item: GoalItem }>(`${base}/work/${encodeURIComponent(goal.id)}?actorId=${encodeURIComponent(actorId)}&overview=true`, undefined, 'GET', { signal }).then(result => result.item)}
        onChat={() => { const conversation = data.conversations.find(c => c.id === goal.conversationId); if (conversation?.thread) void run(() => startChat(agent.id, goal.title, undefined, undefined, { conversation })); else void run(() => onOpenChat(agent.id)); }}
        onUpdate={input => updateGoal(goal, input)} />)}</div></Skeleton>
      </section>)}
      <section className="initiative-create" aria-label={t('创建目标')}><h2 className="initiative-section-heading">{t('创建目标')}</h2>
        {categories.map(category => <button key={category.label} className="initiative-category" aria-haspopup="dialog" onClick={() => { setCreating(category); setError(''); }}><category.icon size={24} strokeWidth={1.5} /><span>{t(category.label)}</span><ChevronRight size={18} strokeWidth={1.5} /></button>)}
      </section>
    </>}
    {nextCursor && <button className="initiative-text-button" disabled={pending || loadingMore} onClick={() => void loadMore()}>{t(loadingMore ? '正在加载…' : '显示更多')}</button>}
    {creating && <Modal title={t('创建{0}目标', { 0: t(creating.label) })} className="initiative-modal initiative-goal-intro" onClose={() => { if (!pending) setCreating(null); }}>
      <p>{t('在独立旁聊中，告诉伙伴你想达成什么。先保存目标和可执行的第一步，细节可以边做边调整。')}</p>
      {error && <RequestError as="p" className="initiative-error" message={error} />}
      <button className="initiative-start modal-footer-action" disabled={pending} onClick={() => void startGoal()}><WandSparkles size={17} />{t(pending ? '正在开始…' : '开始吧')}</button>
    </Modal>}
  </>;
}

function GoalForm({ goal, hint, pending, onSave, onCancel }: { goal?: GoalItem; hint?: string; pending: boolean; onSave(title: string, instruction: string): Promise<unknown>; onCancel(): void }) {
  const [title, setTitle] = useState(goal?.title ?? ''), [instruction, setInstruction] = useState(goal?.instruction ?? '');
  return <form className="initiative-form" onSubmit={e => { e.preventDefault(); if (title.trim() && instruction.trim() && !pending) void onSave(title.trim(), instruction.trim()); }}>
    <label>{t('目标名称')}<input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>
    <label>{t('你期待什么结果')}<textarea required maxLength={6000} rows={4} placeholder={hint} value={instruction} onChange={e => setInstruction(e.target.value)} /></label>
    <p>{t('写清范围和完成标准。发送邮件、购买等操作仍需按原有规则确认。')}</p>
    <div className="initiative-actions"><button className="button primary" disabled={pending || !title.trim() || !instruction.trim()} type="submit">{pending ? t('保存中…') : goal ? t('保存') : t('开始目标')}</button><button className="button secondary" disabled={pending} type="button" onClick={onCancel}>{t('取消')}</button></div>
  </form>;
}

function useListDetail<T extends { id: string; revision: number }>(card: { id: string; revision: number }, initial: T | undefined, loader: (signal: AbortSignal) => Promise<T>) {
  const [saved, setSaved] = useState<T | undefined>(initial), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const alive = useRef(true), controller = useRef<AbortController | undefined>(undefined), pending = useRef<Promise<T> | undefined>(undefined);
  const scope = `${card.id}:${card.revision}`, current = useRef(scope); current.current = scope;
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); }; }, []);
  useEffect(() => { controller.current?.abort(); pending.current = undefined; setLoading(false); setError(''); }, [scope]);
  const detail = initial ?? (saved?.id === card.id && saved.revision >= card.revision ? saved : undefined);
  const ensure = async () => {
    if (detail) return detail;
    if (pending.current) return pending.current;
    const reading = new AbortController(); controller.current = reading; setLoading(true); setError('');
    const work = loader(reading.signal).then(result => {
      if (alive.current && current.current === scope && !reading.signal.aborted) setSaved(result);
      return result;
    }).catch(cause => { if (alive.current && current.current === scope && !isQueryCancelled(cause)) setError(userFacingError(cause, t('详情暂时无法加载，请重试。'))); throw cause; })
      .finally(() => { if (pending.current === work) { pending.current = undefined; if (alive.current && current.current === scope) setLoading(false); } });
    pending.current = work; return work;
  };
  return { detail, loading, error, ensure };
}

function IdeaRow({ idea: card, loadDetail, pending, reveal, onAccept, onDismiss, onMoreLike }: { idea: AgentIdea | IdeaCard; loadDetail(signal: AbortSignal): Promise<AgentIdea>; pending: boolean; reveal: boolean; onAccept(ids: string[]): Promise<boolean>; onDismiss(): Promise<boolean>; onMoreLike(): Promise<boolean> }) {
  const details = useListDetail(card, 'nextStep' in card ? card : undefined, loadDetail);
  const idea = details.detail ?? card;
  const row = useRef<HTMLElement>(null);
  const arrival = useMotionPresence(reveal, row, '--panel-close-dur');
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const components = details.detail ? ideaComponents(details.detail) : [];
  useEffect(() => { if (open) void details.ensure().catch(() => {}); }, [open, card.id, card.revision]);
  const componentSignature = JSON.stringify(components);
  useEffect(() => { setSelected((JSON.parse(componentSignature) as ReturnType<typeof ideaComponents>).map(c => c.id)); }, [componentSignature]);
  const icon = /监控|关注|检查|monitor|watch/i.test(idea.title) ? 'other' : /想法|选择|沟通|invite|idea/i.test(idea.title) ? 'relationships' : idea.category;
  async function accept(ids?: string[]) { try { const detail = await details.ensure(); if (await onAccept(ids ?? ideaComponents(detail).map(component => component.id))) setOpen(false); else setError(t('暂时没能开始，请检查后重试。')); } catch { setOpen(true); } }
  const menu = (inDialog: boolean): MenuItem[] => [
    { label: t('立即开始'), icon: <WandSparkles size={16} />, disabled: pending || details.loading || inDialog && !selected.length, onClick: () => void accept(inDialog ? selected : undefined) },
    { label: t('更多类似内容'), icon: <ThumbsUp size={16} />, divider: true, disabled: pending || !!idea.moreLikeAt, onClick: () => void onMoreLike().then(ok => { if (!ok) setError(t('暂时没能完成，请再试一次。')); }) },
    { label: t('不感兴趣'), icon: <ThumbsDown size={16} />, disabled: pending, onClick: () => void onDismiss().then(ok => { if (!ok) setError(t('暂时没能完成，请再试一次。')); }) },
  ];
  return <article ref={row} className={`initiative-row initiative-idea-row${reveal ? ' t-panel-slide' : ''}`} data-open={arrival.entered}>
    <div className="initiative-row-main">
      <img className="initiative-idea-icon" src={`/initiative/${icon}.webp`} alt="" width={44} height={44} />
      <button className="initiative-row-open" aria-haspopup="dialog" aria-expanded={open} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); setError(''); }}><h3>{idea.title}</h3><p>{idea.summary}</p></button>
      <MoreMenu label={t('{0}的更多选项', { 0: idea.title })} items={menu(false)} />
    </div>
    <Modal open={open} title={idea.title} className="initiative-modal initiative-idea-modal" onClose={() => { if (!pending) setOpen(false); }}>
      <div className="initiative-modal-body">
        <p className="initiative-modal-summary">{idea.summary}</p>
        {details.loading && <p role="status">{t('正在加载…')}</p>}
        {details.error && <RequestError as="p" message={details.error}><button onClick={() => void details.ensure().catch(() => {})}>{t('重试')}</button></RequestError>}
        {details.detail && <h3>{t('包含哪些内容')}</h3>}
        <div className="initiative-bundle">{components.map(component => <label key={component.id} className="initiative-bundle-item">
          <span className="initiative-bundle-icon"><FileText size={21} strokeWidth={1.6} /></span>
          <span className="initiative-bundle-copy"><strong>{component.title}</strong><span>{component.description}</span></span>
          <input type="checkbox" aria-label={t('把{0}加入这个点子', { 0: component.title })} checked={selected.includes(component.id)} disabled={pending} onChange={e => setSelected(ids => e.target.checked ? [...ids, component.id] : ids.filter(id => id !== component.id))} />
          <CheckCircle2 className="initiative-bundle-check" size={18} aria-hidden="true" />
        </label>)}</div>
        {details.detail && <><h3>{t('如何运作')}</h3><p>{details.detail.howItWorks || details.detail.nextStep}</p></>}
        {selected.length < components.length && <p className="initiative-selection-note">{t('只会开始你勾选的内容。')}</p>}
        {idea.moreLikeAt && <p className="initiative-selection-note" role="status">{t('已记住你的偏好，之后会优先留意类似内容。')}</p>}
        {error && <RequestError as="p" className="initiative-error" message={error} />}
      </div>
      <footer className="initiative-modal-footer"><MoreMenu placement="bottomLeft" label={t('{0}的更多选项', { 0: idea.title })} items={menu(true)} />
        <button className="initiative-start" disabled={pending || details.loading || !selected.length} onClick={() => void accept(selected)}><WandSparkles size={17} />{t(pending ? '正在开始…' : '马上开始')}</button>
      </footer>
    </Modal>
  </article>;
}

function GoalRow({ goal: card, loadDetail, pending, onUpdate, onChat }: { goal: GoalItem | GoalCard; loadDetail(signal: AbortSignal): Promise<GoalItem>; pending: boolean; onChat(): void; onUpdate(input: Record<string, unknown>): Promise<boolean> }) {
  const [open, setOpen] = useState(false), [editing, setEditing] = useState(false);
  const details = useListDetail(card, 'instruction' in card ? card : undefined, loadDetail);
  const goal: GoalItem = details.detail ?? { ...card, instruction: '', taskHistory: [] };
  useEffect(() => { if (open) void details.ensure().catch(() => {}); }, [open, card.id, card.revision]);
  const terminal = ['completed', 'cancelled'].includes(goal.status);
  const state = t(labels[goal.status]);
  const upcoming = goal.schedule?.nextRunAt ? t('下次执行 {0}', { 0: date(goal.schedule.nextRunAt) }) : '';
  const summary = [upcoming, 'summary' in card ? card.summary : goal.lastOutcome || goal.reason].filter(Boolean).join(' · ') || goal.instruction;
  const toggleComplete = () => { void onUpdate({ action: goal.status === 'completed' ? 'reopen' : 'complete' }); };
  return <article className="initiative-row initiative-goal-row">
    <div className="initiative-row-main">
      <input className="initiative-checkbox" type="checkbox" checked={goal.status === 'completed'} disabled={goal.status === 'cancelled' || pending || !!goal.activeTaskId} aria-label={t(goal.status === 'completed' ? '恢复目标：{0}' : '把{0}标记为已完成', { 0: goal.title })} onChange={toggleComplete} />
      <button className="initiative-row-open" aria-haspopup="dialog" aria-expanded={open} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); }}><h3>{goal.title}</h3><p>{['active', 'waiting'].includes(goal.status) ? '' : `${state} · `}{summary}</p></button>
      <MoreMenu label={t('{0}的更多选项', { 0: goal.title })} items={[
        { label: t('查看目标与进展'), onClick: () => setOpen(!open) },
        { label: t('继续聊这个目标'), disabled: pending, onClick: onChat },
        ...(!terminal ? [
          { label: t(['paused', 'blocked'].includes(goal.status) ? '继续目标' : '暂停目标'), disabled: pending, onClick: () => void onUpdate({ action: ['paused', 'blocked'].includes(goal.status) ? 'resume' : 'pause' }) },
          { label: t('编辑'), disabled: pending || !!goal.activeTaskId, onClick: () => { setOpen(true); setEditing(true); } },
          { label: t('标记完成'), disabled: pending || !!goal.activeTaskId, onClick: toggleComplete },
          { label: t('取消目标'), disabled: pending, onClick: () => void onUpdate({ action: 'cancel' }) },
        ] : goal.status === 'completed' ? [{ label: t('恢复目标'), disabled: pending, onClick: toggleComplete }] : []),
      ]} />
    </div>
    <Modal open={open} title={goal.title} className="initiative-modal initiative-goal-modal" onClose={() => { if (!pending) { setOpen(false); setEditing(false); } }}><div className="initiative-detail">
      {details.loading && <p role="status">{t('正在加载…')}</p>}
      {details.error && <RequestError as="p" message={details.error}><button onClick={() => void details.ensure().catch(() => {})}>{t('重试')}</button></RequestError>}
      <p className="initiative-status">{state}</p><p>{goal.instruction}</p>{goal.reason && <p>{goal.reason}</p>}
      {goal.schedule && <section className="initiative-schedule-detail" aria-label={t('定时安排')}><h3>{t('定时安排')}</h3>
        <p>{goal.schedule.spec.kind === 'once' ? date(goal.schedule.spec.runAt) : goal.schedule.spec.kind === 'daily' ? t('每天 {0}', { 0: goal.schedule.spec.time }) : t('每 {0} 分钟', { 0: goal.schedule.spec.minutes })} · {goal.schedule.spec.timezone}</p>
        {upcoming && <p>{upcoming}</p>}
        {goal.schedule.lastRunAt && <p>{t('上次执行 {0}', { 0: date(goal.schedule.lastRunAt) })}{goal.schedule.lastRunStatus && ` · ${t(goal.schedule.lastRunStatus === 'completed' ? '已完成' : goal.schedule.lastRunStatus === 'failed' ? '遇到问题' : '已取消')}`}</p>}
      </section>}
      <button className="initiative-text-button" disabled={pending} onClick={() => { setOpen(false); onChat(); }}>{t('继续聊这个目标')}<ArrowUpRight size={16} /></button>
      {!!goal.acceptanceCriteria?.length && <><h3>{t('完成标准')}</h3><ul>{goal.acceptanceCriteria.map((value, i) => <li key={i}>{value}</li>)}</ul></>}
      {goal.completionEvidence && <><h3>{t('完成记录')}</h3><p>{goal.completionEvidence}</p></>}
      {!!goal.taskHistory.length && <><h3>{t('最近进展')}</h3><ul className="initiative-timeline">{goal.taskHistory.slice(-5).map(task => <li key={task.taskId} data-status={task.status}>{t('第 {0} 步', { 0: task.step })} · {t(task.status === 'completed' ? '已完成' : task.status === 'failed' ? '遇到问题' : task.status === 'cancelled' ? '已取消' : task.status === 'queued' ? '等待执行' : '进行中')}{(task.result || task.error) && <p>{(task.result || task.error)!.slice(0, 800)}</p>}</li>)}</ul></>}
      {editing && !terminal && details.detail && <GoalForm goal={goal} pending={pending} onCancel={() => setEditing(false)} onSave={async (title, instruction) => { if (await onUpdate({ action: 'edit', title, instruction })) setEditing(false); }} />}
      <small>{t('更新于 {0}', { 0: date(goal.updatedAt) })}</small>
    </div></Modal>
  </article>;
}
