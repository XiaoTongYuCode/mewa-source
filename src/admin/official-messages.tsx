import { UserAvatar } from "./UserAvatar";
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Inbox, Send, Search, RefreshCw, Paperclip } from 'lucide-react';
import { OfficialAvatar } from '../components/OfficialAvatar';
import { RequestError } from '../components/ConnectionBanner';
import { OFFICIAL_ID, type OfficialRecipients, type OfficialRecipient, type OfficialInbox, type OfficialConversation, type OfficialSendInput, type OfficialSendResult } from '../official-types';
import type { Message } from '../types';
import { api, ApiError, message } from './api';
import './official-messages.css';

const time = (at: string) => new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const attachmentUrl = (url: string) => url.startsWith('/api/attachments/') ? url.replace('/api/attachments/', '/api/billing-admin/official/attachments/') : undefined;

function Pagination({ page, total, pageSize, onChange }: { page: number; total: number; pageSize: number; onChange(page: number): void }) {
  return <div className="official-pagination"><span>共 {total} 位 · 第 {page} 页</span><button aria-label="上一页" disabled={page === 1} onClick={() => onChange(page - 1)}><ChevronLeft size={16} /></button><button aria-label="下一页" disabled={page * pageSize >= total} onClick={() => onChange(page + 1)}><ChevronRight size={16} /></button></div>;
}

export function OfficialMessages({ onExpired, onDirty }: { onExpired(): void; onDirty(value: boolean): void }) {
  const [tab, setTab] = useState<'inbox' | 'compose'>('inbox');
  const [search, setSearch] = useState(''), [query, setQuery] = useState(''), [page, setPage] = useState(1);
  const [recipients, setRecipients] = useState<OfficialRecipients | null>(null), [inbox, setInbox] = useState<OfficialInbox | null>(null);
  const [selected, setSelected] = useState<Record<string, OfficialRecipient>>({}), [audience, setAudience] = useState<'selected' | 'all'>('selected');
  const [ownerId, setOwnerId] = useState(''), [thread, setThread] = useState<OfficialConversation | null>(null);
  const [draft, setDraft] = useState(''), [reply, setReply] = useState(''), [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false), [loadingHistory, setLoadingHistory] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('');
  const [refresh, setRefresh] = useState(0);
  const inFlight = useRef(false), receipt = useRef<{ key: string; requestId: string } | null>(null), tail = useRef<HTMLDivElement>(null);
  const fail = useCallback((cause: unknown) => { if (cause instanceof ApiError && cause.status === 401) onExpired(); else setError(message(cause)); }, [onExpired]);
  useEffect(() => { onDirty(!!draft.trim() || !!reply.trim()); return () => onDirty(false); }, [draft, reply, onDirty]);
  useEffect(() => { const timer = window.setTimeout(() => { setQuery(search.trim()); setPage(1); }, 200); return () => clearTimeout(timer); }, [search]);
  useEffect(() => {
    if (tab === 'compose' && review) return;
    let active = true, running = false;
    const load = async () => {
      if (running || document.visibilityState === 'hidden') return;
      running = true;
      try {
        const params = new URLSearchParams({ search: query, page: String(page) });
        if (tab === 'compose') { const data = await api<OfficialRecipients>(`/official/recipients?${params}`); if (active) setRecipients(data); }
        else { const data = await api<OfficialInbox>(`/official/inbox?${params}`); if (active) setInbox(data); }
      } catch (cause) { if (active) fail(cause); }
      finally { running = false; }
    };
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    document.addEventListener('visibilitychange', load);
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [query, page, tab, review, refresh, fail]);
  useEffect(() => {
    if (!ownerId || tab !== 'inbox') return;
    let active = true, running = false;
    const load = async () => {
      if (running || document.visibilityState === 'hidden') return;
      running = true;
      try {
        const data = await api<OfficialConversation>(`/official/conversations/${encodeURIComponent(ownerId)}`);
        if (!active) return;
        setThread(previous => {
          if (!previous || previous.recipient.id !== ownerId) return data;
          const latest = new Map(data.messages.map(m => [m.id, m]));
          const merged = [...previous.messages.filter(m => !latest.has(m.id)), ...data.messages];
          return { ...data, messages: merged, hasMore: previous.messages.length > data.messages.length ? previous.hasMore : data.hasMore };
        });
        const unread = data.messages.some(m => m.senderId !== OFFICIAL_ID && !m.deletedAt && !m.readBy?.[OFFICIAL_ID]);
        if (unread && document.visibilityState === 'visible') {
          await api(`/official/conversations/${encodeURIComponent(ownerId)}/read`, { throughMessageId: data.messages.at(-1)!.id });
          if (active) setRefresh(n => n + 1);
        }
      } catch (cause) { if (active) fail(cause); }
      finally { running = false; }
    };
    void load();
    const timer = window.setInterval(() => void load(), 2500);
    document.addEventListener('visibilitychange', load);
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [ownerId, tab, refresh, fail]);
  const lastId = thread?.messages.at(-1)?.id;
  useEffect(() => { tail.current?.scrollIntoView({ block: 'nearest' }); }, [lastId]);
  const changeTab = (next: typeof tab) => { setTab(next); setSearch(''); setPage(1); setError(''); setReview(false); };
  const open = (id: string) => {
    if (id === ownerId) return;
    if (reply.trim() && !window.confirm('切换会话会丢弃未发送的回复，继续吗？')) return;
    setOwnerId(id); setThread(null); setReply(''); setError(''); setSuccess('');
  };
  const count = audience === 'all' ? recipients?.allTotal ?? 0 : Object.keys(selected).length;
  async function send(input: Omit<OfficialSendInput, 'requestId'>, isReply = false) {
    if (inFlight.current) return;
    const key = JSON.stringify(input);
    if (receipt.current?.key !== key) receipt.current = { key, requestId: crypto.randomUUID() };
    inFlight.current = true; setBusy(true); setError(''); setSuccess('');
    try {
      const result = await api<OfficialSendResult>('/official/send', { ...input, requestId: receipt.current.requestId });
      receipt.current = null;
      setSuccess(isReply ? '回复已送达' : `已发送给 ${result.count} 位用户`);
      if (isReply) setReply(''); else { setDraft(''); setReview(false); setSelected({}); }
      setRefresh(n => n + 1);
    } catch (cause) { if (cause instanceof ApiError && cause.status === 409) setReview(false); fail(cause); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function moreHistory() {
    if (!thread || loadingHistory) return;
    const id = ownerId;
    setLoadingHistory(true);
    try {
      const data = await api<OfficialConversation>(`/official/conversations/${encodeURIComponent(id)}?before=${encodeURIComponent(thread.messages[0].id)}`);
      setThread(previous => previous?.recipient.id === id ? { ...previous, hasMore: data.hasMore, messages: [...data.messages, ...previous.messages.filter(m => !data.messages.some(old => old.id === m.id))] } : previous);
    } catch (cause) { fail(cause); }
    finally { setLoadingHistory(false); }
  }
  function bubble(m: Message) {
    const official = m.senderId === OFFICIAL_ID;
    const url = m.attachment && attachmentUrl(m.attachment.url);
    return <article key={m.id} className={`official-message ${official ? 'from-official' : 'from-user'}`}>
      {official ? <OfficialAvatar size={30} /> : <UserAvatar user={thread?.recipient ?? { id: m.senderId, name: "?" }} className="official-person-avatar" />}
      <div><div className="official-message-meta"><strong>{official ? 'Mewa 官方' : thread?.recipient.name}</strong><time dateTime={m.createdAt}>{time(m.createdAt)}</time></div>
        <div className="official-message-bubble">{m.deletedAt ? <em>这条消息已删除</em> : <>{m.text && <p>{m.text}</p>}{url && <a className="official-attachment" href={url} target="_blank" rel="noreferrer"><Paperclip size={14} />{m.attachment!.name}</a>}</>}</div>
        {official && !m.deletedAt && <small className="official-read">{m.readBy?.[thread!.recipient.id] ? '已读' : '已送达'}</small>}
      </div>
    </article>;
  }
  return <section className="official-page">
    <header className="page-heading"><div><h1>官方消息</h1><p>把消息送到用户身边，也听听他们的声音</p></div><div className="official-sender"><OfficialAvatar size={36} /><span>Mewa 官方<small>以官方身份发送</small></span></div></header>
    <div className="official-tabs" role="tablist" aria-label="官方消息功能"><button role="tab" aria-selected={tab === 'inbox'} disabled={busy} onClick={() => changeTab('inbox')}><Inbox size={17} />收件箱{inbox?.unread ? <span className="official-count">{inbox.unread}</span> : null}</button><button role="tab" aria-selected={tab === 'compose'} disabled={busy} onClick={() => changeTab('compose')}><Send size={17} />发送消息</button><button className="official-refresh" aria-label="刷新官方消息" onClick={() => setRefresh(n => n + 1)}><RefreshCw size={16} /></button></div>
    {error && <RequestError className="error-banner" message={error} />}
    {success && <div className="success-banner" role="status"><Check size={17} />{success}</div>}
    {tab === 'compose' ? <div className="official-compose">
      <section className="official-card official-audience"><header><h2>收件人</h2><span>{count ? `已选 ${count} 位` : '选一位，或多选几位'}</span></header>
        <fieldset disabled={busy || review} className="official-modes"><legend className="sr-only">发送范围</legend><label><input type="radio" name="audience" value="selected" checked={audience === 'selected'} onChange={() => setAudience('selected')} />选择用户</label><label><input type="radio" name="audience" value="all" checked={audience === 'all'} onChange={() => setAudience('all')} />全部用户 <small>{recipients?.allTotal ?? '—'}</small></label></fieldset>
        {audience === 'all' ? <div className="official-all"><Send size={24} /><strong>向全部 {recipients?.allTotal ?? '—'} 位用户发送</strong><p>每个人都会在自己的「Mewa 官方」会话中收到这条消息</p><small>包括尚未完善资料的已注册账号</small></div> : <>
          <label className="official-search"><Search size={17} /><input aria-label="搜索收件人" placeholder="搜索昵称、邮箱或手机号" value={search} disabled={busy || review} onChange={e => setSearch(e.target.value)} /></label>
          <div className="official-recipient-tools"><label><input type="checkbox" aria-label="全选本页用户" disabled={busy || review || !recipients?.recipients.length} checked={!!recipients?.recipients.length && recipients.recipients.every(p => !!selected[p.id])} onChange={e => { const checked = e.target.checked; setSelected(previous => { const next = { ...previous }; for (const p of recipients?.recipients ?? []) { if (checked) next[p.id] = p; else delete next[p.id]; } return next; }); }} />全选本页</label><button disabled={busy || review || !count} onClick={() => setSelected({})}>清空选择</button></div>
          <div className="official-recipients">{recipients ? recipients.recipients.length ? recipients.recipients.map(p => <label key={p.id} className={selected[p.id] ? 'selected' : ''}><input type="checkbox" aria-label={`选择 ${p.name}`} checked={!!selected[p.id]} disabled={busy || review} onChange={e => { const checked = e.target.checked; setSelected(previous => { const next = { ...previous }; if (checked) next[p.id] = p; else delete next[p.id]; return next; }); }} /><UserAvatar user={p} className="official-person-avatar" /><span><strong>{p.name}</strong><small>{p.account}</small></span>{!p.onboarded && <em>待完善资料</em>}</label>) : <p className="official-empty">没有找到匹配的用户</p> : <p className="official-empty">正在载入用户…</p>}</div>
          {recipients && <Pagination {...recipients} onChange={setPage} />}
        </>}
      </section>
      <section className="official-card official-editor"><header><h2>写一条消息</h2><span>用户可以直接回复</span></header><label htmlFor="official-draft" className="sr-only">官方消息正文</label><textarea id="official-draft" placeholder="想和大家说点什么？" rows={9} maxLength={8000} value={draft} disabled={busy || review} onChange={e => { setDraft(e.target.value); setSuccess(''); }} /><div className="official-character-count">{draft.length} / 8000</div>
        {review ? <div className="official-review"><h3>确认发送给{audience === 'all' ? '全部' : ''} {count} 位用户</h3><p>{audience === 'all' ? '每位用户都会收到一条独立消息' : Object.values(selected).map(p => p.name).join('、')}</p><div className="official-preview"><OfficialAvatar size={30} /><p>{draft.trim()}</p></div><div className="official-actions"><button className="secondary" disabled={busy} onClick={() => setReview(false)}>返回编辑</button><button className="primary" disabled={busy || !count} onClick={() => void send({ text: draft.trim(), audience, ...(audience === 'all' ? { audienceVersion: recipients!.audienceVersion } : { recipientIds: Object.keys(selected).sort() }) })}>{busy ? '正在发送…' : '确认发送'}<Send size={16} /></button></div></div> : <div className="official-actions"><span>以「Mewa 官方」身份发送</span><button className="primary" disabled={busy || !count || !draft.trim()} onClick={() => { setError(''); setReview(true); }}>预览并发送<Send size={16} /></button></div>}
      </section>
    </div> : <div className={`official-inbox ${ownerId ? 'has-conversation' : ''}`}>
      <aside className="official-inbox-list"><label className="official-search"><Search size={17} /><input aria-label="搜索会话" placeholder="搜索用户" value={search} onChange={e => setSearch(e.target.value)} /></label><div className="official-thread-list">{inbox ? inbox.threads.length ? inbox.threads.map(t => <button key={t.recipient.id} aria-current={ownerId === t.recipient.id ? 'true' : undefined} disabled={busy} onClick={() => open(t.recipient.id)}><UserAvatar user={t.recipient} className="official-person-avatar" /><span className="official-thread-copy"><strong>{t.recipient.name}</strong><small>{t.lastMessage?.text || '还没有消息'}</small></span><span className="official-thread-status">{t.lastMessage && <time>{time(t.lastMessage.createdAt)}</time>}{t.unread > 0 && <b>{t.unread}</b>}</span></button>) : <p className="official-empty">这里还没有会话<br />发条消息，打个招呼吧</p> : <p className="official-empty">正在载入会话…</p>}</div>{inbox && <Pagination {...inbox} onChange={setPage} />}</aside>
      <section className="official-conversation" aria-label="官方会话回复">{thread && ownerId ? <><header><button className="official-back" aria-label="返回收件箱" disabled={busy} onClick={() => setOwnerId('')}><ArrowLeft size={18} /></button><div><h2>{thread.recipient.name}</h2><small>{thread.recipient.account}</small></div><span>以 Mewa 官方回复</span></header><div className="official-timeline">{thread.hasMore && <button className="official-history" disabled={loadingHistory} onClick={() => void moreHistory()}>{loadingHistory ? '正在载入…' : '查看更早的消息'}</button>}{thread.messages.map(bubble)}<div ref={tail} /></div><form className="official-reply" onSubmit={e => { e.preventDefault(); if (reply.trim()) void send({ text: reply.trim(), audience: 'selected', recipientIds: [ownerId] }, true); }}><textarea aria-label="回复用户" placeholder={`回复 ${thread.recipient.name}…`} maxLength={8000} rows={3} value={reply} disabled={busy} onChange={e => setReply(e.target.value)} /><div><small>用户的消息会自动更新</small><button className="primary" disabled={busy || !reply.trim()} type="submit">{busy ? '正在回复…' : '发送回复'}<Send size={16} /></button></div></form></> : <div className="official-inbox-placeholder"><OfficialAvatar size={56} /><h2>{ownerId ? '正在打开会话…' : '每条留言，都值得被听见'}</h2><p>选择左侧会话，就能查看消息并回复</p></div>}</section>
    </div>}
  </section>;
}
