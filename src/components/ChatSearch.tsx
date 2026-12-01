import { t, getLocale } from '../lib/i18n';
import { useLocale, tr } from '../lib/use-locale';
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import { request, isQueryCancelled, userFacingError } from '../lib/client';
import type { MessagePage } from '../list-types';
import type { Message, Principal } from "../types";
import { messagePreview } from "../lib/ui-state";
import { Modal } from "./Modal";
import "./chat-search.css";

function searchableText(message: Message) {
  if (message.system) return messagePreview(message);
  return [message.text, message.attachment?.name ?? message.attachmentRemoved?.name].filter(Boolean).join(" · ");
}

function SearchExcerpt({ text, query }: { text: string; query: string }) {
  useLocale();
  const index = text.toLocaleLowerCase().indexOf(query);
  if (index < 0) return <>{text.slice(0, 180)}{text.length > 180 && "…"}</>;
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, Math.max(start + 180, index + query.length));
  return <>{start > 0 && "…"}{text.slice(start, index)}<mark>{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length, end)}{end < text.length && "…"}</>;
}

export function ChatSearch({ remote, messages, principals, conversationName, onClose, onSelect }: {
  remote?: { actorId: string; conversationId: string };
  messages: Message[];
  principals: Map<string, Principal>;
  conversationName: string;
  onClose: () => void;
  onSelect: (id: string) => void;
}) {
  useLocale();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(50);
  const [viewport, setViewport] = useState({ top: 0, height: window.innerHeight });
  const input = useRef<HTMLInputElement>(null);
  const resultsList = useRef<HTMLDivElement>(null);
  const query = search.trim().toLocaleLowerCase();
  const [remoteResults, setRemoteResults] = useState<Message[]>([]);
  const [remotePeople, setRemotePeople] = useState<Principal[]>([]);
  const [cursor, setCursor] = useState<string | null>(null), [loading, setLoading] = useState(false), [failure, setFailure] = useState('');
  const reading = useRef<AbortController | undefined>(undefined), pagePending = useRef(false);
  useEffect(() => {
    reading.current?.abort(); const controller = new AbortController(); reading.current = controller;
    setRemoteResults([]); setRemotePeople([]); setCursor(null); setFailure(''); pagePending.current = false;
    if (!remote || !query) { setLoading(false); return; }
    setLoading(true);
    const timer = setTimeout(() => { void request<MessagePage>(`/conversations/${encodeURIComponent(remote.conversationId)}/messages?actorId=${encodeURIComponent(remote.actorId)}&q=${encodeURIComponent(query)}`, undefined, 'GET', { signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return;
      setRemoteResults([...page.items].reverse()); setRemotePeople(page.principals); setCursor(page.nextCursor);
    }).catch(error => { if (!controller.signal.aborted && !isQueryCancelled(error)) setFailure(userFacingError(error, t('搜索暂时不可用，请重试。'))); }).finally(() => { if (!controller.signal.aborted) setLoading(false); }); }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [remote?.actorId, remote?.conversationId, query]);
  async function loadMore() {
    if (!remote || !cursor || pagePending.current || loading) return;
    const controller = reading.current; pagePending.current = true; setLoading(true);
    try {
      const page = await request<MessagePage>(`/conversations/${encodeURIComponent(remote.conversationId)}/messages?actorId=${encodeURIComponent(remote.actorId)}&q=${encodeURIComponent(query)}&before=${encodeURIComponent(cursor)}`, undefined, 'GET', { signal: controller?.signal });
      if (controller?.signal.aborted) return;
      setRemoteResults(items => [...new Map([...items, ...[...page.items].reverse()].map(message => [message.id, message])).values()]);
      setRemotePeople(people => [...new Map([...people, ...page.principals].map(person => [person.id, person])).values()]); setCursor(page.nextCursor); setLimit(value => value + 50);
    } catch (error) { if (!controller?.signal.aborted && !isQueryCancelled(error)) setFailure(userFacingError(error, t('搜索暂时不可用，请重试。'))); }
    finally { if (!controller?.signal.aborted) { pagePending.current = false; setLoading(false); } }
  }
  const people = new Map([...remotePeople.map(person => [person.id, person] as const), ...principals]);
  const results = remote ? remoteResults : query ? messages.filter((message) => !message.deletedAt && searchableText(message).toLocaleLowerCase().includes(query)).reverse() : [];

  useLayoutEffect(() => {
    const visual = window.visualViewport;
    function measure() {
      if (visual && (Math.abs(visual.scale - 1) > 0.01 || visual.height <= 0)) return;
      const next = { top: Math.round(visual?.offsetTop ?? 0), height: Math.round(visual?.height ?? window.innerHeight) };
      setViewport((previous) => previous.top === next.top && previous.height === next.height ? previous : next);
    }
    measure();
    visual?.addEventListener("resize", measure);
    visual?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => {
      visual?.removeEventListener("resize", measure);
      visual?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, []);

  function updateSearch(value: string) {
    setSearch(value);
    setLimit(50);
    resultsList.current?.scrollTo({ top: 0, behavior: "instant" });
  }

  return <Modal title={t("搜索聊天记录")} className="chat-search-overlay" style={{ top: viewport.top, height: viewport.height, bottom: "auto" }} onClose={onClose} header={
    <div className="chat-search-toolbar">
      <button className="chat-search-back" onClick={onClose} aria-label={t("返回聊天")}>
        <ArrowLeft size={20} /><span>{t("返回")}</span>
      </button>
      <div className="chat-search-field">
        <MagnifyingGlass size={20} aria-hidden="true" />
        <input ref={input} autoFocus type="text" inputMode="search" autoComplete="off" aria-label={t("搜索当前聊天记录")} placeholder={t("搜索聊天记录")} value={search} maxLength={200}
          onChange={(event) => updateSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && results[0]) { event.preventDefault(); onSelect(results[0].id); }
            if (event.key === "ArrowDown") { event.preventDefault(); resultsList.current?.querySelector<HTMLButtonElement>("button")?.focus(); }
          }} />
        {search && <button className="icon-button" aria-label={t("清空搜索")} onClick={() => { updateSearch(""); input.current?.focus(); }}><X size={17} /></button>}
      </div>
    </div>
  }>
    <div className="chat-search-caption">
      <span title={conversationName}>{tr("{0} 的聊天记录", { 0: conversationName })}</span>
      <span role="status" aria-live="polite">{loading ? t("正在搜索…") : query ? t("{0} 条结果", { 0: results.length }) : ""}</span>
    </div>
    <div ref={resultsList} className="chat-search-results">
      {failure && <p role="alert">{failure}</p>}
      {!results.length ? <div className="chat-search-empty">
        <MagnifyingGlass size={32} weight="light" aria-hidden="true" />
        <p>{loading ? t("正在搜索…") : query ? t("没有找到相关消息") : t("查找聊过的事")}</p>
        <span>{query ? t("换个关键词试试") : t("输入关键词，快速找到聊天记录")}</span>
      </div> : <>
        <ul aria-label={t("搜索结果")}>
          {results.slice(0, limit).map((message) => <li key={message.id}>
            <button className="chat-search-result" onClick={() => onSelect(message.id)}>
              <span className="chat-search-result-meta"><strong>{message.system ? t("群聊通知") : people.get(message.senderId)?.name || t("已离开的朋友")}</strong><time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString(getLocale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time></span>
              <span className="chat-search-excerpt"><SearchExcerpt text={searchableText(message)} query={query} /></span>
              <ArrowUpRight className="chat-search-result-arrow" size={17} aria-hidden="true" />
            </button>
          </li>)}
        </ul>
        {(results.length > limit || remote && cursor) && <button className="chat-search-more" disabled={loading} onClick={() => { if (results.length > limit) setLimit(limit + 50); else void loadMore(); }}>{t("显示更多结果")}</button>}
      </>}
    </div>
  </Modal>;
}
