import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { RedisRuntime } from "./redis.js";

/** A notification contains no account identifiers, message text or credentials. */
export interface StateEvent { version: 1; revision: number; domains: string[] }
export const STATE_OUTBOX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mewa_state_outbox (
    revision bigint PRIMARY KEY CHECK (revision >= 0),
    domains text[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid, lease_until timestamptz,
    delivered_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS mewa_state_outbox_pending
    ON mewa_state_outbox(next_attempt_at, revision) WHERE delivered_at IS NULL;
`;

/** Must use the business transaction's client; rollback also removes its event. */
export async function appendStateOutbox(client: PoolClient, revision: number, domains: string[]) {
  if (!Number.isSafeInteger(revision) || revision < 0 || !domains.length || domains.length > 32 || domains.some(domain => !/^[a-z][a-z0-9_.]{0,63}$/.test(domain))) throw new Error("Invalid state event");
  await client.query("INSERT INTO mewa_state_outbox(revision,domains) VALUES($1,$2)", [revision, [...new Set(domains)]]);
}

const publishScript = `
local current = tonumber(redis.call('GET', KEYS[1]) or '-1')
local incoming = tonumber(ARGV[1])
if incoming > current then
  redis.call('SET', KEYS[1], ARGV[1])
  redis.call('PUBLISH', KEYS[2], ARGV[2])
end
return 1
`;

/** Pub/Sub accelerates refresh; readers still recover from durable state. */
export function redisStatePublisher(redis: RedisRuntime) {
  return async (event: StateEvent): Promise<boolean> => {
    const result = await redis.run(client => client.eval(publishScript, {
      keys: [`${redis.namespace}:state:revision`, `${redis.namespace}:state:events`],
      arguments: [String(event.revision), JSON.stringify(event)],
    }));
    return result === 1;
  };
}

export function createStateOutboxDispatcher(options: {
  connectionString?: string;
  pool?: Pool;
  publish(event: StateEvent): Promise<boolean>;
  batchSize?: number;
  leaseMs?: number;
}) {
  const batchSize = options.batchSize ?? 32, leaseMs = options.leaseMs ?? 30_000;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100 || !Number.isInteger(leaseMs) || leaseMs < 100 || leaseMs > 300_000) throw new Error("Invalid outbox limits");
  if (!options.pool && !options.connectionString?.trim()) throw new Error("Outbox database is required");
  const ownPool = !options.pool;
  const pool = options.pool ?? new Pool({ connectionString: options.connectionString, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 5_000, application_name: "mewa-state-outbox" });
  if (ownPool) pool.on("error", () => {});
  let closed = false, running: Promise<number> | undefined;
  const counters = { published: 0, retried: 0, failures: 0, pending: 0, oldestPendingMs: 0 };
  async function dispatch() {
    const token = randomUUID();
    // Claim is a single short transaction. No connection or lock is retained
    // while Redis is unavailable. A crash reclaims the same event after expiry.
    const claimed = await pool.query(`UPDATE mewa_state_outbox SET lease_token=$1,
      lease_until=clock_timestamp()+($2 * interval '1 millisecond'), attempts=attempts+1
      WHERE revision IN (SELECT revision FROM mewa_state_outbox
        WHERE delivered_at IS NULL AND next_attempt_at<=clock_timestamp()
          AND (lease_until IS NULL OR lease_until<clock_timestamp())
        ORDER BY revision FOR UPDATE SKIP LOCKED LIMIT $3)
      RETURNING revision,domains,attempts`, [token, leaseMs, batchSize]);
    let published = 0;
    for (const row of claimed.rows) {
      let delivered = false;
      try { delivered = await options.publish({ version: 1, revision: Number(row.revision), domains: row.domains }); }
      catch { counters.failures++; }
      if (delivered) {
        const ack = await pool.query(`UPDATE mewa_state_outbox SET delivered_at=clock_timestamp(),lease_token=NULL,lease_until=NULL
          WHERE revision=$1 AND lease_token=$2 AND delivered_at IS NULL`, [row.revision, token]);
        published += ack.rowCount ?? 0;
      } else {
        counters.retried++;
        await pool.query(`UPDATE mewa_state_outbox SET lease_token=NULL,lease_until=NULL,
          next_attempt_at=clock_timestamp()+($3 * interval '1 millisecond')
          WHERE revision=$1 AND lease_token=$2 AND delivered_at IS NULL`, [row.revision, token, Math.min(60_000, 250 * 2 ** Math.min(row.attempts, 8))]);
      }
    }
    counters.published += published;
    const pending = await pool.query(`SELECT count(*)::integer AS count,
      coalesce(extract(epoch FROM clock_timestamp()-min(created_at))*1000,0)::double precision AS age
      FROM mewa_state_outbox WHERE delivered_at IS NULL`);
    counters.pending = pending.rows[0].count; counters.oldestPendingMs = Math.max(0, pending.rows[0].age);
    // Keep one day of receipts for diagnosis; bound cleanup work per tick.
    await pool.query(`DELETE FROM mewa_state_outbox WHERE revision IN
      (SELECT revision FROM mewa_state_outbox WHERE delivered_at<now()-interval '1 day' ORDER BY revision LIMIT 1000)`);
    return published;
  }
  return {
    tick(): Promise<number> {
      if (closed) return Promise.resolve(0);
      if (!running) running = dispatch().catch(error => { counters.failures++; throw error; }).finally(() => { running = undefined; });
      return running;
    },
    metrics: () => ({ ...counters }),
    async close() { closed = true; await running?.catch(() => {}); if (ownPool) await pool.end(); },
  };
}
