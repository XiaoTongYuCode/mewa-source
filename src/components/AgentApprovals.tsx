import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Principal } from '../types';
import type { GoogleStatus, Proposal } from './AgentPlatformPanel';
import { isQueryCancelled, request, userFacingError } from '../lib/client';
import { pollWhenVisible } from '../lib/query-cache-polling';

interface ApprovalState {
  agentId: string;
  viewerId: string;
  agentName: string;
  proposals: Proposal[];
  google?: GoogleStatus;
  pending: Proposal[];
  loading: boolean;
  connected: boolean;
  busy: string;
  error: string;
  notice: string;
  refresh: () => Promise<void>;
  decide: (id: string, decision: 'approve' | 'reject') => Promise<void>;
}
const ApprovalContext = createContext<ApprovalState | null>(null);

/** The owner's composer and review panel share one private, identity-scoped snapshot. */
export function AgentApprovalsProvider({ principal, viewerId, connected, children }: { principal?: Principal; viewerId: string; connected: boolean; children: ReactNode }) {
  useLocale();
  const owned = principal?.ownerId === viewerId ? principal : undefined;
  return <ScopedApprovals key={JSON.stringify([viewerId, owned?.id])} principal={owned} viewerId={viewerId} connected={connected}>{children}</ScopedApprovals>;
}
function ScopedApprovals({ principal, viewerId, connected, children }: { principal?: Principal; viewerId: string; connected: boolean; children: ReactNode }) {
  useLocale();
  const agentId = principal?.id ?? '';
  const [snapshot, setSnapshot] = useState<{ proposals: Proposal[]; google?: GoogleStatus }>({ proposals: [] });
  const [loading, setLoading] = useState(Boolean(agentId));
  const [busy, setBusy] = useState(''), [loadError, setLoadError] = useState(''), [actionError, setActionError] = useState(''), [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now);
  const alive = useRef(false), reading = useRef<number | null>(null), generation = useRef(0), mutation = useRef(false);
  const controller = useRef<AbortController | null>(null), interval = useRef(15_000);
  const hasExpiringProposal = snapshot.proposals.some(item => item.status === 'pending' && Date.parse(item.expiresAt) > now);
  interval.current = hasExpiringProposal ? 5000 : 15_000;
  const query = `actorId=${encodeURIComponent(viewerId)}`;
  const refresh = useCallback(async () => {
    if (!agentId || !connected || !alive.current || reading.current === generation.current || mutation.current) return;
    const token = generation.current;
    reading.current = token;
    try {
      const signal = controller.current?.signal;
      const platform = await request<{ enabled: boolean }>(`/agent-platform/status?${query}`, undefined, 'GET', { signal, maxAgeMs: 60_000 });
      if (!alive.current || generation.current !== token) return;
      if (!platform.enabled) { setSnapshot({ proposals: [] }); setLoadError(''); return; }
      const [google, result] = await Promise.allSettled([
        request<GoogleStatus>(`/agent-platform/google/status?${query}`, undefined, 'GET', { signal, maxAgeMs: 30_000 }),
        request<{ proposals: Proposal[] }>(`/agent-platform/google/proposals?limit=50&agentId=${encodeURIComponent(agentId)}&${query}`, undefined, 'GET', { signal }),
      ]);
      if (!alive.current || generation.current !== token) return;
      if (result.status === 'fulfilled') interval.current = result.value.proposals.some(item => item.agentId === agentId && item.status === 'pending' && Date.parse(item.expiresAt) > Date.now()) ? 5000 : 15_000;
      setSnapshot(previous => ({
        google: google.status === 'fulfilled' ? google.value : previous.google,
        proposals: result.status === 'fulfilled' ? result.value.proposals.filter(item => item.agentId === agentId) : previous.proposals,
      }));
      const failure = [google, result].find(item => item.status === 'rejected');
      setLoadError(failure?.status === 'rejected' ? userFacingError(failure.reason, t("部分审核信息暂时无法加载，请重试。")) : '');
      setNow(Date.now());
    } catch (cause) {
      if (alive.current && generation.current === token && !isQueryCancelled(cause)) setLoadError(userFacingError(cause, t("审核记录暂时无法加载，请重试。")));
    } finally {
      if (reading.current === token) reading.current = null;
      if (alive.current && generation.current === token) setLoading(false);
    }
  }, [agentId, connected, query]);
  useEffect(() => {
    alive.current = true; controller.current = new AbortController();
    const stop = pollWhenVisible(refresh, () => interval.current);
    return () => { alive.current = false; generation.current++; controller.current?.abort(); stop(); };
  }, [refresh]);
  useEffect(() => {
    if (!hasExpiringProposal) return;
    return pollWhenVisible(() => setNow(Date.now()), 1000);
  }, [hasExpiringProposal]);
  async function decide(id: string, decision: 'approve' | 'reject') {
    const proposal = snapshot.proposals.find(item => item.id === id);
    if (!alive.current || !connected || mutation.current || !proposal || proposal.status !== 'pending' || Date.parse(proposal.expiresAt) <= Date.now()) return;
    mutation.current = true; generation.current++;
    setBusy(`${decision}:${id}`); setActionError(''); setNotice('');
    let recheck = false;
    try {
      const result = await request<{ proposal: Proposal }>(`/agent-platform/google/proposals/${encodeURIComponent(id)}/${decision}`, { actorId: viewerId });
      if (!alive.current || result.proposal.agentId !== agentId) return;
      setSnapshot(current => ({ ...current, proposals: current.proposals.map(item => item.id === id ? result.proposal : item) }));
      if (result.proposal.status === 'uncertain') setNotice(t("执行结果尚未确认，请到对应邮箱或日历检查。此操作不会自动重试。"));
    } catch (cause) {
      recheck = true;
      if (alive.current) setActionError(userFacingError(cause, t("操作暂时未完成，请稍后重试。")));
    } finally {
      mutation.current = false;
      if (alive.current) { setBusy(''); if (recheck) void refresh(); }
    }
  }
  const pending = snapshot.proposals.filter(item => item.status === 'pending' && Date.parse(item.expiresAt) > now);
  return <ApprovalContext.Provider value={{ agentId, viewerId, agentName: principal?.name ?? '', ...snapshot, pending, loading, connected, busy, error: actionError || loadError, notice, refresh: () => { setActionError(''); return refresh(); }, decide }}>{children}</ApprovalContext.Provider>;
}
export function useAgentApprovals(agentId?: string, viewerId?: string) {
  const value = useContext(ApprovalContext);
  return value && value.agentId && (!agentId || value.agentId === agentId) && (!viewerId || value.viewerId === viewerId) ? value : null;
}

export function ComposerReviewNotice({ memberIds, onReview }: { memberIds: string[]; onReview: (agentId: string) => void }) {
  useLocale();
  const approvals = useAgentApprovals();
  const count = approvals?.pending.length ?? 0;
  if (!approvals || !memberIds.includes(approvals.agentId) || !count) return null;
  return <div className="composer-review-notice" role="status">
    <span>{count === 1 ? t("一项任务需要审核") : t("{0} 项任务需要审核", { 0: count })}</span>
    <button type="button" onClick={() => onReview(approvals.agentId)}>{t("审核")}</button>
  </div>;
}
