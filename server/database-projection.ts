import { workspaceMetadata } from './workspace-file-content.js';
import type { Database } from "./seed.js";
import type { Patch } from "immer";
import { isImmutableResultArtifact, isImmutableStateValue } from "./database-snapshot.js";

export type JsonRecord = Record<string, unknown>;
export type StateRow = { collection: string; key: string; position: number; payload: unknown };
export interface DatabaseRows {
  principals: { id: string; kind: Database["principals"][number]["kind"]; owner_id: string | null; name: string; position: number; payload: Database["principals"][number] };
  conversations: { id: string; kind: Database["conversations"][number]["kind"]; owner_id: string | null; position: number; payload: Omit<Database["conversations"][number], "memberIds"> };
  members: { conversation_id: string; principal_id: string; position: number };
  messages: { id: string; conversation_id: string; sender_id: string; text: string; position: number; payload: Database["messages"][number] };
  accounts: { email: string; id: string; google_sub: string | null; payload: NonNullable<Database["auth"]>["accounts"][string] };
  workspaces: { agent_id: string; payload: NonNullable<Database["agentWorkspaces"]>[string] };
  friendships: { actor_id: string; friend_id: string; position: number };
  entries: StateRow;
}
export type DatabaseProjection = { [K in keyof DatabaseRows]: DatabaseRows[K][] } & { attributes: JsonRecord };

export const mapFields = ["invitations", "requests", "pendingAgentReplies", "conversationPreferencesByActor", "socialActions", "agentResultArtifacts"] as const;
export const operationalCollections = {
  agentWork: { items: "array" },
  agentIdeas: { items: "array" },
  agentWakes: { events: "array", policies: "map" },
  connectorEvents: { watches: "array", pendingEvents: "array" },
  connectorWebhooks: { subscriptions: "array" },
  agentContext: { scopes: "map" },
} as const;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate before connecting so malformed imports cannot partially replace tables. */
export function validateDatabase(value: unknown): asserts value is Database {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.principals) || !Array.isArray(value.conversations) || !Array.isArray(value.messages) || !isRecord(value.friendsByActor) || !isRecord(value.requests))
    throw new Error("Invalid Mewa database format");
  if (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0))
    throw new Error("Invalid Mewa database revision");
  for (const field of ["principals", "conversations", "messages"] as const) {
    const ids = new Set<string>();
    for (const item of value[field] as unknown[]) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id || ids.has(item.id)) throw new Error(`Invalid or duplicate ${field} identifier`);
      ids.add(item.id);
    }
  }
  for (const principal of value.principals as JsonRecord[]) {
    if (!["human", "agent"].includes(String(principal.kind)) || typeof principal.name !== "string") throw new Error("Invalid Mewa principal");
  }
  for (const chat of value.conversations as JsonRecord[]) {
    if (!["direct", "group"].includes(String(chat.kind)) || !Array.isArray(chat.memberIds) || chat.memberIds.some(id => typeof id !== "string") || new Set(chat.memberIds).size !== chat.memberIds.length)
      throw new Error("Invalid Mewa conversation");
  }
  for (const message of value.messages as JsonRecord[]) {
    if (typeof message.conversationId !== "string" || typeof message.senderId !== "string" || typeof message.text !== "string") throw new Error("Invalid Mewa message");
  }
  for (const friends of Object.values(value.friendsByActor)) {
    if (!Array.isArray(friends) || friends.some(id => typeof id !== "string") || new Set(friends).size !== friends.length) throw new Error("Invalid Mewa friendship list");
  }
  if (value.auth !== undefined) {
    const auth = value.auth;
    if (!isRecord(auth) || ["accounts", "sessions", "challenges", "limits"].some(key => !isRecord(auth[key]))) throw new Error("Invalid Mewa authentication state");
  }
  if (value.agentWorkspaces !== undefined && !isRecord(value.agentWorkspaces)) throw new Error("Invalid Mewa workspace state");
  if (value.attachmentCleanups !== undefined && !isRecord(value.attachmentCleanups)) throw new Error("Invalid Mewa attachment cleanup state");
  for (const field of mapFields) if (value[field] !== undefined && !isRecord(value[field])) throw new Error(`Invalid Mewa ${field} state`);
  for (const [section, fields] of Object.entries(operationalCollections)) {
    const state = value[section];
    if (state === undefined) continue;
    if (!isRecord(state)) throw new Error(`Invalid Mewa ${section} state`);
    for (const [field, kind] of Object.entries(fields)) {
      if (kind === "array" ? !Array.isArray(state[field]) : !isRecord(state[field])) throw new Error(`Invalid Mewa ${section}.${field} state`);
    }
  }
}

const projectionSources = new WeakMap<object, object>();
type Selection = {
  principals: Set<number> | null; conversations: Set<number> | null; messages: Set<number> | null;
  accounts: Set<string> | null; workspaces: Set<string> | null; friendships: Set<string> | null;
  entries: Set<string> | null;
  entryPositions?: ReadonlyMap<string, ReadonlyMap<string, number>>;
};
function selectedArray<T>(values: T[], selected?: Set<number> | null): Array<[T, number]> {
  if (selected == null) return values.map((value, index) => [value, index]);
  return [...selected].sort((a, b) => a - b).filter(index => index < values.length).map(index => [values[index], index]);
}
function selectedMap<T>(values: Record<string, T>, selected?: Set<string> | null): Array<[string, T]> {
  return selected == null ? Object.entries(values) : [...selected].filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]);
}
export function projectDatabase(database: Database, selection?: Selection): DatabaseProjection {
  // Copy only metadata containers; large evidence bodies are encoded once below.
  const attributes = { ...database } as unknown as JsonRecord;
  const entries: StateRow[] = [];
  const addMap = (collection: string, value: unknown) => {
    if (selection?.entries && !selection.entries.has(collection)) return;
    const positions = selection?.entryPositions?.get(collection);
    if (positions) {
      for (const [key, position] of positions) if (Object.hasOwn(value as object, key)) entries.push({ collection, key, position, payload: (value as JsonRecord)[key] });
      return;
    }
    for (const [position, [key, payload]] of Object.entries(value as JsonRecord).entries()) entries.push({ collection, key, position, payload });
  };
  const addArray = (collection: string, value: unknown[]) => {
    if (selection?.entries && !selection.entries.has(collection)) return;
    const ids = value.map(payload => isRecord(payload) && typeof payload.id === "string" && payload.id ? payload.id : null);
    const stableIds = ids.every(id => id !== null) && new Set(ids).size === ids.length;
    value.forEach((payload, position) => entries.push({ collection, key: stableIds ? `id:${ids[position]}` : `position:${position}`, position, payload }));
  };
  const principals = selectedArray(database.principals, selection?.principals).map(([payload, position]) => ({ id: payload.id, kind: payload.kind, owner_id: payload.ownerId ?? null, name: payload.name, position, payload }));
  const conversations = selectedArray(database.conversations, selection?.conversations).map(([payload, position]) => {
    const { memberIds: _members, ...stored } = payload;
    const row = { id: payload.id, kind: payload.kind, owner_id: payload.ownerId ?? null, position, payload: stored };
    projectionSources.set(row, payload);
    return row;
  });
  const members = selectedArray(database.conversations, selection?.conversations).flatMap(([chat]) => chat.memberIds.map((principalId, position) => ({ conversation_id: chat.id, principal_id: principalId, position })));
  const messages = selectedArray(database.messages, selection?.messages).map(([payload, position]) => ({ id: payload.id, conversation_id: payload.conversationId, sender_id: payload.senderId, text: payload.text, position, payload }));
  // The historical "email" column is an opaque login key (email or E.164 phone).
  const accounts = selectedMap(database.auth?.accounts ?? {}, selection?.accounts).map(([identifier, payload]) => ({ email: identifier, id: payload.id, google_sub: payload.googleSub ?? null, payload }));
  const workspaces = selectedMap(database.agentWorkspaces ?? {}, selection?.workspaces).map(([agentId, payload]) => ({ agent_id: agentId, payload: workspaceMetadata(payload) }));
  const friendships = selectedMap(database.friendsByActor, selection?.friendships).flatMap(([actorId, friends]) => friends.map((friendId, position) => ({ actor_id: actorId, friend_id: friendId, position })));
  attributes.friendsByActor = Object.keys(database.friendsByActor);
  for (const field of ["principals", "conversations", "messages", "revision"] as const) delete attributes[field];
  if (database.agentWorkspaces !== undefined) attributes.agentWorkspaces = {};
  if (database.auth !== undefined) {
    attributes.auth = {};
    for (const field of ["sessions", "challenges", "limits"] as const) addMap(`auth.${field}`, database.auth[field]);
  }
  for (const field of mapFields) {
    if (database[field] === undefined) continue;
    addMap(field, database[field]);
    attributes[field] = {};
  }
  if (database.agentRequests !== undefined) { addArray("agentRequests", database.agentRequests); attributes.agentRequests = []; }
  for (const [section, fields] of Object.entries(operationalCollections)) {
    const source = attributes[section] as JsonRecord | undefined;
    if (!source) continue;
    const state = { ...source };
    attributes[section] = state;
    for (const [field, kind] of Object.entries(fields)) {
      if (kind === "array") { addArray(`${section}.${field}`, state[field] as unknown[]); state[field] = []; }
      else { addMap(`${section}.${field}`, state[field]); state[field] = {}; }
    }
  }
  return { principals, conversations, members, messages, accounts, workspaces, friendships, entries, attributes };
}

export const databaseTables = {
  principals: { name: "mewa_principals", columns: "id text,kind text,owner_id text,name text,position integer,payload jsonb", keys: ["id"], fields: ["id", "kind", "owner_id", "name", "position", "payload"] },
  conversations: { name: "mewa_conversations", columns: "id text,kind text,owner_id text,position integer,payload jsonb", keys: ["id"], fields: ["id", "kind", "owner_id", "position", "payload"] },
  members: { name: "mewa_conversation_members", columns: "conversation_id text,principal_id text,position integer", keys: ["conversation_id", "principal_id"], fields: ["conversation_id", "principal_id", "position"] },
  messages: { name: "mewa_messages", columns: "id text,conversation_id text,sender_id text,text text,position integer,payload jsonb", keys: ["id"], fields: ["id", "conversation_id", "sender_id", "text", "position", "payload"] },
  accounts: { name: "mewa_accounts", columns: "email text,id text,google_sub text,payload jsonb", keys: ["email"], fields: ["email", "id", "google_sub", "payload"] },
  workspaces: { name: "mewa_agent_workspaces", columns: "agent_id text,payload jsonb", keys: ["agent_id"], fields: ["agent_id", "payload"] },
  friendships: { name: "mewa_friendships", columns: "actor_id text,friend_id text,position integer", keys: ["actor_id", "friend_id"], fields: ["actor_id", "friend_id", "position"] },
  entries: { name: "mewa_state_entries", columns: "collection text,key text,position integer,payload jsonb", keys: ["collection", "key"], fields: ["collection", "key", "position", "payload"] },
} as const;

/** Wire rows own their encoded JSON; later mutations cannot corrupt the baseline. */
export interface EncodedRow { readonly key: Readonly<Record<string, string>>; readonly json: string }
export type DatabaseTable = keyof typeof databaseTables;
export type EncodedTables = { [K in DatabaseTable]: ReadonlyMap<string, EncodedRow> };
export interface DatabaseProjectionSnapshot {
  readonly revision: number;
  readonly attributes: string;
  readonly tables: EncodedTables;
}
export interface DatabaseRowDelta {
  readonly upserts: readonly string[];
  readonly deletes: readonly Readonly<Record<string, string>>[];
}
export interface DatabaseDelta {
  readonly expectedRevision: number;
  readonly revision: number;
  readonly attributes: string;
  readonly tables: { readonly [K in DatabaseTable]: DatabaseRowDelta };
}
export const databaseTableNames = Object.keys(databaseTables) as DatabaseTable[];

const immutableRows = new WeakMap<object, { identity: string; row: EncodedRow }>();
function encodedImmutable(name: DatabaseTable, row: object, key: Record<string, string>): EncodedRow | undefined {
  const source = projectionSources.get(row) ?? (row as { payload?: unknown }).payload;
  if (!isImmutableStateValue(source) && !isImmutableResultArtifact(source)) return undefined;
  const identity = JSON.stringify([name, key, (row as { position?: number }).position]);
  const cached = immutableRows.get(source);
  if (cached?.identity === identity) return cached.row;
  const encoded = { key, json: JSON.stringify(row) };
  // Retain only the latest position per immutable object; reorders do not grow
  // an unbounded position cache. Weak ownership permits normal evidence pruning.
  immutableRows.set(source, { identity, row: encoded });
  return encoded;
}

/** Captures JSON once per row, without first cloning the complete database. */
export function captureDatabaseProjection(database: Database): DatabaseProjectionSnapshot {
  validateDatabase(database);
  return encodeProjection(database.revision ?? 0, projectDatabase(database));
}
function encodeProjection(revision: number, projection: DatabaseProjection): DatabaseProjectionSnapshot {
  const tables = {} as { [K in DatabaseTable]: Map<string, EncodedRow> };
  for (const name of databaseTableNames) {
    const rows = new Map<string, EncodedRow>();
    for (const row of projection[name]) {
      const key = Object.fromEntries(databaseTables[name].keys.map(field => [field, (row as JsonRecord)[field] as string]));
      const id = JSON.stringify(Object.values(key));
      if (rows.has(id)) throw new Error(`Duplicate ${name} storage key`);
      rows.set(id, encodedImmutable(name, row, key) ?? { key, json: JSON.stringify(row) });
    }
    tables[name] = rows;
  }
  return { revision, attributes: JSON.stringify(projection.attributes), tables };
}

/** The result is a bounded wire message containing only changed durable rows. */
export function diffDatabaseProjection(previous: DatabaseProjectionSnapshot, next: DatabaseProjectionSnapshot): DatabaseDelta {
  if (next.revision !== previous.revision + 1) throw new Error("Mewa database revision must advance exactly once per commit");
  const tables = {} as { [K in DatabaseTable]: DatabaseRowDelta };
  for (const name of databaseTableNames) {
    const before = previous.tables[name], after = next.tables[name];
    const upserts: string[] = [], deletes: Readonly<Record<string, string>>[] = [];
    for (const [key, row] of after) {
      const old = before.get(key);
      if (old !== row && old?.json !== row.json) upserts.push(row.json);
    }
    for (const [key, row] of before) if (!after.has(key)) deletes.push(row.key);
    tables[name] = { upserts, deletes };
  }
  return { expectedRevision: previous.revision, revision: next.revision, attributes: next.attributes, tables };
}

export interface StateProjectionChanges { readonly base: Readonly<Database>; readonly patches: readonly Patch[] }

/** Changes originate only in the synchronous immutable command executor. */
function selectChanges(patches: readonly Patch[]): Selection | undefined {
  const selected: Selection = { principals: new Set(), conversations: new Set(), messages: new Set(), accounts: new Set(), workspaces: new Set(), friendships: new Set(), entries: new Set() };
  for (const { path } of patches) {
    const [root, child, key] = path;
    if (typeof root !== "string") return undefined;
    if (root === "principals" || root === "conversations" || root === "messages") {
      if (child === undefined) selected[root] = null;
      else if (typeof child === "number" && Number.isSafeInteger(child) && child >= 0) selected[root]?.add(child);
      else return undefined;
    } else if (root === "friendsByActor" || root === "agentWorkspaces") {
      const field = root === "friendsByActor" ? "friendships" : "workspaces";
      if (child === undefined) selected[field] = null;
      else if (typeof child === "string") selected[field]?.add(child);
      else return undefined;
    } else if (root === "auth") {
      if (child === undefined) { selected.accounts = null; for (const name of ["sessions", "challenges", "limits"]) selected.entries!.add(`auth.${name}`); }
      else if (child === "accounts") {
        if (key === undefined) selected.accounts = null;
        else if (typeof key === "string") selected.accounts?.add(key);
        else return undefined;
      } else if (["sessions", "challenges", "limits"].includes(String(child))) selected.entries!.add(`auth.${child}`);
    } else if ((mapFields as readonly string[]).includes(root) || root === "agentRequests") selected.entries!.add(root);
    else if (Object.hasOwn(operationalCollections, root)) {
      const fields = operationalCollections[root as keyof typeof operationalCollections];
      for (const name of Object.keys(fields)) if (child === undefined || name === child) selected.entries!.add(`${root}.${name}`);
    }
    // Remaining root fields belong to attributes. They are serialized below.
  }
  return selected;
}

function entryCollections(database: Database): Map<string, unknown> {
  const values = new Map<string, unknown>(mapFields.map(field => [field, database[field]]));
  for (const field of ["sessions", "challenges", "limits"] as const) values.set(`auth.${field}`, database.auth?.[field]);
  values.set("agentRequests", database.agentRequests);
  for (const [section, fields] of Object.entries(operationalCollections)) {
    const state = database[section as keyof Database] as JsonRecord | undefined;
    for (const field of Object.keys(fields)) values.set(`${section}.${field}`, state?.[field]);
  }
  return values;
}

/** Object key enumeration remains linear, but unchanged request payloads are
 * never visited or encoded. Only a proven stable prefix plus tail append may
 * retain dense stored ordinals; deletes, replacements and reorder fall back. */
function requestPositions(base: Database, next: Database, patches: readonly Patch[]): ReadonlyMap<string, number> | undefined {
  const changed = new Set<string>();
  for (const patch of patches) {
    if (patch.path[0] !== "requests") continue;
    const key = patch.path[1];
    if (typeof key !== "string" || patch.op === "remove" && patch.path.length === 2) return undefined;
    changed.add(key);
  }
  if (!changed.size || !isRecord(base.requests) || !isRecord(next.requests)) return undefined;
  const before = Object.keys(base.requests), after = Object.keys(next.requests);
  if (after.length < before.length || before.some((key, position) => after[position] !== key)) return undefined;
  // A new array-index key can reorder existing string keys under ECMAScript's
  // enumeration rules. Keep all such imports on the conservative path.
  for (let position = before.length; position < after.length; position++) {
    const key = after[position], number = Number(key);
    if (Number.isInteger(number) && number >= 0 && number < 2 ** 32 - 1 && String(number) === key) return undefined;
    changed.add(key);
  }
  const positions = new Map<string, number>();
  for (let position = 0; position < after.length; position++) if (changed.has(after[position])) positions.set(after[position], position);
  return positions;
}

/** Plan without mutating the private bridge index. Call accept only after ACK.
 * Core indexed rows are O(changed indices); changed operational/map collections
 * reconcile locally to preserve legacy keys and ordinal positions. */
export function prepareDatabaseProjectionDelta(baseline: DatabaseProjectionSnapshot, next: Database, changes: StateProjectionChanges) {
  const base = changes.base as Database;
  if (baseline.revision !== (base.revision ?? 0) || next.revision !== baseline.revision + 1) throw new Error("Mewa projection baseline revision mismatch");
  const selection = selectChanges(changes.patches);
  if (!selection) {
    const projection = captureDatabaseProjection(next);
    return { delta: diffDatabaseProjection(baseline, projection), accept: () => projection, mode: "full" as const };
  }
  // Immer may emit no patch for delete+reinsert of the exact same value even
  // though object insertion order changes. Collection identity is a cheap
  // safety net: all changed collections must at least reconcile locally.
  const previousCollections = entryCollections(base);
  for (const [collection, value] of entryCollections(next)) if (previousCollections.get(collection) !== value) selection.entries!.add(collection);
  if (selection.entries!.has("requests")) {
    const positions = requestPositions(base, next, changes.patches);
    if (positions) selection.entryPositions = new Map([["requests", positions]]);
  }
  // Existing validation scans the three core arrays and friendship lists. Give
  // it only affected rows, retaining every root/optional-container shape check.
  if (!Array.isArray(next.principals) || !Array.isArray(next.conversations) || !Array.isArray(next.messages) || !isRecord(next.friendsByActor)) throw new Error("Invalid Mewa database format");
  validateDatabase({ ...next,
    principals: selectedArray(next.principals, selection.principals).map(([value]) => value),
    conversations: selectedArray(next.conversations, selection.conversations).map(([value]) => value),
    messages: selectedArray(next.messages, selection.messages).map(([value]) => value),
    friendsByActor: Object.fromEntries(selectedMap(next.friendsByActor, selection.friendships)),
  });
  const before = encodeProjection(baseline.revision, projectDatabase(base, selection));
  const after = encodeProjection(next.revision!, projectDatabase(next, selection));
  // Reject ID collisions against unaffected rows without rescanning the table.
  for (const name of databaseTableNames) {
    for (const key of after.tables[name].keys()) if (!before.tables[name].has(key) && baseline.tables[name].has(key)) throw new Error(`Duplicate ${name} storage key`);
  }
  const delta = diffDatabaseProjection(before, after);
  let accepted: DatabaseProjectionSnapshot | undefined;
  return {
    delta, mode: "selected" as const,
    accept(): DatabaseProjectionSnapshot {
      if (accepted) return accepted;
      // This index is owned exclusively by the bridge. Mutating only changed
      // keys after ACK avoids cloning every Map for a single-row command.
      for (const name of databaseTableNames) {
        const rows = baseline.tables[name] as Map<string, EncodedRow>;
        for (const key of before.tables[name].keys()) if (!after.tables[name].has(key)) rows.delete(key);
        for (const [key, value] of after.tables[name]) rows.set(key, value);
      }
      return accepted = { revision: next.revision!, attributes: after.attributes, tables: baseline.tables };
    },
  };
}
