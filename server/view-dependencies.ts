import { createHash } from "node:crypto";
import type { Conversation, Principal } from "../src/types.js";
import type { Database } from "./seed.js";
import { isImmutableStateValue } from "./database-snapshot.js";

// PostgreSQL jsonb and a freshly committed JS object may order fields
// differently. Canonical object keys let both coordinators share one cache.
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]])) : item)).digest("hex");

/** Content versions describe projection inputs, not unrelated database commits.
 * Only recursively frozen state qualifies for memoization; legacy mutable state
 * is hashed again so an in-place edit can never preserve a stale cache key. */
export function createViewDependencies() {
  const frozenHashes = new WeakMap<object, string>();
  const rowHash = (value: object) => {
    if (!isImmutableStateValue(value)) return hash(value);
    let result = frozenHashes.get(value);
    if (!result) { result = hash(value); frozenHashes.set(value, result); }
    return result;
  };
  const scope = (agent: Principal, chats: readonly Conversation[]) => [agent.id, agent.ownerId,
    chats.map(chat => [chat.id, chat.kind, chat.memberIds, !!chat.thread])];
  const sourceRows = (db: Database, ids: Set<string>) => ids.size ? db.messages.filter(message => ids.has(message.id))
    .map(message => [message.id, message.conversationId, message.senderId, message.deletedAt ?? null]) : [];
  return {
    work(db: Database, agent: Principal, chats: readonly Conversation[]) {
      const ids = new Set(chats.map(chat => chat.id));
      const rows = (db.agentWork?.items ?? []).filter(item => item.ownerId === agent.ownerId && item.agentId === agent.id && ids.has(item.conversationId));
      const workspace = db.agentWorkspaces?.[agent.id];
      const schedules = workspace?.schedules ?? [];
      const sources = new Set(schedules.flatMap(schedule => schedule.sourceMessageId ? [schedule.sourceMessageId] : []));
      return hash(["work-v1", scope(agent, chats), rows.map(rowHash), schedules.map(rowHash), workspace?.claims && Object.keys(workspace.claims).length ? rowHash(workspace.claims) : null, sourceRows(db, sources)]);
    },
    ideas(db: Database, agent: Principal, chats: readonly Conversation[], now: number) {
      const ids = new Set(chats.map(chat => chat.id));
      const rows = (db.agentIdeas?.items ?? []).filter(item => item.ownerId === agent.ownerId && item.agentId === agent.id && ids.has(item.conversationId));
      const sources = new Set(rows.flatMap(idea => idea.sourceMessageIds));
      return hash(["ideas-v1", scope(agent, chats), rows.map(rowHash), rows.map(idea => Date.parse(idea.expiresAt) > now), sourceRows(db, sources)]);
    },
  };
}
