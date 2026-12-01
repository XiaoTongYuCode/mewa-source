/** A conversation has one clock, even when multiple companions reply together. */
export const BUBBLE_INTERVAL_MS = 500;
export interface BubbleDeliveryItem {
  id: string;
  senderId: string;
  createdAt: string;
  version: string;
  count: number;
  paced: boolean;
  generating?: boolean;
  /** Stable complete paragraphs, used to distinguish a growing reply from an edit. */
  paragraphs?: readonly string[];
}
interface Delivery extends BubbleDeliveryItem { shown: number; animate: boolean }
function continuesGenerating(previous: Delivery, item: BubbleDeliveryItem) {
  return previous.generating === true && previous.paced && item.paced
    && previous.senderId === item.senderId && previous.createdAt === item.createdAt
    && item.count >= previous.count && !!previous.paragraphs?.length && !!item.paragraphs
    && item.paragraphs.length >= previous.paragraphs.length
    && previous.paragraphs.every((paragraph, index) => item.paragraphs![index] === paragraph);
}
export class BubbleDeliveryQueue {
  private records = new Map<string, Delivery>();
  private pending: string[] = [];
  private lastReleased = -Infinity;
  private latestCreatedAt = '';
  private enabled: boolean;
  private awaitingPresentation = false;
  private released = 0;

  constructor(items: BubbleDeliveryItem[], enabled: boolean) {
    this.enabled = enabled;
    for (const item of items) {
      this.records.set(item.id, { ...item, shown: item.count, animate: false });
      if (item.createdAt > this.latestCreatedAt) this.latestCreatedAt = item.createdAt;
    }
  }

  sync(items: BubbleDeliveryItem[], enabled: boolean) {
    let changed = false;
    const catchingUp = !enabled || !this.enabled;
    this.enabled = enabled;
    const ids = new Set(items.map(item => item.id));
    for (const id of this.records.keys()) if (!ids.has(id)) { this.records.delete(id); changed = true; }
    const previousLatest = this.latestCreatedAt;
    for (const item of items) {
      const previous = this.records.get(item.id);
      if (!previous) {
        const paced = enabled && !catchingUp && item.paced && item.createdAt >= previousLatest;
        this.records.set(item.id, { ...item, shown: paced ? 0 : item.count, animate: paced });
        if (paced) this.pending.push(item.id);
        changed = true;
      } else if (previous.version !== item.version || previous.count !== item.count || previous.paced !== item.paced
        || previous.generating !== item.generating || previous.senderId !== item.senderId || previous.createdAt !== item.createdAt) {
        if (enabled && !catchingUp && continuesGenerating(previous, item)) {
          // A completed paragraph prefix and its final saved replacement share
          // one identity and clock. Append only the new tail; never replay it.
          this.records.set(item.id, { ...item, shown: previous.shown, animate: previous.animate });
          if (previous.shown < item.count && !this.pending.includes(item.id)) this.pending.push(item.id);
        } else {
          // Corrections/deletions replace what was shown; never replay a stale tail.
          this.records.set(item.id, { ...item, shown: item.count, animate: false });
        }
        changed = true;
      }
      if (item.createdAt > this.latestCreatedAt) this.latestCreatedAt = item.createdAt;
    }
    if (catchingUp) {
      for (const record of this.records.values()) if (record.shown !== record.count || record.animate) {
        record.shown = record.count; record.animate = false; changed = true;
      }
      this.lastReleased = -Infinity;
      this.awaitingPresentation = false;
    }
    this.pending = this.pending.filter(id => {
      const record = this.records.get(id);
      return record && record.shown < record.count;
    });
    return changed;
  }

  /** Release at most one part, never a burst to catch up after a delayed timer. */
  advance(now: number) {
    if (!this.enabled || this.awaitingPresentation || !this.pending.length || now - this.lastReleased < BUBBLE_INTERVAL_MS) return false;
    const record = this.records.get(this.pending[0])!;
    record.shown++;
    this.lastReleased = now;
    this.awaitingPresentation = true;
    this.released++;
    if (record.shown === record.count) this.pending.shift();
    return true;
  }

  /** Start the interval after React commits the bubble, not before its render. */
  presented(now: number) {
    if (!this.awaitingPresentation) return;
    this.lastReleased = Math.max(this.lastReleased, now);
    this.awaitingPresentation = false;
  }

  delay(now: number): number | null {
    return this.enabled && !this.awaitingPresentation && this.pending.length ? Math.max(0, BUBBLE_INTERVAL_MS - (now - this.lastReleased)) : null;
  }

  snapshot() {
    return {
      released: this.released,
      counts: new Map([...this.records].map(([id, record]) => [id, record.shown])),
      animated: new Set([...this.records].filter(([, record]) => record.animate).map(([id]) => id)),
      pendingSenders: new Set(this.pending.map(id => this.records.get(id)!.senderId)),
    };
  }
}
