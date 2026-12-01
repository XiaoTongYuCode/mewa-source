import { createHash, randomUUID } from "node:crypto";
import { boundedInteger, type RedisRuntime } from "./redis.js";

export interface VersionedValue<T> { revision: number; value: T }
export interface QueryCacheOptions {
  ttlMs?: number;
  maxValueBytes?: number;
  maxConcurrentLoads?: number;
  maxQueuedLoads?: number;
  queueTimeoutMs?: number;
  maxCacheableLoadMs?: number;
  /** For outbox lag/maintenance: returning false bypasses reads AND fills. */
  canUseCache?: () => boolean;
}
export interface CachedQuery<T> {
  /** Includes the authorized principal and resource identity. Authorize BEFORE calling. */
  scope: string;
  /** Stable serialization of view/filter/cursor/limit; never include secrets. */
  key: string;
  minimumRevision?: number;
  /** Value and revision must come from the same authoritative database snapshot. */
  load: () => Promise<VersionedValue<T>>;
}

export class QueryCacheBusyError extends Error {
  readonly code = "QUERY_BACKEND_BUSY";
  constructor() { super("Query capacity is temporarily exhausted"); }
}
export class QueryCacheRevisionError extends Error {
  readonly code = "QUERY_REVISION_BEHIND";
  constructor() { super("Authoritative query did not satisfy the requested revision"); }
}

const READ = `
local generation = redis.call('HGET', KEYS[1], 'generation')
if not generation then
  generation = ARGV[1]
  redis.call('HSET', KEYS[1], 'generation', generation, 'revision', '0')
end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
local floor = redis.call('HGET', KEYS[1], 'revision') or '0'
local entry = redis.call('HMGET', KEYS[2], 'generation', 'revision', 'value')
if entry[1] == generation and entry[2] and entry[3] and string.len(entry[3]) <= tonumber(ARGV[4]) and tonumber(entry[2]) >= tonumber(floor) and tonumber(entry[2]) >= tonumber(ARGV[3]) then
  return {generation, floor, entry[2], entry[3]}
end
return {generation, floor}
`;

const FILL = `
local generation = redis.call('HGET', KEYS[1], 'generation')
if not generation or generation ~= ARGV[1] then return 0 end
local floor = tonumber(redis.call('HGET', KEYS[1], 'revision') or '0')
local revision = tonumber(ARGV[2])
if revision < floor then return 0 end
local previous = redis.call('HMGET', KEYS[2], 'generation', 'revision')
if previous[1] == generation and previous[2] and tonumber(previous[2]) > revision then return 0 end
redis.call('HSET', KEYS[1], 'revision', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
redis.call('HSET', KEYS[2], 'generation', generation, 'revision', ARGV[2], 'value', ARGV[3])
redis.call('PEXPIRE', KEYS[2], ARGV[4])
return 1
`;

const INVALIDATE = `
local generation = redis.call('HGET', KEYS[1], 'generation')
if not generation then redis.call('HSET', KEYS[1], 'generation', ARGV[1], 'revision', ARGV[2])
elseif tonumber(ARGV[2]) > tonumber(redis.call('HGET', KEYS[1], 'revision') or '0') then
  redis.call('HSET', KEYS[1], 'revision', ARGV[2])
end
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`;

function revision(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Cache revision must be a nonnegative safe integer");
  return value;
}
function digest(value: string) {
  if (!value || value.length > 16_384) throw new Error("Cache scope/key must contain 1–16384 characters");
  return createHash("sha256").update(value).digest("hex");
}

/** Scope watermarks + generation guards survive stale fills, eviction and restarts. */
export function createQueryCache(redis: RedisRuntime, options: QueryCacheOptions = {}) {
  const ttlMs = boundedInteger(options.ttlMs, 15_000, 10, 300_000);
  const maxValueBytes = boundedInteger(options.maxValueBytes, 256 * 1024, 128, 2 * 1024 * 1024);
  const maxConcurrentLoads = boundedInteger(options.maxConcurrentLoads, 8, 1, 128);
  const maxQueuedLoads = boundedInteger(options.maxQueuedLoads, 64, 0, 4_096);
  const queueTimeoutMs = boundedInteger(options.queueTimeoutMs, 500, 10, 10_000);
  const maxCacheableLoadMs = boundedInteger(options.maxCacheableLoadMs, 5_000, 10, 60_000);
  const watermarkTtlMs = ttlMs + maxCacheableLoadMs + 10_000;
  const flights = new Map<string, Promise<VersionedValue<unknown>>>();
  const waiting: Array<{ resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  const counters = { requests: 0, hits: 0, misses: 0, coalesced: 0, fills: 0, rejectedFills: 0, oversized: 0, maxValueBytes: 0, invalidations: 0, invalidationFailures: 0, activeLoads: 0, maxActiveLoads: 0, rejectedLoads: 0, revisionBehind: 0, cacheBypasses: 0 };
  function keys(scope: string, key: string) {
    const prefix = `${redis.namespace}:query:{${digest(scope)}}`;
    return [prefix + ":watermark", prefix + ":" + digest(key)];
  }
  function permitted() { return options.canUseCache?.() !== false; }
  async function acquire() {
    if (counters.activeLoads < maxConcurrentLoads) { counters.activeLoads += 1; counters.maxActiveLoads = Math.max(counters.maxActiveLoads, counters.activeLoads); return; }
    if (waiting.length >= maxQueuedLoads) { counters.rejectedLoads += 1; throw new QueryCacheBusyError(); }
    await new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject, timer: setTimeout(() => {
        const index = waiting.indexOf(waiter);
        if (index >= 0) waiting.splice(index, 1);
        counters.rejectedLoads += 1;
        reject(new QueryCacheBusyError());
      }, queueTimeoutMs) };
      waiting.push(waiter);
    });
  }
  function release() {
    const next = waiting.shift();
    if (next) { clearTimeout(next.timer); next.resolve(); }
    else counters.activeLoads -= 1;
  }

  return {
    async getOrLoad<T>(query: CachedQuery<T>): Promise<VersionedValue<T>> {
      counters.requests += 1;
      const minimum = revision(query.minimumRevision ?? 0);
      const cacheKeys = keys(query.scope, query.key);
      const flightKey = cacheKeys[1] + ":" + minimum;
      const existing = flights.get(flightKey);
      if (existing) { counters.coalesced += 1; return existing as Promise<VersionedValue<T>>; }
      // Bound distinct concurrent misses before they can accumulate Redis commands.
      if (flights.size >= maxConcurrentLoads + maxQueuedLoads) { counters.rejectedLoads += 1; throw new QueryCacheBusyError(); }
      const flight = (async (): Promise<VersionedValue<T>> => {
        let ticket: string | undefined;
        if (permitted()) {
          const result = await redis.run(client => client.eval(READ, { keys: cacheKeys, arguments: [randomUUID(), String(watermarkTtlMs), String(minimum), String(maxValueBytes)] }));
          if (Array.isArray(result) && typeof result[0] === "string") {
            ticket = result[0];
            if (permitted() && typeof result[2] === "string" && typeof result[3] === "string") {
              try {
                const value = JSON.parse(result[3]) as T;
                counters.hits += 1;
                return { revision: revision(Number(result[2])), value };
              } catch { /* Corrupt disposable content is treated as a cache miss. */ }
            }
          }
        } else counters.cacheBypasses += 1;
        counters.misses += 1;
        await acquire();
        const started = performance.now();
        let loaded: VersionedValue<T>;
        try { loaded = await query.load(); } finally { release(); }
        revision(loaded.revision);
        if (loaded.revision < minimum) { counters.revisionBehind += 1; throw new QueryCacheRevisionError(); }
        if (ticket && permitted() && performance.now() - started <= maxCacheableLoadMs) {
          // DTOs are already bounded by the repository; do not serialize historical blobs.
          let encoded: string | undefined;
          try { encoded = JSON.stringify(loaded.value); } catch { /* A cache miss must not break an otherwise valid read. */ }
          const bytes = encoded === undefined ? 0 : Buffer.byteLength(encoded);
          counters.maxValueBytes = Math.max(counters.maxValueBytes, bytes);
          if (encoded !== undefined && bytes <= maxValueBytes) {
            const jitteredTtl = Math.max(1, Math.floor(ttlMs * (0.9 + Math.random() * 0.1)));
            const written = await redis.run(client => client.eval(FILL, { keys: cacheKeys, arguments: [ticket!, String(loaded.revision), encoded!, String(jitteredTtl), String(watermarkTtlMs)] }));
            if (written === 1) counters.fills += 1; else counters.rejectedFills += 1;
          } else counters.oversized += 1;
        }
        return loaded;
      })();
      flights.set(flightKey, flight);
      try { return await flight; } finally { if (flights.get(flightKey) === flight) flights.delete(flightKey); }
    },
    /** Call after PostgreSQL COMMIT. False is retryable by the durable outbox. */
    async invalidate(scope: string, committedRevision: number): Promise<boolean> {
      revision(committedRevision);
      const result = await redis.run(client => client.eval(INVALIDATE, { keys: [keys(scope, "watermark")[0]], arguments: [randomUUID(), String(committedRevision), String(watermarkTtlMs)] }));
      if (result === 1) counters.invalidations += 1; else counters.invalidationFailures += 1;
      return result === 1;
    },
    metrics() { return { ...counters, queuedLoads: waiting.length, inFlightKeys: flights.size }; },
  };
}

export type QueryCache = ReturnType<typeof createQueryCache>;
