import { lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, DotsThree, MagnifyingGlass, Plus, Trash, X } from "@phosphor-icons/react";
import type { Conversation, Message } from "../types";
import { request, isQueryCancelled, userFacingError } from '../lib/client';
import type { ConversationSearchResult } from '../list-types';
import { sideChatMatchesSearch } from "../lib/companion-sidebar";
import { t } from "../lib/i18n";
import { useLocale } from "../lib/use-locale";
import { DeferredContent } from './DeferredContent';
import "./companion-sidebar.css";

const Dropdown = lazy(() => import('antd/es/dropdown'));

function SideChatRow({ chat, selected, badge, connected, available, onSelect, onDelete }: {
  chat: Conversation; selected: boolean; badge: ReactNode; connected: boolean; available: boolean;
  onSelect: (id: string) => void; onDelete: (chat: Conversation) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!available) setOpen(false); }, [available]);
  const title = chat.name === "新旁聊" ? t("新旁聊") : chat.name;
  const menuButton = (loading = false) => <button ref={trigger} className="icon-button companion-thread-more" aria-label={t('{0} 的更多旁聊操作', { 0: title })}
    aria-haspopup="menu" aria-expanded={open} disabled={deleting} aria-busy={loading || deleting} onClick={loading ? () => setOpen(true) : undefined}><DotsThree size={22} weight="bold" /></button>;
  return <div className="companion-thread-row" data-menu-open={open}>
    <button className="companion-chat-row" aria-current={selected ? "page" : undefined} title={title} onClick={() => onSelect(chat.id)}>
      <span>{title}</span>{badge}
    </button>
    {available ? <DeferredContent inline fallback={menuButton(true)}><Dropdown trigger={['click']} placement="bottomRight" autoFocus open={open && available} onOpenChange={setOpen}
      getPopupContainer={node => node.closest<HTMLElement>('[role="dialog"]') ?? document.body}
      classNames={{ root: 'companion-thread-menu' }} menu={{ items: [{ key: 'delete', label: t('删除'), icon: <Trash size={18} />, danger: true, disabled: !connected || deleting,
        onClick: () => {
          setOpen(false); setDeleting(true);
          void onDelete(chat).then(deleted => {
            if (!deleted) trigger.current?.focus();
          }).finally(() => setDeleting(false));
        } }], onKeyDown: event => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
          setOpen(false); trigger.current?.focus();
        }
      } }}>
      {menuButton()}
    </Dropdown></DeferredContent> : menuButton()}
  </div>;
}

export function CompanionSidebar({ remote, overview, open, showThreads = true, main, threads, messages, unread, activeId, connected, creating, onBack, onSelect, onCreate, onDelete }: {
  remote?: { actorId: string; revision?: number };
  overview: ReactNode;
  open: boolean;
  showThreads?: boolean;
  main?: Conversation;
  threads: Conversation[];
  messages: ReadonlyMap<string, Message[]>;
  unread: ReadonlyMap<string, number>;
  activeId?: string;
  connected: boolean;
  creating: boolean;
  onBack: () => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onDelete: (chat: Conversation) => Promise<boolean>;
}) {
  useLocale();
  const [search, setSearch] = useState("");
  const overviewRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(false);
  const menuOpen = showThreads && open;
  const query=search.trim();
  const searchScope=`${remote?.actorId ?? ''}:${main?.id ?? ''}:${query}`;
  const [searchResult,setSearchResult]=useState<{scope:string;result?:ConversationSearchResult;loading:boolean;error:string}>({scope:'',loading:false,error:''});
  useEffect(()=>{
    if(!remote || !main || !menuOpen || !query) return;
    const controller=new AbortController();setSearchResult({scope:searchScope,loading:true,error:''});
    const timer=setTimeout(()=>{void request<ConversationSearchResult>(`/conversations/search?actorId=${encodeURIComponent(remote.actorId)}&parentId=${encodeURIComponent(main.id)}&q=${encodeURIComponent(query)}`,undefined,'GET',{signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted)setSearchResult({scope:searchScope,result,loading:false,error:''})})
      .catch(error=>{if(!controller.signal.aborted&&!isQueryCancelled(error))setSearchResult({scope:searchScope,loading:false,error:userFacingError(error,t('搜索暂时不可用，请重试。'))})});},200);
    return()=>{clearTimeout(timer);controller.abort()};
  },[remote?.actorId,remote?.revision,main?.id,menuOpen,query,searchScope]);
  const resolvedSearch=searchResult.scope===searchScope?searchResult:undefined;
  const matchedIds=useMemo(()=>new Set(resolvedSearch?.result?.conversationIds??[]),[resolvedSearch?.result]);
  useLayoutEffect(() => {
    if (menuOpen) backRef.current?.focus({ preventScroll: true });
    else if (wasOpen.current) {
      setSearch("");
      const target = overviewRef.current?.querySelector<HTMLElement>('[data-own-companion="true"]')
        ?? overviewRef.current?.querySelector<HTMLElement>('button:not(:disabled), input');
      target?.focus({ preventScroll: true });
    }
    wasOpen.current = menuOpen;
  }, [menuOpen]);
  const visibleThreads = useMemo(() => threads
    .filter(chat => remote && query && resolvedSearch?.result ? matchedIds.has(chat.id) : sideChatMatchesSearch(chat, messages.get(chat.id) ?? [], search))
    .sort((a, b) => {
      const latest = (chat: Conversation) => messages.get(chat.id)?.filter(message => !message.deletedAt && !message.generating).at(-1)?.createdAt ?? chat.createdAt;
      return latest(b).localeCompare(latest(a));
    }), [threads, messages, search, matchedIds, remote, query, resolvedSearch?.result]);
  const badge = (id: string) => {
    const count = unread.get(id) ?? 0;
    return count > 0 ? <b className="unread-count" aria-label={t("{0} 条未读", { 0: count })}>{count > 9 ? "9+" : count}</b> : null;
  };

  return <aside className="conversation-sidebar">
    <div className="sidebar-pages t-page-slide" data-page={menuOpen ? "2" : "1"}>
      <section ref={overviewRef} className="sidebar-page t-page" data-page-id="1" inert={menuOpen} aria-hidden={menuOpen} aria-label={t("聊天列表")}>
        {overview}
      </section>
      {showThreads && <section className="sidebar-page companion-menu t-page" data-page-id="2" inert={!menuOpen} aria-hidden={!menuOpen} aria-label={t("伙伴聊天")}>
        <div className="companion-menu-toolbar">
          <button ref={backRef} className="icon-button" aria-label={t("返回聊天列表")} title={t("返回聊天列表")} onClick={onBack}><ArrowLeft size={20} /></button>
          <label className="search-field companion-search">
            <MagnifyingGlass size={16} aria-hidden="true" />
            <input ref={inputRef} type="search" aria-label={t("搜索旁聊")} placeholder={t("搜索旁聊")} autoComplete="off" maxLength={200} value={search}
              onChange={event => setSearch(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.key !== "Escape") return;
                event.preventDefault(); event.stopPropagation();
                if (search) setSearch(""); else onBack();
              }} />
            {search && <button aria-label={t("清空搜索")} onClick={() => { setSearch(""); inputRef.current?.focus(); }}><X size={14} /></button>}
          </label>
        </div>
        {main && <button className="companion-chat-row companion-main-chat" aria-current={activeId === main.id ? "page" : undefined} onClick={() => onSelect(main.id)}>
          <span>{t("主要聊天")}</span>{badge(main.id)}
        </button>}
        <div className="companion-menu-heading">
          <h2>{t("旁聊")}</h2>
          <button className="icon-button" aria-label={t("新旁聊")} title={t("新旁聊")} disabled={!connected || creating} aria-busy={creating} onClick={onCreate}><Plus size={18} /></button>
        </div>
        <div className="companion-thread-list">
          {visibleThreads.map(chat => <SideChatRow key={chat.id} chat={chat} selected={activeId === chat.id} badge={badge(chat.id)} connected={connected} available={menuOpen}
            onSelect={onSelect} onDelete={async target => {
              const deleted = await onDelete(target);
              if (deleted) backRef.current?.focus({ preventScroll: true });
              return deleted;
            }} />)}
          {resolvedSearch?.loading && <p className="companion-menu-empty" role="status">{t('正在搜索…')}</p>}
          {resolvedSearch?.error && <p className="companion-menu-empty" role="alert">{resolvedSearch.error}</p>}
          {resolvedSearch?.result?.truncated && <p className="companion-menu-empty" role="status">{t('已显示前 100 个搜索结果，请缩小搜索范围。')}</p>}
          {!resolvedSearch?.loading && !resolvedSearch?.error && !visibleThreads.length && <p className="companion-menu-empty" role="status">{search ? t("没有找到相关旁聊") : t("还没有旁聊")}</p>}
        </div>
      </section>}
    </div>
  </aside>;
}
