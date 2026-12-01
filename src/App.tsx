import { isOfficial } from "./official-types";
import { ConnectionBanner, RequestError } from "./components/ConnectionBanner";
import { isConnectionErrorMessage } from "./lib/connection-error";
import message from "antd/es/message";
import type { NoticeType } from "antd/es/message/interface";
import theme from "antd/es/theme";
import { ArtifactPreviewProvider } from "./components/ArtifactPreview";
import { InviteLink } from "./components/InviteLink";
import { t, getLocale } from './lib/i18n';
import { companionOwnerLabel, onlineFirst, principalBio } from './lib/principal-presentation';
import { tr, useLocale } from './lib/use-locale';
import { Fragment, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { appRouter, backgroundRoute, billingRoute, chatRoute, parseRoute, routeHref } from "./lib/app-route";
import { useAppRoute } from "./lib/use-app-route";
import { focusComposer } from "./lib/composer-focus";
import { SendingStatus } from './components/SendingStatus';
import { messageRenderKey, optimisticMessage, reactionChoice, unconfirmedMessages, withReaction } from './lib/outgoing-feedback';
import type { MessagePayload } from './lib/ui-state';
import { QuickReplies } from "./components/QuickReplies";
import './components/side-chats.css';
import './components/social-form-dialog.css';
import type { InitiativeChatSession } from "./components/InitiativePage";
import { DeferredContent } from "./components/DeferredContent";
import { MessageCircle, UsersRound, Sparkles, Lightbulb, Target, Pencil, Camera } from "lucide-react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUpRight,
  At,
  BellSimpleSlash,
  ChatCircle,
  DotsThree,
  Files,
  MagnifyingGlass,
  ArrowUp,
  Paperclip,
  Plus,
  PushPin,
  Smiley,
  Sparkle,
  Users,
  X,
  ArrowBendUpLeft,
  ArrowBendDownRight,
  Leaf,
  Copy,
  Trash,
  List,
} from "@phosphor-icons/react";
import type {
  Bootstrap,
  Conversation,
  Message,
  MessageAttachment,
  Principal,
} from "./types";
import { ApiRequestError, isStaleIdentityError, request, useMewa, userFacingError, type HistoryControls } from "./lib/client";
import type { AttachmentCleanupResult, AttachmentStorageUsage } from "./attachment-storage-types";
import { AttachmentQuotaNotice, attachmentStorageSize } from "./components/AttachmentQuotaNotice";
import { AppLoading } from "./components/AppLoading";
import "./components/account-settings.css";
import {
  acknowledgeComposer,
  canMarkConversationRead,
  ConversationDraftStore,
  insertMention,
  chooseComposerMention,
  composerAgentMentionIds,
  mentionQueryAt,
  shouldSendOnEnter,
  messagePreview,
  editAttachment,
  editDraft,
  editReply,
  mergeSeenState,
  mergeSeenValues,
  parseSeenValues,
  recordSeen,
  type ComposerState,
} from "./lib/ui-state";
import { formatConversationTime, isMessageUnread, ReadReceiptCoordinator, startsMessageInterval } from "./lib/message-presentation";
import { Modal } from "./components/Modal";
import { ActionMenu } from './components/ActionMenu';
import { TouchSurface } from './components/TouchSurface';
import { SwipeConversation } from './components/SwipeConversation';
import { useTouchGesture } from './lib/use-touch-gesture';
import { ChatSearch } from "./components/ChatSearch";
import { DetailsPanel } from "./components/DetailsPanel";
import { GroupNameDialog } from "./components/GroupNameDialog";
import { AgentPresence, AgentPresenceProvider, ConversationPresence } from "./components/AgentPresence";
import { AgentApprovalsProvider, ComposerReviewNotice } from "./components/AgentApprovals";
import type { AgentDetailsTab } from "./components/AgentDetailsPanel";
import { GoogleAuthorizationPrompt } from "./components/GoogleAuthorizationPrompt";
import { ReadReceipt } from "./components/ReadReceipt";
import { ReactionBadge } from "./components/ReactionBadge";
import { MessageContent } from "./components/MessageContent";
import { useMessageHistory } from "./lib/use-message-history";
import { useMessageArrivals } from "./lib/use-message-arrivals";
import { useBubbleDelivery } from "./lib/use-bubble-delivery";
import { HistoryLoader } from "./components/HistoryLoader";
import { pendingReplyMessages } from "./lib/reply-presentation";
import { Avatar } from "./components/Avatar";
import { GroupAvatar } from "./components/GroupAvatar";
import { CompanionSidebar } from "./components/CompanionSidebar";
import { ownCompanionConversations, reusableSideChat } from "./lib/companion-sidebar";
import { AvatarRuntimeProvider, AvatarConversationScope } from "./components/AvatarRuntime";
import { avatarUnreadConversations } from "./lib/avatar-unread";
import { AvatarAppearanceEditor } from "./components/AvatarAppearanceEditor";
import { DEFAULT_AVATAR_APPEARANCE, type AvatarAppearance } from "./avatar-types";
import { prepareAvatar } from "./lib/avatar-upload";

const BillingPage = lazy(() => import("./components/BillingPage").then(module => ({ default: module.BillingPage })));
const InitiativePage = lazy(() => import("./components/InitiativePage").then(module => ({ default: module.InitiativePage })));
const SocialView = lazy(() => import("./components/SocialViews").then(module => ({ default: module.SocialView })));
const AgentDetailsPanel = lazy(() => import("./components/AgentDetailsPanel").then(module => ({ default: module.AgentDetailsPanel })));
const AccountSettings = lazy(() => import("./components/AccountSettings").then(module => ({ default: module.AccountSettings })));

const MOBILE_MEDIA = "(max-width: 700px), (max-height: 500px) and (pointer: coarse)";
const QUICK_EMOJI = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const EMOJI = ["❤️", "👍", "😂", "🔥", "✨", "👀", "🙌", "🥰"];
const time = (date: string) =>
  new Date(date).toLocaleTimeString(getLocale(), {
    hour: "2-digit",
    minute: "2-digit",
  });
const displayName = (
  conversation: Conversation,
  data: Bootstrap,
  actorId: string,
) =>
  conversation.kind === "direct" && !conversation.thread
    ? data.principals.find(
        (p) => conversation.memberIds.includes(p.id) && p.id !== actorId,
      )?.name || conversation.name
    : conversation.name;

interface AppProps { actorId: string; email?: string; demo?: boolean; onLogout?: () => Promise<void> }
export default function App({ actorId: authenticatedId, email, demo = false, onLogout }: AppProps) {
  const locale = useLocale();
  const demoActorId = demo && new URLSearchParams(location.search).get("as") === "xia" ? "xia" : authenticatedId;
  const actorId = demo ? demoActorId : authenticatedId;
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const logoutPending = useRef(false);
  async function logout() {
    if (logoutPending.current || !onLogout) return;
    logoutPending.current = true; setLoggingOut(true); setLogoutError("");
    try { await onLogout(); }
    catch (cause) { setLogoutError(userFacingError(cause, t("退出失败，请重试。"))); }
    finally { logoutPending.current = false; setLoggingOut(false); }
  }
  const route = useAppRoute();
  const pageRoute = backgroundRoute(route);
  const view = pageRoute.view;
  const activeId = pageRoute.view === 'chat' ? pageRoute.conversationId : null;
  const requestedHistory = pageRoute.view === 'chat' ? pageRoute.conversationId ?? undefined
    : pageRoute.view === 'ideas' || pageRoute.view === 'goals' ? pageRoute.threadId : undefined;
  const { data: receivedData, status, error, refresh, mutate, history: remoteHistory } = useMewa(actorId, requestedHistory);
  const disconnectedSnapshot = useRef<Bootstrap | null>(null);
  if (status !== "connected") disconnectedSnapshot.current = receivedData;
  const connected = status === "connected" && receivedData !== disconnectedSnapshot.current;
  // Opening the socket alone cannot restore an old unsaved body. Wait for a
  // fresh accepted snapshot before showing any generating message again.
  const data = useMemo(() => receivedData && !connected
    ? { ...receivedData, messages: receivedData.messages.filter(message => !message.generating) }
    : receivedData, [receivedData, connected]);
  const actorIdentity = useRef({ actorId, generation: 0 });
  if (actorIdentity.current.actorId !== actorId) {
    actorIdentity.current = {
      actorId,
      generation: actorIdentity.current.generation + 1,
    };
  }
  const identity = actorIdentity.current;
  const mobileChat = view === "chat" && activeId !== null;
  const [mobileInbox, setMobileInbox] = useState(false);
  const retainedInboxRoute = useRef<string | null>(null);
  const [companionSidebar, setCompanionSidebar] = useState<{ actorId: string; parentId: string } | null>(null);
  const [swipedConversation, setSwipedConversation] = useState<string | null>(null);
  const [conversationMenu, setConversationMenu] = useState<string | null>(null);
  const [conversationBusy, setConversationBusy] = useState(false);
  useEffect(() => {
    // Effects can reconnect without a route change. Keep the drawer's route
    // until navigation actually leaves it instead of consuming the exception.
    if (view !== "chat" || retainedInboxRoute.current !== activeId) {
      setMobileInbox(false);
      retainedInboxRoute.current = null;
    }
    setSwipedConversation(null); setConversationMenu(null);
  }, [view, activeId]);
  const [draftStore] = useState(() => { try { return new ConversationDraftStore(sessionStorage); } catch { return new ConversationDraftStore(); } });
  function navigatePage(next: "chat" | "friends" | "agents" | "goals" | "ideas") {
    setMobileInbox(false);
    setCompanionSidebar(null);
    retainedInboxRoute.current = null;
    appRouter().navigate(next === "chat" ? chatRoute() : { view: next });
  }
  const [desktop, setDesktop] = useState(
    () => !window.matchMedia(MOBILE_MEDIA).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(MOBILE_MEDIA);
    const changed = () => { setDesktop(!query.matches); setMobileInbox(false); setSwipedConversation(null); setConversationMenu(null); };
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  const [viewport, setViewport] = useState({ height: window.innerHeight, top: 0, keyboard: false });
  useLayoutEffect(() => {
    const visual = window.visualViewport;
    if (!visual) return;
    const { userAgent, platform, maxTouchPoints } = window.navigator;
    const iosSafari = (/iPad|iPhone|iPod/.test(userAgent) || (platform === "MacIntel" && maxTouchPoints > 1)) &&
      /Version\/[\d.]+.*Safari\//.test(userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(userAgent);
    let frame = 0;
    let keyboardWasOpen = false;
    let restingHeight = visual.height;
    let layoutWidth = window.innerWidth;
    function measure() {
      // Browser pinch zoom needs its normal panning area, not the keyboard layout.
      if (Math.abs(visual!.scale - 1) > 0.01) return;
      const editor = document.activeElement instanceof HTMLElement && document.activeElement.matches("input, textarea, [contenteditable='true']") ? document.activeElement : null;
      const editing = !!editor;
      // Safari can briefly report a negative visual height when rotating with its keyboard open.
      // Dismiss that keyboard instead of moving a preserved draft outside the usable viewport.
      if (!Number.isFinite(visual!.height) || visual!.height <= 0) {
        editor?.blur();
        return;
      }
      if (Math.abs(window.innerWidth - layoutWidth) > 80) {
        layoutWidth = window.innerWidth;
        if (keyboardWasOpen) { editor?.blur(); window.scrollTo({ left: 0, top: 0, behavior: "instant" }); }
        keyboardWasOpen = false;
        restingHeight = Math.max(window.innerHeight, visual!.height);
      }
      restingHeight = Math.max(restingHeight, window.innerHeight, visual!.height);
      const layoutResized = restingHeight - window.innerHeight > 100;
      // In portrait Safari animates innerHeight independently of the visible area.
      // Keep one height source through the animation. Retain the landscape fallback
      // for Safari versions that subtract browser/keyboard chrome twice there.
      const safariPortrait = iosSafari && window.innerWidth <= restingHeight;
      const height = !safariPortrait && layoutResized ? window.innerHeight : visual!.height;
      const keyboard = restingHeight - height > 100 && (editing || keyboardWasOpen);
      if (keyboardWasOpen && !keyboard) window.scrollTo({ left: 0, top: 0, behavior: "instant" });
      keyboardWasOpen = keyboard;
      // On iOS Safari the root scroll moves even fixed content before offsetTop
      // catches up (~400ms on iOS 26.5). Follow that scroll directly, including
      // keyboard dismissal, instead of waiting for the stale visual offset.
      const top = iosSafari ? window.scrollY : visual!.offsetTop;
      const next = { height: Math.round(height), top: Math.round(top), keyboard };
      setViewport((previous) => previous.height === next.height && previous.top === next.top && previous.keyboard === next.keyboard ? previous : next);
    }
    function schedule() { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); }
    function rootScrolled() {
      if (!iosSafari) { schedule(); return; }
      // The native scroll has already moved the fixed shell. Commit its matching
      // offset before this frame paints, rather than showing one displaced frame.
      cancelAnimationFrame(frame);
      flushSync(measure);
    }
    measure();
    visual.addEventListener("resize", schedule);
    visual.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", rootScrolled);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    return () => {
      cancelAnimationFrame(frame);
      visual.removeEventListener("resize", schedule);
      visual.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", rootScrolled);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
    };
  }, []);
  const [documentVisibility, setDocumentVisibility] = useState(
    () => document.visibilityState,
  );
  const [documentFocused, setDocumentFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const changed = () => setDocumentVisibility(document.visibilityState);
    const focusChanged = () => setDocumentFocused(document.hasFocus());
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("focus", focusChanged);
    window.addEventListener("blur", focusChanged);
    return () => {
      document.removeEventListener("visibilitychange", changed);
      window.removeEventListener("focus", focusChanged);
      window.removeEventListener("blur", focusChanged);
    };
  }, []);
  const [showDetails, setShowDetails] = useState(false);
  const [listSearch, setListSearch] = useState("");
  const [listFilter, setListFilter] = useState("all");
  const [dialog, setDialog] = useState<
    "group" | "add" | "invite" | "details" | "members" | "rename" | null
  >(null);
  const profileId = route.view === "settings" ? actorId : route.view === "profile" ? route.id : null;
  const [editingAgentProfile, setEditingAgentProfile] = useState(false);
  const agentDetailsTab = route.view === "profile" ? route.tab : "activity";
  const profilePrincipal = data?.principals.find(person => person.id === profileId);
  const agentDetailsOpen = profilePrincipal?.kind === "agent";
  function openProfile(id: string, tab: AgentDetailsTab = "activity") {
    setShowDetails(false);
    setEditingAgentProfile(false);
    const from = routeHref(pageRoute);
    appRouter().navigate(id === actorId ? { view: "settings", from } : { view: "profile", id, tab, from });
  }
  function closeProfile() {
    if (route.view === "profile" || route.view === "settings") appRouter().navigate(pageRoute);
    setEditingAgentProfile(false);
  }
  function openBilling() {
    setDialog(null);
    appRouter().navigate(billingRoute(routeHref(pageRoute)));
  }
  useEffect(() => {
    setDialog(null);
    setShowDetails(false);
    setEditingAgentProfile(false);
  }, [view, activeId, profileId]);
  useEffect(() => {
    const title = route.view === "settings" ? t("账号与设置") : route.view === "profile" ? profilePrincipal?.name : view === "billing" ? t("套餐与用量") : view === "friends" ? t("朋友") : view === "agents" ? t("伙伴") : view === "goals" ? t("目标") : view === "ideas" ? t("点子") : view === "not-found" ? t("页面不存在") : t("聊天");
    document.title = title ? `${title} · mewa` : "mewa";
  }, [route.view, view, profilePrincipal?.name, locale]);
  const [image, setImage] = useState<{ url: string; name: string } | null>(null);
  const openImage = (url: string, name = t("聊天分享的图片.jpg")) => setImage({ url, name });
  const { token: uiToken } = theme.useToken();
  const [messageApi, messageHolder] = message.useMessage({
    duration: 4, maxCount: 1,
    // Reduced-motion CSS disables animation events; skip motion so notices still unmount.
    transitionName: uiToken.motionDurationMid === "0s" ? "" : undefined,
  });
  const navigationScope = useRef({ view, activeId, dialog, profileId, actorId });
  const previousScope = navigationScope.current;
  if (previousScope.view !== view || previousScope.activeId !== activeId || previousScope.dialog !== dialog || previousScope.profileId !== profileId || previousScope.actorId !== actorId) {
    navigationScope.current = { view, activeId, dialog, profileId, actorId };
  }
  const [seenState, setSeenState] = useState<{
    actorId: string;
    values: Record<string, string>;
  }>(() => {
    try {
      return {
        actorId,
        values: parseSeenValues(localStorage.getItem(`mewa-seen-${actorId}`)),
      };
    } catch {
      return { actorId, values: {} };
    }
  });
  const seen = seenState.actorId === actorId ? seenState.values : {};
  function notify(content: string, type: NoticeType = "success") {
    if (actorIdentity.current !== identity) return;
    if (isConnectionErrorMessage(content)) {
      // The open chat already explains a lost connection with its persistent banner.
      if (activeVisible && active && !connected) { messageApi.destroy(); return; }
      type = "error";
    }
    void messageApi.open({ key: "global-feedback", type, content: t(content) });
  }
  const active = activeId
    ? data?.conversations.find((c) => c.id === activeId)
    : data?.conversations.find(c => !c.thread && c.kind === 'direct' && c.memberIds.some(id => data.principals.some(p => p.id === id && p.ownerId === actorId))) ?? data?.conversations.find(c => !c.thread);
  const routeMissing = view === "not-found" || Boolean(view === "chat" && activeId && !active) || Boolean(profileId && !profilePrincipal);
  const me = data?.principals.find((p) => p.id === actorId);
  const ownAgent = data?.principals.find(person => person.kind === "agent" && person.ownerId === actorId);
  const companionChats = useMemo(() => ownCompanionConversations(data?.conversations ?? [], data?.principals ?? [], actorId), [data?.conversations, data?.principals, actorId]);
  const companionMain = companionChats.main;
  useEffect(() => {
    if (view !== "chat" || !companionMain || (active && active.id !== companionMain.id && active.thread?.parentId !== companionMain.id)) {
      setCompanionSidebar(null);
    } else if (active?.thread?.parentId === companionMain.id) {
      setCompanionSidebar({ actorId, parentId: companionMain.id });
    }
  }, [view, active?.id, active?.thread?.parentId, companionMain?.id, actorId]);
  const pendingAgentRequests = data?.agentRequests?.filter(item => item.ownerId === actorId && item.status === "pending").length ?? 0;
  const activeVisible = view === "chat" && (desktop || mobileChat);
  const canMarkRead = canMarkConversationRead(
    activeVisible && documentFocused && !dialog && !profileId && !image,
    documentVisibility,
  );
  const messagesByConversation = useMemo(() => {
    const grouped = new Map<string, Message[]>();
    const summaries = data?.history?.summaries.flatMap(summary => summary.lastMessage ? [summary.lastMessage] : []) ?? [];
    const all = new Map([...summaries, ...(data?.messages ?? [])].map(message => [message.id, message]));
    for (const message of [...all.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
      const room = grouped.get(message.conversationId);
      if (room) room.push(message); else grouped.set(message.conversationId, [message]);
    }
    return grouped;
  }, [data?.messages, data?.history?.summaries]);
  const principalById = useMemo(() => new Map(data?.principals.map((person) => [person.id, person])), [data?.principals]);
  const unreadByConversation = useMemo(() => {
    const counts = new Map<string, number>();
    if (data?.history) {
      for (const summary of data.history.summaries) counts.set(summary.conversationId, summary.unreadCount + ((summary.legacyNewestAt ?? '0') > (seen[summary.conversationId] ?? '0') ? summary.legacyUnreadCount ?? 0 : 0));
      return counts;
    }
    for (const [id, messages] of messagesByConversation) counts.set(id, messages.reduce((count, message) => count + Number(!message.generating && isMessageUnread(message, actorId, seen[id] || "0")), 0));
    return counts;
  }, [messagesByConversation, data?.history, actorId, seen]);
  const unreadByPrincipal = useMemo(() => {
    if (!data?.history) return avatarUnreadConversations(data?.messages ?? [], actorId, seen);
    const unread = new Map<string, Set<string>>();
    for (const summary of data.history.summaries) for (const id of [...summary.unreadSenderIds, ...((summary.legacyNewestAt ?? '0') > (seen[summary.conversationId] ?? '0') ? summary.legacyUnreadSenderIds ?? [] : [])]) {
      const chats = unread.get(id) ?? new Set<string>(); chats.add(summary.conversationId); unread.set(id, chats);
    }
    return unread;
  }, [data?.messages, data?.history, actorId, seen]);
  const activeMessages = (active && messagesByConversation.get(active.id)) || [];
  const lastActiveMessage = activeMessages.filter(message => !message.generating).at(-1);
  const needsRemoteRead = !!data?.history?.summaries.find(summary => summary.conversationId === active?.id)?.unreadCount || activeMessages.some((message) => !message.generating && message.recipientIds && isMessageUnread(message, actorId));
  const readCoordinator = useRef(new ReadReceiptCoordinator()).current;
  const [readWake, setReadWake] = useState(0);
  const readRetryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const readScope = useRef({ identity, conversationId: active?.id, enabled: canMarkRead });
  readScope.current = { identity, conversationId: active?.id, enabled: canMarkRead };
  useEffect(() => () => clearTimeout(readRetryTimer.current), [identity, active?.id, canMarkRead]);
  const acknowledgeConversation = useCallback((conversationId: string, through: Message) => {
    if (through.generating) return;
    const attempt = readCoordinator.begin(actorId, conversationId, through.id, identity.generation);
    if (!attempt) return;
    void mutate(`/conversations/${conversationId}/read`, { throughMessageId: through.id }).then(() => {
      readCoordinator.finish(attempt, true);
      if (actorIdentity.current === identity) {
        setSeenState((previous) => recordSeen(previous, actorId, conversationId, through.createdAt));
        setReadWake((value) => value + 1);
      }
    }).catch(() => {
      readCoordinator.finish(attempt, false);
      const stillReading = () => readScope.current.identity === identity && readScope.current.conversationId === conversationId && readScope.current.enabled && document.visibilityState === "visible" && document.hasFocus();
      if (!stillReading()) return;
      clearTimeout(readRetryTimer.current);
      readRetryTimer.current = setTimeout(() => { if (stillReading()) setReadWake((value) => value + 1); }, 3000);
    });
  }, [actorId, identity, mutate, readCoordinator]);
  useEffect(() => {
    if (!active || !lastActiveMessage || !canMarkRead || !needsRemoteRead || !connected || document.visibilityState !== "visible" || !document.hasFocus()) return;
    acknowledgeConversation(active.id, lastActiveMessage);
  }, [active?.id, lastActiveMessage, canMarkRead, needsRemoteRead, connected, acknowledgeConversation, readWake]);
  function acknowledgeInteractedConversation(conversationId: string) {
    if (document.visibilityState !== "visible" || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const messages = (messagesByConversation.get(conversationId) ?? []).filter(message => !message.generating);
    const through = messages.at(-1);
    const summary = data?.history?.summaries.find(summary => summary.conversationId === conversationId);
    if (!through || !summary?.unreadCount && !messages.some(message => isMessageUnread(message, actorId, seen[conversationId] || "0"))) return;
    if (summary?.unreadCount || messages.some(message => message.recipientIds && isMessageUnread(message, actorId))) {
      if (connected) acknowledgeConversation(conversationId, through);
    } else {
      setSeenState(previous => recordSeen(previous, actorId, conversationId, through.createdAt));
    }
  }
  useEffect(() => {
    if (
      !active ||
      !data ||
      !canMarkRead ||
      document.visibilityState !== "visible" ||
      seenState.actorId !== actorId
    )
      return;
    const last = messagesByConversation.get(active.id)?.filter(message => !message.generating).at(-1);
    if (last && (!last.recipientIds || !needsRemoteRead))
      setSeenState((previous) =>
        recordSeen(previous, actorId, active.id, last.createdAt),
      );
  }, [data, active?.id, canMarkRead, actorId, seenState.actorId, needsRemoteRead]);
  useEffect(() => {
    try {
      const key = `mewa-seen-${seenState.actorId}`;
      const stored = localStorage.getItem(key);
      const values = mergeSeenValues(seenState.values, parseSeenValues(stored));
      if (values !== seenState.values) setSeenState((previous) => mergeSeenState(previous, seenState.actorId, values));
      const serialized = JSON.stringify(values);
      if (stored !== serialized) localStorage.setItem(key, serialized);
    } catch { /* Read receipts remain available from the server when browser storage is full or disabled. */ }
  }, [seenState]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (
        event.key !== `mewa-seen-${actorId}` ||
        (event.storageArea && event.storageArea !== localStorage)
      )
        return;
      const values = parseSeenValues(event.newValue);
      setSeenState((previous) => mergeSeenState(previous, actorId, values));
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [actorId]);
  useEffect(() => () => messageApi.destroy(), [identity, messageApi]);
  useEffect(() => {
    appRouter().updateQuery({ as: demo ? actorId : null });
    try {
      setSeenState({
        actorId,
        values: parseSeenValues(localStorage.getItem(`mewa-seen-${actorId}`)),
      });
    } catch {
      setSeenState({ actorId, values: {} });
    }
  }, [actorId, demo]);
  const selectConversation = (id: string, options?: { companionMenu?: boolean; keepSidebar?: boolean }) => {
    const selected = data?.conversations.find(chat => chat.id === id);
    if (companionMain && (options?.companionMenu || selected?.thread?.parentId === companionMain.id)) {
      setCompanionSidebar({ actorId, parentId: companionMain.id });
    } else if (id !== companionMain?.id) setCompanionSidebar(null);
    retainedInboxRoute.current = options?.keepSidebar ? id : null;
    setMobileInbox(!!options?.keepSidebar);
    setSwipedConversation(null);
    setConversationMenu(null);
    appRouter().navigate(chatRoute(id));
    acknowledgeInteractedConversation(id);
  };
  async function openChat(principalId: string) {
    const scope = navigationScope.current;
    const result = await mutate<Conversation>("/conversations", {
      kind: "direct", memberIds: [principalId],
    });
    if (actorIdentity.current === identity && navigationScope.current === scope) {
      selectConversation(result.id);
    }
  }
  const threadPending = useRef(false);
  const threadRequest = useRef<{ agentId: string; sourceMessageId?: string; id: string } | null>(null);
  const [threadBusy, setThreadBusy] = useState(false);
  async function createThread(agentId: string, title?: string, requestId: string = crypto.randomUUID(), options?: { purpose?: 'goal' | 'task'; category?: string; sourceMessageId?: string }) {
    const parent = await mutate<Conversation>('/conversations', { kind: 'direct', memberIds: [agentId] });
    return mutate<Conversation>('/conversations', { kind: 'direct', name: title, memberIds: [agentId], thread: { parentId: parent.id, purpose: options?.purpose ?? 'task', category: options?.category, sourceMessageId: options?.sourceMessageId, requestId } });
  }
  async function newSideChat(agentId: string, sourceMessageId?: string) {
    if (threadPending.current) return;
    if (!sourceMessageId && companionMain && agentId === ownAgent?.id) {
      const empty = reusableSideChat(companionChats.threads, [...messagesByConversation.values()].flat(), companionMain, actorId, active?.id);
      if (empty) { selectConversation(empty.id, { companionMenu: true }); return; }
    }
    threadPending.current = true; setThreadBusy(true);
    if (!threadRequest.current || threadRequest.current.agentId !== agentId || threadRequest.current.sourceMessageId !== sourceMessageId)
      threadRequest.current = { agentId, sourceMessageId, id: crypto.randomUUID() };
    const scope = navigationScope.current;
    try {
      const id = threadRequest.current.id;
      const sourceTitle = sourceMessageId ? data?.messages.find(m => m.id === sourceMessageId)?.text.trim().slice(0, 80) : undefined;
      const chat = await createThread(agentId, sourceTitle || undefined, id, { sourceMessageId });
      if (sourceMessageId) await mutate('/messages', { conversationId: chat.id, text: t('继续处理这件事，给出实际结果。'), requestId: `thread:${id}` });
      threadRequest.current = null;
      if (actorIdentity.current === identity && navigationScope.current === scope) selectConversation(chat.id, { companionMenu: true });
    } catch (cause) { notify(userFacingError(cause, t('暂时没能开始，请检查后重试。')), "error"); }
    finally { threadPending.current = false; setThreadBusy(false); }
  }
  async function deleteSideChat(chat: Conversation) {
    // Navigate before the deletion broadcast so the active route never points at a missing chat.
    if (active?.id === chat.id && chat.thread) selectConversation(chat.thread.parentId, { companionMenu: true });
    try {
      await mutate(`/conversations/${chat.id}`, {}, 'DELETE');
      return actorIdentity.current === identity;
    } catch (cause) {
      if (!isStaleIdentityError(cause)) notify(userFacingError(cause, t('删除失败，请重试')), "error");
      return false;
    }
  }
  async function startInitiativeChat(agentId: string, title: string, text?: string, requestId?: string, options?: { purpose?: 'goal' | 'task'; category?: string; conversation?: Conversation }): Promise<InitiativeChatSession> {
    const conversation = options?.conversation ?? await createThread(agentId, title, requestId, options);
    const message = text ? await mutate<Message>('/messages', { conversationId: conversation.id, text, requestId }) : undefined;
    return { conversation, title, startMessageId: message?.id };
  }
  async function addFriend(id: string) {
    const result = await mutate<{ request?: { status: string } }>("/friends", { principalId: id });
    notify(result.request?.status === "pending" ? t("申请已发送，等待伙伴主人同意") : t("已添加为朋友"));
  }
  if ((!data || !me) && !error) return <AppLoading />;
  if (!data || !me)
    return (
      <div className="loading-screen">
        <img className="brand-image brand-logo" src="/brand/logo.svg" width="2092" height="314" alt="mewa" />
        <RequestError as="p" message={t(error)} />
        {error && (
          <button className="button primary" onClick={() => void refresh()}>
            {t("重新连接")}</button>
        )}
      </div>
    );
  const unread = (id: string) => unreadByConversation.get(id) || 0;
  const conversationName = (conversation: Conversation) => conversation.kind === "direct" && !conversation.thread
    ? principalById.get(conversation.memberIds.find((id) => id !== actorId) || "")?.name || conversation.name
    : conversation.name;
  const isOwnAgentConversation = (conversation: Conversation) =>
    conversation.kind === "direct" && !conversation.thread && conversation.memberIds.some(id => principalById.get(id)?.ownerId === actorId);
  const conversationTime = (conversation: Conversation) =>
    Date.parse(messagesByConversation.get(conversation.id)?.at(-1)?.createdAt ?? conversation.createdAt);
  const menuConversation = data.conversations.find(c => c.id === conversationMenu);
  async function updateConversation(conversation: Conversation, patch: { pinned?: boolean; muted?: boolean }) {
    if (conversationBusy) return;
    setConversationBusy(true);
    try {
      await mutate(`/conversations/${conversation.id}`, patch, 'PATCH');
      setConversationMenu(null); setSwipedConversation(null);
    } catch (cause) { notify(userFacingError(cause, t('暂时没能完成，请再试一次。')), "error"); }
    finally { setConversationBusy(false); }
  }
  const visibleConversations = data.conversations
    .filter(
      (c) => !c.thread &&
        conversationName(c)
          .toLowerCase()
          .includes(listSearch.trim().toLowerCase()) &&
        (listFilter === "all" ||
          (listFilter === "groups" && c.kind === "group") ||
          (listFilter === "unread" && unread(c.id) > 0)),
    )
    .sort((a, b) =>
      Number(isOwnAgentConversation(b)) - Number(isOwnAgentConversation(a)) ||
      Number(!!b.pinned) - Number(!!a.pinned) ||
      conversationTime(b) - conversationTime(a),
    );
  const companionMenuOpen = desktop && companionSidebar?.actorId === actorId && companionSidebar.parentId === companionMain?.id;
  const sidebar = <CompanionSidebar remote={data?.history ? { actorId, revision: data.revision } : undefined} showThreads={desktop} open={companionMenuOpen} main={companionMain} threads={companionChats.threads} messages={messagesByConversation}
    unread={unreadByConversation} activeId={active?.id} connected={connected} creating={threadBusy}
    onBack={() => setCompanionSidebar(null)} onSelect={selectConversation} onDelete={deleteSideChat} onCreate={() => { if (ownAgent) void newSideChat(ownAgent.id); }} overview={<>
        <div className="sidebar-heading">
          <div className="wordmark">{t("聊天")}</div>
          <button
            className="icon-button new-chat"
            aria-label={t("新建群聊")}
            title={t("新建群聊")}
            onClick={() => setDialog("group")}
          >
            <Plus size={21} />
          </button>
        </div>

        <label className="search-field">
          <MagnifyingGlass size={17} />
          <input
            placeholder={t("搜索聊天")}
            value={listSearch}
            onChange={(e) => setListSearch(e.target.value)}
          />
          {listSearch && (
            <button aria-label={t("清空搜索")} onClick={() => setListSearch("")}>
              <X size={14} />
            </button>
          )}
        </label>
        <div className="list-filters" role="tablist" aria-label={t("筛选聊天")}>
          {[
            ["all", t("全部")],
            ["unread", t("未读")],
            ["groups", t("群聊")],
          ].map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={listFilter === id}
              className={listFilter === id ? "selected" : ""}
              onClick={() => setListFilter(id)}
            >
              {label}
              {id === "unread" && <span className="tiny-dot" />}
            </button>
          ))}
        </div>
        <div className="conversation-list">
          {visibleConversations.length === 0 && (
            <div className="list-empty">
              <ChatCircle size={28} />
              <h3>{listSearch ? t("没有找到相关聊天") : listFilter === "groups" ? t("还没有群聊") : listFilter === "unread" ? t("消息都看完了") : t("开始一段对话")}</h3>
              <p>{listSearch ? t("换个关键词试试，或查看全部聊天。") : listFilter === "groups" ? t("把朋友和 AI 伙伴放进同一个群，一起聊聊。") : listFilter === "unread" ? t("有新消息时，会显示在这里。") : ownAgent ? t("你的 AI 伙伴已经准备好了，随时可以聊聊。") : t("添加一位朋友，开始聊天。")}</p>
              <div className="empty-actions">
                {listSearch || listFilter === "unread" ? <button onClick={() => { setListFilter("all"); setListSearch(""); }}>{t("查看全部")}</button>
                  : listFilter === "groups" ? <button onClick={() => setDialog("group")}>{t("新建群聊")}</button>
                  : <>
                    {ownAgent && <button disabled={!connected} onClick={() => void openChat(ownAgent.id).catch(cause => notify(userFacingError(cause, t("暂时没能完成，请再试一次。")), "error"))}>{t("和 {0} 聊聊", { 0: ownAgent.name })}</button>}
                    <button onClick={() => setDialog("add")}>{t("添加朋友")}</button>
                  </>}
              </div>
            </div>
          )}
          {visibleConversations.map((c, index) => {
            const last = messagesByConversation.get(c.id)?.at(-1);
            const other = principalById.get(c.memberIds.find((id) => id !== actorId) || "");
            const count = unread(c.id);
            return (
              <div key={c.id}>
                {c.pinned && (index === 0 || !visibleConversations[index - 1]?.pinned) && (
                  <div className="list-section-label">
                    <PushPin size={12} />
                    {t("置顶聊天")}</div>
                )}
                <SwipeConversation enabled={!desktop} name={conversationName(c)} muted={c.muted} open={swipedConversation === c.id}
                  onOpen={() => setSwipedConversation(c.id)} onClose={() => setSwipedConversation(null)}
                  onMore={() => { setSwipedConversation(null); setConversationMenu(c.id); }} onMute={() => void updateConversation(c, { muted: !c.muted })}>
                <button
                  className={`conversation-item ${view === "chat" && active?.id === c.id ? "selected" : ""}`}
                  data-own-companion={isOwnAgentConversation(c) || undefined}
                  onClick={() => {
                    if (swipedConversation === c.id) { setSwipedConversation(null); return; }
                    const showCompanionMenu = desktop && c.id === companionMain?.id && companionChats.threads.length > 0;
                    selectConversation(c.id, { companionMenu: showCompanionMenu });
                  }}
                >
                  <div className="conversation-avatar">
                    {c.kind === "group" ? (
                      <GroupAvatar members={c.memberIds.map(id => principalById.get(id)).filter(person => person !== undefined)}
                        label={c.name} conversationId={c.id} />
                    ) : (
                      other && <Avatar principal={other} size={36} framing="body" conversationId={c.id} />
                    )}
                  </div>
                  <div className="conversation-preview">
                    <div className="conversation-name">
                      <strong>{conversationName(c)}</strong>
                      {c.muted && <BellSimpleSlash size={13} />}
                      <time>{last ? time(last.createdAt) : t("刚刚")}</time>
                    </div>
                    <div className="conversation-excerpt">
                      <span>
                        {last
                          ? `${c.kind === "group" && !last.system ? `${principalById.get(last.senderId)?.name}: ` : ""}${messagePreview(last)}`
                          : t("从一句你好开始")}
                      </span>
                      {count > 0 && (
                        <b className="unread-count" aria-label={t("{0} 条未读", { 0: count })}>{count > 9 ? "9+" : count}</b>
                      )}
                    </div>
                  </div>
                </button>
                </SwipeConversation>
              </div>
            );
          })}
        </div>
      </>} />;
  return (
    <AvatarRuntimeProvider key={actorId} data={data} connected={connected} unreadByPrincipal={unreadByPrincipal}>
    <AgentPresenceProvider data={data} viewerId={actorId} connected={connected} connecting={!connected && status !== "offline"}>
    <ArtifactPreviewProvider viewerId={actorId}>
    <AgentApprovalsProvider principal={data.principals.find(person => person.kind === "agent" && person.ownerId === actorId)} viewerId={actorId} connected={connected}>
    <div
      style={{ height: viewport.height, top: viewport.top }}
      className={`app-shell ${viewport.keyboard ? "keyboard-open" : ""} ${viewport.keyboard && viewport.height < 220 ? "keyboard-tight" : ""} ${viewport.keyboard && viewport.height < 120 ? "keyboard-ultra" : ""} ${view !== "chat" || routeMissing ? "social-open" : ""} ${showDetails && !agentDetailsOpen && view === "chat" ? "has-details" : ""} ${agentDetailsOpen ? "has-agent-details" : ""} ${mobileChat && view === "chat" && !routeMissing ? "mobile-chat-open" : ""}`}
    >

      <nav className="nav-rail" aria-label={t("主导航")}>
        <button
          className="brand-mark"
          aria-label={t("mewa 首页")}
          onClick={() => {
            navigatePage("chat");
          }}
        >
          <img className="brand-image brand-icon" src="/brand/icon.svg" width="776" height="314" alt="" aria-hidden="true" />
        </button>
        <div className="rail-links">
          <span className="t-tt-wrap">
            <button
              className={`rail-button t-tt-trigger nav-messages ${view === "chat" ? "active" : ""}`}
              aria-label={t("消息")}
              aria-current={view === "chat" ? "page" : undefined}
              aria-describedby="nav-messages-label"
              onClick={() => {
                navigatePage("chat");
              }}
            >
              <MessageCircle size={26} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <span className="t-tt" id="nav-messages-label" role="tooltip">{t("消息")}</span>
          </span>
          <span className="t-tt-wrap">
            <button
              className={`rail-button t-tt-trigger nav-friends ${view === "friends" ? "active" : ""}`}
              aria-label={t("朋友")}
              aria-current={view === "friends" ? "page" : undefined}
              aria-describedby="nav-friends-label"
              onClick={() => {
                navigatePage("friends");
              }}
            >
              <UsersRound size={26} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <span className="t-tt" id="nav-friends-label" role="tooltip">{t("朋友")}</span>
          </span>
          <span className="t-tt-wrap">
            <button
              className={`rail-button t-tt-trigger nav-agents ${view === "agents" ? "active" : ""}`}
              aria-label={t("伙伴")}
              aria-current={view === "agents" ? "page" : undefined}
              aria-describedby="nav-agents-label"
              onClick={() => {
                navigatePage("agents");
              }}
            >
              <Sparkles size={26} strokeWidth={1.75} aria-hidden="true" />
              {pendingAgentRequests > 0 && <span className="rail-request-badge" aria-hidden="true">{pendingAgentRequests > 9 ? "9+" : pendingAgentRequests}</span>}
            </button>
            <span className="t-tt" id="nav-agents-label" role="tooltip">{pendingAgentRequests ? t("伙伴 · {0} 条好友申请", { 0: pendingAgentRequests }) : t("伙伴")}</span>
          </span>
          {(['ideas', 'goals'] as const).map(page => <span className="t-tt-wrap" key={page}>
            <button className={`rail-button t-tt-trigger ${view === page ? 'active' : ''}`} aria-label={page === 'ideas' ? t('点子') : t('目标')} aria-current={view === page ? 'page' : undefined} aria-describedby={`nav-${page}-label`} onClick={() => navigatePage(page)}>
              {page === 'ideas' ? <Lightbulb size={26} strokeWidth={1.75} /> : <Target size={26} strokeWidth={1.75} />}
            </button><span className="t-tt" id={`nav-${page}-label`} role="tooltip">{page === 'ideas' ? t('点子') : t('目标')}</span>
          </span>)}
        </div>
        <div className="rail-bottom">
          <button
            className="self-avatar account-settings-trigger"
            aria-label={t("账号与设置")}
            title={t("账号与设置")}
            aria-haspopup="dialog"
            onClick={() => openProfile(actorId)}
          >
            <Avatar principal={me} size={34} />
          </button>
        </div>
      </nav>
      {view === "chat" && !routeMissing && (!desktop && mobileInbox ?
        <Modal title={t("聊天")} placement="left" className="mobile-inbox-drawer" header={<></>} onClose={() => setMobileInbox(false)}>{sidebar}</Modal> : sidebar)}
      {menuConversation && <Modal title={conversationName(menuConversation)} className="mobile-action-sheet" onClose={() => setConversationMenu(null)}>
        <div className="sheet-actions">
          <button disabled={conversationBusy || isOwnAgentConversation(menuConversation)} onClick={() => void updateConversation(menuConversation, { pinned: !menuConversation.pinned })}><PushPin size={20} /><span>{isOwnAgentConversation(menuConversation) ? t("你的伙伴始终置顶") : t(menuConversation.pinned ? "取消置顶" : "置顶聊天")}</span></button>
          <button disabled={conversationBusy} onClick={() => void updateConversation(menuConversation, { muted: !menuConversation.muted })}><BellSimpleSlash size={20} /><span>{t(menuConversation.muted ? "关闭免打扰" : "消息免打扰")}</span></button>
          <button onClick={() => selectConversation(menuConversation.id)}><ChatCircle size={20} /><span>{t("打开聊天")}</span></button>
        </div>
      </Modal>}
      {routeMissing ? (
        <main className="welcome-empty route-not-found">
          <h1>{t("页面不存在")}</h1>
          <p>{t("链接可能已失效，或你没有查看此内容的权限。")}</p>
          <button className="button secondary" onClick={() => navigatePage("chat")}>{t("返回聊天")}</button>
        </main>
      ) : view === "chat" && active ? (
        <AvatarConversationScope conversationId={active.id}>
          <ChatView
            key={`${actorId}-${active.id}`}
            draftStore={draftStore}
            data={data}
            remoteHistory={remoteHistory}
            conversation={active}
            actorId={actorId}
            canManage={demo || active.ownerId === actorId}
            connected={connected}
            connectionFailed={status === "offline"}
            compact={!desktop}
            visible={activeVisible}
            onRead={() => { if (activeVisible) acknowledgeInteractedConversation(active.id); }}
            onBack={() => { retainedInboxRoute.current = activeId; setMobileInbox(true); }}
            onOpenConversation={selectConversation}
            creatingThread={threadBusy}
            onNewThread={active.kind === 'direct' && active.memberIds.some(id => principalById.get(id)?.ownerId === actorId) ? (sourceMessageId) => void newSideChat(active.memberIds.find(id => principalById.get(id)?.ownerId === actorId)!, sourceMessageId) : undefined}
            onProfile={openProfile}
            onReview={(id) => openProfile(id, "approvals")}
            onImage={openImage}
            onDetails={() => {
              closeProfile();
              window.matchMedia("(max-width: 1100px)").matches
                ? setDialog("details")
                : setShowDetails(!showDetails);
            }}
            showDetails={showDetails}
            onInvite={() => setDialog("invite")}
            onManage={() => setDialog("members")}
            onRename={() => setDialog("rename")}
            onNotify={notify}
            mutate={mutate}
          />
          {showDetails && !agentDetailsOpen && (
            <DetailsPanel
              data={data}
              conversation={active}
              actorId={actorId}
              onProfile={openProfile}
              onAddMember={() => setDialog("invite")}
              onRename={() => setDialog("rename")}
              onImage={openImage}
            />
          )}
        </AvatarConversationScope>
      ) : view === "chat" ? (
        <main className="welcome-empty">
          {ownAgent ? <Avatar principal={ownAgent} size={72} /> : <div className="auth-symbol"><MessageCircle size={30} strokeWidth={1.5} /></div>}
          <h1>{tr("你好，{0}", { 0: me.name })}</h1>
          <p>{ownAgent ? t("{0} 在这里。分享今天的小事，或一起想想接下来要做什么。", { 0: ownAgent.name }) : t("添加朋友，或邀请朋友和 AI 伙伴一起聊聊。")}</p>
          <div className="welcome-actions">
            {ownAgent && <button className="button primary" disabled={!connected} onClick={() => void openChat(ownAgent.id).catch(cause => notify(userFacingError(cause, t("暂时没能完成，请再试一次。")), "error"))}><Sparkles size={18} />{t("和 {0} 聊聊", { 0: ownAgent.name })}</button>}
            <button className="button secondary" onClick={() => setDialog("group")}><UsersRound size={18} />{t("新建群聊")}</button>
            <button className="button secondary" onClick={() => setDialog("add")}>{t("添加朋友")}</button>
          </div>
        </main>
      ) : view === 'goals' || view === 'ideas' ? <DeferredContent key={`${actorId}:${view}`}><InitiativePage key={`${actorId}:${view}`} view={view} data={data} actorId={actorId} onOpenChat={openChat} startChat={startInitiativeChat} threadId={pageRoute.view === 'goals' || pageRoute.view === 'ideas' ? pageRoute.threadId : undefined}
        renderChat={(session, close) => <AvatarConversationScope conversationId={session.conversation.id}><ChatView
          key={`${actorId}-${session.conversation.id}-${session.startMessageId ?? 'main'}`} draftStore={draftStore} data={data} remoteHistory={remoteHistory} conversation={session.conversation}
          actorId={actorId} canManage={false} connected={connected} connectionFailed={status === "offline"} compact={!desktop} visible={true} panelTitle={session.title} startMessageId={session.startMessageId}
          onRead={() => acknowledgeInteractedConversation(session.conversation.id)} onBack={close} onProfile={openProfile} onReview={id => openProfile(id, 'approvals')}
          onOpenConversation={selectConversation}
          onImage={openImage} onDetails={() => openProfile(session.conversation.memberIds.find(id => id !== actorId)!)} showDetails={false}
          onInvite={() => {}} onManage={() => {}} onRename={() => {}} onNotify={notify} mutate={mutate}
        /></AvatarConversationScope>} /></DeferredContent> : view === "billing" ? <DeferredContent key={`${actorId}:billing`}><BillingPage key={actorId} viewerId={actorId} route={pageRoute.view === "billing" ? pageRoute : billingRoute()} onBack={() => appRouter().navigate(parseRoute(pageRoute.view === "billing" ? pageRoute.from : "/chat"))} /></DeferredContent> : (
        <DeferredContent key={`${actorId}:${view}`}><SocialView
          view={view === "friends" ? "friends" : "agents"}
          data={data}
          actorId={actorId}
          onOpenChat={openChat}
          onProfile={openProfile}
          onCustomize={(id) => openProfile(id, "identity")}
          onAddFriend={addFriend}
          onRespondRequest={async (id, action) => {
            await mutate(`/agent-requests/${id}`, { action });
            notify(action === "accept" ? t("已同意，TA 可以和你的伙伴聊天了") : t("已拒绝这次申请"));
          }}
          onCreateGroup={() => setDialog("group")}
          onFindFriends={() => setDialog("add")}
          onManagePlan={openBilling}
        /></DeferredContent>
      )}
      {dialog === "group" && (
        <GroupDialog
          data={data}
          actorId={actorId}
          onClose={() => setDialog(null)}
          onFindFriends={() => setDialog("add")}
          onCreate={async (name, memberIds) => {
            const scope = navigationScope.current;
            const c = await mutate<Conversation>("/conversations", {
              kind: "group",
              name,
              memberIds,
            });
            if (actorIdentity.current !== identity || navigationScope.current !== scope) return;
            selectConversation(c.id);
            setDialog(null);
            notify(t("群聊已创建"));
          }}
        />
      )}
      {dialog === "rename" && active && (active.kind === "group" || active.thread) && (
        <GroupNameDialog key={active.id} name={active.name} subject={active.thread ? 'thread' : 'group'} onClose={() => setDialog(null)}
          onSave={async name => {
            await mutate(`/conversations/${active.id}`, { name }, "PATCH");
            notify(t(active.thread ? '旁聊名称已更新' : "群名称已更新"));
          }} />
      )}
      {(dialog === "add" || dialog === "invite") && (
        <InviteDialog
          data={data}
          conversation={active}
          actorId={actorId}
          mode={dialog}
          onClose={() => setDialog(null)}
          onAdd={async (id) => {
            if (dialog === "invite" && active) {
              await mutate(`/conversations/${active.id}/members`, {
                principalId: id,
                action: "add",
              });
              notify(t("已加入群聊"));
            } else await addFriend(id);
          }}
        />
      )}
      {dialog === "details" && active && (
        <Modal
          title={active.kind === "group" ? t("群聊详情") : t("聊天详情")}
          className="chat-details-dialog"
          onClose={() => setDialog(null)}
        >
          <DetailsPanel
            data={data}
            conversation={active}
            actorId={actorId}
            onProfile={(id) => {
              setDialog(null);
              openProfile(id);
            }}
            onAddMember={() => setDialog("invite")}
            onRename={() => setDialog("rename")}
            onImage={openImage}
          />
          {active.kind === "group" && (
            <button
              className="button secondary full-width modal-footer-action"
              onClick={() => setDialog("members")}
            >
              <Users size={17} />
              {demo || active.ownerId === actorId ? t("管理群成员") : t("查看群成员")}
            </button>
          )}
        </Modal>
      )}
      {dialog === "members" && active && (
        <MemberDialog
          data={data}
          conversation={active}
          actorId={actorId}
          canManage={demo || active.ownerId === actorId}
          onClose={() => setDialog(null)}
          onRemove={async (id) => {
            await mutate(`/conversations/${active.id}/members`, {
              principalId: id,
              action: "remove",
            });
            if (id === actorId) { setDialog(null); navigatePage("chat"); setShowDetails(false); notify(t("已退出群聊")); }
            else notify(t("成员已移出群聊"));
          }}
        />
      )}
      {agentDetailsOpen && profilePrincipal && <DeferredContent key={`${actorId}:${profilePrincipal.id}`} onClose={() => { closeProfile(); setEditingAgentProfile(false); }}><AgentDetailsPanel
        key={`${actorId}:${profilePrincipal.id}`}
        principal={profilePrincipal}
        viewerId={actorId}
        connected={connected}
        conversationId={view === "chat" ? active?.id : undefined}
        revision={data.revision}
        tab={agentDetailsTab}
        onTabChange={tab => { if (route.view === "profile") appRouter().navigate({ ...route, tab }); }}
        isFriend={data.friendIds.includes(profilePrincipal.id)}
        requestPending={(data.agentRequests ?? []).some(item => item.requesterId === actorId && item.agentId === profilePrincipal.id && item.status === "pending")}
        onClose={() => { closeProfile(); setEditingAgentProfile(false); }}
        onEditProfile={() => setEditingAgentProfile(true)}
        onChat={() => openChat(profilePrincipal.id)}
        onAdd={() => addFriend(profilePrincipal.id)}
        onMutated={() => void refresh()}
      /></DeferredContent>}
      {profilePrincipal && (!agentDetailsOpen || editingAgentProfile) && (
        <ProfileDialog
          key={`${actorId}-${profilePrincipal.id}`}
          principal={profilePrincipal}
          initialEditing={!!agentDetailsOpen}
          accountEmail={email}
          accountSettings={profilePrincipal.id === actorId ? <DeferredContent key={actorId} inline><AccountSettings actorId={actorId} demo={demo} onBilling={openBilling} /></DeferredContent> : undefined}
          onLogout={onLogout ? logout : undefined}
          loggingOut={loggingOut}
          logoutError={logoutError}
          principals={data.principals}
          actorId={actorId}
          isFriend={data.friendIds.includes(profilePrincipal.id)}
          requestPending={(data.agentRequests ?? []).some(item => item.requesterId === actorId && item.agentId === profileId && item.status === "pending")}
          onClose={() => agentDetailsOpen ? setEditingAgentProfile(false) : closeProfile()}
          onChat={() => openChat(profilePrincipal.id)}
          onAdd={() => addFriend(profilePrincipal.id)}
          onSaveProfile={!demo || agentDetailsOpen ? async (profile) => {
            await mutate(`/principals/${profilePrincipal.id}`, profile, "PATCH");
            notify(t("资料已更新"));
            if (agentDetailsOpen) setEditingAgentProfile(false);
          } : undefined}
          onSave={async (soul) => {
            await mutate(`/principals/${profileId}`, { soul }, "PATCH");
            notify(t("个性设定已保存"));
          }}
        />
      )}
      {image && (
        <Modal
          title={t("查看图片")}
          className="image-modal"
          onClose={() => setImage(null)}
          wide
        >
          <img src={image.url} alt={image.name} referrerPolicy="no-referrer" />
          <a className="button secondary image-download" href={image.url} download={image.name}>{t("下载图片")}</a>
        </Modal>
      )}
      {messageHolder}
    </div>
    </AgentApprovalsProvider>
    </ArtifactPreviewProvider>
    </AgentPresenceProvider>
    </AvatarRuntimeProvider>
  );
}

type Mutate = <T>(path: string, body: unknown, method?: string, onCommitted?: (result: T) => void) => Promise<T>;
function ChatView({
  remoteHistory,
  panelTitle,
  startMessageId,
  draftStore,
  data,
  conversation,
  actorId,
  canManage,
  connected,
  connectionFailed,
  compact,
  visible,
  onRead,
  onBack,
  onOpenConversation,
  onNewThread,
  creatingThread = false,
  onProfile,
  onReview,
  onImage,
  onDetails,
  showDetails,
  onInvite,
  onManage,
  onRename,
  onNotify,
  mutate,
}: {
  remoteHistory?: HistoryControls;
  panelTitle?: string;
  startMessageId?: string;
  draftStore: ConversationDraftStore;
  data: Bootstrap;
  conversation: Conversation;
  actorId: string;
  canManage: boolean;
  connected: boolean;
  connectionFailed: boolean;
  compact: boolean;
  visible: boolean;
  onRead: () => void;
  onBack: () => void;
  onOpenConversation: (id: string) => void;
  onNewThread?: (sourceMessageId?: string) => void;
  creatingThread?: boolean;
  onProfile: (id: string) => void;
  onReview: (id: string) => void;
  onImage: (url: string, name?: string) => void;
  onDetails: () => void;
  showDetails: boolean;
  onInvite: () => void;
  onManage: () => void;
  onRename: () => void;
  onNotify: (text: string, type?: NoticeType) => void;
  mutate: Mutate;
}) {
  useLocale();
  const mounted = useRef(true);
  const visibleRef = useRef(visible); visibleRef.current = visible;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const entry = useSyncExternalStore(draftStore.subscribe, () => draftStore.get(actorId, conversation.id));
  const googleContinueRequestIds = useRef<Record<string, string>>({});
  const [attachmentQuota, setAttachmentQuota] = useState<AttachmentStorageUsage | null>(null);
  const [cleaningAttachments, setCleaningAttachments] = useState(false);
  const [cleanupError, setCleanupError] = useState("");
  const cleanupRequestId = useRef<string | null>(null);
  const cleanupPending = useRef(false);
  const { composer, sending, sends: sendCoordinator } = entry;
  const setComposer = (update: (previous: ComposerState) => ComposerState) =>
    draftStore.update(actorId, conversation.id, (previous) => ({ ...previous, composer: update(previous.composer) }));
  const setSending = (value: boolean) => draftStore.update(actorId, conversation.id, (previous) => ({ ...previous, sending: value }));
  const { draft, reply, attachment } = composer;
  const setDraft = (value: string | ((previous: string) => string), caret?: number) =>
    setComposer((previous) =>
      editDraft(
        previous,
        typeof value === "function" ? value(previous.draft) : value,
        caret,
      ),
    );
  const setReply = (value: Message | null) => {
    if (!value?.generating) setComposer((previous) => editReply(previous, value));
  };
  const setAttachment = (value: MessageAttachment | undefined) =>
    setComposer((previous) => editAttachment(previous, value));
  const [searchOpen, setSearchOpen] = useState(false);
  const searchPosition = useRef<{ top: number; atBottom: boolean } | null>(null);
  const searchTarget = useRef<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState<string | null>(null);
  const [composeMenu, setComposeMenu] = useState(false);
  const [expandedReactions, setExpandedReactions] = useState(false);
  const pendingReactions = new Set(Object.entries(entry.reactions ?? {}).filter(([, change]) => change.pending).map(([id]) => id));
  const [reactionBursts, setReactionBursts] = useState<Record<string, number>>({});
  const reactionSerial = useRef(0);
  const [messageMenuId, setMessageMenuId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [selectedText, setSelectedText] = useState<string | null>(null);
  const [messageMenuAnchor, setMessageMenuAnchor] = useState({ left: 16, top: 100 });
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deletionPending = useRef(false);
  const reactionTrigger = useRef<HTMLElement | null>(null);
  const reactionPanel = useRef<HTMLDivElement>(null);
  const messageMenuPanel = useRef<HTMLDivElement>(null);
  const composerMenuPanel = useRef<HTMLDivElement>(null);
  const composerAddButton = useRef<HTMLButtonElement>(null);
  const messageMenuTrigger = useRef<HTMLElement | null>(null);
  const [reactionAnchor, setReactionAnchor] = useState({
    left: 16,
    top: 100,
    width: 332,
  });
  function positionReaction(trigger: HTMLElement, expanded = false) {
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(compact ? 312 : 228, window.innerWidth - 24);
    const height = expanded ? (compact ? 176 : 132) : (compact ? 52 : 40);
    setReactionAnchor({ width, left: Math.max(12, Math.min(rect.left - width / 2 + rect.width / 2, window.innerWidth - width - 12)), top: Math.max(12, Math.min(rect.top > height + 16 ? rect.top - height - 8 : rect.bottom + 8, window.innerHeight - height - 12)) });
  }
  function openReaction(id: string, trigger: HTMLElement) {
    if (data.messages.find(message => message.id === id)?.generating) return;
    const stableTrigger = messageMenuId ? messageMenuTrigger.current || trigger : trigger;
    reactionTrigger.current = stableTrigger;
    positionReaction(stableTrigger);
    setExpandedReactions(false);
    setMessageMenuId(null);
    setPicker(picker === id ? null : id);
  }
  function openMessageMenu(id: string, trigger: HTMLElement) {
    if (data.messages.find(message => message.id === id)?.generating) return;
    const rect = trigger.getBoundingClientRect();
    messageMenuTrigger.current = trigger;
    setConfirmDelete(false);
    setExpandedReactions(false);
    setMessageMenuAnchor({ left: Math.max(12, Math.min(rect.right - 208, window.innerWidth - 220)), top: Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 148)) });
    setPicker(null);
    setMessageMenuId(messageMenuId === id ? null : id);
  }
  function popoverKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation();
      const trigger = event.currentTarget.classList.contains("message-menu") ? messageMenuTrigger.current : event.currentTarget.classList.contains("reaction-picker") ? reactionTrigger.current : composerAddButton.current;
      setPicker(null); setMessageMenuId(null); setComposeMenu(false);
      requestAnimationFrame(() => { if (trigger?.isConnected) trigger.focus(); });
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (Math.max(0, index) + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next].focus();
  }
  useLayoutEffect(() => {
    const panel = picker && picker !== "compose" ? reactionPanel.current : messageMenuId ? messageMenuPanel.current : composeMenu || picker === "compose" ? composerMenuPanel.current : null;
    panel?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [picker, messageMenuId, expandedReactions, composeMenu]);
  async function copyMessage(message: Message) {
    if (message.generating) return;
    const content = message.text || (message.attachment?.type === "file" ? message.attachment.name : "");
    if (!content) return;
    try { await navigator.clipboard.writeText(content); onNotify(t("已复制")); }
    catch { onNotify(t("暂时无法复制，请选中文字后复制"), "error"); }
  }
  async function deleteMessage(message: Message) {
    if (message.generating || deletionPending.current) return;
    deletionPending.current = true;
    setDeletingId(message.id);
    try { await mutate(`/messages/${message.id}`, {}, "DELETE"); setMessageMenuId(null); }
    catch (e) { if (!isStaleIdentityError(e)) onNotify(userFacingError(e, t("删除失败，请重试")), "error"); }
    finally { deletionPending.current = false; setDeletingId(null); }
  }
  const [mentions, setMentions] = useState(false);
  const [mentionCursor, setMentionCursor] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [showScroll, setShowScroll] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  function replyTo(message: Message) {
    flushSync(() => { setReply(message); setMessageMenuId(null); setPicker(null); });
    focusComposer(inputRef.current);
  }
  const backGesture = useTouchGesture({ enabled: compact && visible && !searchOpen && !messageMenuId, direction: 'right', onSwipe: onBack });
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadSerial = useRef(0);
  const atBottom = useRef(true);
  const followNewContent = useCallback(() => {
    if (atBottom.current && !searchPosition.current && scrollRef.current)
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, []);
  const outgoing = useMemo(() => unconfirmedMessages(data.messages, entry.outgoing ?? []), [data.messages, entry.outgoing]);
  const pendingMessages = new Map(outgoing.filter(item => item.pending).map(item => [item.message.id, item.startedAt]));
  // Retire transport feedback once the canonical snapshot has caught up.
  useEffect(() => {
    const remainingReactions = Object.fromEntries(Object.entries(entry.reactions ?? {}).filter(([id, change]) => {
      const message = data.messages.find(item => item.id === id);
      return message && !message.deletedAt && (change.pending || reactionChoice(message, actorId) !== change.emoji);
    }));
    if (outgoing.length === (entry.outgoing?.length ?? 0) && Object.keys(remainingReactions).length === Object.keys(entry.reactions ?? {}).length) return;
    draftStore.update(actorId, conversation.id, previous => ({ ...previous, outgoing, reactions: remainingReactions }));
  }, [actorId, conversation.id, data.messages, draftStore, entry.outgoing, entry.reactions, outgoing]);
  const messages = useMemo(() => {
    const all = [...data.messages.filter(m => m.conversationId === conversation.id), ...outgoing.map(item => item.message).filter(m => m.conversationId === conversation.id)]
      .map(message => withReaction(message, actorId, entry.reactions?.[message.id]));
    const start = startMessageId ? all.findIndex(m => m.id === startMessageId) : -1;
    return start >= 0 ? all.slice(start) : all;
  }, [data.messages, conversation.id, startMessageId, outgoing, actorId, entry.reactions]);
  const messageById = useMemo(() => new Map([...(data.history?.relatedMessages ?? []), ...data.messages].map((message) => [message.id, message])), [data.messages, data.history?.relatedMessages]);
  const actionMessage = messageMenuId ? messageById.get(messageMenuId) : undefined;
  const principalById = useMemo(() => new Map(data.principals.map((person) => [person.id, person])), [data.principals]);
  const members = conversation.memberIds.map(id => principalById.get(id)).filter(person => person !== undefined);
  const history = useMessageHistory({ messages, scopeKey: conversation.id, scrollRef, atBottomRef: atBottom, remote: remoteHistory });
  const delivery = useBubbleDelivery(messages, principalById, connected && visible && !searchOpen);
  const replyPlaceholders = pendingReplyMessages(data, conversation, connected && visible && !searchOpen);
  const placeholderIds = new Set(replyPlaceholders.map(message => message.id));
  const shownMessages = [...history.visibleMessages, ...replyPlaceholders];
  const humanMessages = useMemo(() => messages.filter(message => principalById.get(message.senderId)?.kind !== "agent"), [messages, principalById]);
  useMessageArrivals(humanMessages, scrollRef);
  function openSearch() {
    searchPosition.current = { top: scrollRef.current?.scrollTop || 0, atBottom: atBottom.current };
    setSearchOpen(true);
    setMenu(false);
    setPicker(null);
    setMessageMenuId(null);
  }
  function closeSearch(messageId: string | null = null) {
    searchTarget.current = messageId;
    setSearchOpen(false);
  }
  useLayoutEffect(() => {
    if (searchOpen || !searchPosition.current) return;
    const position = searchPosition.current;
    searchPosition.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = position.top;
    atBottom.current = position.atBottom;
    if (searchTarget.current) {
      history.revealMessage(searchTarget.current);
      searchTarget.current = null;
    }
  }, [searchOpen, history]);
  const mentionQuery = mentionQueryAt(draft, mentionCursor)?.query.toLocaleLowerCase() || "";
  const mentionCandidates = onlineFirst(members.filter((p) => p.id !== actorId && (
    p.name.toLocaleLowerCase().includes(mentionQuery) || p.id.toLocaleLowerCase().includes(mentionQuery)
    || companionOwnerLabel(p, data.principals)?.toLocaleLowerCase().includes(mentionQuery)
  )));
  const activeMention = Math.min(mentionIndex, Math.max(0, mentionCandidates.length - 1));
  function chooseMention(principal: Principal) {
    const inserted = insertMention(draft, mentionCursor, principal.name);
    if (inserted.text.length > 8000) { onNotify(t("消息最多 8000 字，请先精简一些内容"), "warning"); return; }
    setComposer(previous => chooseComposerMention(previous, mentionCursor, principal).composer);
    setMentions(false);
    requestAnimationFrame(() => {
      focusComposer(inputRef.current);
      inputRef.current?.setSelectionRange(inserted.caret, inserted.caret);
    });
  }
  const other = members.find((p) => p.id !== actorId);
  const replyingKey = replyPlaceholders.map(message => message.id).join("\u0000");
  const scrollBottom = () => {
    const s = scrollRef.current;
    if (s) {
      s.scrollTo({ top: s.scrollHeight, behavior: "instant" });
      atBottom.current = true;
      setShowScroll(false);
    }
  };
  useLayoutEffect(() => {
    if (searchPosition.current) return;
    const s = scrollRef.current;
    if (s && atBottom.current) {
      s.scrollTop = s.scrollHeight;
      setShowScroll(false);
    } else if (s) setShowScroll(true);
  }, [messages.length, replyingKey, delivery]);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current && !searchPosition.current) {
        scroll.scrollTop = scroll.scrollHeight;
        setShowScroll(false);
      }
    });
    observer.observe(scroll);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (picker || menu || mentions || composeMenu || messageMenuId) {
      function close(e: MouseEvent) {
        // Sheets own outside dismissal. The click synthesized after a long press
        // can target the newly inert background when the finger lifts.
        if (compact && (messageMenuId || composeMenu || menu || picker === "compose")) return;
        if (!e.composedPath().some((target) => target instanceof Element && target.matches(".popover-host, textarea"))) {
          setPicker(null);
          setMenu(false);
          setMentions(false);
          setComposeMenu(false);
          setMessageMenuId(null);
        }
      }
      document.addEventListener("click", close);
      return () => document.removeEventListener("click", close);
    }
  }, [picker, menu, mentions, composeMenu, messageMenuId, compact]);
  async function deliverMessage(payload: MessagePayload & { choiceIndex?: number }, requestId: string) {
    const local = optimisticMessage(payload, requestId);
    atBottom.current = true;
    flushSync(() => draftStore.update(actorId, conversation.id, previous => ({
      ...previous, sending: true, outgoing: [...(previous.outgoing ?? []).filter(item => item.requestId !== requestId), local],
    })));
    scrollBottom();
    let committed = false;
    const accept = (result: Message) => {
      if (committed) return;
      committed = true;
      draftStore.update(actorId, conversation.id, previous => ({ ...previous,
        outgoing: previous.outgoing?.map(item => item.requestId === requestId
          ? { ...item, pending: false, message: { ...result, clientRequestId: requestId } } : item),
      }));
    };
    try {
      const result = await mutate<Message>('/messages', { ...payload, requestId }, 'POST', accept);
      accept(result);
      return result;
    } catch (error) {
      if (!committed) draftStore.update(actorId, conversation.id, previous => ({ ...previous,
        outgoing: previous.outgoing?.filter(item => item.requestId !== requestId),
      }));
      throw error;
    } finally { setSending(false); }
  }
  async function send() {
    if (!connected || (!draft.trim() && !attachment) || sending || cleanupPending.current) return;
    if (reply && data.messages.find((message) => message.id === reply.id)?.deletedAt) { onNotify(t("你回复的消息已删除，请取消引用后再发送。"), "warning"); return; }
    const sent = composer;
    const payload = {
      actorId,
      conversationId: conversation.id,
      text: sent.draft.trim(),
      replyToId: sent.reply?.id,
      attachment: sent.attachment,
      ...(conversation.kind === "group" ? { agentMentionIds: composerAgentMentionIds(sent) } : {}),
    };
    const attempt = sendCoordinator.begin(payload, () => crypto.randomUUID());
    if (!attempt) return;
    try {
      const result = await deliverMessage(payload, attempt.requestId);
      sendCoordinator.succeeded(attempt);
      setComposer((previous) => acknowledgeComposer(previous, sent));
      if (result.conversationId !== conversation.id && mounted.current && visibleRef.current) { onOpenConversation(result.conversationId); return; }
      atBottom.current = true;
      scrollBottom();
      focusComposer(inputRef.current);
    } catch (e) {
      sendCoordinator.failed(attempt);
      if (isStaleIdentityError(e)) return;
      if (e instanceof ApiRequestError && e.code === "ATTACHMENT_QUOTA_EXCEEDED" && e.details?.attachmentStorage) {
        setAttachmentQuota(e.details.attachmentStorage);
        setCleanupError("");
      } else onNotify(userFacingError(e, t("发送失败，内容已保留，请重试")), "error");
    }
  }
  async function cleanupAttachments() {
    if (!connected || sending || cleanupPending.current) return;
    cleanupPending.current = true;
    setCleaningAttachments(true); setCleanupError("");
    try {
      cleanupRequestId.current ??= crypto.randomUUID();
      const result = await mutate<AttachmentCleanupResult>("/attachments/cleanup", { requestId: cleanupRequestId.current });
      cleanupRequestId.current = null;
      setAttachmentQuota(null);
      onNotify(t("已清理 {0} 个附件，释放 {1}。待发送内容已保留，可再次发送。", { 0: result.removedFiles, 1: attachmentStorageSize(result.removedBytes) }));
    } catch (error) {
      if (!isStaleIdentityError(error)) setCleanupError(userFacingError(error, t("清理暂时没有完成，请重试。")));
    } finally { cleanupPending.current = false; setCleaningAttachments(false); }
  }
  async function continueGoogleTask(agentId?: string) {
    if (!connected || sending) throw new Error(t("聊天连接暂不可用，请稍后重试"));
    setSending(true);
    try {
      const ownedAgent = members.find(person => person.kind === "agent" && person.ownerId === actorId && (!agentId || person.id === agentId));
      const continuation = t("Google 授权已完成，请继续刚才的任务。");
      const text = conversation.kind === "group" && ownedAgent ? `@${ownedAgent.name} ${continuation}` : continuation;
      const scope = JSON.stringify([actorId, conversation.id, ownedAgent?.id]);
      googleContinueRequestIds.current[scope] ??= crypto.randomUUID();
      await mutate("/messages", { actorId, conversationId: conversation.id, text, ...(conversation.kind === "group" && ownedAgent ? { agentMentionIds: [ownedAgent.id] } : {}), requestId: googleContinueRequestIds.current[scope] });
      delete googleContinueRequestIds.current[scope];
      atBottom.current = true;
      scrollBottom();
    } finally { setSending(false); }
  }
  async function reaction(id: string, emoji: string) {
    const source = data.messages.find(message => message.id === id && !message.generating && !message.deletedAt);
    const current = draftStore.get(actorId, conversation.id);
    if (!source || current.reactions?.[id]?.pending) return;
    const existing = withReaction(source, actorId, current.reactions?.[id]);
    const choice = reactionChoice(existing, actorId) === emoji ? null : emoji;
    const key = `${id}:${emoji}`;
    const burst = choice ? ++reactionSerial.current : undefined;
    const startedAt = Date.now();
    flushSync(() => {
      draftStore.update(actorId, conversation.id, previous => ({ ...previous,
        reactions: { ...previous.reactions, [id]: { emoji: choice, pending: true, startedAt } },
      }));
      setPicker(null);
      setReactionBursts(previous => {
        const next = Object.fromEntries(Object.entries(previous).filter(([entry]) => !entry.startsWith(`${id}:`)));
        if (burst !== undefined) next[key] = burst;
        return next;
      });
    });
    let committed = false;
    const accept = (updated: Message) => {
      if (committed) return;
      committed = true;
      draftStore.update(actorId, conversation.id, previous => ({ ...previous,
        reactions: { ...previous.reactions, [id]: { emoji: reactionChoice(updated, actorId), pending: false, startedAt } },
      }));
    };
    try {
      accept(await mutate<Message>("/reactions", { messageId: id, emoji }, 'POST', accept));
    } catch (e) {
      if (committed) return;
      draftStore.update(actorId, conversation.id, previous => {
        const reactions = { ...previous.reactions };
        if (current.reactions?.[id]) reactions[id] = current.reactions[id];
        else delete reactions[id];
        return { ...previous, reactions };
      });
      setReactionBursts(previous => Object.fromEntries(Object.entries(previous).filter(([entry]) => !entry.startsWith(`${id}:`))));
      if (!isStaleIdentityError(e)) onNotify(userFacingError(e, t("表情回应失败，请再试一次。")), "error");
    }
  }
  async function upload(file?: File) {
    if (!file) return;
    if (file.size === 0) {
      onNotify(t("这个文件是空的，换一个文件吧"), "warning");
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      onNotify(t("文件太大了，请选择不超过 3 MB 的文件。"), "warning");
      return;
    }
    const serial = ++uploadSerial.current;
    const reader = new FileReader();
    reader.onload = () => {
      if (serial !== uploadSerial.current) return;
      setAttachment({
        name: file.name,
        url: String(reader.result),
        type: file.type.startsWith("image/") ? "image" : "file",
        size: `${Math.ceil(file.size / 1024)} KB`,
      });
    };
    reader.onerror = () => onNotify(t("文件没有打开，请重新选择。"), "error");
    reader.readAsDataURL(file);
  }
  const resizeComposer = useCallback(() => {
    const field = inputRef.current;
    if (!field) return;
    // Measure from the CSS row height, including the current keyboard layout's cap.
    field.style.height = "auto";
    const maxHeight = Number.parseFloat(getComputedStyle(field).maxHeight);
    field.style.height = `${Math.min(field.scrollHeight, maxHeight)}px`;
    field.style.overflowY = field.scrollHeight > field.clientHeight ? "auto" : "hidden";
    if (!field.value) {
      field.scrollTop = 0;
      field.scrollLeft = 0;
    }
  }, []);
  useLayoutEffect(resizeComposer, [draft, other?.name, resizeComposer]);
  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    const observer = new ResizeObserver(resizeComposer);
    observer.observe(field);
    return () => observer.disconnect();
  }, [resizeComposer]);
  useEffect(() => {
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setPicker(null);
        setMenu(false);
        setMentions(false);
        setComposeMenu(false);
        setMessageMenuId(null);
      }
    }
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, []);
  return (
    <main
      className={`chat-main ${conversation.kind === "direct" ? "direct-chat" : "group-chat"}`}
      onClickCapture={onRead}
    >
      {compact && <div className={`mobile-chat-edge ${backGesture.dragging ? 'is-dragging' : ''}`} {...backGesture.handlers} aria-hidden="true">
        {backGesture.offset > 12 && <span style={{ transform: `translateX(${Math.min(backGesture.offset, 72)}px)` }}><ArrowLeft size={20} /></span>}
      </div>}
      {compact && actionMessage && !actionMessage.deletedAt && !actionMessage.generating && <Modal title={t("消息操作")} className="mobile-action-sheet popover-host" onClose={() => setMessageMenuId(null)}>
        <time className="sheet-message-time">{formatConversationTime(actionMessage.createdAt)}</time>
        <div className={`sheet-reactions ${expandedReactions ? 'is-expanded' : ''}`} role="group" aria-label={t("选择回应表情")}>
          {(expandedReactions ? Array.from(new Set([...QUICK_EMOJI, ...EMOJI, "🎉", "💛", "👏", "🤔", "😀", "😍"])) : QUICK_EMOJI).map(emoji => <button key={emoji} aria-label={t("用 {0} 回应", { 0: emoji })} aria-pressed={actionMessage.reactions[emoji]?.includes(actorId) ?? false} disabled={pendingReactions.has(actionMessage.id) || !connected} onClick={() => { void reaction(actionMessage.id, emoji); setMessageMenuId(null); }}>{emoji}</button>)}
          {!expandedReactions && <button aria-label={t("更多回应表情")} onClick={() => setExpandedReactions(true)}><Plus size={20} /></button>}
        </div>
        <div className="sheet-actions">
          <button onClick={() => replyTo(actionMessage)}><ArrowBendUpLeft size={20} /><span>{t("回复")}</span></button>
          {(actionMessage.text || actionMessage.attachment?.type === 'file') && <button onClick={() => { void copyMessage(actionMessage); setMessageMenuId(null); }}><Copy size={20} /><span>{t("复制")}</span></button>}
          {actionMessage.text && <button onClick={() => { setSelectedText(actionMessage.text); setMessageMenuId(null); }}><List size={20} /><span>{t("选择文本")}</span></button>}
          {actionMessage.senderId === actorId && <button className="delete-action" disabled={deletingId === actionMessage.id || !connected} onClick={() => confirmDelete ? void deleteMessage(actionMessage) : setConfirmDelete(true)}><Trash size={20} /><span>{deletingId === actionMessage.id ? t("删除中…") : confirmDelete ? t("确认删除这条消息") : t("删除")}</span></button>}
        </div>
      </Modal>}
      {selectedText !== null && <Modal title={t("选择文本")} className="select-message-sheet popover-host" onClose={() => setSelectedText(null)}><div className="selectable-message">{selectedText}</div></Modal>}
      <header className="chat-header">
        <button
          className={`icon-button ${panelTitle ? 'initiative-chat-back' : conversation.thread ? 'thread-back' : 'mobile-back'}`}
          aria-label={t(panelTitle ? "返回目标和点子" : conversation.thread ? '返回主要聊天' : "打开聊天列表")}
          onClick={() => !panelTitle && conversation.thread ? onOpenConversation(conversation.thread.parentId) : onBack()}
        >
          {panelTitle || conversation.thread ? <ArrowLeft size={21} /> : <List size={21} />}
        </button>
        <button
          className="chat-identity"
          aria-label={
            conversation.kind === "group"
              ? t("查看群聊详情")
              : t("查看 {0} 的资料", { 0: other?.name })
          }
          onClick={() =>
            conversation.kind === "group"
              ? onDetails()
              : other && onProfile(other.id)
          }
        >
          {conversation.kind === "group" ? (
            <GroupAvatar members={members} label={conversation.name} size={56} conversationId={conversation.id} />
          ) : (
            other && <Avatar principal={other} size={56} framing="body" />
          )}
        </button>
        <div className="chat-header-title">
          <h1>
            {panelTitle || displayName(conversation, data, actorId)}
          </h1>
          {conversation.kind === "direct" && (
            <ConversationPresence
              principals={other ? [other] : []}
              conversationId={conversation.id}
              fallback={isOfficial(other) ? t("Mewa 团队 · 有事就在这里留言") : other?.online ? t("在线") : t("暂时离线")}
            />
          )}
        </div>
        <div className="chat-header-actions">
          {panelTitle && <button className="icon-button thread-open-full" aria-label={t('打开旁聊')} title={t('打开旁聊')} onClick={() => onOpenConversation(conversation.id)}><ArrowUpRight size={20} /></button>}
          {onNewThread && <button className="icon-button" disabled={creatingThread} aria-label={t('新旁聊')} title={t('新旁聊')} onClick={() => onNewThread()}><Plus size={20} /></button>}
          <button
            className="icon-button"
            aria-label={t("搜索聊天记录")}
            title={t("搜索聊天记录")}
            onClick={openSearch}
          >
            <MagnifyingGlass size={20} />
          </button>
          <button
            className={`icon-button ${showDetails ? "selected" : ""}`}
            aria-label={t("聊天详情")}
            title={t("聊天详情")}
            onClick={onDetails}
          >
            <Users size={21} />
          </button>
          <div className="popover-host">
            <button
              className="icon-button"
              aria-label={t("更多聊天操作")}
              onClick={() => setMenu(!menu)}
            >
              <DotsThree size={25} />
            </button>
            {menu && (
              <ActionMenu compact={compact} title={t("更多聊天操作")} onClose={() => setMenu(false)} className="popover header-menu">
                {compact && (
                  <button
                    onClick={(event) => {
                      // Keep a mounted return target when this menu closes.
                      event.currentTarget.closest(".popover-host")?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true });
                      openSearch();
                    }}
                  >
                    <MagnifyingGlass size={17} />
                    {t("搜索聊天记录")}</button>
                )}
                <button
                  disabled={!conversation.thread && conversation.kind === "direct" && other?.kind === "agent" && other.ownerId === actorId}
                  onClick={async () => {
                    await mutate(
                      `/conversations/${conversation.id}`,
                      { pinned: !conversation.pinned },
                      "PATCH",
                    ).catch((e) => onNotify(e.message, "error"));
                    setMenu(false);
                  }}
                >
                  <PushPin size={17} />
                  {!conversation.thread && conversation.kind === "direct" && other?.kind === "agent" && other.ownerId === actorId ? t("你的伙伴始终置顶") : conversation.pinned ? t("取消置顶") : t("置顶聊天")}
                </button>
                <button
                  onClick={async () => {
                    await mutate(
                      `/conversations/${conversation.id}`,
                      { muted: !conversation.muted },
                      "PATCH",
                    ).catch((e) => onNotify(e.message, "error"));
                    setMenu(false);
                  }}
                >
                  <BellSimpleSlash size={17} />
                  {conversation.muted ? t("关闭免打扰") : t("消息免打扰")}
                </button>
                {conversation.kind === "group" && conversation.memberIds.includes(actorId) && (
                  <button
                    onClick={() => {
                      setMenu(false);
                      onInvite();
                    }}
                  >
                    <Plus size={17} />
                    {t("邀请朋友")}</button>
                )}
                {(conversation.kind === "group" || conversation.thread) && (
                  <button onClick={() => { setMenu(false); onRename(); }}>
                    <Pencil size={17} />
                    {t(conversation.thread ? '修改旁聊名称' : "修改群名称")}
                  </button>
                )}
                {conversation.kind === "group" && (
                  <button
                    onClick={() => {
                      setMenu(false);
                      onManage();
                    }}
                  >
                    <Users size={17} />
                    {canManage ? t("管理群成员") : t("查看群成员")}
                  </button>
                )}
              </ActionMenu>
            )}
          </div>
        </div>
      </header>
      {searchOpen && createPortal(<ChatSearch remote={remoteHistory ? { actorId, conversationId: conversation.id } : undefined} messages={messages.filter(message => !message.generating)} principals={principalById} conversationName={displayName(conversation, data, actorId)} onClose={() => closeSearch()} onSelect={closeSearch} />, document.body)}
      {connectionFailed && (
        <ConnectionBanner className="offline-banner" message={t("暂时连不上，正在重试。输入的内容会保留。")} />
      )}
      <div
        className="chat-scroll"
        ref={scrollRef}
        role="log"
        aria-label={t("聊天消息")}
        onScroll={() => {
          if (searchPosition.current) return;
          const s = scrollRef.current;
          if (s) {
            atBottom.current =
              s.scrollHeight - s.scrollTop - s.clientHeight < 70;
            setShowScroll(!atBottom.current);
            if (remoteHistory) {
              const top = s.getBoundingClientRect().top;
              const first = [...s.querySelectorAll<HTMLElement>('.message-row[data-testid], .chat-system-message[data-testid]')].find(element => element.getBoundingClientRect().bottom >= top);
              const id = first?.dataset.testid?.replace(/^message-/, ''); if (id) remoteHistory.rememberAnchor(id);
            }
          }
        }}
      >
        <HistoryLoader remainingCount={history.remainingCount} hasMore={remoteHistory?.hasEarlier} loading={remoteHistory?.loading} onLoad={() => void history.loadEarlier()} />
        {remoteHistory?.error && <RequestError as="p" message={remoteHistory.error} />}
        {messages.length === 0 && replyPlaceholders.length === 0 && (
          <div className="chat-empty">
            {conversation.kind === "group"
              ? <img className="chat-empty-wave" src="/images/invitation-wave.webp" alt={t("挥手打个招呼")} width={64} height={64} />
              : <h3>{t("和 {0} 打个招呼", { 0: other?.name || conversation.name })}</h3>}
            {conversation.kind !== "group" && <p>{other?.kind === "agent"
              ? t("聊聊今天的心情，或交给 TA 一件想做的小事。")
              : t("分享近况、照片，或一起约个计划。")}</p>}
            {conversation.memberIds.includes(actorId) && !draft.trim() && !attachment && !reply && (
              <div className="chat-starters" aria-label={t("试试这样开始")}>
                {(conversation.kind === "group" ? [t("大家好，来打个招呼 👋")]
                  : other?.kind === "agent" ? [t("你好，介绍一下你自己吧"), t("帮我安排一下今天的计划")]
                    : [t("最近怎么样？")]).map(text => (
                  <button key={text} onClick={() => { setDraft(text); focusComposer(inputRef.current); }}>{text}</button>
                ))}
              </div>
            )}
            {conversation.kind === "group" && conversation.memberIds.includes(actorId) && <button className="button secondary" onClick={onInvite}><Plus size={17} />{t("邀请朋友")}</button>}
          </div>
        )}
        {shownMessages.map((m, index) => {
          const startsInterval = startsMessageInterval(m, shownMessages[index - 1]);
          if (m.system) return <Fragment key={messageRenderKey(m)}>
            {startsInterval && <time className="chat-date" dateTime={m.createdAt}>{formatConversationTime(m.createdAt)}</time>}
            <div className="chat-system-message" data-testid={`message-${m.id}`}><span>{messagePreview(m)}</span></div>
          </Fragment>;
          const sender = principalById.get(m.senderId) || { id: m.senderId, name: t("已离开的朋友"), avatar: "/avatars/onboard-1.svg", kind: "human" as const, bio: "", online: false };
          const own = m.senderId === actorId;
          const bodyLoading = sender.kind === 'agent' && (placeholderIds.has(m.id) || (delivery.counts.get(m.id) ?? 0) === 0);
          const bodyPending = !!m.generating || bodyLoading;
          const pendingSince = pendingMessages.get(m.id);
          const pending = pendingSince !== undefined;
          const reactionChange = entry.reactions?.[m.id];
          const canonical = messageById.get(m.id);
          const reactionSending = !!reactionChange?.pending && !!canonical && reactionChoice(canonical, actorId) !== reactionChange.emoji;
          const quoted = m.replyToId ? messageById.get(m.replyToId) : undefined;
          const next = shownMessages[index + 1];
          // The final visible message owns the receipt for consecutive bubbles.
          // A sender change, time separator or deletion starts a new sequence.
          const endsSequence = !next || !!next.system || next.senderId !== m.senderId || !!next.deletedAt || startsMessageInterval(next, m);
          const grouped =
            !startsInterval &&
            !shownMessages[index - 1].system &&
            shownMessages[index - 1].senderId === m.senderId &&
            !m.attachment;
          const reactions = !bodyPending && Object.entries(m.reactions).some(
            ([, ids]) => ids.length > 0,
          ) && (
            <div className="reactions">
              {Object.entries(m.reactions)
                .filter(([, ids]) => ids.length > 0)
                .map(([emoji, ids]) => (
                  <ReactionBadge
                    key={emoji}
                    emoji={emoji}
                    count={ids.length}
                    reacted={ids.includes(actorId)}
                    showCount={ids.length > 1}
                    pending={pendingReactions.has(m.id)}
                    sending={reactionSending && reactionChange?.emoji === emoji}
                    burst={reactionBursts[`${m.id}:${emoji}`]}
                    names={ids
                      .map(
                        (id) =>
                          principalById.get(id)?.name || t("已离开的朋友"),
                      )
                      .join("、")}
                    onToggle={() => void reaction(m.id, emoji)}
                    onBurstEnd={(burst) => setReactionBursts((previous) => {
                      const key = `${m.id}:${emoji}`;
                      if (previous[key] !== burst) return previous;
                      const next = { ...previous };
                      delete next[key];
                      return next;
                    })}
                  />
                ))}
            </div>
          );
          return (
            <Fragment key={messageRenderKey(m)}>
              {startsInterval && (
                <time className="chat-date" dateTime={m.createdAt}>
                  {formatConversationTime(m.createdAt)}
                </time>
              )}
              <article
                data-testid={`message-${m.id}`}
                className={`message-row ${pending ? "is-sending" : ""} ${own ? "own" : ""} ${grouped ? "grouped" : ""}`}
                onAnimationEnd={event => {
                  if (event.animationName === "message-float-in") event.currentTarget.classList.remove("message-arriving");
                }}
              >
                <div className="message-body">
                  {conversation.kind === "group" && !own && !grouped && (
                    <>
                      <div className="message-avatar">
                        <Avatar principal={sender} size={30} framing="body" onClick={() => onProfile(sender.id)} />
                      </div>
                      <div className="message-author" title={sender.name}>{sender.name}</div>
                    </>
                  )}
                  {quoted && !m.deletedAt && !(conversation.kind === "direct" && sender.kind === "agent") && (
                    <button
                      type="button"
                      className="quoted-message"
                      aria-label={t("查看 {0} 的原消息：{1}", { 0: principalById.get(quoted.senderId)?.name || t("已离开的朋友"), 1: messagePreview(quoted) })}
                      title={`${principalById.get(quoted.senderId)?.name || t("已离开的朋友")}：${messagePreview(quoted)}`}
                      onClick={() => {
                        if (!history.revealMessage(quoted.id)) onNotify(t("这条消息暂时无法查看。"), "warning");
                      }}
                    >
                      <ArrowBendDownRight size={18} aria-hidden="true" />
                      <span>{messagePreview(quoted)}</span>
                    </button>
                  )}
                  <TouchSurface enabled={compact && !m.deletedAt && !bodyPending && !pending}
                    onMore={target => openMessageMenu(m.id, target)} onReply={() => replyTo(m)}
                    className={`bubble-wrap popover-host ${!bodyPending && (picker === m.id || messageMenuId === m.id) ? "actions-visible" : ""}`}
                    tabIndex={bodyPending || pending ? undefined : 0}
                    role="group"
                    aria-label={bodyPending ? t("聊天消息") : t("消息与操作")}
                  >
                    <MessageContent
                      message={m}
                      loading={bodyLoading}
                      morphReply={sender.kind === 'agent'}
                      motionEnabled={delivery.enabled}
                      replyOptions={m.replyOptions?.recipientId === actorId && sender.kind === 'agent' && !bodyPending ? <QuickReplies key={`${actorId}:${m.id}`} message={m} disabled={!connected || sending}
                        answered={messages.slice(messages.findIndex(item => item.id === m.id) + 1).some(item => item.senderId === actorId && !item.deletedAt && !item.system)}
                        send={async (text, choiceIndex) => { await deliverMessage({ actorId, conversationId: conversation.id, text, replyToId: m.id, choiceIndex }, `reply-option:${m.id}`); }} /> : undefined}
                      splitParagraphs={sender.kind === "agent" && !m.replyOptions}
                      paragraphLimit={sender.kind === "agent" ? delivery.counts.get(m.id) : undefined}
                      animateParagraphs={sender.kind === "agent" && delivery.animated.has(m.id)}
                      onImage={onImage}
                      onImageLoad={followNewContent}
                      reactions={reactions}
                    />
                    {!m.deletedAt && !bodyPending && !pending && <div className="bubble-actions popover-host">
                      {compact ? <button aria-label={t("更多消息操作")} title={t("更多")} aria-haspopup="dialog" aria-expanded={messageMenuId === m.id} onClick={(event) => openMessageMenu(m.id, event.currentTarget)}><DotsThree size={22} /></button> : <>
                      {own ? <button aria-label={t("更多消息操作")} title={t("更多")} aria-expanded={messageMenuId === m.id} onClick={(event) => openMessageMenu(m.id, event.currentTarget)}><DotsThree size={19} weight="regular" /></button> :
                        <button aria-label={t("回应 {0} 的消息", { 0: sender.name })} title={t("留下心情")} onClick={(event) => openReaction(m.id, event.currentTarget)}><Smiley size={16} weight="regular" /></button>}
                      {!own && <button aria-label={t("回复 {0} 的消息", { 0: sender.name })} title={t("回复")} onClick={() => { setReply(m); focusComposer(inputRef.current); }}><ArrowBendUpLeft size={16} weight="regular" /></button>}
                      {(m.text || m.attachment?.type === "file") && <button aria-label={t("复制 {0} 的消息", { 0: sender.name })} title={t("复制")} onClick={() => void copyMessage(m)}><Copy size={16} weight="regular" /></button>}
                      {own && <button aria-label={t("回复 {0} 的消息", { 0: sender.name })} title={t("回复")} onClick={() => { setReply(m); focusComposer(inputRef.current); }}><ArrowBendUpLeft size={16} weight="regular" /></button>}
                      </>}
                    </div>}
                    {!compact && messageMenuId === m.id && !m.deletedAt && !bodyPending && !pending && createPortal(
                      <div ref={messageMenuPanel} onKeyDown={popoverKeys} className="popover message-menu popover-host" style={{ position: "fixed", ...messageMenuAnchor }} role="menu" aria-label={t("消息操作")}>
                        <time>{new Date(m.createdAt).toLocaleString(getLocale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
                        <button role="menuitem" onClick={(event) => openReaction(m.id, event.currentTarget)}><Smiley size={17} />{t("留下心情")}</button>
                        <button role="menuitem" className="delete-action" disabled={deletingId === m.id} onClick={() => void deleteMessage(m)}><Trash size={17} />{deletingId === m.id ? t("删除中…") : t("删除")}</button>
                      </div>, document.body)}
                    {picker === m.id && !m.deletedAt && !bodyPending && !pending &&
                      createPortal(
                        <div
                          style={{
                            position: "fixed",
                            ...reactionAnchor,
                            bottom: "auto",
                            right: "auto",
                          }}
                          ref={reactionPanel}
                          onKeyDown={popoverKeys}
                          className={`popover reaction-picker popover-host ${compact ? "touch-picker" : ""} ${expandedReactions ? "expanded" : ""}`}
                          role="menu"
                          aria-label={t("选择回应表情")}
                        >
                          {(expandedReactions ? Array.from(new Set([...QUICK_EMOJI, ...EMOJI, "🎉", "💛", "👏", "🤔", "😀", "😍"])) : QUICK_EMOJI).map((emoji) => (
                            <button
                              key={emoji}
                              aria-label={t("用 {0} 回应", { 0: emoji })}
                              aria-pressed={m.reactions[emoji]?.includes(actorId) ?? false}
                              disabled={pendingReactions.has(m.id)}
                              onClick={() => void reaction(m.id, emoji)}
                            >
                              {emoji}
                            </button>
                          ))}
                          {!expandedReactions && <button className="more-emojis" aria-label={t("更多回应表情")} onClick={() => { setExpandedReactions(true); if (reactionTrigger.current) positionReaction(reactionTrigger.current, true); }}><Plus size={19} weight="light" /></button>}
                        </div>,
                        document.body,
                      )}
                  </TouchSurface>
                  {pending ? <SendingStatus startedAt={pendingSince} onVisible={followNewContent} /> : reactionSending && reactionChange && <SendingStatus startedAt={reactionChange.startedAt} onVisible={followNewContent} />}
                  {!compact && own && !m.deletedAt && !bodyPending && !pending && !reactionSending && endsSequence && <ReadReceipt message={m} principals={data.principals} kind={conversation.kind} />}
                </div>
              </article>
            </Fragment>
          );
        })}
        {remoteHistory?.hasLater && <div className="history-loader"><button disabled={remoteHistory.loading} onClick={() => void history.loadLater()}>{t(remoteHistory.loading ? '正在加载…' : '查看后续消息')}</button></div>}
        {conversation.memberIds.includes(actorId) && members.filter(person => person.kind === "agent" && person.ownerId === actorId).map(person => (
          <GoogleAuthorizationPrompt key={person.id} conversationId={conversation.id} viewerId={actorId} agentId={person.id} onContinue={() => continueGoogleTask(person.id)} />
        ))}
      </div>
      {showScroll && (
        <div className="jump-latest-anchor">
          <button className="jump-latest" onClick={() => { if (remoteHistory?.hasLater) void remoteHistory.loadLatest().then(() => requestAnimationFrame(scrollBottom)); else scrollBottom(); }}>
            <ArrowDown size={15} />
            {t("回到最新消息")}</button>
        </div>
      )}
      <div className="composer-area">
        {attachmentQuota && <AttachmentQuotaNotice usage={attachmentQuota} busy={cleaningAttachments} disabled={sending || !connected} error={cleanupError} onCleanup={() => void cleanupAttachments()} />}
        {entry.storageWarning && (draft || attachment || reply) && (
          <p className="draft-storage-warning" role="status">{t("草稿暂时无法保存，刷新或关闭页面后可能丢失。请先复制文字，或移除附件后重试。")}</p>
        )}
        {reply && (
          <div className="reply-preview">
            <ArrowBendUpLeft size={17} />
            <div>
              <strong>{tr("回复{0}{1}", { 0: " ", 1: data.principals.find((p) => p.id === reply.senderId)?.name })}</strong>
              <p>{messagePreview(data.messages.find((message) => message.id === reply.id) || reply)}</p>
            </div>
            <button
              className="icon-button"
              aria-label={t("取消引用回复")}
              onClick={() => setReply(null)}
            >
              <X size={16} />
            </button>
          </div>
        )}
        {attachment && (
          <div className="attachment-preview">
            {attachment.type === "image" ? (
              <img src={attachment.url} alt={t("待发送图片")} />
            ) : (
              <Files size={24} />
            )}
            <span>{attachment.name}</span>
            <button
              className="icon-button"
              aria-label={t("移除待发送附件")}
              onClick={() => setAttachment(undefined)}
            >
              <X size={16} />
            </button>
          </div>
        )}
        <div className="composer-shell">
        <ComposerReviewNotice memberIds={conversation.memberIds} onReview={onReview} />
        <div className="composer" onClick={() => focusComposer(inputRef.current)}>
          <textarea
            ref={inputRef}
            rows={1}
            aria-label={t("消息输入框")}
            placeholder={
              conversation.kind === "group"
                ? t("聊点什么，或 @ 一位伙伴…")
                : t("给 {0} 发个消息…", { 0: other?.name || t("朋友") })
            }
            value={draft}
            maxLength={8000}
            aria-expanded={conversation.kind === "group" ? mentions : undefined}
            aria-controls={mentions ? "mention-options" : undefined}
            aria-activedescendant={mentions && mentionCandidates.length ? `mention-${mentionCandidates[activeMention].id}` : undefined}
            onChange={(e) => {
              setDraft(e.target.value, e.target.selectionStart);
              setMentionCursor(e.target.selectionStart);
              setMentionIndex(0);
              setMentions(conversation.kind === "group" && !!mentionQueryAt(e.target.value, e.target.selectionStart));
            }}
            onSelect={(e) => setMentionCursor(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (mentions && !e.shiftKey && ["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(e.key)) {
                e.preventDefault();
                if (e.key === "Escape") setMentions(false);
                else if (e.key === "Enter" && mentionCandidates.length) chooseMention(mentionCandidates[activeMention]);
                else if (e.key === "ArrowDown") setMentionIndex((activeMention + 1) % Math.max(1, mentionCandidates.length));
                else if (e.key === "ArrowUp") setMentionIndex((activeMention + mentionCandidates.length - 1) % Math.max(1, mentionCandidates.length));
                return;
              }
              if (shouldSendOnEnter({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode })) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="composer-toolbar">
            <div className="composer-tools">
              <input
                ref={fileRef}
                aria-label={t("选择附件")}
                type="file"
                hidden
                onChange={(e) => {
                  void upload(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <div className="popover-host composer-add-host">
                <button ref={composerAddButton} className="icon-button composer-add" aria-label={t("添加内容")} title={t("添加内容")} aria-expanded={composeMenu || picker === "compose" || mentions} onPointerDown={(event) => event.preventDefault()} onClick={(event) => { event.stopPropagation(); setComposeMenu(!composeMenu); setPicker(null); setMentions(false); }}><Plus size={23} weight="light" /></button>
                {composeMenu && <ActionMenu compact={compact} panelRef={composerMenuPanel} onKeyDown={popoverKeys} className="popover composer-add-menu" title={t("添加聊天内容")} onClose={() => setComposeMenu(false)}>
                  <button role={compact ? undefined : "menuitem"} onClick={(event) => { event.stopPropagation(); setComposeMenu(false); fileRef.current?.click(); }}><Paperclip size={19} />{t("添加附件")}</button>
                  <button role={compact ? undefined : "menuitem"} onClick={(event) => { event.stopPropagation(); setComposeMenu(false); setPicker("compose"); }}><Smiley size={19} />{t("插入表情")}</button>
                  {conversation.kind === "group" && <button role={compact ? undefined : "menuitem"} onClick={(event) => { event.stopPropagation(); setComposeMenu(false); setMentionCursor(inputRef.current?.selectionStart ?? draft.length); setMentionIndex(0); setMentions(true); focusComposer(inputRef.current); }}><At size={19} />{t("@ 群成员")}</button>}
                </ActionMenu>}
                {picker === "compose" && <ActionMenu compact={compact} grid panelRef={composerMenuPanel} onKeyDown={popoverKeys} className="popover composer-emoji" title={t("选择插入的表情")} onClose={() => setPicker(null)}>
                  {Array.from(new Set([...QUICK_EMOJI, ...EMOJI])).map((emoji) => <button key={emoji} aria-label={t("插入 {0}", { 0: emoji })} onPointerDown={(event) => event.preventDefault()} onClick={() => {
                    const start = inputRef.current?.selectionStart ?? draft.length;
                    const end = inputRef.current?.selectionEnd ?? start;
                    const next = draft.slice(0, start) + emoji + draft.slice(end);
                    if (next.length > 8000) { onNotify(t("消息最多 8000 字，请先精简一些内容"), "warning"); return; }
                    setDraft(next); setPicker(null); requestAnimationFrame(() => { focusComposer(inputRef.current); inputRef.current?.setSelectionRange(start + emoji.length, start + emoji.length); });
                  }}>{emoji}</button>)}
                </ActionMenu>}
                {mentions && conversation.kind === "group" && <div className="popover mention-picker" id="mention-options" role="listbox" aria-label={t("选择要 @ 的群成员")}>
                  <small>{t("想和谁聊聊？")}</small>
                  {mentionCandidates.map((p, index) => <button key={p.id} id={`mention-${p.id}`} role="option" aria-selected={index === activeMention} className={index === activeMention ? "selected" : ""} onPointerDown={(event) => event.preventDefault()} onClick={() => chooseMention(p)}><Avatar principal={p} size={26} framing="body" /><span className="mention-picker-copy"><span className="mention-name">{p.name}</span>{p.kind === "agent" && <span className="mention-owner">{companionOwnerLabel(p, data.principals)}</span>}</span></button>)}
                  {!mentionCandidates.length && <p className="empty-description">{t("没有匹配的群成员")}</p>}
                </div>}
              </div>
            </div>
            {(draft.trim() || attachment) && <div className="send-tools">
              <button
                className="send-button"
                aria-label={t("发送消息")}
                onPointerDown={(event) => event.preventDefault()}
                disabled={
                  sending || !connected || (!draft.trim() && !attachment) || !!(reply && data.messages.find((message) => message.id === reply.id)?.deletedAt)
                }
                onClick={(e) => {
                  e.stopPropagation();
                  void send();
                }}
              >
                <ArrowUp size={23} weight="light" />
              </button>
            </div>}
          </div>
        </div>
        </div>
        <div className="composer-note">
          {conversation.kind === "group"
            ? t("输入 @，选择群里的朋友或伙伴")
            : t("Enter 发送")}
          <span className="shift-hint">{t("Shift + Enter 换行")}</span>
        </div>
      </div>
    </main>
  );
}

function GroupDialog({
  data,
  actorId,
  onClose,
  onFindFriends,
  onCreate,
}: {
  data: Bootstrap;
  actorId: string;
  onClose: () => void;
  onFindFriends: () => void;
  onCreate: (name: string, ids: string[]) => Promise<void>;
}) {
  useLocale();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const candidates = useMemo(() => {
    const friends = new Set(data.friendIds);
    return data.principals.filter(person => person.id !== actorId && (friends.has(person.id) || person.ownerId === actorId));
  }, [data.principals, data.friendIds, actorId]);
  const query = search.trim().toLocaleLowerCase();
  const visibleCandidates = query ? candidates.filter(person => person.name.toLocaleLowerCase().includes(query)) : candidates;
  const selectedIds = new Set(selected);
  const createPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal title={t("新建群聊")} className="social-form-dialog group-create-dialog" onClose={onClose}>
      <label className="form-field">
        {t("群聊名称")}<input
          autoFocus
          placeholder={t("比如：周末不赶路")}
          maxLength={40}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="group-member-picker" role="group" aria-label={t("邀请朋友")}>
        <div className="form-label">
          {t("邀请朋友")}{" "}<span aria-live="polite">{tr("已选 {0} 位", { 0: selected.length })}</span>
        </div>
        {(candidates.length > 8 || search) && <div className="friend-lookup group-member-search">
          <label className="search-field"><MagnifyingGlass size={17} aria-hidden="true" /><input type="search" aria-label={t("搜索朋友名字")} placeholder={t("搜索名字")} value={search} onChange={event => setSearch(event.target.value)} /></label>
        </div>}
        <ul className="select-members group-member-list">
        {!candidates.length && <li className="empty-description"><p>{t("先添加一位朋友或 AI 伙伴，再邀请进群。")}</p><button className="button secondary" onClick={onFindFriends}>{t("添加朋友")}</button></li>}
        {!!candidates.length && !visibleCandidates.length && <li className="empty-description">{t("没有匹配的朋友或伙伴")}</li>}
        {visibleCandidates.map((p) => (
          <li key={p.id}>
            <label
              className={selectedIds.has(p.id) ? "checked" : ""}
            >
              <Avatar principal={p} size={28} />
              <span>
                <strong title={p.name}>{p.name}</strong>
                <small>{p.kind === "agent" ? t("AI 伙伴") : t("朋友")}</small>
              </span>
              <input
                type="checkbox"
                checked={selectedIds.has(p.id)}
                onChange={() =>
                  setSelected((previous) =>
                    previous.includes(p.id)
                      ? previous.filter((id) => id !== p.id)
                      : [...previous, p.id],
                  )
                }
              />
            </label>
          </li>
          ))}
        </ul>
      </div>
      {error && (
        <RequestError as="p" className="form-error" message={t(error)} />
      )}
      <button
        className="button primary full-width modal-footer-action"
        disabled={!name.trim() || selected.length < 1 || busy}
        onClick={async () => {
          if (createPending.current) return;
          createPending.current = true;
          setBusy(true);
          setError("");
          try {
            await onCreate(name.trim(), selected);
          } catch (e) {
            if (!isStaleIdentityError(e)) setError(userFacingError(e, t("群聊没有创建成功，请再试一次。")));
          } finally {
            createPending.current = false;
            setBusy(false);
          }
        }}
      >
        {busy ? t("创建中…") : t("创建群聊")}
        <ArrowUpRight size={17} />
      </button>
    </Modal>
  );
}
function InviteDialog({
  data, conversation, actorId, mode, onClose, onAdd,
}: {
  data: Bootstrap; conversation?: Conversation; actorId: string; mode: "add" | "invite";
  onClose: () => void; onAdd: (id: string) => Promise<void>;
}) {
  useLocale();
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState("");
  const invitePending = useRef(false);
  const [error, setError] = useState("");
  const [found, setFound] = useState<Principal[] | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const lookupSequence = useRef(0);
  const searchLock = useRef(false);
  const [hasMore, setHasMore] = useState(false);
  useEffect(() => () => { lookupSequence.current++; }, []);
  const candidates = mode === "add" ? found ?? [] : data.principals.filter(person =>
    person.id !== actorId && (data.friendIds.includes(person.id) || person.ownerId === actorId)
      && !conversation?.memberIds.includes(person.id) && person.name.toLowerCase().includes(search.trim().toLowerCase()));
  async function lookup(event: React.FormEvent) {
    event.preventDefault();
    if (mode !== "add" || searchLock.current) return;
    const query = search.trim();
    if ([...query].length < 2) { setError(t("请输入至少 2 个字，搜索昵称或邮箱。")); return; }
    const sequence = ++lookupSequence.current;
    searchLock.current = true; setSearching(true); setError(""); setFound(undefined);
    try {
      const result = await request<{ people: Principal[]; hasMore: boolean }>(`/people/search?q=${encodeURIComponent(query)}`);
      if (sequence === lookupSequence.current) { setFound(result.people); setHasMore(result.hasMore); }
    } catch (cause) { if (sequence === lookupSequence.current) setError(userFacingError(cause, t("搜索失败，请重试。"))); }
    finally { if (sequence === lookupSequence.current) { searchLock.current = false; setSearching(false); } }
  }
  return <Modal title={mode === "invite" ? t("邀请进群") : t("添加朋友与伙伴")} className="social-form-dialog" onClose={onClose}>
    {(mode === "add" || conversation?.kind === "group") && <InviteLink key={mode === "invite" ? conversation?.id : "friends"} conversationId={mode === "invite" ? conversation?.id : undefined} />}
    <form className="friend-lookup" onSubmit={lookup}>
      <label className="search-field"><MagnifyingGlass size={17} /><input aria-label={mode === "add" ? t("搜索昵称或邮箱") : t("搜索朋友名字")} placeholder={mode === "add" ? t("昵称或邮箱关键词") : t("搜索名字")} autoComplete="off" type="search" maxLength={254} value={search} onChange={(event) => { lookupSequence.current++; setSearching(false); searchLock.current = false; setSearch(event.target.value); setError(""); setFound(undefined); setHasMore(false); }} /></label>
      {mode === "add" && <button className="button secondary" type="submit" disabled={searching || !search.trim()}>{searching ? t("查找中…") : t("查找")}</button>}
    </form>
    <div className="select-members" aria-busy={searching}>
      {!searching && candidates.map(person => {
        const isFriend = data.friendIds.includes(person.id);
        const owner = candidates.find(candidate => candidate.id === person.ownerId) ?? data.principals.find(candidate => candidate.id === person.ownerId);
        const waiting = (data.agentRequests ?? []).some(item => item.requesterId === actorId && item.agentId === person.id && item.status === "pending");
        return <div className="invite-member" key={person.id}><Avatar principal={person} size={42} framing="body" /><span><strong>{person.name}</strong><small>{person.kind === "agent" ? owner ? t("{0}的伙伴 · 添加需主人同意", { 0: owner.name }) : t("AI 伙伴 · 添加需主人同意") : principalBio(person)}</small></span><button className="button secondary" disabled={!!busy || (mode === "add" && (isFriend || waiting))} onClick={async () => {
          if (invitePending.current) return;
          invitePending.current = true; setBusy(person.id); setError("");
          try { await onAdd(person.id); } catch (cause) { if (!isStaleIdentityError(cause)) setError(userFacingError(cause, t("暂时没能完成，请重试。"))); } finally { invitePending.current = false; setBusy(""); }
        }}>{busy === person.id ? t("请稍候…") : mode === "invite" ? t("邀请") : isFriend ? t("已添加") : waiting ? t("等待同意") : person.kind === "agent" ? t("申请添加") : t("加为朋友")}</button></div>;
      })}
      {searching && <p className="empty-description" role="status">{t("正在查找…")}</p>}
      {!searching && !candidates.length && <p className="empty-description" role="status">{mode === "add" ? found ? t("没有找到匹配的朋友，换个关键词试试。") : t("输入昵称或邮箱关键词，查找朋友和伙伴。") : search.trim() ? t("没有找到这个名字，换个关键词试试。") : t("还没有可以邀请的朋友或伙伴。")}</p>}
    </div>
    {hasMore && <p className="empty-description">{t("仅显示前 20 位朋友，请缩小搜索范围。")}</p>}
    {error && <RequestError as="p" className="form-error" message={t(error)} />}
  </Modal>;
}

function ProfileDialog({
  principal,
  principals,
  actorId,
  isFriend,
  requestPending = false,
  onClose,
  onChat,
  onAdd,
  onSave,
  onSaveProfile,
  initialEditing = false,
  onLogout,
  loggingOut = false,
  logoutError,
  accountEmail,
  accountSettings,
}: {
  principal: Principal;
  principals: Principal[];
  actorId: string;
  isFriend: boolean;
  requestPending?: boolean;
  onClose: () => void;
  onChat: () => Promise<void>;
  onAdd: () => Promise<void>;
  onSave: (soul: string) => Promise<void>;
  onSaveProfile?: (profile: { name: string; avatarImage?: string; bio: string; avatarAppearance?: AvatarAppearance }) => Promise<void>;
  initialEditing?: boolean;
  onLogout?: () => Promise<void>;
  loggingOut?: boolean;
  logoutError?: string;
  accountEmail?: string;
  accountSettings?: React.ReactNode;
}) {
  useLocale();
  const [tab, setTab] = useState("about");
  const [editing, setEditing] = useState(false);
  const [soul, setSoul] = useState(principal.soul || "");
  const profilePending = useRef(false);
  const [profileAction, setProfileAction] = useState<"chat" | "add" | null>(null);
  async function profileRun(action: "chat" | "add", run: () => Promise<void>) {
    if (profilePending.current) return;
    profilePending.current = true;
    setProfileAction(action);
    setError("");
    try { await run(); }
    catch (e) { if (!isStaleIdentityError(e)) setError(userFacingError(e, t("暂时没有完成，请再试一次。"))); }
    finally { profilePending.current = false; setProfileAction(null); }
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editingProfile, setEditingProfile] = useState(initialEditing);
  const [profileName, setProfileName] = useState(principal.name);
  const [profileBio, setProfileBio] = useState(principal.bio);
  const [profileAvatar, setProfileAvatar] = useState(principal.avatar);
  const [profileAvatarImage, setProfileAvatarImage] = useState("");
  const [profileAppearance, setProfileAppearance] = useState(principal.avatarAppearance ?? DEFAULT_AVATAR_APPEARANCE);
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const avatarRequest = useRef(0);
  const profileAvatarInput = useRef<HTMLInputElement>(null);
  const profileNameInput = useRef<HTMLInputElement>(null);
  const profileFormRef = useRef<HTMLFormElement>(null);
  const accountEditButton = useRef<HTMLButtonElement>(null);
  const previousProfileEditing = useRef(initialEditing);
  const ownAgent = principal.kind === "agent" && principal.ownerId === actorId;
  const ownProfile = (principal.id === actorId || ownAgent) && !!onSaveProfile;
  const minNameLength = ownAgent ? 1 : 2;
  const profileNameLength = Array.from(profileName.trim()).length;
  useEffect(() => () => { avatarRequest.current++; }, []);
  useEffect(() => {
    if (editingProfile) {
      if (ownAgent) profileFormRef.current?.querySelector<HTMLInputElement>('.avatar-shape-choice input:checked')?.focus();
      else profileNameInput.current?.focus();
    } else if (previousProfileEditing.current) {
      accountEditButton.current?.focus();
    }
    previousProfileEditing.current = editingProfile;
  }, [editingProfile, ownAgent]);
  async function chooseProfileAvatar(file: File) {
    if (profilePending.current) return;
    const serial = ++avatarRequest.current; setPreparingAvatar(true); setError("");
    try {
      const image = await prepareAvatar(file);
      if (serial !== avatarRequest.current) return;
      setProfileAvatar(image); setProfileAvatarImage(image);
    } catch (cause) { if (serial === avatarRequest.current) setError(userFacingError(cause, t("图片无法读取，请重新选择。"))); }
    finally { if (serial === avatarRequest.current) setPreparingAvatar(false); }
  }
  function editProfile() {
    setProfileName(principal.name); setProfileBio(principal.bio); setProfileAvatar(principal.avatar); setProfileAppearance(principal.avatarAppearance ?? DEFAULT_AVATAR_APPEARANCE);
    setTab("about"); setEditing(false); setProfileAvatarImage(""); setEditingProfile(true);
  }
  async function saveProfile(event: React.FormEvent) {
    event.preventDefault();
    if (profilePending.current || preparingAvatar || !onSaveProfile || profileNameLength < minNameLength || profileNameLength > 24) return;
    profilePending.current = true; setBusy(true); setError("");
    try { await onSaveProfile({ name: profileName.trim(), bio: profileBio.trim(), ...(ownAgent ? { avatarAppearance: profileAppearance } : profileAvatarImage ? { avatarImage: profileAvatarImage } : {}) }); setEditingProfile(false); }
    catch (cause) { if (!isStaleIdentityError(cause)) setError(userFacingError(cause, t("保存失败，请重试。"))); }
    finally { profilePending.current = false; setBusy(false); }
  }
  return (
    <Modal title={editingProfile ? ownAgent ? t("修改伙伴资料") : t("编辑资料") : principal.id === actorId ? t("账号与设置") : principal.kind === "agent" ? t("伙伴资料") : t("朋友资料")} className={principal.id === actorId ? "human-profile-dialog account-settings-dialog" : principal.kind === "human" ? "human-profile-dialog" : ""} onClose={onClose}>
      {!editingProfile && principal.id === actorId && <div className="account-profile-summary">
        <Avatar principal={principal} size={56} />
        <div><h3>{principal.name}</h3>{accountEmail && <p>{accountEmail}</p>}</div>
        {ownProfile && <button ref={accountEditButton} type="button" className="icon-button" aria-label={t("编辑资料")} title={t("编辑资料")} disabled={loggingOut} onClick={editProfile}><Pencil size={17} aria-hidden="true" /></button>}
      </div>}
      {!editingProfile && principal.id !== actorId && <div className="profile-hero">
        <Avatar principal={principal} size={principal.kind === "human" ? 96 : 86} />
        <h2>
          {principal.name}
          {principal.kind === "agent" && <span className="identity-badge">{t("AI 伙伴")}</span>}
        </h2>
        {principal.kind === "agent" ? <AgentPresence principal={principal} className="status-badge" /> : <span className={`status-badge${principal.online ? "" : " is-offline"}`}><i />{principal.online ? t("在线") : t("暂时离线")}</span>}
        {!!principalBio(principal) && <p>{principalBio(principal)}</p>}
      </div>}
      {ownProfile && principal.id !== actorId && !editingProfile && <button className={`button full-width ${ownAgent ? "secondary" : "profile-edit-button"}`} disabled={loggingOut} onClick={editProfile}>{!ownAgent && <Pencil size={16} aria-hidden="true" />}{ownAgent ? t("修改伙伴资料") : t("编辑资料")}</button>}
      {principal.id === actorId && !editingProfile && accountSettings}
      {principal.id === actorId && !editingProfile && onLogout && <>
        <button className="button secondary full-width modal-footer-action account-logout" disabled={loggingOut} onClick={() => void onLogout()}>{loggingOut ? t("正在退出…") : t("退出登录")}</button>
        {logoutError && <RequestError as="p" className="account-logout-error" message={t(logoutError)} />}
      </>}
      {ownProfile && editingProfile && <form ref={profileFormRef} className="edit-own-profile" onSubmit={saveProfile} aria-busy={busy || preparingAvatar}>
        {ownAgent ? <AvatarAppearanceEditor value={profileAppearance} onChange={setProfileAppearance} disabled={busy} /> : <fieldset className="profile-avatar-field" disabled={busy || preparingAvatar}><legend className="auth-visually-hidden">{t("头像")}</legend>
          <input ref={profileAvatarInput} type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void chooseProfileAvatar(file); }} />
          <button type="button" className="profile-avatar-upload" aria-label={t("上传头像")} aria-describedby="profile-avatar-help" onClick={() => profileAvatarInput.current?.click()}>
            <Avatar principal={{ ...principal, name: profileName, avatar: profileAvatar }} size={88} />
            <span className="profile-avatar-camera"><Camera size={16} aria-hidden="true" /></span>
          </button>
          <p className="profile-avatar-help" id="profile-avatar-help" role="status">{preparingAvatar ? t("正在处理图片…") : t("点击上传头像")}</p>
        </fieldset>}
        <label className="form-field">{ownAgent ? t("伙伴名字") : t("昵称")}<input ref={profileNameInput} value={profileName} autoComplete={ownAgent ? "off" : "nickname"} maxLength={48} disabled={busy} onChange={(event) => { setProfileName(event.target.value); setError(""); }} aria-describedby="profile-name-length" /></label>
        <p className="profile-field-help" id="profile-name-length">{minNameLength}{t("–24 个字")}<span>{profileNameLength}/24</span></p>
        <label className="form-field">{ownAgent ? t("伙伴简介") : t("个人简介")}<textarea value={profileBio} maxLength={240} rows={3} disabled={busy} onChange={(event) => setProfileBio(event.target.value)} placeholder={ownAgent ? t("用一句话介绍你的伙伴") : t("分享一点关于你的事")} /></label>
        <p className="profile-field-help"><span>{profileBio.length}/240</span></p>
        <div className="profile-actions"><button className="button secondary" type="button" disabled={busy} onClick={() => { avatarRequest.current++; setPreparingAvatar(false); setEditingProfile(false); setError(""); if (initialEditing) onClose(); }}>{t("取消")}</button><button className="button primary" type="submit" disabled={busy || preparingAvatar || profileNameLength < minNameLength || profileNameLength > 24}>{busy ? t("保存中…") : t("保存资料")}</button></div>
      </form>}
      {ownAgent && !editingProfile && (
        <div className="profile-tabs" role="tablist">
          {[
            ["about", t("认识一下")],
            ["soul", t("个性设定")],
          ].map(([id, label]) => (
            <button
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? "selected" : ""}
              key={id}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {ownAgent && tab === "soul" && !editingProfile ? (
        <div className="soul-section">
          <div className="form-label">{tr("个性与聊天风格{0}", { 0: principal.ownerId === actorId && (
              <button
                disabled={busy || !!profileAction}
                onClick={() => {
                  setSoul(principal.soul || "");
                  setError("");
                  setEditing(!editing);
                }}
              >
                {editing ? t("取消编辑") : t("编辑设定")}
              </button>
            ) })}</div>
          {editing ? (
            <textarea
              aria-label={t("伙伴的个性与聊天风格")}
              value={soul}
              onChange={(e) => setSoul(e.target.value)}
              maxLength={4000}
            />
          ) : (
            <p className="soul-content">{principal.soul || (principal.ownerId === actorId ? t("还没有个性设定，写下你希望这位伙伴怎样聊天。") : t("个性设定仅对管理者可见。"))}</p>
          )}
          <p className="privacy-note">
            {t("只有你能查看和修改这些设定。私聊内容不会自动带入群聊。")}</p>
          {editing && (
            <button
              className="button primary full-width modal-footer-action"
              disabled={busy}
              onClick={async () => {
                if (profilePending.current) return;
                profilePending.current = true;
                setBusy(true);
                try {
                  await onSave(soul);
                  setEditing(false);
                } catch (e) {
                  setError(userFacingError(e, t("没有保存成功，请再试一次。")));
                } finally {
                  profilePending.current = false;
                  setBusy(false);
                }
              }}
            >
              {busy ? t("保存中…") : t("保存设定")}
            </button>
          )}
        </div>
      ) : principal.kind === "agent" && !editingProfile ? (
        <div className="profile-about">
          {!!principal.capabilities?.length && <div className="form-label">{t("擅长的事情")}</div>}
          <div className="capability-tags">
            {principal.capabilities?.map((c) => (
              <span key={c}>{c}</span>
            ))}
          </div>
          <div className="profile-owner">
            <span>{t("伙伴的主人")}</span>
            <strong>
              {principals.find((person) => person.id === principal.ownerId)?.name || "mewa"}
            </strong>
          </div>
          <p className="privacy-note">{ownAgent ? t("其他人添加你的伙伴，需要你同意。") : isFriend ? t("可以单独聊，也可以邀请进群一起聊。") : t("主人同意你的好友申请后，就能开始聊天。")}</p>
        </div>
      ) : null}
      {error && <RequestError as="p" className="form-error" message={t(error)} />}
      {principal.id !== actorId && !editingProfile && !editing && (
        <div className="profile-actions">
          {!isFriend && !ownAgent && !isOfficial(principal) && (
            <button className="button secondary" disabled={!!profileAction || busy || requestPending} onClick={() => void profileRun("add", onAdd)}>
              <Plus size={17} />
              {profileAction === "add" ? t("发送中…") : requestPending ? t("等待主人同意") : principal.kind === "agent" ? t("申请添加") : t("加为朋友")}
            </button>
          )}
          {(principal.kind === "human" || ownAgent || isFriend) && <button className="button primary" disabled={!!profileAction || busy} onClick={() => void profileRun("chat", onChat)}>
            <ChatCircle size={18} />
            {profileAction === "chat" ? t("打开中…") : t("聊一聊")}
          </button>}
        </div>
      )}
    </Modal>
  );
}

function MemberDialog({
  data,
  conversation,
  actorId,
  canManage,
  onClose,
  onRemove,
}: {
  data: Bootstrap;
  conversation: Conversation;
  actorId: string;
  onClose: () => void;
  canManage: boolean;
  onRemove: (id: string) => Promise<void>;
}) {
  useLocale();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const removePending = useRef(false);
  return (
    <Modal title={t("群成员")} onClose={onClose}>
      <p className="modal-description">
        {canManage ? t("移出后，对方将无法查看这个群聊。你可以再次邀请对方加入。") : t("所有成员都可以邀请朋友，群主可以移出成员。退出后，你将无法查看这个群聊。")}
      </p>
      <div className="select-members">
        {data.principals
          .filter((p) => conversation.memberIds.includes(p.id))
          .map((p) => (
            <div className="invite-member" key={p.id}>
              <Avatar principal={p} size={40} />
              <span>
                <strong>
                  {p.name} {p.id === actorId ? t("· 你") : ""}
                </strong>
                <small>{p.kind === "agent" ? t("AI 伙伴") : t("朋友")}</small>
              </span>
              {p.id !== actorId && canManage && (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => setConfirmId(p.id)}
                >
                  {t("移出")}</button>
              )}
            </div>
          ))}
      </div>
      {canManage ? <p className="privacy-note">{t("群主目前不能退出群聊。")}</p> : <button className="button secondary full-width modal-footer-action" disabled={busy} onClick={() => setConfirmId(actorId)}>{t("退出群聊")}</button>}
      {confirmId && (
        <div className="member-confirm">
          <p>
            {confirmId === actorId ? t("确定退出这个群聊？") : t("把 {0} 移出这个群聊？", { 0: data.principals.find((p) => p.id === confirmId)?.name })}
          </p>
          <div>
            <button
              className="button secondary"
              onClick={() => setConfirmId(null)}
            >
              {t("取消")}</button>
            <button
              className="button primary"
              disabled={busy}
              onClick={async () => {
                if (removePending.current) return;
                removePending.current = true; setBusy(true); setError("");
                try {
                  await onRemove(confirmId);
                  setConfirmId(null);
                } catch (e) {
                  setError(userFacingError(e, t("没有完成，请再试一次。")));
                } finally {
                  removePending.current = false; setBusy(false);
                }
              }}
            >
              {busy ? t("处理中…") : confirmId === actorId ? t("确认退出") : t("确认移出")}
            </button>
          </div>
        </div>
      )}
      {error && (
        <RequestError as="p" className="form-error" message={t(error)} />
      )}
    </Modal>
  );
}
