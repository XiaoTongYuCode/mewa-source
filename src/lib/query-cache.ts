interface QueryEntry {
  promise: Promise<unknown>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}
interface CachedValue { value: unknown; savedAt: number; expiresAt: number }
export interface QueryOptions { signal?: AbortSignal; maxAgeMs?: number }
export const isQueryCancelled = (cause: unknown): boolean => cause instanceof DOMException && cause.name === 'AbortError';

/** Browser-only reads: coalesce in flight; cache values only when explicitly requested. */
export class QueryCache {
  private pending = new Map<string, QueryEntry>();
  private active = new Set<QueryEntry>();
  private values = new Map<string, CachedValue>();
  private generation = 0;

  constructor(private now: () => number = Date.now, private maxEntries = 100) {}

  read<T>(key: string, load: (signal: AbortSignal) => Promise<T>, { signal, maxAgeMs = 0 }: QueryOptions = {}): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const cached = this.values.get(key);
    if (maxAgeMs > 0 && cached && cached.expiresAt > this.now() && this.now() - cached.savedAt < maxAgeMs) return Promise.resolve(cached.value as T);
    if (cached) this.values.delete(key);
    let entry = this.pending.get(key);
    if (!entry) {
      const generation = this.generation;
      entry = { controller: new AbortController(), consumers: 0, settled: false, promise: Promise.resolve() };
      const current = entry;
      current.promise = Promise.resolve().then(() => load(current.controller.signal)).then(value => {
        current.controller.signal.throwIfAborted();
        if (maxAgeMs > 0 && generation === this.generation && !current.controller.signal.aborted) {
          if (this.values.size >= this.maxEntries) this.values.delete(this.values.keys().next().value!);
          this.values.set(key, { value, savedAt: this.now(), expiresAt: this.now() + maxAgeMs });
        }
        return value;
      }).finally(() => {
        current.settled = true;
        this.active.delete(current);
        if (this.pending.get(key) === current) this.pending.delete(key);
      });
      this.pending.set(key, current);
      this.active.add(current);
    }
    const current = entry;
    current.consumers++;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (callback: () => void) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', cancel);
        current.consumers--;
        if (!current.consumers && !current.settled) {
          if (this.pending.get(key) === current) this.pending.delete(key);
          current.controller.abort();
        }
        callback();
      };
      const cancel = () => finish(() => reject(signal!.reason));
      signal?.addEventListener('abort', cancel, { once: true });
      current.promise.then(value => finish(() => resolve(value as T)), error => finish(() => reject(error)));
    });
  }

  /** Reads started before a write must not satisfy reads started after it. */
  invalidate(): void {
    this.generation++;
    this.values.clear();
    this.pending.clear();
  }

  /** An authentication change cancels even detached reads from an earlier identity. */
  reset(): void {
    this.invalidate();
    for (const entry of this.active) entry.controller.abort();
    this.active.clear();
  }
}
