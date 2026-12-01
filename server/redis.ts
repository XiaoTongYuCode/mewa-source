import { ConnectionTimeoutError, TimeoutError, createClient } from "redis";

type RedisClient = ReturnType<typeof createClient<{}, {}, {}, 3>>;

export interface RedisRuntimeOptions {
  /** Missing URL disables Redis. Never log this credential-bearing value. */
  url?: string;
  /** Environment + application + schema version, e.g. mewa:production:v1. */
  namespace: string;
  timeoutMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  maxConcurrentCommands?: number;
}

export interface RedisRuntimeMetrics {
  enabled: boolean;
  calls: number;
  successes: number;
  failures: number;
  timeouts: number;
  bypasses: number;
  connections: number;
  inFlight: number;
  totalDurationMs: number;
  maxDurationMs: number;
  circuitOpen: boolean;
  durationBuckets: Array<{ leMs: number; count: number }>;
}

export type RedisRuntime = ReturnType<typeof createRedisRuntime>;

export function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < minimum || result > maximum) throw new Error("Invalid Redis/cache numeric configuration");
  return result;
}

/** Best-effort transport for disposable data only; never use it for business commits. */
export function createRedisRuntime(options: RedisRuntimeOptions) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,95}$/.test(options.namespace)) throw new Error("Redis namespace must be 1–96 safe characters");
  const timeoutMs = boundedInteger(options.timeoutMs, 150, 10, 5_000);
  const failureThreshold = boundedInteger(options.failureThreshold, 2, 1, 100);
  const cooldownMs = boundedInteger(options.cooldownMs, 2_000, 10, 60_000);
  const maxConcurrentCommands = boundedInteger(options.maxConcurrentCommands, 64, 1, 1_024);
  const enabled = Boolean(options.url?.trim());
  let client: RedisClient | undefined;
  let connecting: Promise<RedisClient> | undefined;
  let closed = false;
  let consecutiveFailures = 0;
  let openUntil = 0;
  let probing = false;
  const counters = { calls: 0, successes: 0, failures: 0, timeouts: 0, bypasses: 0, connections: 0, inFlight: 0, totalDurationMs: 0, maxDurationMs: 0 };
  const durationBuckets = [1, 5, 10, 25, 50, 100, 250, 500, 1_000, 5_000].map(leMs => ({ leMs, count: 0 }));

  function discard(candidate: RedisClient | undefined) {
    if (candidate && client === candidate) { client = undefined; connecting = undefined; }
    // destroy, rather than graceful QUIT, also rejects queued commands after a timeout.
    if (candidate?.isOpen) candidate.destroy();
  }

  async function connection(): Promise<RedisClient> {
    if (client?.isReady) return client;
    if (connecting) return connecting;
    const candidate = createClient({
      url: options.url,
      name: options.namespace,
      disableOfflineQueue: true,
      commandsQueueMaxLength: maxConcurrentCommands,
      socket: { connectTimeout: timeoutMs, reconnectStrategy: false },
      commandOptions: { timeout: timeoutMs },
    });
    // Errors are counted at the operation boundary. Do not emit URLs or credentials.
    candidate.on("error", () => {});
    client = candidate;
    counters.connections += 1;
    connecting = candidate.connect().then(() => {
      if (client === candidate) connecting = undefined;
      return candidate;
    }).catch(error => { discard(candidate); throw error; });
    return connecting;
  }

  const runtime = {
    namespace: options.namespace,
    enabled,
    /** Undefined means unavailable/disabled; consumers choose their explicit fallback. */
    async run<T>(operation: (connection: RedisClient) => Promise<T>): Promise<T | undefined> {
      counters.calls += 1;
      if (!enabled || closed || Date.now() < openUntil || probing || counters.inFlight >= maxConcurrentCommands) {
        counters.bypasses += 1;
        return undefined;
      }
      const probe = openUntil > 0;
      if (probe) probing = true;
      counters.inFlight += 1;
      const started = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let candidate: RedisClient | undefined;
      let timedOut = false;
      try {
        const work = (async () => { const ready = await connection(); candidate = ready; return operation(ready); })();
        const result = await Promise.race([
          work,
          new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error("Redis operation deadline exceeded")); }, timeoutMs); }),
        ]);
        counters.successes += 1;
        consecutiveFailures = 0;
        openUntil = 0;
        return result;
      } catch (error) {
        counters.failures += 1;
        if (timedOut || error instanceof TimeoutError || error instanceof ConnectionTimeoutError) counters.timeouts += 1;
        consecutiveFailures += 1;
        if (probe || consecutiveFailures >= failureThreshold) openUntil = Date.now() + cooldownMs;
        discard(candidate ?? client);
        return undefined;
      } finally {
        if (timer) clearTimeout(timer);
        counters.inFlight -= 1;
        if (probe) probing = false;
        const duration = performance.now() - started;
        counters.totalDurationMs += duration;
        counters.maxDurationMs = Math.max(counters.maxDurationMs, duration);
        for (const bucket of durationBuckets) if (duration <= bucket.leMs) bucket.count += 1;
      }
    },
    metrics(): RedisRuntimeMetrics { return { enabled, ...counters, durationBuckets: durationBuckets.map(bucket => ({ ...bucket })), circuitOpen: Date.now() < openUntil || probing }; },
    /** Sample periodically, never per HTTP request. INFO may be denied by the app ACL. */
    async serverMetrics(): Promise<Record<string, number> | undefined> {
      const info = await runtime.run(async connection => (await Promise.all([connection.info("memory"), connection.info("stats")])).join("\n"));
      if (info === undefined) return undefined;
      const allowed = new Set(["used_memory", "used_memory_rss", "maxmemory", "mem_fragmentation_ratio", "evicted_keys", "expired_keys", "keyspace_hits", "keyspace_misses", "rejected_connections"]);
      const values: Record<string, number> = {};
      for (const line of info.split(/\r?\n/)) {
        const [key, raw] = line.split(":", 2);
        if (allowed.has(key) && Number.isFinite(Number(raw))) values[key] = Number(raw);
      }
      return values;
    },
    async close() { closed = true; discard(client); },
  };
  return runtime;
}

export function createRedisRuntimeFromEnvironment(env: NodeJS.ProcessEnv = process.env): RedisRuntime {
  const number = (key: string) => env[key]?.trim() ? Number(env[key]) : undefined;
  return createRedisRuntime({
    url: env.MEWA_REDIS_URL,
    namespace: env.MEWA_REDIS_NAMESPACE?.trim() || `mewa:${env.NODE_ENV === "production" ? "production" : "development"}:v1`,
    timeoutMs: number("MEWA_REDIS_TIMEOUT_MS"),
    cooldownMs: number("MEWA_REDIS_COOLDOWN_MS"),
  });
}
