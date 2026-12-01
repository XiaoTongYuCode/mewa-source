import type { Bootstrap, Message, Principal } from '../types';
import type { MessageHistoryChange, MessagePage } from '../list-types';

const compare = (a: Message, b: Message) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
/** One conversation per identity. Per-row barriers prevent a late page reviving a deletion. */
export class MessagePages {
  conversationId?: string;
  nextCursor: string | null = null;
  nextAfterCursor: string | null = null;
  private rows = new Map<string, { message?: Message; revision: number }>();
  private references = new Map<string, { message?: Message; revision: number }>();
  private people = new Map<string, Principal>();
  private pending = new Map<string, { message?: Message; revision: number; bytes: number }>();
  private pendingBytes = 0;
  private pendingFloor = 0;
  constructor(private readonly pendingLimit = 500, private readonly pendingMaxBytes = 2 * 1024 * 1024) {}
  reset(conversationId?: string) {
    this.conversationId = conversationId; this.nextCursor = this.nextAfterCursor = null;
    this.rows.clear(); this.references.clear(); this.people.clear(); this.pending.clear(); this.pendingFloor = 0; this.pendingBytes = 0;
  }
  messages() { return [...this.rows.values()].flatMap(row => row.message ? [row.message] : []).sort(compare); }
  relatedMessages() { return [...this.references.values()].flatMap(row => row.message ? [row.message] : []); }
  private upsert(message: Message, revision: number, references = false) {
    if (message.conversationId !== this.conversationId) return;
    const map = references ? this.references : this.rows, previous = map.get(message.id), pending = this.pending.get(message.id);
    const value = pending && pending.revision > revision ? pending : { message, revision };
    if (!previous || value.revision >= previous.revision) map.set(message.id, value);
  }
  private changes(changes: MessageHistoryChange[], revision: number) {
    const loaded = this.messages(), first = loaded[0], last = loaded.at(-1);
    for (const change of changes) {
      if (change.conversationId !== this.conversationId) continue;
      const previous = this.pending.get(change.id);
      if (!previous || previous.revision <= revision) {
        this.pending.delete(change.id);
        const bytes = JSON.stringify(change).length * 2;
        this.pendingBytes += bytes - (previous?.bytes ?? 0);
        this.pending.set(change.id, { message: change.message, revision, bytes });
      }
      if (change.removed) {
        for (const map of [this.rows, this.references]) if (map.has(change.id) && (map.get(change.id)?.revision ?? -1) <= revision) map.set(change.id, { revision });
      } else {
        // Keep out-of-window changes as barriers, without creating a gap in the
        // visible timeline. A late page can then use the newer committed row.
        if (this.rows.has(change.id) || first && last && compare(change.message, first) >= 0 && (this.nextAfterCursor === null || compare(change.message, last) <= 0)) this.upsert(change.message, revision);
        if (this.references.has(change.id)) this.upsert(change.message, revision, true);
      }
      while (this.pending.size > this.pendingLimit || this.pendingBytes > this.pendingMaxBytes) {
        const [id, value] = this.pending.entries().next().value!;
        this.pending.delete(id); this.pendingBytes -= value.bytes; this.pendingFloor = Math.max(this.pendingFloor, value.revision);
      }
    }
  }
  acceptPage(page: MessagePage, direction: 'before' | 'after' | 'replace'): boolean {
    if (page.conversationId !== this.conversationId || page.revision < this.pendingFloor) return false;
    if (direction === 'replace') {
      const newer = new Map([...this.rows].filter(([, row]) => row.revision > page.revision));
      const newerReferences = new Map([...this.references].filter(([, row]) => row.revision > page.revision));
      const pending = this.pending, pendingFloor = this.pendingFloor, pendingBytes = this.pendingBytes;
      this.pending = new Map(); this.reset(page.conversationId);
      this.pending = pending; this.pendingFloor = pendingFloor; this.pendingBytes = pendingBytes;
      const ids = new Set(page.items.map(message => message.id));
      for (const [id, row] of newer) if (!row.message || ids.has(id)) this.rows.set(id, row);
      const referenceIds = new Set(page.relatedMessages.map(message => message.id));
      for (const [id, row] of newerReferences) if (!row.message || referenceIds.has(id)) this.references.set(id, row);
    }
    for (const message of page.items) this.upsert(message, page.revision);
    for (const message of page.relatedMessages) this.upsert(message, page.revision, true);
    for (const person of page.principals) this.people.set(person.id, person);
    if (direction !== 'after') this.nextCursor = page.nextCursor;
    if (direction !== 'before') this.nextAfterCursor = page.nextAfterCursor;
    return true;
  }
  acceptMutation(before: Bootstrap, after: Bootstrap, revision: number) {
    const previous = new Map(before.messages.map(message => [message.id, JSON.stringify(message)]));
    for (const message of after.messages) if (previous.get(message.id) !== JSON.stringify(message)) this.upsert(message, revision);
    if (this.conversationId && !after.conversations.some(chat => chat.id === this.conversationId)) this.reset();
  }
  acceptSnapshot(snapshot: Bootstrap, source: 'http' | 'stream'): { data: Bootstrap; reset: boolean } {
    const history = snapshot.history;
    if (!history || history.protocol !== 'window-v1') { this.reset(); return { data: snapshot, reset: false }; }
    const authorized = history.conversationId && snapshot.conversations.some(chat => chat.id === history.conversationId);
    const conversationId = authorized ? history.conversationId : undefined;
    const reset = this.conversationId !== conversationId || source === 'stream' && history.reset;
    if (reset) this.reset(conversationId);
    if (!conversationId) return { data: { ...snapshot, messages: [], history: { ...history, relatedMessages: [] } }, reset };
    const revision = snapshot.revision ?? 0, loaded = this.rows.size > 0;
    for (const [id, row] of this.rows) if (row.message?.generating) this.rows.delete(id);
    const first = this.messages()[0], last = this.messages().at(-1);
    for (const message of snapshot.messages) {
      if (this.nextAfterCursor === null || this.rows.has(message.id) || first && last && compare(message, first) >= 0 && compare(message, last) <= 0) this.upsert(message, revision);
    }
    for (const message of history.relatedMessages ?? []) this.upsert(message, revision, true);
    this.changes(history.changes, revision);
    if (!loaded) { this.nextCursor = history.nextCursor; this.nextAfterCursor = history.nextAfterCursor; }
    return { data: this.project(snapshot), reset };
  }
  project(snapshot: Bootstrap): Bootstrap {
    if (!snapshot.history) return snapshot;
    const people = new Map([...this.people, ...snapshot.principals.map(person => [person.id, person] as const)]);
    return { ...snapshot, principals: [...people.values()], messages: this.messages(), history: { ...snapshot.history,
      nextCursor: this.nextCursor, nextAfterCursor: this.nextAfterCursor, relatedMessages: this.relatedMessages() } };
  }
}
