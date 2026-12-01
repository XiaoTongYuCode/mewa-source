import { Pool, type PoolClient } from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createMewaServer, type MewaServerOptions } from "./app.js";
import { createSeed, type Database } from "./seed.js";
import { createStateCommands } from "./state-commands.js";
import { createPostgresStateBridge } from "./postgres-state-bridge.js";
import { configuredManagedObjectStorage } from "./oss-object-storage.js";
import { createPostgresFileStoreFactory } from "./postgres-files.js";
import { createPerformanceMonitor } from "./performance.js";
import { createRedisRuntimeFromEnvironment } from "./redis.js";
import { createQueryCache } from "./query-cache.js";
import type { CoordinatorFailure } from "./postgres-app.js";
import { runtimeRole, type RuntimeRole } from "./runtime-role.js";
import { createPostgresDatabaseStore } from "./database-store.js";
import { createToolResultBodyReader } from "./tool-result-body-repository.js";
import { createStateFanout } from "./state-fanout.js";
import { createStateOutboxDispatcher, redisStatePublisher } from "./state-outbox.js";
import { createPostgresChatQueries } from "./chat-queries.js";
import { postgresPoolSize } from "./postgres-pool-config.js";
import { createReadinessCheck } from "./readiness.js";

type BackgroundRunner = { waitUntil(work: Promise<unknown>): void; run(deadline: number): Promise<void>; deadline?: () => number };

async function settleCleanup(steps: readonly (readonly [string, () => unknown])[]): Promise<string[]> {
  const results = await Promise.allSettled(steps.map(([, close]) => Promise.resolve().then(close)));
  return results.flatMap((result, index) => result.status === "rejected" ? [steps[index][0]] : []);
}

/**
 * Async command coordinator. It holds no lease across HTTP, provider or task I/O.
 * Authenticated freshness reads committed metadata using an independent MVCC
 * connection. Pending writes never block readers or the Node event loop.
 */
export async function createAsyncMewaServerWithPostgres(options: MewaServerOptions & {
  connectionString?: string;
  onUnavailable?: (reason: CoordinatorFailure) => void;
  runtimeRole?: RuntimeRole;
} = {}) {
  const role = runtimeRole(options.runtimeRole);
  const readPoolMax = postgresPoolSize(process.env, "MEWA_READ_POOL_MAX", 2);
  const connectionString = options.connectionString ?? process.env.MEWA_DATABASE_URL;
  if (!connectionString?.trim()) throw new Error("MEWA_DATABASE_URL is required; Mewa does not use local JSON in its runtime");
  // Validate synchronous configuration before allocating a worker or a pool.
  const redis = createRedisRuntimeFromEnvironment();
  const queryCache = options.queryCache ?? createQueryCache(redis);
  let bridge: Awaited<ReturnType<typeof createPostgresStateBridge>>;
  try { bridge = await createPostgresStateBridge(connectionString, { externalResultBodies: true, validateFileReferences: !options.fileStoreFactory }); }
  catch (error) { await settleCleanup([["redis", () => redis.close()]]); throw error; }
  let fanout: ReturnType<typeof createStateFanout> | undefined;
  let outbox: ReturnType<typeof createStateOutboxDispatcher> | undefined;
  const poolMetrics: Record<string, () => { total: number; idle: number; waiting: number } | undefined> = {
    state: () => bridge.poolMetrics(),
    ...(options.platform?.pool ? { platform: () => ({ total: options.platform!.pool.totalCount, idle: options.platform!.pool.idleCount, waiting: options.platform!.pool.waitingCount }) } : {}),
  };
  const metrics = createPerformanceMonitor({ details: () => ({ redis: redis.metrics(), queryCache: queryCache.metrics(), fanout: fanout?.metrics(), outbox: outbox?.metrics(),
    pools: Object.fromEntries(Object.entries(poolMetrics).map(([name, snapshot]) => [name, snapshot()])) }) });
  let files: Awaited<ReturnType<typeof createPostgresFileStoreFactory>> | undefined;
  let core: ReturnType<typeof createMewaServer> | undefined;
  let runner: BackgroundRunner | undefined;
  let closed = false, closing = false;
  let leadershipEpoch: string | undefined, transientSequence = 0;
  let transientTimer: ReturnType<typeof setTimeout> | undefined, transientPublishing = false, transientPending = false;
  function queueTransient() {
    if (closed || !leadershipEpoch || !fanout) return;
    transientPending = true;
    if (transientTimer || transientPublishing) return;
    // Coalesce token/phase bursts while keeping interactive progress prompt.
    transientTimer = setTimeout(() => {
      transientTimer = undefined;
      if (closed || !leadershipEpoch || !fanout || !core) return;
      transientPublishing = true; transientPending = false;
      void fanout.publishTransient({ epoch: leadershipEpoch, sequence: ++transientSequence, state: core.exportTransientState() })
        .catch(() => {}).finally(() => { transientPublishing = false; if (transientPending) queueTransient(); });
    }, 50);
    transientTimer.unref();
  }
  let failure: CoordinatorFailure | undefined;
  const inFlight = new Set<Promise<unknown>>();
  const requests = new AsyncLocalStorage<{ detached: Promise<void>[] }>();
  const unavailable = (reason: CoordinatorFailure) => {
    if (closing || failure) return;
    failure = reason; closed = true;
    console.error("Mewa async coordinator unavailable", { reason });
    options.onUnavailable?.(reason);
  };
  const assertAvailable = () => {
    if (bridge.isUnavailable()) unavailable("state_worker_unavailable");
    else if (core?.isPoisoned()) unavailable("unsafe_background_shutdown");
    if (closed) throw new Error("PostgreSQL coordinator is unavailable");
  };
  const initialDatabase = (): Database => options.auth === false || process.env.MEWA_DEMO_MODE === "true" ? createSeed() : {
    version: 1, revision: 0, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {}, pendingAgentReplies: {},
  };
  let initial: Database | null;
  const readerPool = new Pool({ connectionString, max: readPoolMax, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, application_name: "mewa-committed-reader" });
  poolMetrics.reader = () => ({ total: readerPool.totalCount, idle: readerPool.idleCount, waiting: readerPool.waitingCount });
  readerPool.on("error", () => console.error("Mewa committed state reader connection failed"));
  const resultBodies = createToolResultBodyReader({ pool: readerPool });
  let committedReader: Awaited<ReturnType<typeof createPostgresDatabaseStore>>;
  let chatQueries: Awaited<ReturnType<typeof createPostgresChatQueries>> | undefined;
  try {
    files = await createPostgresFileStoreFactory({ connectionString, objectStorage: await configuredManagedObjectStorage() });
    poolMetrics.files = () => files?.poolMetrics();
    await bridge.acquire();
    try { await bridge.migrateResultBodies(); await bridge.initializeFileReferences(); } finally { await bridge.release(); }
    committedReader = await createPostgresDatabaseStore({ pool: readerPool, externalResultBodies: true });
    if (!options.chatQueries) chatQueries = await createPostgresChatQueries({ pool: readerPool });
    initial = await bridge.loadAsync();
  } catch (error) {
    await settleCleanup([["metrics", () => metrics.close()], ["chat_queries", () => chatQueries?.close()],
      ["reader", () => readerPool.end()], ["redis", () => redis.close()], ["files", () => files?.close()], ["state_worker", () => bridge.close()]]);
    throw error;
  }
  const commands = createStateCommands({ initial: initial ?? initialDatabase(), initialRevision: initial?.revision ?? null,
    adapter: {
      async acquire() { await metrics.measure("coordinator_lease", () => bridge.acquire()); return () => bridge.release().then(() => {}); },
      loadIfChanged: revision => metrics.measure("state_refresh", () => bridge.readChanges(revision)),
      readCommitted: revision => metrics.measure("state_refresh", async () => {
        const fresh = await committedReader.readChanges(revision);
        bridge.observeCommitted(fresh);
        return fresh;
      }),
      persist: (database, revision, bodies, changes) => metrics.measure("state_save", () => bridge.saveAsync(database, revision, bodies, changes)).then(() => {}),
    },
    onPublish: (database, publication) => core?.publishCommittedState(database, publication),
    onQueueWait: milliseconds => metrics.observe("coordinator_queue", milliseconds),
    onEffectError: () => { console.error("Mewa post-commit notification failed"); },
    onUnavailable: () => unavailable("state_worker_unavailable"),
  });
  try {
    await commands.mutate(() => {
      core = createMewaServer({ ...options, database: commands.db, stateCommands: commands, managedBackground: true, queryCache,
        onTransientChange: () => { options.onTransientChange?.(); queueTransient(); },
        resultBodies: options.resultBodies ?? resultBodies,
        chatQueries: options.chatQueries ?? chatQueries,
        fileStoreFactory: options.fileStoreFactory ?? files!,
        detachPlatformRequest: work => {
          const context = requests.getStore();
          if (!context) throw new Error("Detached work requires an active HTTP request");
          // Commands already isolate durable changes. This boundary merely keeps
          // an explicitly detached platform response alive without holding locks.
          const detached = Promise.resolve().then(work);
          context.detached.push(detached);
          void detached.catch(() => {});
        },
      });
    });
    // A successful COMMIT followed by failed lease release preserves the
    // committed state, but suppresses initialization effects. Do not wait on a
    // readiness promise that cannot resolve after the executor became unsafe.
    assertAvailable();
    await core!.ready();
  } catch (error) {
    await settleCleanup([["core", () => core?.close()]]);
    await settleCleanup([["commands", () => commands.close()]]);
    await settleCleanup([["metrics", () => metrics.close()], ["chat_queries", () => chatQueries?.close()],
      ["reader", () => readerPool.end()], ["redis", () => redis.close()], ["files", () => files?.close()], ["state_worker", () => bridge.close()]]);
    throw error;
  }
  const application = core!;
  let coreClose: Promise<void> | undefined;
  const closeCore = () => coreClose ??= application.close();
  const leadershipPool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 5_000, application_name: "mewa-background-leadership" });
  poolMetrics.leadership = () => ({ total: leadershipPool.totalCount, idle: leadershipPool.idleCount, waiting: leadershipPool.waitingCount });
  leadershipPool.on("error", () => console.error("Mewa background leadership connection failed"));
  let leadershipClient: PoolClient | undefined;
  const releaseLeadership = async () => {
    const client = leadershipClient; leadershipClient = undefined;
    leadershipEpoch = undefined;
    if (!client) return;
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext(current_schema()),hashtext('mewa-background-leadership'))");
      client.release();
    } catch (error) { client.release(true); throw error; }
  };
  const acquireLeadership = async () => {
    if (leadershipClient) return true;
    const client = await leadershipPool.connect();
    let acquired = false;
    try {
      const result = await client.query("SELECT pg_try_advisory_lock(hashtext(current_schema()),hashtext('mewa-background-leadership')) AS acquired");
      if (!result.rows[0].acquired) { client.release(); return false; }
      acquired = true; leadershipClient = client;
      const lost = () => {
        if (closing || leadershipClient !== client) return;
        leadershipClient = undefined;
        leadershipEpoch = undefined;
        client.release(true);
        unavailable("unsafe_background_shutdown");
        commands.invalidate(new Error("Background worker leadership was lost"));
        void closeCore().catch(() => {});
      };
      client.on("error", lost); client.on("end", lost);
      // Recovery belongs to the sole worker leader, never every HTTP instance.
      // The separate leadership key does not prevent ordinary command commits.
      await commands.mutate(() => application.recover());
      // The leader-only lock serializes sequence creation, and nextval never
      // reuses a generation after a rollback or process restart.
      await client.query("CREATE SEQUENCE IF NOT EXISTS mewa_background_epoch");
      leadershipEpoch = String((await client.query("SELECT nextval('mewa_background_epoch') AS epoch")).rows[0].epoch);
      transientSequence = 0; application.applyTransientState(null); queueTransient();
      return true;
    } catch (error) {
      if (acquired) await releaseLeadership().catch(() => {});
      else client.release(true);
      throw error;
    }
  };
  const readFresh = async () => { assertAvailable(); await commands.refresh(); assertAvailable(); };
  let revisionRefreshing = false;
  const refreshOnRevision = (revision: number) => {
    if (closed || revisionRefreshing || revision <= (commands.revision() ?? -1)) return;
    revisionRefreshing = true;
    void readFresh().catch(() => {}).finally(() => { revisionRefreshing = false; });
  };
  fanout = createStateFanout({ redis, url: process.env.MEWA_REDIS_URL,
    timeoutMs: process.env.MEWA_REDIS_TIMEOUT_MS?.trim() ? Number(process.env.MEWA_REDIS_TIMEOUT_MS) : undefined,
    onTransient: state => { if (!closed && role !== "worker" && !leadershipEpoch) application.applyTransientState(state); },
    onRevision: refreshOnRevision,
  });
  await fanout.start();
  if (role !== "api" && redis.enabled) outbox = createStateOutboxDispatcher({ connectionString, publish: redisStatePublisher(redis) });
  const outboxTimer = outbox ? setInterval(() => { if (!closed) void outbox!.tick().catch(() => {}); }, 500) : undefined;
  outboxTimer?.unref();
  const transientHeartbeat = role === "api" || !redis.enabled ? undefined : setInterval(queueTransient, 5_000);
  transientHeartbeat?.unref();
  const runExclusive = async <T>(work: () => Promise<T> | T, _recover = true): Promise<T> => {
    // Compatibility name for the managed runner: each domain command, not this
    // potentially long workflow, owns the durable mutation lease.
    await readFresh();
    return work();
  };
  let background: Promise<void> | undefined;
  const readiness = createReadinessCheck({ available: () => {
    try { assertAvailable(); return true; } catch { return false; }
  }, probe: async () => {
    // Reads only the durable state version, with no command lease or full load.
    // pg supports per-query client deadlines (in addition to server-side
    // statement_timeout). Pool.query releases/destroys the client on timeout,
    // so a network black hole cannot retain the sole probe indefinitely.
    const probe = { text: "SELECT revision FROM mewa_state_revision WHERE singleton", query_timeout: 1_500 };
    const result = await readerPool.query(probe);
    return result.rowCount === 1;
  } });
  let nextFileCollection = 0;
  const runBackground = (deadline: number) => {
    if (role === "api") return Promise.reject(new Error("Background execution is disabled for the API role"));
    if (background) return background;
    const work = Promise.resolve().then(async () => {
      assertAvailable();
      if (!await acquireLeadership()) return;
      if (!options.fileStoreFactory && Date.now() >= nextFileCollection) {
        await files!.collectGarbage(); nextFileCollection = Date.now() + 60_000;
      }
      if (runner) await runner.run(deadline);
      else {
        await application.maintenance(deadline);
        await application.waitForIdle(deadline);
      }
    });
    background = work.finally(() => { background = undefined; });
    return background;
  };
  const handle = (req: IncomingMessage, res: ServerResponse) => metrics.request(req, res, () => {
    if ((req.method === "GET" || req.method === "HEAD") && req.url?.split("?", 1)[0] === "/api/ready") {
      const checking = readiness().then(ok => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok, check: "readiness", role }));
      });
      inFlight.add(checking);
      void checking.finally(() => inFlight.delete(checking));
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && req.url?.split("?", 1)[0] === "/api/health") {
      try { assertAvailable(); } catch { /* liveness reports the failed state */ }
      res.writeHead(closed ? 503 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: !closed, version: 1, provider: application.providerMode, check: "liveness", role, backgroundLeader: !!leadershipClient }));
      return;
    }
    if (role === "worker") {
      res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "Worker endpoint only supports health checks", code: "NOT_FOUND" }));
      return;
    }
    const context = { detached: [] as Promise<void>[] };
    const invocation = requests.run(context, async () => {
      await readFresh();
      if (req.aborted || res.destroyed) return;
      if (process.env.VERCEL === "1") {
        const value = req.headers["x-real-ip"];
        if (typeof value === "string" && isIP(value)) Object.defineProperty(req, "ip", { value, configurable: true });
      }
      await new Promise<void>((resolve, reject) => {
        let finished = false;
        const done = () => { if (!finished) { finished = true; resolve(); } };
        res.once("finish", done); res.once("close", done);
        try { application.app(req as Parameters<typeof application.app>[0], res as Parameters<typeof application.app>[1]); }
        catch (error) { reject(error); }
      });
      await Promise.all(context.detached);
    });
    inFlight.add(invocation);
    runner?.waitUntil(invocation.catch(() => {}));
    void invocation.catch(() => {
      if (!res.destroyed && !res.headersSent && !res.writableEnded) {
        res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "3" });
        res.end(JSON.stringify({ error: "服务暂时繁忙，请稍后重试", code: "DATABASE_COORDINATOR_UNAVAILABLE" }));
      }
    }).finally(() => inFlight.delete(invocation));
  });
  application.httpServer.removeAllListeners("request");
  application.httpServer.on("request", handle);
  const upgradeHandlers = application.httpServer.listeners("upgrade");
  application.httpServer.removeAllListeners("upgrade");
  application.httpServer.on("upgrade", (req, socket, head) => {
    if (role === "worker") { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
    const upgrading = readFresh().then(() => {
      for (const upgrade of upgradeHandlers) (upgrade as (...args: unknown[]) => void)(req, socket, head);
    });
    inFlight.add(upgrading);
    void upgrading.catch(() => { socket.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\n\r\n"); socket.destroy(); }).finally(() => inFlight.delete(upgrading));
  });
  let refreshing = false;
  const socketRefresh = role === "worker" ? undefined : setInterval(() => {
    if (closed || refreshing || application.connectedClientCount() === 0) return;
    refreshing = true;
    void readFresh().catch(() => {}).finally(() => { refreshing = false; });
  }, 2_000);
  socketRefresh?.unref();
  const localMaintenance = role === "api" || process.env.MEWA_SERVERLESS === "true" ? undefined : setInterval(() => {
    if (closed || background) return;
    void runBackground(runner?.deadline?.() ?? Infinity).catch(() => console.error("Mewa async maintenance is temporarily unavailable"));
  }, 1_000);
  localMaintenance?.unref();
  let closePromise: Promise<void> | undefined;
  return {
    ...application, app: handle, httpServer: application.httpServer,
    runExclusive, readFresh, runBackground, performanceMetrics: metrics.snapshot, cacheMetrics: queryCache.metrics, redisMetrics: redis.metrics,
    attachBackgroundRunner(value: BackgroundRunner) {
      if (role === "api") throw new Error("Background runner is disabled for the API role");
      runner = value;
    },
    runtimeRole: role, fanoutMetrics: () => fanout!.metrics(), outboxMetrics: () => outbox?.metrics(),
    backgroundLeadership: () => !!leadershipClient,
    close() {
      return closePromise ??= (async () => {
        closing = true; closed = true;
        if (socketRefresh) clearInterval(socketRefresh); if (localMaintenance) clearInterval(localMaintenance);
        if (outboxTimer) clearInterval(outboxTimer); if (transientHeartbeat) clearInterval(transientHeartbeat);
        if (transientTimer) clearTimeout(transientTimer);
        // Abort provider/task work before draining it; waiting first could hold
        // shutdown forever on external I/O that only close() can cancel.
        const stopping = settleCleanup([["core", closeCore]]);
        const failures = await settleCleanup([["fanout", () => fanout?.close()], ["outbox", () => outbox?.close()]]);
        await background?.catch(() => {}); await Promise.allSettled([...inFlight]);
        failures.push(...await stopping);
        failures.push(...await settleCleanup([["commands", () => commands.close()], ["metrics", () => metrics.close()]]));
        // A checked-out leadership client must be released before ending its pool.
        failures.push(...await settleCleanup([["leadership_release", releaseLeadership]]));
        failures.push(...await settleCleanup([["leadership_pool", () => leadershipPool.end()], ["chat_queries", () => chatQueries?.close()],
          ["reader", () => readerPool.end()], ["redis", () => redis.close()], ["files", () => files!.close()], ["state_worker", () => bridge.close()]]));
        if (failures.length) throw new AggregateError([], `PostgreSQL coordinator shutdown failed at ${failures.join(", ")}`);
      })();
    },
  };
}
