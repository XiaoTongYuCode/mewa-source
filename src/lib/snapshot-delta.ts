import type { Bootstrap, SnapshotDeltaChanges, SnapshotDeltaEvent, SnapshotEntityDelta, SnapshotEvent, SnapshotFields, SnapshotOptionalField } from '../types';

const collections = ['principals', 'conversations', 'messages'] as const;
const fields = ['version', 'provider', 'friendIds', 'replying', 'agentRequests', 'avatarActivities', 'avatarEvents', 'agentActivities', 'history'] as const satisfies readonly (keyof SnapshotFields)[];
const optionalFields: readonly SnapshotOptionalField[] = ['replying', 'agentRequests', 'avatarActivities', 'avatarEvents', 'agentActivities', 'history'];
type EncodedSnapshot = Record<(typeof collections)[number], Map<string, string>> & { fields: Map<string, string>; revision?: number };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const revision = (value: unknown): boolean => value === undefined || Number.isSafeInteger(value) && Number(value) >= 0;
function fail(message: string): never { throw new Error(`Invalid snapshot stream: ${message}`); }
const sameOrder = (left: string[], right: string[]) => left.length === right.length && left.every((id, index) => id === right[index]);

function rows(value: unknown): asserts value is { id: string }[] {
  if (!Array.isArray(value) || value.some(item => !object(item) || typeof item.id !== 'string' || !item.id)) fail('invalid entity rows');
  if (new Set(value.map(item => item.id)).size !== value.length) fail('duplicate entity ID');
}
function entityRows(value: unknown, kind: (typeof collections)[number]): asserts value is { id: string }[] {
  rows(value);
  for (const row of value) {
    const item = row as Record<string, unknown>;
    if (kind === 'principals') {
      if (typeof item.name !== 'string' || !['human', 'agent'].includes(String(item.kind)) || typeof item.avatar !== 'string'
        || typeof item.bio !== 'string' || typeof item.online !== 'boolean') fail('incomplete principal');
    } else if (kind === 'conversations') {
      if (typeof item.name !== 'string' || !['direct', 'group'].includes(String(item.kind)) || typeof item.createdAt !== 'string'
        || !Array.isArray(item.memberIds) || item.memberIds.some(id => typeof id !== 'string')) fail('incomplete conversation');
    } else if (typeof item.conversationId !== 'string' || typeof item.senderId !== 'string' || typeof item.text !== 'string'
      || typeof item.createdAt !== 'string' || !object(item.reactions)
      || Object.values(item.reactions).some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) fail('incomplete message');
  }
}
function ids(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id) || new Set(value).size !== value.length) fail('invalid entity IDs');
}
function validFields(value: unknown): asserts value is Partial<SnapshotFields> {
  if (!object(value)) fail('invalid replacement fields');
  for (const [key, item] of Object.entries(value)) {
    if (!(fields as readonly string[]).includes(key)) fail('unknown replacement field');
    if (key === 'history') {
      if (!object(item) || item.protocol !== 'window-v1' || typeof item.reset !== 'boolean'
        || item.conversationId !== undefined && typeof item.conversationId !== 'string'
        || ![item.nextCursor, item.nextAfterCursor].every(cursor => cursor === null || typeof cursor === 'string')
        || !Array.isArray(item.changes) || !Array.isArray(item.summaries)) fail('invalid history window');
      for (const change of item.changes) {
        if (!object(change) || typeof change.id !== 'string' || typeof change.conversationId !== 'string') fail('invalid history change');
        if (change.removed !== true) { entityRows([change.message], 'messages'); if ((change.message as { id: string }).id !== change.id || (change.message as { conversationId: string }).conversationId !== change.conversationId) fail('mismatched history change'); }
      }
      if (item.relatedMessages !== undefined) entityRows(item.relatedMessages, 'messages');
      for (const summary of item.summaries) {
        if (!object(summary) || typeof summary.conversationId !== 'string' || !Number.isSafeInteger(summary.unreadCount) || Number(summary.unreadCount) < 0 || !Array.isArray(summary.unreadSenderIds)) fail('invalid conversation summary');
        if (summary.lastMessage !== undefined) entityRows([summary.lastMessage], 'messages');
      }
      continue;
    }
    if (key === 'version' ? item !== 1 : key === 'provider' ? !['demo', 'openai-compatible'].includes(String(item))
      : !Array.isArray(item) || key === 'friendIds' && item.some(id => typeof id !== 'string')) fail('invalid replacement field value');
  }
}
function validSnapshot(value: unknown): asserts value is Bootstrap {
  if (!object(value) || !revision(value.revision)) fail('invalid full snapshot');
  for (const key of collections) entityRows(value[key], key);
  const replacements = Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  validFields(replacements);
  if (value.version !== 1 || !Array.isArray(value.friendIds) || value.provider === undefined) fail('incomplete full snapshot');
}
function encode(snapshot: Bootstrap): EncodedSnapshot {
  validSnapshot(snapshot);
  return {
    principals: new Map(snapshot.principals.map(item => [item.id, JSON.stringify(item)])),
    conversations: new Map(snapshot.conversations.map(item => [item.id, JSON.stringify(item)])),
    messages: new Map(snapshot.messages.map(item => [item.id, JSON.stringify(item)])),
    fields: new Map(fields.filter(key => snapshot[key] !== undefined).map(key => [key, JSON.stringify(snapshot[key])])),
    revision: snapshot.revision,
  };
}
function decode(snapshot: EncodedSnapshot): Bootstrap {
  return { ...Object.fromEntries([...snapshot.fields].map(([key, value]) => [key, JSON.parse(value)])),
    principals: [...snapshot.principals.values()].map(value => JSON.parse(value)),
    conversations: [...snapshot.conversations.values()].map(value => JSON.parse(value)),
    messages: [...snapshot.messages.values()].map(value => JSON.parse(value)),
    ...(snapshot.revision === undefined ? {} : { revision: snapshot.revision }),
  } as Bootstrap;
}
function diffRows<T extends { id: string }>(before: Map<string, string>, after: Map<string, string>): SnapshotEntityDelta<T> | undefined {
  const upsert = [...after].filter(([id, value]) => before.get(id) !== value).map(([, value]) => JSON.parse(value) as T);
  const remove = [...before.keys()].filter(id => !after.has(id));
  const naturalOrder = [...before.keys()].filter(id => after.has(id)).concat([...after.keys()].filter(id => !before.has(id)));
  const order = sameOrder(naturalOrder, [...after.keys()]) ? undefined : [...after.keys()];
  return upsert.length || remove.length || order ? { ...(upsert.length ? { upsert } : {}), ...(remove.length ? { remove } : {}), ...(order ? { order } : {}) } : undefined;
}
function diffEncoded(before: EncodedSnapshot, after: EncodedSnapshot): SnapshotDeltaChanges {
  const changes: SnapshotDeltaChanges = {};
  for (const key of collections) {
    const change = diffRows(before[key], after[key]);
    if (change) Object.assign(changes, { [key]: change });
  }
  const replace = Object.fromEntries([...after.fields].filter(([key, value]) => before.fields.get(key) !== value).map(([key, value]) => [key, JSON.parse(value)]));
  if (Object.keys(replace).length) changes.fields = replace;
  const unset = optionalFields.filter(key => before.fields.has(key) && !after.fields.has(key));
  if (unset.length) changes.unset = unset;
  return changes;
}

/** Stateless diff for tests/tools; publishers retain encoded rows between calls. */
export function diffSnapshots(before: Bootstrap, after: Bootstrap): SnapshotDeltaChanges {
  return diffEncoded(encode(before), encode(after));
}

function applyRows<T extends { id: string }>(before: T[], patch: unknown, kind: (typeof collections)[number]): T[] {
  if (patch === undefined) return before;
  if (!object(patch) || Object.keys(patch).some(key => !['upsert', 'remove', 'order'].includes(key))) fail('invalid entity patch');
  const { upsert = [], remove = [], order } = patch;
  entityRows(upsert, kind); ids(remove);
  if (upsert.some(item => remove.includes(item.id))) fail('conflicting entity patch');
  const next = new Map(before.map(item => [item.id, item]));
  for (const id of remove) {
    if (!next.delete(id)) fail('removed entity missing from baseline');
  }
  for (const item of upsert) next.set(item.id, item as T);
  if (order === undefined) return [...next.values()];
  ids(order);
  if (order.length !== next.size || order.some(id => !next.has(id))) fail('invalid entity order');
  return order.map(id => next.get(id)!);
}

/** Applies one validated patch without mutating its baseline. Sequence is owned by the receiver. */
export function applySnapshotDelta(snapshot: Bootstrap, event: SnapshotDeltaEvent): Bootstrap {
  if (!object(event.changes) || Object.keys(event.changes).some(key => ![...collections, 'fields', 'unset'].includes(key)) || !revision(event.revision)) fail('invalid changes');
  if (snapshot.revision !== undefined && (event.revision === undefined || event.revision < snapshot.revision)) fail('durable revision moved backwards');
  const { changes } = event;
  const replacement = changes.fields ?? {};
  validFields(replacement);
  const unset = changes.unset ?? [];
  ids(unset);
  if (unset.some(key => !(optionalFields as readonly string[]).includes(key) || Object.hasOwn(replacement, key))) fail('invalid unset field');
  const next: Bootstrap = {
    ...snapshot, ...replacement,
    principals: applyRows(snapshot.principals, changes.principals, 'principals'),
    conversations: applyRows(snapshot.conversations, changes.conversations, 'conversations'),
    messages: applyRows(snapshot.messages, changes.messages, 'messages'),
    ...(event.revision === undefined ? {} : { revision: event.revision }),
  };
  for (const key of unset as SnapshotOptionalField[]) delete next[key];
  return next;
}

/** One publisher per negotiated connection; baselines never retain mutable domain rows. */
export class SnapshotDeltaPublisher {
  private baseline: EncodedSnapshot | undefined;
  private sequence = 0;

  initial(snapshot: Bootstrap): SnapshotEvent {
    this.baseline = encode(snapshot);
    this.sequence = 1;
    return { type: 'snapshot', protocol: 'delta-v1', sequence: this.sequence, data: decode(this.baseline) };
  }

  next(snapshot: Bootstrap): SnapshotDeltaEvent | undefined {
    if (!this.baseline) fail('publisher needs an initial snapshot');
    const next = encode(snapshot);
    if (this.baseline.revision !== undefined && (next.revision === undefined || next.revision < this.baseline.revision)) fail('durable revision moved backwards');
    const changes = diffEncoded(this.baseline, next);
    if (!Object.keys(changes).length && this.baseline.revision === next.revision) return;
    const baseSequence = this.sequence;
    if (!sequence(baseSequence + 1)) fail('sequence exhausted');
    this.sequence++;
    this.baseline = next;
    return { type: 'snapshot-delta', protocol: 'delta-v1', baseSequence, sequence: this.sequence, ...(next.revision === undefined ? {} : { revision: next.revision }), changes };
  }
}

/** A new connection gets a new receiver, including when the same identity reconnects. */
export class SnapshotDeltaReceiver {
  private current: { sequence: number; snapshot: Bootstrap } | undefined;

  accept(event: unknown): Bootstrap | null {
    if (!object(event) || !['snapshot', 'snapshot-delta'].includes(String(event.type))) return null;
    if (event.type === 'snapshot') {
      validSnapshot(event.data);
      if (event.protocol === undefined && event.sequence === undefined) {
        this.current = undefined;
        return event.data;
      }
      if (event.protocol !== 'delta-v1' || event.sequence !== 1 || this.current) fail('invalid initial sequence');
      this.current = { sequence: 1, snapshot: event.data };
      return event.data;
    }
    if (event.protocol !== 'delta-v1' || !this.current || !sequence(event.sequence) || event.baseSequence !== this.current.sequence || event.sequence !== this.current.sequence + 1) fail('missing or out-of-order frame');
    const snapshot = applySnapshotDelta(this.current.snapshot, event as unknown as SnapshotDeltaEvent);
    this.current = { sequence: event.sequence, snapshot };
    return snapshot;
  }
}
