import { isDeepStrictEqual } from "node:util";
import type { Database } from "./seed.js";
import { databaseTables, mapFields, operationalCollections, type DatabaseDelta } from "./database-projection.js";
import { freezeStateValue } from "./database-snapshot.js";

/** Rows contain the latest values at revision, not each intermediate event. */
export interface CommittedStateDelta {
  readonly kind: "delta";
  readonly fromRevision: number;
  readonly revision: number;
  readonly delta: DatabaseDelta;
}
export interface CommittedFullState {
  readonly kind: "full";
  readonly revision: number;
  readonly database: Database;
  readonly normalized: true;
}
export type StateReadResult = Database | CommittedStateDelta | CommittedFullState | null | undefined;
export function isCommittedFullState(value: StateReadResult): value is CommittedFullState {
  return value != null && !("version" in value && value.version === 1) && "kind" in value && value.kind === "full";
}
export function isCommittedStateDelta(value: StateReadResult): value is CommittedStateDelta {
  return value != null && !("version" in value && value.version === 1) && "kind" in value && value.kind === "delta";
}
type Row = Record<string, any>;
const own = (object: Row, key: string, value: unknown) => Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });

function mergeRows(before: readonly Row[], changes: { upserts: readonly Row[]; deletes: readonly Row[] }, keys: readonly string[]) {
  const identity = (row: Row) => JSON.stringify(keys.map(key => row[key]));
  const rows = new Map(before.map(row => [identity(row), row]));
  for (const row of changes.deletes) rows.delete(identity(row));
  for (const row of changes.upserts) rows.set(identity(row), row);
  return [...rows.values()].sort((a, b) => a.position - b.position || identity(a).localeCompare(identity(b)));
}
function mergeMap(before: Row, changes: { upserts: readonly Row[]; deletes: readonly Row[] }, key: string) {
  const value = { ...before };
  for (const row of changes.deletes) delete value[row[key]];
  for (const row of changes.upserts) own(value, row[key], isDeepStrictEqual(before[row[key]], row.payload) ? before[row[key]] : row.payload);
  return value;
}

/** Ordinary edits/appends need one array copy, no history map or sort. */
function stableArray(before: readonly Row[], changes: { upserts: readonly Row[]; deletes: readonly Row[] }, conversation: boolean): Row[] | undefined {
  if (changes.deletes.length) return undefined;
  const positions = new Set<number>(), appendedIds = new Set<string>();
  let appended = 0;
  for (const row of changes.upserts) {
    if (row.payload?.id !== row.id) throw new Error("Committed row identity does not match its payload");
    if (!Number.isSafeInteger(row.position) || row.position < 0 || positions.has(row.position)) return undefined;
    positions.add(row.position);
    if (row.position < before.length) {
      if (before[row.position].id !== row.id) return undefined;
    } else {
      if (appendedIds.has(row.id)) return undefined;
      appendedIds.add(row.id); appended++;
    }
  }
  for (let position = before.length; position < before.length + appended; position++) if (!positions.has(position)) return undefined;
  // Only appended IDs need a collision scan; edits already match their old IDs.
  if (appended && before.some(row => appendedIds.has(row.id))) return undefined;
  const result = before.slice();
  for (const row of changes.upserts) {
    const existing = before[row.position];
    const payload = conversation ? { ...row.payload, memberIds: existing?.memberIds ?? [] } : row.payload;
    result[row.position] = isDeepStrictEqual(existing, payload) ? existing : payload;
  }
  return result;
}

/** Copy only touched containers. Never mutate a published snapshot or clone it. */
export function applyCommittedDelta(base: Readonly<Database>, update: CommittedStateDelta): Database {
  if (update.fromRevision !== (base.revision ?? 0) || update.delta.expectedRevision !== update.fromRevision
    || update.delta.revision !== update.revision || !Number.isSafeInteger(update.revision) || update.revision <= update.fromRevision)
    throw new Error("Committed state delta does not match its base revision");
  const attributes = JSON.parse(update.delta.attributes) as Row;
  const before = base as unknown as Row;
  const result: Row = Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, isDeepStrictEqual(before[key], value) ? before[key] : value]));
  result.revision = update.revision;
  result.principals = base.principals;
  result.conversations = base.conversations;
  result.messages = base.messages;
  const friendActors = attributes.friendsByActor as string[];
  result.friendsByActor = isDeepStrictEqual(Object.keys(base.friendsByActor), friendActors) ? base.friendsByActor
    : Object.fromEntries(friendActors.map(id => [id, base.friendsByActor[id] ?? []]));
  if (attributes.auth !== undefined) result.auth = base.auth ?? { accounts: {}, sessions: {}, challenges: {}, limits: {} };
  if (attributes.agentWorkspaces !== undefined) result.agentWorkspaces = base.agentWorkspaces ?? {};
  for (const field of mapFields) if (attributes[field] !== undefined) result[field] = before[field] ?? {};
  if (attributes.agentRequests !== undefined) result.agentRequests = base.agentRequests ?? [];
  for (const [section, fields] of Object.entries(operationalCollections)) {
    if (attributes[section] === undefined) continue;
    const value: Row = { ...attributes[section] };
    for (const [field, kind] of Object.entries(fields)) value[field] = before[section]?.[field] ?? (kind === "array" ? [] : {});
    result[section] = isDeepStrictEqual(before[section], value) ? before[section] : value;
  }
  const decoded = Object.fromEntries(Object.entries(update.delta.tables).map(([name, changes]) => [name,
    { upserts: changes.upserts.map(row => JSON.parse(row) as Row), deletes: changes.deletes }])) as Record<keyof typeof databaseTables, { upserts: Row[]; deletes: readonly Row[] }>;
  const changed = (name: keyof typeof databaseTables) => decoded[name].upserts.length + decoded[name].deletes.length > 0;
  for (const name of ["principals", "messages", "conversations"] as const) {
    if (!changed(name)) continue;
    const fast = stableArray(before[name], decoded[name], name === "conversations");
    if (fast) { result[name] = fast; continue; }
    const existing = new Map((before[name] as Row[]).map(row => [row.id, row]));
    const rows = mergeRows((before[name] as Row[]).map((payload, position) => ({ id: payload.id, position, payload })), decoded[name], ["id"]);
    result[name] = rows.map(row => {
      const payload = name === "conversations" && decoded.conversations.upserts.includes(row)
        ? { ...row.payload, memberIds: existing.get(row.id)?.memberIds ?? [] } : row.payload;
      return isDeepStrictEqual(existing.get(row.id), payload) ? existing.get(row.id) : payload;
    });
  }
  if (changed("members")) {
    const changes = decoded.members;
    const ids = new Set([...changes.upserts, ...changes.deletes].map(row => row.conversation_id));
    result.conversations = (result.conversations as Database["conversations"]).map(chat => {
      if (!ids.has(chat.id)) return chat;
      const rows = mergeRows(chat.memberIds.map((principal_id, position) => ({ conversation_id: chat.id, principal_id, position })), {
        upserts: changes.upserts.filter(row => row.conversation_id === chat.id), deletes: changes.deletes.filter(row => row.conversation_id === chat.id),
      }, ["conversation_id", "principal_id"]);
      return { ...chat, memberIds: rows.map(row => row.principal_id as string) };
    });
  }
  if (changed("friendships")) {
    const changes = decoded.friendships;
    const ids = new Set([...changes.upserts, ...changes.deletes].map(row => row.actor_id));
    result.friendsByActor = { ...result.friendsByActor };
    for (const id of ids) {
      if (!friendActors.includes(id)) continue;
      const rows = mergeRows((result.friendsByActor[id] as string[]).map((friend_id, position) => ({ actor_id: id, friend_id, position })), {
        upserts: changes.upserts.filter(row => row.actor_id === id), deletes: changes.deletes.filter(row => row.actor_id === id),
      }, ["actor_id", "friend_id"]);
      own(result.friendsByActor, id, rows.map(row => row.friend_id));
    }
  }
  if (changed("accounts") && result.auth) result.auth = { ...result.auth, accounts: mergeMap(result.auth.accounts, decoded.accounts, "email") };
  if (changed("workspaces") && result.agentWorkspaces) result.agentWorkspaces = mergeMap(result.agentWorkspaces, decoded.workspaces, "agent_id");
  if (changed("entries")) {
    const changes = decoded.entries;
    const collections = new Set([...changes.upserts, ...changes.deletes].map(row => row.collection as string));
    for (const collection of collections) {
      const [section, field] = collection.split(".");
      const target = field ? result[section] : result;
      const key = field ?? section;
      if (!target || !Object.hasOwn(target, key)) continue; // Removed section has no live rows.
      const local = { upserts: changes.upserts.filter(row => row.collection === collection), deletes: changes.deletes.filter(row => row.collection === collection) };
      let value: unknown;
      if (Array.isArray(target[key])) {
        const previous = target[key] as Row[];
        const ids = previous.map(item => typeof item?.id === "string" && item.id ? item.id : null);
        const stable = ids.every(id => id !== null) && new Set(ids).size === ids.length;
        const priorRows = previous.map((payload, position) => ({ collection, key: stable ? `id:${ids[position]}` : `position:${position}`, position, payload }));
        const priorPayload = new Map(priorRows.map(row => [row.key, row.payload]));
        const rows = mergeRows(priorRows, local, ["collection", "key"]);
        value = rows.map(row => isDeepStrictEqual(priorPayload.get(row.key), row.payload) ? priorPayload.get(row.key) : row.payload);
      } else {
        // Entry maps retain durable position, unlike account/workspace maps.
        const previous = target[key] as Row;
        const rows = mergeRows(Object.entries(previous).map(([entryKey, payload], position) => ({ collection, key: entryKey, position, payload })), local, ["collection", "key"]);
        value = Object.fromEntries(rows.map(row => [row.key, isDeepStrictEqual(previous[row.key], row.payload) ? previous[row.key] : row.payload]));
      }
      if (field) result[section] = { ...result[section], [field]: value };
      else own(result, key, value);
    }
  }
  return freezeStateValue(result as unknown as Database);
}
