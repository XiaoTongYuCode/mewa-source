import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createMewaServer, type MewaServerOptions } from "./app.js";
import { createSeed, type Database } from "./seed.js";
import { createPostgresStateBridge } from "./postgres-state-bridge.js";
import { createPostgresFileStoreFactory } from "./postgres-files.js";
import { createPerformanceMonitor } from "./performance.js";
import { createRedisRuntimeFromEnvironment } from "./redis.js";
import { createQueryCache } from "./query-cache.js";

type BackgroundRunner = {
  waitUntil(work: Promise<unknown>): void;
  run(deadline: number): Promise<void>;
  deadline?: () => number;
};
type LeaseContext = { active: boolean; detach?: (work: () => Promise<void>) => void };
export type CoordinatorFailure = "request_deadline" | "state_worker_unavailable" | "unsafe_background_shutdown";

/** A durable, serialized coordinator shared by local Node and Vercel instances. */
export async function createMewaServerWithPostgres(options: MewaServerOptions & {
  connectionString?: string;
  onUnavailable?: (reason: CoordinatorFailure) => void;
  asynchronous?: boolean;
} = {}) {
  if (options.asynchronous ?? process.env.MEWA_ASYNC_STATE === "true") {
    const { createAsyncMewaServerWithPostgres } = await import("./async-postgres-app.js");
    return createAsyncMewaServerWithPostgres(options);
  }
  const connectionString = options.connectionString ?? process.env.MEWA_DATABASE_URL;
  if (!connectionString?.trim()) throw new Error("MEWA_DATABASE_URL is required; Mewa does not use local JSON in its runtime");
  const redis = createRedisRuntimeFromEnvironment();
  const queryCache = options.queryCache ?? createQueryCache(redis);
  let bridge: Awaited<ReturnType<typeof createPostgresStateBridge>>;
  try { bridge = await createPostgresStateBridge(connectionString, { validateFileReferences: !options.fileStoreFactory }); }
  catch (error) { await redis.close(); throw error; }
  const metrics = createPerformanceMonitor({ details: () => ({ redis: redis.metrics(), queryCache: queryCache.metrics() }) });
  let files: Awaited<ReturnType<typeof createPostgresFileStoreFactory>>;
  try { files = await createPostgresFileStoreFactory({ connectionString }); }
  catch (error) { metrics.close(); await redis.close(); await bridge.close(); throw error; }
  const context = new AsyncLocalStorage<LeaseContext>();
  let revision: number | null = null;
  let closed = false;
  let closing = false;
  let held = false;
  let serial = Promise.resolve();
  let queued = 0;
  let runner: BackgroundRunner | undefined;
  const resident = process.env.MEWA_SERVERLESS !== "true" && process.env.VERCEL !== "1";
  let interactiveLease: { pending: Set<Promise<unknown>> } | undefined;
  let core: ReturnType<typeof createMewaServer>;
  let failure: CoordinatorFailure | undefined;
  const unavailable = (reason: CoordinatorFailure) => {
    if (closing || failure) return;
    failure = reason;
    closed = true;
    console.error("Mewa coordinator unavailable", { reason });
    options.onUnavailable?.(reason);
  };
  const checkAvailability = () => {
    if (bridge.isUnavailable()) unavailable("state_worker_unavailable");
    else if (core.isPoisoned()) unavailable("unsafe_background_shutdown");
  };
  const initialDatabase = (): Database => options.auth === false || process.env.MEWA_DEMO_MODE === "true" ? createSeed() : {
    version: 1, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {}, pendingAgentReplies: {},
  };
  const persistDatabase = (database: Database) => {
    if (!context.getStore()?.active || !held || closed) throw new Error("Application mutation attempted outside its PostgreSQL coordinator lease");
    const started = performance.now();
    try { bridge.save(database, revision); }
    finally { metrics.observe("state_save", performance.now() - started); }
    revision = database.revision ?? 0;
  };
  const initializing = { active: true };
  let initializationError: unknown;
  try {
    await bridge.acquire(); held = true;
    if (!options.fileStoreFactory) await bridge.initializeFileReferences();
    await context.run(initializing, async () => {
      const database = await bridge.loadAsync();
      revision = database?.revision ?? null;
      core = createMewaServer({ ...options, queryCache, database: database ?? initialDatabase(), persistDatabase, managedBackground: true, fileStoreFactory: options.fileStoreFactory ?? files,
        detachPlatformRequest: work => {
          const lease = context.getStore();
          if (!lease?.active || !lease.detach) throw new Error("Detached external I/O requires an active HTTP request");
          lease.detach(work);
        },
      });
      // Module initialization must await file checks too: prewarmed Functions
      // can otherwise suspend their sockets before the first HTTP request.
      await core.ready();
    });
  } catch (error) {
    initializationError = error;
  } finally {
    initializing.active = false;
    if (held) { held = false; await bridge.release(); }
  }
  if (initializationError) { metrics.close(); await redis.close(); await files.close(); await bridge.close(); throw initializationError; }

  const runExclusive = <T>(work: () => Promise<T> | T, recover = true): Promise<T> => {
    queued++;
    const queuedAt = performance.now();
    const result = serial.then(async () => {
      metrics.observe("coordinator_queue", performance.now() - queuedAt);
      checkAvailability();
      if (closed || core.isPoisoned()) throw new Error("PostgreSQL coordinator is unavailable");
      await metrics.measure("coordinator_lease", () => bridge.acquire());
      held = true;
      const lease = { active: true };
      const interactive = resident && recover ? { pending: new Set<Promise<unknown>>() } : undefined;
      try {
        return await context.run(lease, async () => {
          // Check while holding the cross-process lease, including for reads.
          // Most requests see the revision we already committed. Avoid loading,
          // cloning and broadcasting the entire history for each of those reads.
          const database = await metrics.measure("state_refresh", () => bridge.loadIfChanged(revision));
          if (database === null) throw new Error("PostgreSQL application state is missing");
          if (database !== undefined) {
            revision = database.revision ?? 0;
            core.refreshDatabase(database);
          }
          if (recover) core.recover();
          // A resident process can serve requests from this same in-memory
          // state while a provider is awaited. Keep the PostgreSQL lease so
          // another coordinator cannot refresh or overwrite that state.
          interactiveLease = interactive;
          try {
            const value = await work();
            if (recover) await core.waitForIdle(runner?.deadline?.() ?? (resident ? Infinity : Date.now() + 270_000));
            return value;
          } finally {
            interactiveLease = undefined;
            // Close admission before draining. Child request contexts must not
            // outlive the lease, including uploads awaiting their file store.
            if (interactive) {
              await Promise.allSettled([...interactive.pending]);
              await core.waitForIdle(runner?.deadline?.() ?? (resident ? Infinity : Date.now() + 270_000));
            }
          }
        });
      } finally {
        lease.active = false; held = false;
        try { await bridge.release(); }
        finally { checkAvailability(); }
      }
    });
    serial = result.then(() => {}, () => {});
    return result.finally(() => { queued--; });
  };

  const runInteractive = <T>(work: () => Promise<T> | T): Promise<T> => {
    const interactive = interactiveLease;
    if (!interactive || closed || core.isPoisoned()) return runExclusive(work, false);
    const requestLease: LeaseContext = { active: true };
    const result = context.run(requestLease, async () => {
      try { return await work(); }
      finally { requestLease.active = false; }
    });
    interactive.pending.add(result);
    void result.finally(() => { interactive.pending.delete(result); }).catch(() => {});
    return result;
  };

  let background: Promise<void> | undefined;
  let foreground: Promise<void> | undefined;
  const runBackground = (deadline: number) => {
    if (background) {
      if (!resident) return background;
      // External document/browser jobs can await I/O for minutes without the
      // coordinator lease. Keep accepting and processing ordinary chat during
      // that wait; coalesce HTTP polls into one serialized core-state pass.
      if (!foreground) {
        const work = context.exit(() => runExclusive(async () => {
          await core.maintenance(deadline);
          await core.waitForIdle(deadline);
        }));
        foreground = work.finally(() => { foreground = undefined; });
      }
      // Callers that explicitly await a full background drain must still wait
      // for the external jobs and their completion delivery.
      return Promise.all([background, foreground]).then(() => {});
    }
    const work = context.exit(() => runner ? runner.run(deadline) : runExclusive(() => {}, true));
    background = work.finally(() => { background = undefined; });
    return background;
  };
  const handle = (req: IncomingMessage, res: ServerResponse) => metrics.request(req, res, () => {
    // Liveness must remain observable while another process owns the database
    // lease. This endpoint deliberately makes no assertion about DB readiness.
    if ((req.method === "GET" || req.method === "HEAD") && req.url?.split("?", 1)[0] === "/api/health") {
      checkAvailability();
      res.writeHead(closed ? 503 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: !closed, version: 1, provider: core.providerMode, check: "liveness" }));
      return;
    }
    const detached: (() => Promise<void>)[] = [];
    const deadline = runner?.deadline?.() ?? (resident ? Infinity : Date.now() + 270_000);
    const invocation = runInteractive(async () => {
      // A socket can close while this request waits for the coordinator. Never
      // dispatch it to Express, where it may no longer emit finish or end.
      if (req.destroyed || res.destroyed) return;
      if (process.env.VERCEL === "1") {
        const value = req.headers["x-real-ip"];
        if (typeof value === "string" && isIP(value)) Object.defineProperty(req, "ip", { value, configurable: true });
      }
      await new Promise<void>((resolve, reject) => {
        let ended = false;
        const timeout = Number.isFinite(deadline) ? setTimeout(() => {
          unavailable("request_deadline");
          reject(new Error("Application request reached its execution deadline"));
        }, Math.max(1, deadline - Date.now())) : undefined;
        const afterResponse = () => {
          if (ended) return;
          ended = true; clearTimeout(timeout);
          resolve();
        };
        context.getStore()!.detach = work => { detached.push(work); afterResponse(); };
        const originalEnd = res.end.bind(res);
        res.end = ((...args: unknown[]) => {
          afterResponse();
          const result = (originalEnd as (...args: unknown[]) => ServerResponse)(...args);
          return result;
        }) as typeof res.end;
        res.once("finish", afterResponse);
        core.app(req as Parameters<typeof core.app>[0], res as Parameters<typeof core.app>[1]);
      });
    }).then(async () => {
      // Authentication captured only primitive owner IDs. No core state may be
      // read or mutated by these external I/O handlers after lease release.
      for (const work of detached) await context.exit(work);
      // A resident scheduler owns maintenance. Read traffic must not amplify
      // task scans, account locks and provider work. Serverless invocations
      // still need their explicitly bounded waitUntil runner.
      if (!resident && !closed) await runBackground(deadline);
    });
    // Keep the complete invocation alive through lease release. Registering
    // only the maintenance promise allows a serverless instance to freeze
    // before PostgreSQL acknowledges the session-level unlock.
    runner?.waitUntil(invocation.catch(() => {}));
    void invocation.catch(() => {
      checkAvailability();
      if (!res.destroyed && !res.headersSent && !res.writableEnded) {
        res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "3" });
        res.end(JSON.stringify({ error: "服务暂时繁忙，请稍后重试", code: "DATABASE_COORDINATOR_UNAVAILABLE" }));
      } else console.error("Mewa bounded coordinator work did not complete");
    });
  });
  core!.httpServer.removeAllListeners("request");
  core!.httpServer.on("request", handle);
  const upgradeHandlers = core!.httpServer.listeners("upgrade");
  core!.httpServer.removeAllListeners("upgrade");
  core!.httpServer.on("upgrade", (req, socket, head) => {
    void runInteractive(() => {
      for (const upgrade of upgradeHandlers) (upgrade as (...args: unknown[]) => void)(req, socket, head);
    }).catch(() => { socket.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\n\r\n"); socket.destroy(); });
  });
  let refreshing = false;
  const readFresh = async () => { await runExclusive(() => {}, false); };
  const socketRefresh = setInterval(() => {
    if (closed || held || refreshing || queued || core.isBusy() || core.connectedClientCount() === 0) return;
    refreshing = true;
    void readFresh().catch(() => {}).finally(() => { refreshing = false; });
  }, 2_000);
  socketRefresh.unref();
  const localMaintenance = process.env.MEWA_SERVERLESS === "true" ? undefined : setInterval(() => {
    // Fatal failures must be noticed even with no traffic or while an old lease
    // is stuck. The resident entry point exits so its supervisor can restart it.
    checkAvailability();
    if (closed || held || queued) return;
    void runBackground(runner?.deadline?.() ?? (resident ? Infinity : Date.now() + 270_000)).catch(() => console.error("Mewa coordinator maintenance is temporarily unavailable"));
  }, 1_000);
  localMaintenance?.unref();
  return {
    ...core!, app: handle, httpServer: core!.httpServer,
    runExclusive, readFresh, runBackground, performanceMetrics: metrics.snapshot, cacheMetrics: queryCache.metrics, redisMetrics: redis.metrics,
    attachBackgroundRunner(value: BackgroundRunner) { runner = value; },
    async close() {
      if (closing) return;
      closing = true;
      closed = true; metrics.close(); clearInterval(socketRefresh); if (localMaintenance) clearInterval(localMaintenance);
      await background?.catch(() => {}); await foreground?.catch(() => {}); await serial; await core.close(); await redis.close(); await files.close(); await bridge.close();
    },
  };
}
