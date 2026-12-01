import { createContext, useCallback, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Bootstrap } from "../types";
import { AvatarBehaviorController } from "../lib/avatar-behavior";
import type { AvatarUnreadConversations } from "../lib/avatar-unread";

type Frame = ReturnType<AvatarBehaviorController["sample"]>;
interface Entry { principalId: string; conversationId?: string; controller: AvatarBehaviorController; frame: Frame; listeners: Set<() => void> }
const resting: Frame = { state: "idle", playbackKey: "idle", nextAt: null };

// One controller per visible identity/scope. Components can unmount without
// replaying a one-shot, and many copies of an avatar share one timer.
class AvatarRuntimeStore {
  private entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private data: Bootstrap, private connected: boolean, private unreadByPrincipal: AvatarUnreadConversations) {}

  private advance(entry: Entry, now: number) {
    const matches = (item: { principalId: string; conversationId: string }) => item.principalId === entry.principalId && (!entry.conversationId || item.conversationId === entry.conversationId);
    const unread = this.unreadByPrincipal.get(entry.principalId);
    entry.controller.update({
      activities: (this.data.avatarActivities ?? []).filter(matches),
      events: (this.data.avatarEvents ?? []).filter(matches),
      sleeping: !this.connected,
      unread: entry.conversationId ? unread?.has(entry.conversationId) : !!unread?.size,
    }, now);
    const frame = entry.controller.sample(now);
    if (frame.state !== entry.frame.state || frame.playbackKey !== entry.frame.playbackKey || frame.nextAt !== entry.frame.nextAt) {
      entry.frame = frame;
      return true;
    }
    return false;
  }

  private entry(principalId: string, conversationId?: string) {
    const key = JSON.stringify([principalId, conversationId ?? null]);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { principalId, conversationId, controller: new AvatarBehaviorController(), frame: resting, listeners: new Set() };
      this.advance(entry, Date.now());
      this.entries.set(key, entry);
    }
    return entry;
  }

  get(principalId: string, conversationId?: string) { return this.entry(principalId, conversationId).frame; }
  subscribe(principalId: string, conversationId: string | undefined, listener: () => void) {
    const entry = this.entry(principalId, conversationId);
    entry.listeners.add(listener);
    if (this.advance(entry, Date.now())) listener();
    this.schedule();
    return () => { entry.listeners.delete(listener); this.schedule(); };
  }
  update(data: Bootstrap, connected: boolean, unreadByPrincipal: AvatarUnreadConversations) {
    this.data = data; this.connected = connected; this.unreadByPrincipal = unreadByPrincipal;
    const now = Date.now();
    const principalIds = new Set(data.principals.map(person => person.id));
    for (const [key, entry] of this.entries) {
      if (!entry.listeners.size && (!principalIds.has(entry.principalId) || this.entries.size > 256)) { this.entries.delete(key); continue; }
      if (this.advance(entry, now)) entry.listeners.forEach(listener => listener());
    }
    this.schedule();
  }
  private schedule() {
    clearTimeout(this.timer);
    const now = Date.now();
    let next = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.listeners.size && entry.frame.nextAt !== null) next = Math.min(next, entry.frame.nextAt);
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.update(this.data, this.connected, this.unreadByPrincipal), Math.max(1, next - now));
  }
  dispose() { clearTimeout(this.timer); }
}

const RuntimeContext = createContext<AvatarRuntimeStore | null>(null);
const ConversationContext = createContext<string | undefined>(undefined);

export function AvatarRuntimeProvider({ data, connected, unreadByPrincipal, children }: { data: Bootstrap; connected: boolean; unreadByPrincipal: AvatarUnreadConversations; children: ReactNode }) {
  const [store] = useState(() => new AvatarRuntimeStore(data, connected, unreadByPrincipal));
  useLayoutEffect(() => { store.update(data, connected, unreadByPrincipal); }, [store, data, connected, unreadByPrincipal]);
  useLayoutEffect(() => () => store.dispose(), [store]);
  return <RuntimeContext.Provider value={store}>{children}</RuntimeContext.Provider>;
}

export function AvatarConversationScope({ conversationId, children }: { conversationId: string; children: ReactNode }) {
  return <ConversationContext.Provider value={conversationId}>{children}</ConversationContext.Provider>;
}

export function useAvatarBehavior(principalId: string, explicitConversation?: string) {
  const store = useContext(RuntimeContext);
  const contextConversation = useContext(ConversationContext);
  const conversationId = explicitConversation ?? contextConversation;
  const subscribe = useCallback((listener: () => void) => store?.subscribe(principalId, conversationId, listener) ?? (() => {}), [store, principalId, conversationId]);
  const snapshot = useCallback(() => store?.get(principalId, conversationId) ?? resting, [store, principalId, conversationId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
