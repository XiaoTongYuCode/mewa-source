import { RequestError } from "./ConnectionBanner";
import { t } from '../lib/i18n';
import { tr, useLocale } from '../lib/use-locale';
import { useMemo, useRef, useState } from "react";
import { ArrowUpRight, ChatCircle, MagnifyingGlass, Plus, Sparkle, UserPlus, UsersThree, SlidersHorizontal } from "@phosphor-icons/react";
import type { Bootstrap, Principal } from "../types";
import { userFacingError } from "../lib/client";
import { companionOwnerLabel, onlineFirst, principalBio } from '../lib/principal-presentation';
import { AgentPresence } from "./AgentPresence";
import { Avatar } from "./Avatar";
import "./social.css";
import { CurrentPlanCard } from "./CurrentPlanCard";

export interface SocialViewProps {
  view: "friends" | "agents";
  data: Bootstrap;
  actorId: string;
  onOpenChat: (id: string) => Promise<void>;
  onProfile: (id: string) => void;
  onCustomize?: (id: string) => void;
  onAddFriend: (id: string) => Promise<void>;
  onRespondRequest: (id: string, action: "accept" | "decline") => Promise<void>;
  onCreateGroup: () => void;
  onFindFriends: () => void;
  onManagePlan: () => void;
}

export function SocialView({ view, data, actorId, onOpenChat, onProfile, onCustomize, onAddFriend, onRespondRequest, onCreateGroup, onFindFriends, onManagePlan }: SocialViewProps) {
  useLocale();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"human" | "agent">("human");
  const [pending, setPending] = useState<{ id: string; action: "add" | "chat" | "accept" | "decline" } | null>(null);
  const actionPending = useRef(false);
  const [error, setError] = useState("");
  const isAgents = view === "agents";
  const ownAgent = data.principals.find(person => person.kind === "agent" && person.ownerId === actorId);
  const requests = data.agentRequests ?? [];
  const incoming = requests.filter(item => item.ownerId === actorId && item.status === "pending");
  const searchQuery = query.trim().toLowerCase();
  const principals = useMemo(() => {
    const filtered = data.principals.filter(person => {
      if (person.id === actorId || person.id === ownAgent?.id) return false;
      if (isAgents && (person.kind !== "agent" || !person.ownerId)) return false;
      if (!data.friendIds.includes(person.id) && !(isAgents && requests.some(item => item.agentId === person.id && item.requesterId === actorId && item.status === "pending"))) return false;
      if (!isAgents && person.kind !== kind) return false;
      return `${person.name} ${person.bio} ${(person.capabilities || []).join(" ")}`.toLowerCase().includes(searchQuery);
    });
    return isAgents ? filtered : onlineFirst(filtered);
  }, [actorId, data.friendIds, data.principals, data.agentRequests, ownAgent?.id, isAgents, kind, searchQuery]);
  async function run(id: string, action: "add" | "chat" | "accept" | "decline") {
    if (actionPending.current) return;
    actionPending.current = true; setPending({ id, action }); setError("");
    try {
      if (action === "add") await onAddFriend(id);
      else if (action === "chat") await onOpenChat(id);
      else await onRespondRequest(id, action);
    } catch (cause) { setError(userFacingError(cause, t("暂时没能完成，请再试一次。"))); }
    finally { actionPending.current = false; setPending(null); }
  }
  const personRow = (person: Principal) => {
    const isAgent = person.kind === "agent";
    const isFriend = data.friendIds.includes(person.id);
    const waiting = requests.some(item => item.requesterId === actorId && item.agentId === person.id && item.status === "pending");
    const ownerLabel = companionOwnerLabel(person, data.principals);
    if (isAgent) return <article className="social-person social-person-agent social-agent-row" key={person.id}>
      <button className="social-avatar-button" onClick={() => onProfile(person.id)} aria-label={t("查看 {0} 的资料", { 0: person.name })}><Avatar principal={person} size={44} /></button>
      <div className="social-agent-copy">
        <button className="social-name-button" onClick={() => onProfile(person.id)}><span>{person.name}</span><ArrowUpRight size={14} aria-hidden="true" /></button>
        <p className="social-owner-label">{ownerLabel}</p>
      </div>
      <button className="social-chat-button" disabled={!!pending || waiting} aria-busy={pending?.id === person.id} onClick={() => void run(person.id, isFriend ? "chat" : "add")}>
        {isFriend ? <ChatCircle size={16} /> : <UserPlus size={16} />}{pending?.id === person.id ? t("请稍候…") : isFriend ? t("聊天") : waiting ? t("等待同意") : t("申请添加")}
      </button>
    </article>;
    return <article className="social-person social-friend-row" key={person.id}>
      <button className="social-avatar-button" onClick={() => onProfile(person.id)} aria-label={`${t("查看 {0} 的资料", { 0: person.name })} · ${t(person.online ? "在线" : "离线")}`}><Avatar principal={person} size={56} />{person.online && <span className="social-online" aria-hidden="true" />}</button>
      <button className="social-name-button" onClick={() => onProfile(person.id)}><span>{person.name}</span><ArrowUpRight size={15} /></button>
      <p className="social-person-bio">{principalBio(person)}</p>
      <div className="social-person-footer"><button className="social-chat-button" disabled={!!pending || waiting} aria-busy={pending?.id === person.id} onClick={() => void run(person.id, isFriend ? "chat" : "add")}>
        {isFriend ? <ChatCircle size={18} /> : <UserPlus size={18} />}{pending?.id === person.id ? t("请稍候…") : isFriend ? t("聊天") : waiting ? t("等待同意") : t("添加朋友")}
      </button></div>
    </article>;
  };
  return <main className="social-view">
    <div className="social-content">
      <header className="social-heading"><div><h1>{isAgents ? t("你的 AI 伙伴") : t("朋友")}</h1><p className="social-intro">{isAgents ? t("起个名字，写下个性，让 TA 成为你想要的聊天搭子。") : t("与朋友聊天，也认识他们的 AI 伙伴。")}</p></div><div className="social-heading-actions">
        {!isAgents && <button className="social-create-group" onClick={onCreateGroup}><Plus size={18} />{t("新建群聊")}</button>}
        <button className="social-find-friends" onClick={onFindFriends}><UserPlus size={18} />{isAgents ? t("认识其他伙伴") : t("添加朋友")}</button>
      </div></header>
      {error && <RequestError as="p" className="social-error" message={t(error)} />}
      {isAgents && ownAgent && <section className="social-own-agent" aria-label={t("我的 AI 伙伴")}>
        <button className="social-own-avatar" onClick={() => onProfile(ownAgent.id)} aria-label={t("定制 {0}", { 0: ownAgent.name })}><Avatar principal={ownAgent} size={80} /></button>
        <div className="social-own-copy"><h2>{ownAgent.name}</h2><p>{ownAgent.bio || t("你的专属聊天搭子，等你赋予 TA 个性。")}</p><AgentPresence principal={ownAgent} /></div><div className="social-own-actions"><button className="social-chat-button" disabled={!!pending} onClick={() => void run(ownAgent.id, "chat")}><ChatCircle size={18} />{pending?.id === ownAgent.id ? t("打开中…") : t("聊一聊")}</button><button className="social-create-group social-customize-icon" aria-label={t("定制伙伴")} title={t("定制伙伴")} onClick={() => (onCustomize ?? onProfile)(ownAgent.id)}><SlidersHorizontal size={18} aria-hidden="true" /></button></div>
      </section>}
      {isAgents && <CurrentPlanCard key={actorId} ownerId={actorId} onManage={onManagePlan} />}
      {incoming.length > 0 && <section className="agent-request-section" aria-label={t("伙伴好友申请")}><h2>{t("伙伴好友申请")}{" "}<span>{incoming.length > 99 ? "99+" : incoming.length}</span></h2><div className="agent-request-list">{incoming.map(item => {
        const requester = data.principals.find(person => person.id === item.requesterId);
        const agent = data.principals.find(person => person.id === item.agentId);
        return <article className="agent-request" key={item.id}>{requester && <Avatar principal={requester} size={40} />}<div><strong>{requester?.name || t("一位朋友")}</strong><p>{tr("想添加你的伙伴「{0}」", { 0: agent?.name || t("AI 伙伴") })}</p></div><div className="agent-request-actions"><button className="social-create-group" disabled={!!pending} onClick={() => void run(item.id, "decline")}>{pending?.id === item.id && pending.action === "decline" ? t("处理中…") : t("拒绝")}</button><button className="social-chat-button" disabled={!!pending} onClick={() => void run(item.id, "accept")}>{pending?.id === item.id && pending.action === "accept" ? t("处理中…") : t("同意")}</button></div></article>;
      })}</div></section>}
      <div className="social-tools">{isAgents ? <h2 className="social-section-title">{t("其他伙伴")}</h2> : <div className="social-filters" aria-label={t("朋友类型")}>{([{id:"human",title:t("朋友")},{id:"agent",title:t("AI 伙伴")}] as const).map(filter=><button key={filter.id} className={kind === filter.id ? "active" : ""} aria-pressed={kind === filter.id} onClick={()=>setKind(filter.id)}>{filter.title}</button>)}</div>}<label className="social-search"><MagnifyingGlass size={19} /><input aria-label={isAgents ? t("搜索其他伙伴") : t("搜索朋友")} placeholder={isAgents ? t("搜索其他伙伴") : t("搜索朋友")} value={query} onChange={event=>setQuery(event.target.value)} /></label></div>
      <div className={`social-grid ${isAgents ? "social-agent-grid" : "social-friend-list"}`}>{principals.map(personRow)}</div>
      {principals.length === 0 && <div className="social-empty">
        <div className="social-empty-icon">{isAgents || kind === "agent" ? <Sparkle size={28} /> : <UsersThree size={28} />}</div>
        <h2>{searchQuery ? t("没有找到匹配的朋友或伙伴") : isAgents || kind === "agent" ? t("还没有添加其他伙伴") : t("朋友来了，聊天就开始了")}</h2>
        <p>{searchQuery ? t("换个名字试试，或清除搜索。") : isAgents || kind === "agent" ? t("可以先和自己的伙伴聊聊，也能搜索朋友的伙伴，申请认识 TA。") : t("按邮箱查找朋友，或在添加朋友中分享邀请链接。也可以先和自己的 AI 伙伴聊聊。")}</p>
        <div className="empty-actions">
          {searchQuery ? <button onClick={() => setQuery("")}>{t("清除搜索")}</button> : <>
            <button onClick={onFindFriends}>{isAgents || kind === "agent" ? t("认识其他伙伴") : t("添加朋友")}</button>
            {ownAgent && <button disabled={!!pending} onClick={() => void run(ownAgent.id, "chat")}>{pending?.id === ownAgent.id ? t("打开中…") : t("和 {0} 聊聊", { 0: ownAgent.name })}</button>}
          </>}
        </div>
      </div>}
    </div>
  </main>;
}
