import { createHash } from 'node:crypto';
import type { AgentIdea, GoalItem } from '../src/initiative-types.js';
import type { GoalCard, IdeaCard, ListPage } from '../src/list-types.js';
import { HttpError } from './http-error.js';
export interface ListQuery { limit?: unknown; cursor?: unknown; history?: unknown }
const invalid = (): never => { throw new HttpError(400, '列表分页参数无效', 'PAGE_CURSOR_INVALID'); };
/** Bind cursors to this authorized list, including its filter and content version. */
export function listPage<T extends { id: string; revision: number; updatedAt: string }, R>(items: readonly T[], scope: string, revision: number, query: ListQuery, project: (item: T) => R): ListPage<R> {
  const limit = query.limit === undefined ? 20 : typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : query.limit;
  if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 50) invalid();
  const ordered = [...items].sort((a, b) => a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.id > b.id ? -1 : a.id < b.id ? 1 : 0);
  const version = createHash('sha256').update(JSON.stringify(ordered.map(item => [item.id, item.revision, item.updatedAt]))).digest('base64url');
  let index = 0;
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || !/^[\w-]{1,3000}$/.test(query.cursor)) return invalid();
    let parsed: { v: number; scope: string; version: string; id: string };
    try { parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')); } catch { return invalid(); }
    if (parsed.v !== 1 || parsed.scope !== scope || typeof parsed.id !== 'string') invalid();
    if (parsed.version !== version) throw new HttpError(409, '列表已有更新，请重新加载', 'PAGE_STALE');
    index = ordered.findIndex(item => item.id === parsed.id) + 1;
    if (!index) invalid();
  }
  const selected = ordered.slice(index, index + Number(limit));
  return { items: selected.map(project), revision, contentVersion: version, nextCursor: index + selected.length < ordered.length
    ? Buffer.from(JSON.stringify({ v: 1, scope, version, id: selected.at(-1)!.id })).toString('base64url') : null };
}
export function ideaCard(idea: AgentIdea): IdeaCard {
  return { id: idea.id, agentId: idea.agentId, conversationId: idea.conversationId, title: idea.title.slice(0, 160), summary: idea.summary.slice(0, 600), category: idea.category, status: idea.status, revision: idea.revision, updatedAt: idea.updatedAt, ...(idea.moreLikeAt ? { moreLikeAt: idea.moreLikeAt } : {}) };
}
export function goalCard(goal: GoalItem): GoalCard {
  return { id: goal.id, agentId: goal.agentId, conversationId: goal.conversationId, title: goal.title.slice(0, 160), status: goal.status, revision: goal.revision, updatedAt: goal.updatedAt,
    summary: (goal.lastOutcome || goal.reason || goal.instruction).slice(0, 600), ...(goal.nextReviewAt ? { nextReviewAt: goal.nextReviewAt } : {}),
    ...(goal.activeTaskId ? { activeTaskId: goal.activeTaskId } : {}), ...(goal.scheduleId ? { scheduleId: goal.scheduleId } : {}), ...(goal.schedule ? { schedule: goal.schedule } : {}) };
}
export function ideaListPage(items: readonly AgentIdea[], scope: string, revision: number, query: ListQuery = {}) { return listPage(items, scope, revision, query, ideaCard); }
export function goalListPage(items: readonly GoalItem[], scope: string, revision: number, query: ListQuery = {}) {
  if (query.history !== undefined && !['true', 'false', true, false].includes(query.history as string | boolean)) invalid();
  const history = query.history === 'true' || query.history === true;
  return listPage(items.filter(item => history === ['completed', 'cancelled'].includes(item.status)), `${scope}:history:${history}`, revision, query, goalCard);
}
