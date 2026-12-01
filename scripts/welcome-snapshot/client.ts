import { useCallback, useSyncExternalStore } from 'react';
import type { Bootstrap, ReadConversationResult } from '../../src/types';
import type { AttachmentStorageUsage } from '../../src/attachment-storage-types';
import { actorId as fixtureActorId, initialFixture } from './fixture';
export { isStaleIdentityError } from '../../src/lib/ui-state';
export { isQueryCancelled } from '../../src/lib/query-cache';

export const AUTH_REQUIRED_EVENT = 'mewa:auth-required';
export class ApiRequestError extends Error {
  constructor(message: string, public status: number, public code?: string, public retryAfter?: number, public details?: { attachmentStorage?: AttachmentStorageUsage }) {
    super(message);
    this.name = 'ApiRequestError';
  }
}
export function userFacingError(cause: unknown, fallback: string) {
  return cause instanceof ApiRequestError ? cause.message : fallback;
}

let snapshot: Bootstrap = structuredClone(initialFixture);
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const getSnapshot = () => snapshot;

function unavailable(path: string): never {
  throw new ApiRequestError(`产品快照中不执行此操作：${path}`, 403, 'SNAPSHOT_ONLY');
}

// This module has no fetch, WebSocket, or server imports. Unknown operations fail
// closed instead of accidentally falling through to the live transport.
export async function request<T>(path: string, body?: unknown, method = 'POST'): Promise<T> {
  const pathname = new URL(path, 'https://fixture.invalid').pathname;
  if (body === undefined && (method === 'GET' || method === 'POST')) {
    if (pathname === '/bootstrap') return snapshot as T;
    if (pathname === `/agents/${encodeURIComponent('welcome-mewa')}/status`) return { activities: [] } as T;
    if (pathname === '/agent-platform/status') return { enabled: false } as T;
  }
  return unavailable(path);
}

export function useMewa(actorId: string) {
  const data = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const refresh = useCallback(async () => {}, []);
  const mutate = useCallback(async <T,>(path: string, body: unknown, method = 'POST'): Promise<T> => {
    if (actorId !== fixtureActorId || method !== 'POST') return unavailable(path);
    const match = path.match(/^\/conversations\/([^/]+)\/read$/);
    if (!match || !body || typeof body !== 'object' || !('throughMessageId' in body)) return unavailable(path);
    const conversationId = decodeURIComponent(match[1]);
    const through = data.messages.find(message => message.id === body.throughMessageId && message.conversationId === conversationId);
    if (!through) return unavailable(path);
    let updatedCount = 0;
    const messages = data.messages.map(message => {
      if (message.conversationId !== conversationId || message.createdAt > through.createdAt || !message.recipientIds?.includes(actorId) || message.readBy?.[actorId]) return message;
      updatedCount++;
      return { ...message, readBy: { ...message.readBy, [actorId]: through.createdAt } };
    });
    if (updatedCount) {
      snapshot = { ...data, revision: (data.revision ?? 0) + 1, messages };
      listeners.forEach(listener => listener());
    }
    return { conversationId, throughMessageId: through.id, updatedCount } satisfies ReadConversationResult as T;
  }, [actorId, data]);
  return {
    data: actorId === fixtureActorId ? data : null,
    status: 'connected' as const,
    error: actorId === fixtureActorId ? '' : '产品快照没有此示例身份。',
    refresh,
    mutate,
  };
}
