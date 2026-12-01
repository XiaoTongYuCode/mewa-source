import { t, apiErrorMessage, getLocale } from './i18n';
import { browserTimeZone } from './timezone';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bootstrap } from '../types';
import type { AttachmentStorageUsage } from '../attachment-storage-types';
import { SnapshotCoordinator, StaleIdentityError } from './ui-state';
import type { IdentitySession } from './ui-state';
import { QueryCache, isQueryCancelled, type QueryOptions } from './query-cache';
import { committedSnapshotUpdate } from './query-cache-snapshot';
import { SnapshotDeltaReceiver } from './snapshot-delta';
import { MessagePages } from './message-pages';
import type { MessagePage } from '../list-types';
export { isStaleIdentityError } from './ui-state';
export { isQueryCancelled } from './query-cache';

const queries = new QueryCache();
// Session discovery belongs to AuthGate, which outlives the current chat. The
// outgoing chat's cleanup must not abort a new account's session check.
const sessionQueries = new QueryCache();
let authenticationEpoch = 0;
let sessionEpoch = 0;
const resetQueries = () => { authenticationEpoch++; queries.reset(); };
const resetSessionQueries = () => { sessionEpoch++; sessionQueries.reset(); };
const requestEpoch = (path: string, body: unknown) => path === '/auth/session' && body === undefined ? sessionEpoch : authenticationEpoch;
interface RequestOptions extends QueryOptions { onRevision?: (revision: number) => void }

export const AUTH_REQUIRED_EVENT = 'mewa:auth-required';
export class ApiRequestError extends Error {
  constructor(message: string, public status: number, public code?: string, public retryAfter?: number, public details?: { attachmentStorage?: AttachmentStorageUsage }) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export function userFacingError(cause: unknown, fallback: string): string {
  return cause instanceof ApiRequestError ? apiErrorMessage(cause.message, cause.status, fallback) : t(fallback);
}

export async function request<T>(path: string, body?: unknown, method = 'POST', options: RequestOptions = {}): Promise<T> {
  const changesIdentity = body !== undefined && ['/auth/verify', '/auth/logout', '/auth/onboard'].includes(path);
  if (changesIdentity) { resetQueries(); resetSessionQueries(); }
  if (body !== undefined) queries.invalidate();
  const epoch = requestEpoch(path, body);
  const cache = path === '/auth/session' ? sessionQueries : queries;
  const locale = getLocale();
  const read = (signal?: AbortSignal) => performRequest<T>(path, body, method, locale, epoch, { ...options, signal });
  try {
    const result = body === undefined
      ? await cache.read(JSON.stringify([epoch, path, locale]), read, options)
      : await read(options.signal);
    if (epoch !== requestEpoch(path, body)) throw new StaleIdentityError();
    options.signal?.throwIfAborted();
    return result;
  } finally {
    if (body !== undefined) queries.invalidate();
    if (changesIdentity && epoch === authenticationEpoch) { resetQueries(); resetSessionQueries(); }
  }
}

async function performRequest<T>(path: string, body: unknown, method: string, locale: string, epoch: number, options: RequestOptions): Promise<T> {
  let response: Response;
  const timeZone = path === '/messages' && body !== undefined ? browserTimeZone() : undefined;
  try {
    response = await fetch(`/api${path}`, {
      method: body === undefined ? 'GET' : method,
      credentials: 'same-origin',
      headers: { 'Accept-Language': locale, ...(timeZone ? { 'X-Mewa-Timezone': timeZone } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]),
    });
  } catch (error) {
    if (epoch !== requestEpoch(path, body)) throw new StaleIdentityError();
    if (options.signal?.aborted) throw options.signal.reason;
    throw new ApiRequestError(error instanceof DOMException && error.name === 'TimeoutError' ? t("等待时间有点久，请稍后再试。") : t("暂时连不上 mewa，请检查网络后重试。"), 0, 'NETWORK_ERROR');
  }
  const result = await response.json().catch(() => ({}));
  if (epoch !== requestEpoch(path, body)) throw new StaleIdentityError();
  options.signal?.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401 && !['/auth/session', '/auth/code', '/auth/verify'].includes(path)) window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
    const retryHeader = response.headers.get('Retry-After')?.trim();
    let retryAfter: number | undefined;
    if (retryHeader) {
      const seconds = /^\d+$/.test(retryHeader)
        ? Number(retryHeader)
        : Math.ceil((Date.parse(retryHeader) - Date.now()) / 1000);
      if (Number.isFinite(seconds)) retryAfter = Math.max(0, seconds);
    }
    if (retryAfter === undefined && typeof result?.retryAfter === 'number' && Number.isFinite(result.retryAfter) && result.retryAfter >= 0) {
      retryAfter = Math.ceil(result.retryAfter);
    }
    const fallback = path === '/auth/code' ? t("验证码暂时没有发出，请稍后重新发送。")
      : path === '/auth/verify' ? t("暂时无法验证，请稍后重新输入验证码。")
      : path === '/auth/logout' ? t("暂时无法退出账号，请稍后再试。")
      : path === '/auth/onboard' || path.startsWith('/principals/') ? t("资料暂时没能保存，请稍后再试。")
      : path === '/messages' ? t("消息暂时没能发出，请稍后再试。")
      : path.endsWith('/reactions') ? t("表情暂时没能更新，请稍后再试。")
      : path.startsWith('/messages/') && method === 'DELETE' ? t("这条消息暂时无法删除，请稍后再试。")
      : body === undefined ? t("内容暂时打不开，请稍后再试。") : t("这次操作没有完成，请稍后再试。");
    const message = typeof result?.code === 'string' && result.code !== 'INTERNAL_ERROR' && typeof result?.error === 'string' && result.error.trim()
      ? result.error : fallback;
    throw new ApiRequestError(message, response.status, result?.code, retryAfter, result?.details);
  }
  const revision = response.headers.get('X-Mewa-Revision');
  if (revision !== null && /^\d+$/.test(revision) && Number.isSafeInteger(Number(revision))) options.onRevision?.(Number(revision));
  return result;
}

type ConnectionStatus = 'connecting' | 'connected' | 'offline';
interface ScopedValue<T> { session: IdentitySession; value: T }

export interface HistoryControls {
  loading: boolean; error: string; hasEarlier: boolean; hasLater: boolean;
  restoredAnchor?: { id: string; serial: number };
  loadEarlier(): Promise<string | undefined>; loadLater(): Promise<string | undefined>; loadLatest(): Promise<string | undefined>; reveal(id: string): Promise<string | undefined>;
  rememberAnchor(id: string): void;
}

export function useMewa(actorId: string, conversationId?: string) {
  const currentActor = useRef(actorId);
  currentActor.current = actorId;
  const selectedConversation = useRef(conversationId); selectedConversation.current = conversationId;
  const pages = useRef(new MessagePages()).current;
  const historyGeneration = useRef(0), historyReading = useRef(false);
  const anchor = useRef<{ conversationId: string; id: string } | undefined>(undefined);
  const [historyStatus, setHistoryStatus] = useState<{ loading: boolean; error: string; restoredAnchor?: { id: string; serial: number } }>({ loading: false, error: '' });
  const coordinator = useRef(new SnapshotCoordinator()).current;
  const reading = useRef<AbortController | null>(null);
  const reconcile = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [saved, setSaved] = useState<ScopedValue<Bootstrap> | null>(null);
  const [connection, setConnection] = useState<(ScopedValue<ConnectionStatus> & { conversationId?: string }) | null>(null);
  const [failure, setFailure] = useState<ScopedValue<string> | null>(null);
  const valid = useCallback((session: IdentitySession) => currentActor.current === session.actorId && coordinator.isCurrent(session), [coordinator]);
  const refresh = useCallback(async () => {
    const session = coordinator.current(actorId);
    if (!session || !valid(session)) return;
    const pending = coordinator.beginRequest(session);
    const selected = selectedConversation.current;
    try {
      const snapshot = await request<Bootstrap>(`/bootstrap?actorId=${encodeURIComponent(actorId)}&history=window-v1${selected ? `&conversationId=${encodeURIComponent(selected)}` : ''}`, undefined, 'GET', { signal: reading.current?.signal });
      if (!valid(session) || selectedConversation.current !== selected || !coordinator.acceptHttp(pending, snapshot)) return;
      setSaved({ session, value: pages.acceptSnapshot(snapshot, 'http').data });
      setFailure({ session, value: '' });
    } catch (cause) {
      if (valid(session) && !isQueryCancelled(cause)) setFailure({ session, value: userFacingError(cause, t("聊天暂时打不开，请稍后再试。")) });
    }
  }, [actorId, coordinator, pages, valid]);

  const loadHistory = useCallback(async (direction: 'before' | 'after' | 'around' | 'latest', id?: string) => {
    const session = coordinator.current(actorId), chat = pages.conversationId;
    if (!session || !valid(session) || !chat || historyReading.current) return;
    const cursor = direction === 'before' ? pages.nextCursor : pages.nextAfterCursor;
    if (['before', 'after'].includes(direction) && !cursor) return;
    const generation = historyGeneration.current;
    historyReading.current = true; setHistoryStatus(current => ({ ...current, loading: true, error: '' }));
    try {
      const query = direction === 'latest' ? '' : direction === 'around' ? `around=${encodeURIComponent(id!)}` : `${direction}=${encodeURIComponent(cursor!)}`;
      const path = `/conversations/${encodeURIComponent(chat)}/messages?actorId=${encodeURIComponent(actorId)}&${query}`;
      let page = await request<MessagePage>(path, undefined, 'GET', { signal: reading.current?.signal });
      if (!valid(session) || generation !== historyGeneration.current || pages.conversationId !== chat) return;
      const mode = direction === 'around' || direction === 'latest' ? 'replace' : direction;
      if (!pages.acceptPage(page, mode)) {
        // A bounded change fence overflowed while the request was in flight.
        // Retry from a fresh database snapshot instead of merging a stale page.
        page = await request<MessagePage>(path, undefined, 'GET', { signal: reading.current?.signal });
        if (!valid(session) || generation !== historyGeneration.current || pages.conversationId !== chat) return;
        if (!pages.acceptPage(page, mode)) throw new Error('Message page needs resynchronization');
      }
      setSaved(current => current && valid(current.session) ? { session, value: pages.project(current.value) } : current);
      if (direction === 'around' || direction === 'latest') setHistoryStatus(current => ({ ...current, restoredAnchor: { id: id ?? page.items.at(-1)?.id ?? '', serial: (current.restoredAnchor?.serial ?? 0) + 1 } }));
      return page.items[0]?.id;
    } catch (cause) {
      if (valid(session) && generation === historyGeneration.current && !isQueryCancelled(cause)) setHistoryStatus(current => ({ ...current, error: userFacingError(cause, t('历史消息暂时无法加载，请重试。')) }));
    } finally {
      if (generation === historyGeneration.current) { historyReading.current = false; setHistoryStatus(current => ({ ...current, loading: false })); }
    }
  }, [actorId, coordinator, pages, valid]);

  useEffect(() => {
    resetQueries();
    const session = coordinator.start(actorId);
    pages.reset(); anchor.current = undefined; historyGeneration.current++; historyReading.current = false;
    setSaved(null); setFailure({ session, value: '' });
    setHistoryStatus({ loading: false, error: '' });
    return () => { coordinator.end(session); reading.current?.abort(); clearTimeout(reconcile.current); resetQueries(); pages.reset(); };
  }, [actorId, coordinator, pages]);

  useEffect(() => {
    const current = coordinator.current(actorId);
    if (!current) return;
    const session: IdentitySession = current;
    reading.current = new AbortController();
    const selected = conversationId;
    historyGeneration.current++; historyReading.current = false;
    pages.reset(selected);
    if (anchor.current?.conversationId !== selected) anchor.current = undefined;
    setHistoryStatus({ loading: false, error: '' });
    let disposed = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setConnection({ session, conversationId: selected, value: 'connecting' });
    setFailure({ session, value: '' });
    void refresh();
    function connect() {
      const connection = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?actorId=${encodeURIComponent(actorId)}&protocol=delta-v1&history=window-v1${selected ? `&conversationId=${encodeURIComponent(selected)}` : ''}`);
      const snapshots = new SnapshotDeltaReceiver();
      let failedStream = false;
      let firstFrame = true;
      socket = connection;
      const live = () => !disposed && socket === connection && valid(session);
      connection.onopen = () => {
        if (!live()) return;
        setConnection({ session, conversationId: selected, value: 'connected' });
        // The server sends a snapshot on every connection. The initial HTTP
        // request already covers startup; reconnect snapshots close the gap.
      };
      connection.onmessage = event => {
        if (!live() || failedStream) return;
        try {
          const snapshot = snapshots.accept(JSON.parse(event.data));
          if (snapshot && coordinator.acceptWebSocket(session, snapshot)) {
            const restore = (firstFrame || snapshot.history?.reset) && snapshot.history?.conversationId === anchor.current?.conversationId && !snapshot.messages.some(message => message.id === anchor.current?.id) ? anchor.current : undefined;
            const accepted = pages.acceptSnapshot(snapshot, 'stream');
            if (accepted.reset) { historyGeneration.current++; historyReading.current = false; setHistoryStatus({ loading: false, error: '' }); }
            setSaved({ session, value: accepted.data });
            setFailure({ session, value: '' });
            firstFrame = false;
            if (restore) void loadHistory('around', restore.id);
          }
        } catch {
          // An incomplete stream cannot be patched safely. A new connection
          // obtains a complete baseline; HTTP also covers the reconnect gap.
          failedStream = true;
          connection.close(4000, 'Snapshot resync required');
        }
      };
      connection.onclose = (event) => {
        if (!live()) return;
        if ([4001, 4401, 1008].includes(event.code)) {
          window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
          return;
        }
        setConnection({ session, conversationId: selected, value: 'offline' });
        void refresh();
        retry = setTimeout(connect, 2000);
      };
      connection.onerror = () => connection.close();
    }
    connect();
    return () => {
      disposed = true;
      reading.current?.abort();
      reading.current = null;
      clearTimeout(reconcile.current);
      historyGeneration.current++; historyReading.current = false;
      clearTimeout(retry);
      socket?.close();
    };
  }, [actorId, conversationId, coordinator, loadHistory, pages, refresh, valid]);

  const mutate = useCallback(async <T>(path: string, body: unknown, method = 'POST', onCommitted?: (result: T) => void) => {
    const session = coordinator.current(actorId);
    if (!session || !valid(session)) throw new StaleIdentityError();
    let revision: number | undefined;
    const result = await request<T>(path, { ...(body as object), actorId }, method, { onRevision: value => { revision = value; } });
    if (!valid(session)) throw new StaleIdentityError();
    const update = committedSnapshotUpdate(path, method, result, actorId);
    const caughtUp = revision !== undefined && coordinator.hasRevision(session, revision);
    if (revision !== undefined && coordinator.acceptMutation(session, revision) && update) {
      setSaved(current => {
        if (!current || !valid(current.session)) return current;
        const value = update(current.value); pages.acceptMutation(current.value, value, revision!);
        return { session, value };
      });
    }
    onCommitted?.(result);
    if (!caughtUp) {
      const receipt = method === 'POST' && /^\/conversations\/[^/]+\/read$/.test(path);
      if (revision === undefined || (!update && !receipt)) await refresh();
      else {
        // Allow the commit broadcast to arrive first, then coalesce fallback
        // reconciliation without extending the user's successful mutation.
        clearTimeout(reconcile.current);
        reconcile.current = setTimeout(() => {
          if (valid(session) && !coordinator.hasRevision(session, revision!)) void refresh();
        }, 150);
      }
    }
    if (!valid(session)) throw new StaleIdentityError();
    return result;
  }, [actorId, coordinator, pages, refresh, valid]);

  // Identity-tagged state prevents a render with the previous actor's private snapshot.
  const data = saved && valid(saved.session) && saved.session.actorId === actorId ? saved.value : null;
  const status = connection && valid(connection.session) && connection.conversationId === conversationId ? connection.value : 'connecting';
  const error = failure && valid(failure.session) ? failure.value : '';
  const history: HistoryControls | undefined = data?.history ? {
    ...historyStatus, hasEarlier: !!pages.nextCursor, hasLater: !!pages.nextAfterCursor,
    loadEarlier: () => loadHistory('before'), loadLater: () => loadHistory('after'), loadLatest: () => loadHistory('latest'), reveal: id => loadHistory('around', id),
    rememberAnchor: id => { if (pages.conversationId) anchor.current = { conversationId: pages.conversationId, id }; },
  } : undefined;
  return { data, status, error, refresh, mutate, history };
}
