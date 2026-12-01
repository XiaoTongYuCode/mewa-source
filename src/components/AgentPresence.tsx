import { useLocale, tr } from '../lib/use-locale';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Bootstrap, Principal } from '../types';
import type { AgentStatusActivity } from '../agent-status-types';
import { personPresence } from '../lib/agent-presence';
import { request } from '../lib/client';
import { pollWhenVisible } from '../lib/query-cache-polling';
import './agent-presence.css';

const PresenceContext = createContext<{ activities: AgentStatusActivity[]; connected: boolean | 'connecting'; now: number }>({ activities: [], connected: true, now: Date.now() });
export function AgentPresenceProvider({ data, viewerId, connected, connecting = false, children }: { data: Bootstrap; viewerId: string; connected: boolean; connecting?: boolean; children: ReactNode }) {
  useLocale();
  const [privateState, setPrivateState] = useState<{ scope: string; activities: AgentStatusActivity[]; receivedAt: number } | null>(null);
  const [now, setNow] = useState(Date.now);
  const ownedId = data.principals.find(person => person.kind === 'agent' && person.ownerId === viewerId)?.id;
  const scope = `${viewerId}:${ownedId ?? ''}`;
  const needsClock = Boolean(data.agentActivities?.length || data.avatarActivities?.length || (privateState?.scope === scope && privateState.activities.length));
  useEffect(() => {
    if (!needsClock) return;
    return pollWhenVisible(() => setNow(Date.now()), 1000);
  }, [needsClock]);
  useEffect(() => {
    if (!connected || !ownedId) return;
    let stopped = false, reading = false;
    let active = false;
    const controller = new AbortController();
    const read = async () => {
      if (stopped || reading || document.hidden) return;
      reading = true;
      try {
        const result = await request<{ activities: AgentStatusActivity[] }>(`/agents/${encodeURIComponent(ownedId)}/status?actorId=${encodeURIComponent(viewerId)}`, undefined, 'GET', { signal: controller.signal });
        if (!stopped) { active = result.activities.length > 0; setPrivateState({ scope, activities: result.activities, receivedAt: Date.now() }); }
      } catch { /* Expire stale private progress; foreground presence stays live. */ }
      finally { reading = false; }
    };
    const stop = pollWhenVisible(read, () => active ? 5000 : 10_000);
    return () => { stopped = true; controller.abort(); stop(); };
  }, [connected, ownedId, scope, viewerId]);
  const value = useMemo(() => {
    const live = data.agentActivities ?? (data.avatarActivities ?? []).map(item => ({ id: item.runId, principalId: item.principalId, conversationId: item.conversationId, source: 'chat' as const, phase: item.phase, startedAt: item.updatedAt, updatedAt: item.updatedAt, tools: [] }));
    const privateActivities = privateState?.scope === scope && now - privateState.receivedAt < 15_000 ? privateState.activities : [];
    return { activities: [...live, ...privateActivities], connected: connecting ? 'connecting' as const : connected, now };
  }, [data.agentActivities, data.avatarActivities, privateState, scope, connected, connecting, now]);
  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>;
}
export function useAgentPresence(principal: Principal, conversationId?: string) {
  const context = useContext(PresenceContext);
  return personPresence(context.activities.filter(item => item.principalId === principal.id && (!conversationId || item.conversationId === conversationId)), context.connected, principal.online, context.now);
}
export function AgentPresence({ principal, conversationId, className = '' }: { principal: Principal; conversationId?: string; className?: string }) {
  useLocale();
  const presence = useAgentPresence(principal, conversationId);
  return <span className={`person-presence is-${presence.tone} ${className}`} role="status" title={presence.label}>
    <i aria-hidden="true" /><span>{presence.label}</span>{presence.activeCount > 1 && <small>{tr("还有 {0} 件事", { 0: presence.activeCount - 1 })}</small>}
  </span>;
}
export function ConversationPresence({ principals, conversationId, fallback }: { principals: Principal[]; conversationId: string; fallback: string }) {
  useLocale();
  const context = useContext(PresenceContext);
  const entries = principals.filter(p => p.kind === 'agent').map(principal => ({ principal, ...personPresence(context.activities.filter(item => item.principalId === principal.id && item.conversationId === conversationId), context.connected, principal.online, context.now) }));
  const current = entries.filter(entry => entry.hasCurrentActivity);
  if (principals.length === 1 && entries.length === 1) return <AgentPresence principal={entries[0].principal} conversationId={conversationId} />;
  return <span className={`person-presence ${current.length ? 'is-busy' : 'is-available'}`} role="status"><i aria-hidden="true" /><span>{current.length ? current.map(item => `${item.principal.name} ${item.label}`).join(' · ') : fallback}</span></span>;
}
