/** Offline transport: only synthetic UI data, no fetch, WebSocket, server or credentials. */
import { useCallback } from 'react';
import type { Bootstrap } from '../../src/types';
import type { AgentIdea } from '../../src/initiative-types';
export { isStaleIdentityError } from '../../src/lib/ui-state';
export const AUTH_REQUIRED_EVENT = 'mewa:auth-required';
export class ApiRequestError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } }
export const userFacingError = (cause: unknown, fallback: string) => cause instanceof ApiRequestError ? cause.message : fallback;
const at = '2026-10-28T06:00:00Z';
const artifact = { id: 'route', agentId: 'motion-agent', name: '周末路线.md', title: '周末，去山里慢慢走', summary: '', preview: '# 周末，去山里慢慢走\n\n一份轻松的出发清单。\n\n## 出发前\n\n- 确认天气\n- 带上水和外套', revision: 1 };
const data: Bootstrap = {
  version: 1, revision: 1, provider: 'demo',
  principals: [{ id: 'motion-owner', name: '你', kind: 'human', avatar: '', online: true }, { id: 'motion-agent', name: 'Mewa', kind: 'agent', ownerId: 'motion-owner', avatar: '', online: true, avatarAppearance: { shape: 'cercle', color: 'bleu' } }],
  conversations: [{ id: 'motion-chat', name: 'Mewa', kind: 'direct', ownerId: 'motion-owner', memberIds: ['motion-owner', 'motion-agent'], createdAt: at }],
  friendIds: ['motion-agent'],
  messages: [{ id: 'wish', senderId: 'motion-owner', conversationId: 'motion-chat', text: '这周想去山里走走，别太累', createdAt: at, reactions: {} }, { id: 'answer', senderId: 'motion-agent', conversationId: 'motion-chat', text: '路线和出发清单整理好了。', artifacts: [artifact, { ...artifact, id: 'packing', title: '随身清单', name: '清单.md' }], createdAt: at, reactions: {} }],
  replying: [], agentRequests: [], avatarActivities: [], avatarEvents: [], agentActivities: [],
};
// Opt-in stress fixture; the normal preview keeps its single companion.
const memberCount = Math.min(1000, Math.max(1, Number(new URLSearchParams(location.search).get('members')) || 1));
for (let index = 1; index < memberCount; index++) {
  const id = `motion-friend-${index}`;
  data.principals.push({ id, name: index === 1 ? '很长的朋友名字用来确认窄屏也不会挤出复选框'.repeat(4) : `朋友 ${String(index).padStart(4, '0')}`, kind: 'human', avatar: '', online: false });
  data.friendIds.push(id);
}
const idea: AgentIdea = { id: 'idea-1', ownerId: 'motion-owner', agentId: 'motion-agent', conversationId: 'motion-chat', title: '周末，去山里慢慢走', summary: '记得你说想出去走走，这条山间路线不赶路，也能留一点发呆的时间', category: 'life', reason: '来自聊过的周末想法', nextStep: '核实天气并整理路线', topicKey: 'weekend', sourceMessageIds: ['wish'], evidence: '虚构演示', assessment: { relevance: 3, value: 3, novelty: 2, confidence: 3, timing: 3 }, status: 'suggested', revision: 1, createdAt: at, updatedAt: at, expiresAt: '2099-01-01T00:00:00Z', delivery: 'ideas', runId: 'fixture', components: [{ id: 'route', title: '找一条轻松路线', description: '走累了可以随时折返', instruction: '核实路线' }, { id: 'weather', title: '留意天气变化', description: '出发前再确认预报', instruction: '确认天气' }] };
export const fixture = { ideas: [idea], artifactFailure: false, artifactDelay: 0, requests: [] as string[] };
Object.assign(window, { motionFixture: fixture });
export async function request<T>(path: string, body?: unknown): Promise<T> {
  fixture.requests.push(path);
  if (body !== undefined) throw new ApiRequestError('演示不执行写入', 403);
  const pathname = new URL(path, 'https://fixture.invalid').pathname;
  if (pathname.endsWith('/ideas')) return { items: structuredClone(fixture.ideas), attention: { status: 'ready' } } as T;
  if (pathname.endsWith('/work')) return { items: [] } as T;
  if (pathname.includes('/artifacts/')) {
    await new Promise(resolve => setTimeout(resolve, fixture.artifactDelay));
    if (fixture.artifactFailure) throw new ApiRequestError('文件暂时打不开，请重试。', 503);
    return { ...artifact, id: pathname.split('/').at(-1), content: artifact.preview } as T;
  }
  if (pathname.endsWith('/status')) return { activities: [], enabled: false } as T;
  throw new ApiRequestError('演示中不可用', 403);
}
export function useMewa() {
  const refresh = useCallback(async () => {}, []);
  const mutate = useCallback(async <T,>(path: string): Promise<T> => {
    if (/^\/conversations\/[^/]+\/read$/.test(path)) return { conversationId: 'motion-chat', throughMessageId: 'answer', updatedCount: 0 } as T;
    throw new ApiRequestError('演示不执行写入', 403);
  }, []);
  return { data, status: 'connected' as const, error: '', refresh, mutate };
}
