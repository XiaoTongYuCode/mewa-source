import { createClient } from "redis";
import { boundedInteger, type RedisRuntime } from "./redis.js";

export interface TransientStateEnvelope { version: 1; epoch: string; sequence: number; expiresAt: number; state: unknown }
const MAX_BYTES = 512 * 1024;
const publishScript = `
local epoch = redis.call('HGET', KEYS[1], 'epoch')
local sequence = tonumber(redis.call('HGET', KEYS[1], 'sequence') or '-1')
local incoming = ARGV[1]
if epoch and (#incoming < #epoch or (#incoming == #epoch and incoming < epoch)
  or (incoming == epoch and tonumber(ARGV[2]) <= sequence)) then return 0 end
redis.call('HSET', KEYS[1], 'epoch', incoming, 'sequence', ARGV[2])
redis.call('SET', KEYS[2], ARGV[3], 'PX', ARGV[4])
redis.call('PUBLISH', KEYS[3], ARGV[3])
return 1
`;

function position(value: { epoch: string; sequence: number }) {
  return /^[1-9][0-9]{0,19}$/.test(value.epoch) && Number.isSafeInteger(value.sequence) && value.sequence > 0;
}
function compare(a: { epoch: string; sequence: number }, b: { epoch: string; sequence: number }) {
  return a.epoch.length - b.epoch.length || (a.epoch === b.epoch ? a.sequence - b.sequence : a.epoch > b.epoch ? 1 : -1);
}

/** Disposable worker progress. Redis failures never affect a business commit. */
export function createStateFanout(options: {
  redis: RedisRuntime;
  /** Same private endpoint as the command client; never logged or returned. */
  url?: string;
  timeoutMs?: number;
  ttlMs?: number;
  refreshMs?: number;
  onTransient(state: unknown | null): void;
  onRevision(revision: number): void;
}) {
  const { redis } = options;
  const timeoutMs = boundedInteger(options.timeoutMs, 150, 10, 5_000);
  const ttlMs = boundedInteger(options.ttlMs, 15_000, 100, 60_000);
  const refreshMs = boundedInteger(options.refreshMs, 5_000, 20, 15_000);
  const keys = { watermark: `${redis.namespace}:{transient}:watermark`, latest: `${redis.namespace}:{transient}:latest`, channel: `${redis.namespace}:{transient}:events`, revision: `${redis.namespace}:state:events` };
  let client: ReturnType<typeof createClient<{}, {}, {}, 3>> | undefined;
  let connecting: Promise<void> | undefined, recovering: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false, started = false, retryAt = 0, nextRefresh = 0;
  let last: TransientStateEnvelope | undefined, active = false, revision = -1;
  const counters = { published: 0, rejected: 0, received: 0, invalid: 0, expired: 0, reconnects: 0, failures: 0 };
  const clear = () => {
    if (!active) return;
    active = false; counters.expired++;
    try { options.onTransient(null); } catch { counters.failures++; }
  };
  const receive = (raw: string, channel: string) => {
    if (closed || Buffer.byteLength(raw) > MAX_BYTES) { counters.invalid++; return; }
    try {
      const value = JSON.parse(raw);
      if (channel === keys.revision) {
        if (value?.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0) { counters.invalid++; return; }
        if (value.revision > revision) { revision = value.revision; options.onRevision(revision); }
        return;
      }
      if (value?.version !== 1 || !position(value) || !Number.isSafeInteger(value.expiresAt) || !("state" in value) || value.state === null) { counters.invalid++; return; }
      if (value.expiresAt <= Date.now() || last && compare(value, last) <= 0) return;
      // A malformed future timestamp cannot keep stale progress alive indefinitely.
      value.expiresAt = Math.min(value.expiresAt, Date.now() + ttlMs);
      last = value; active = true; counters.received++;
      options.onTransient(value.state);
    } catch { counters.invalid++; }
  };
  const refreshLatest = () => {
    if (closed || !redis.enabled) return Promise.resolve();
    if (!recovering) recovering = (async () => {
      const latest = await redis.run(connection => connection.get(keys.latest));
      if (closed) return;
      if (typeof latest === "string") receive(latest, keys.channel);
      else if (latest === null) clear();
    })().finally(() => { recovering = undefined; });
    return recovering;
  };
  function discard(candidate: typeof client) {
    if (candidate === client) client = undefined;
    if (candidate?.isOpen) candidate.destroy();
  }
  const connect = () => {
    if (closed || !redis.enabled || !options.url || client?.isReady || Date.now() < retryAt) return Promise.resolve();
    if (!connecting) connecting = (async () => {
      const candidate = createClient({ url: options.url, name: `${redis.namespace}:fanout`, disableOfflineQueue: true,
        commandsQueueMaxLength: 4, socket: { connectTimeout: timeoutMs, reconnectStrategy: false }, commandOptions: { timeout: timeoutMs } });
      client = candidate;
      const failed = () => { if (client === candidate) { retryAt = Date.now() + 1_000; discard(candidate); } };
      candidate.on("error", failed); candidate.on("end", failed);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => { await candidate.connect(); await candidate.subscribe([keys.channel, keys.revision], receive); })(),
          new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Fanout connection timeout")), timeoutMs); }),
        ]);
        if (closed) { discard(candidate); return; }
        counters.reconnects++; nextRefresh = Date.now() + refreshMs;
        // Subscribe first, then recover the latest key to close the startup gap.
        await refreshLatest();
      } catch { counters.failures++; retryAt = Date.now() + 1_000; discard(candidate); }
      finally { if (deadline) clearTimeout(deadline); }
    })().catch(() => { counters.failures++; retryAt = Date.now() + 1_000; discard(client); }).finally(() => { connecting = undefined; });
    return connecting;
  };
  return {
    async start() {
      if (started || closed || !redis.enabled) return;
      started = true;
      timer = setInterval(() => {
        if (active && last && last.expiresAt <= Date.now()) clear();
        void connect();
        if (Date.now() >= nextRefresh) { nextRefresh = Date.now() + refreshMs; void refreshLatest(); }
      }, Math.min(1_000, Math.max(20, Math.floor(ttlMs / 3)), refreshMs));
      timer.unref();
      await connect();
    },
    async publishTransient(input: { epoch: string; sequence: number; state: unknown }): Promise<boolean> {
      if (closed || !position(input) || input.state === undefined || input.state === null) { counters.rejected++; return false; }
      let payload: string;
      try { payload = JSON.stringify({ version: 1, ...input, expiresAt: Date.now() + ttlMs }); }
      catch { counters.rejected++; return false; }
      if (Buffer.byteLength(payload) > MAX_BYTES) { counters.rejected++; return false; }
      const result = await redis.run(connection => connection.eval(publishScript, { keys: [keys.watermark, keys.latest, keys.channel], arguments: [input.epoch, String(input.sequence), payload, String(ttlMs)] }));
      if (result === 1) counters.published++; else counters.rejected++;
      return result === 1;
    },
    refreshLatest,
    metrics: () => ({ ...counters, connected: !!client?.isReady, active }),
    async close() {
      if (closed) return;
      closed = true; if (timer) clearInterval(timer); discard(client);
      await Promise.allSettled([connecting, recovering].filter(Boolean));
      clear();
    },
  };
}
