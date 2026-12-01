import type { Message } from '../src/types.js';
import type { MessageHistoryChange } from '../src/list-types.js';
import { publicBillingMessage } from './billing-notice.js';

export interface CommittedMessageChanges {
  readonly upserts: readonly Message[];
  readonly removes: readonly { id: string; conversationId: string }[];
}

/** A bounded change log for edits outside the current conversation's tail page. */
export class MessageHistoryPublisher {
  private entries: Array<{ revision: number; changes: MessageHistoryChange[]; bytes: number }> = [];
  private floor: number;
  private revision: number;
  private bytes = 0;
  private count = 0;
  constructor(initialRevision = 0, private readonly maxChanges = 500, private readonly maxBytes = 2 * 1024 * 1024) {
    this.floor = this.revision = initialRevision;
  }
  record(previous: readonly Message[], next: readonly Message[], revision: number): void {
    if (!Number.isSafeInteger(revision) || revision <= this.revision) return;
    if (previous === next) { this.revision = revision; return; }
    const before = new Map(previous.filter(message => !message.generating).map(message => [message.id, message]));
    const changes: MessageHistoryChange[] = [];
    for (const message of next) {
      if (message.generating) continue;
      const old = before.get(message.id);
      if (old === message) { before.delete(message.id); continue; }
      const encoded = JSON.stringify(message);
      if (old && old.conversationId !== message.conversationId) changes.push({ id: old.id, conversationId: old.conversationId, removed: true });
      if (!old || JSON.stringify(old) !== encoded) changes.push({ id: message.id, conversationId: message.conversationId, message: JSON.parse(encoded) as Message });
      before.delete(message.id);
    }
    for (const [id, message] of before) changes.push({ id, conversationId: message.conversationId, removed: true });
    this.append(changes, revision);
  }
  /** Unknown changes invalidate old page cursors; do not invent an incomplete diff. */
  reset(revision: number): void {
    if (!Number.isSafeInteger(revision) || revision <= this.revision) return;
    this.entries = []; this.bytes = 0; this.count = 0;
    this.floor = this.revision = revision;
  }
  /** A proven committed interval needs only changed messages, never full history. */
  recordChanges(fromRevision: number, revision: number, changed: CommittedMessageChanges): void {
    if (!Number.isSafeInteger(revision) || revision <= this.revision) return;
    if (fromRevision !== this.revision) { this.reset(revision); return; }
    if (changed.upserts.length + changed.removes.length > this.maxChanges) { this.reset(revision); return; }
    // Emit old-scope tombstones first, including an ID moved to another conversation.
    const changes: MessageHistoryChange[] = changed.removes.map(item => ({ ...item, removed: true }));
    for (const message of changed.upserts) if (!message.generating) changes.push({ id: message.id, conversationId: message.conversationId, message });
    this.append(changes, revision);
  }
  private append(changes: readonly MessageHistoryChange[], revision: number): void {
    if (!changes.length) { this.revision = revision; return; }
    if (changes.length > this.maxChanges) { this.reset(revision); return; }
    // Own the small log payload; neither later mutation nor caller DTO reuse can
    // change an already published event. Bound encoding as well as retention.
    const owned: MessageHistoryChange[] = [];
    let bytes = 2;
    for (const change of changes) {
      const encoded = JSON.stringify(change);
      bytes += Buffer.byteLength(encoded) + (owned.length ? 1 : 0);
      if (bytes > this.maxBytes) { this.reset(revision); return; }
      owned.push(JSON.parse(encoded) as MessageHistoryChange);
    }
    this.revision = revision;
    this.entries.push({ revision, changes: owned, bytes }); this.bytes += bytes; this.count += owned.length;
    while (this.entries.length && (this.count > this.maxChanges || this.bytes > this.maxBytes)) {
      const removed = this.entries.shift()!;
      this.floor = removed.revision; this.bytes -= removed.bytes; this.count -= removed.changes.length;
    }
  }
  since(revision: number | undefined, conversationId: string | undefined, actorId = ''): { reset: boolean; changes: MessageHistoryChange[] } {
    if (revision === undefined || revision < this.floor || revision > this.revision) return { reset: true, changes: [] };
    if (!conversationId) return { reset: false, changes: [] };
    const latest = new Map<string, MessageHistoryChange>();
    for (const entry of this.entries) if (entry.revision > revision) {
      for (const change of entry.changes) if (change.conversationId === conversationId) latest.set(change.id, change);
    }
    return { reset: false, changes: structuredClone([...latest.values()].map(change => change.message ? { ...change, message: publicBillingMessage(change.message, actorId) } : change)) };
  }
}
