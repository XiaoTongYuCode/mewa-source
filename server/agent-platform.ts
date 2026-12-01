import { createBillingService } from "./billing.js";
import type { AgentStatusActivity } from "../src/agent-status-types.js";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import type { Express } from "express";
import { createCredentialCipher } from "./credential-cipher.js";
import { createReplyProvider, type ProviderConfig } from "./provider.js";
import { createAgentTaskQueue, publicTask, TASK_TOOLS, type TaskSnapshot, type AgentTask } from "./agent-task-queue.js";
import { createGoogleConnector } from "./google-connector.js";
import { createBrowserWorker } from "./browser-worker.js";
import { createDocumentParser, type ResolvedDocumentAttachment } from "./document-parser.js";
import type { PlatformScope, PlatformRouteAuth, PlatformModule, PlatformModuleOptions } from "./agent-platform-types.js";
import { HttpError } from "./http-error.js";
import type { GoogleLoginAuth } from "./google-login.js";
import type { JWTVerifyGetKey } from "jose";
import { createBrowserOperationQueue, type BrowserOperation } from "./browser-operation-queue.js";
import { browserTaskInput, runBrowserTask } from "./browser-task.js";
import { BrowserPolicyError } from "./browser-egress.js";
import { errorResult } from "./browser-tools.js";
import { runtimeRole } from "./runtime-role.js";
import { postgresPoolSize } from "./postgres-pool-config.js";

interface Callbacks {
  snapshot(scope: PlatformScope, task?: { instruction: string; workId?: string }): TaskSnapshot;
  resolveAttachment(scope: PlatformScope, messageId: string): Promise<ResolvedDocumentAttachment>;
  deliver(task: AgentTask): Promise<void>;
  deliverBrowser?(operation: BrowserOperation): Promise<void>;
  authorizeBrowser?(operation: BrowserOperation): boolean;
}
export async function createAgentPlatform(options: { env?: NodeJS.ProcessEnv; provider?: ProviderConfig; googleSigningKey?: JWTVerifyGetKey; browserFactory?: (options: PlatformModuleOptions) => PlatformModule } = {}) {
  const env = options.env ?? process.env;
  const serverless = env.MEWA_SERVERLESS === "true";
  const managedState = env.MEWA_MANAGED_STATE === "true";
  const role = runtimeRole(env.MEWA_RUNTIME_ROLE ?? "");
  const apiOnly = role === "api";
  const connectionString = env.MEWA_DATABASE_URL;
  if (!connectionString) return undefined;
  const cipher = createCredentialCipher(env.MEWA_CREDENTIAL_KEY);
  if (serverless && env.MEWA_BROWSER_ENABLED === "true" && env.MEWA_BROWSER_PROVIDER !== "browserbase") throw new Error("Serverless browser execution requires MEWA_BROWSER_PROVIDER=browserbase; local browsers require a persistent executor");
  const pool = new Pool({ connectionString, max: postgresPoolSize(env, "MEWA_PLATFORM_POOL_MAX", role === "combined" ? 8 : 4, 4), connectionTimeoutMillis: 15000, query_timeout: 15000, statement_timeout: 15000, application_name: "mewa-platform" });
  pool.on("error", () => console.error("Mewa platform database connection error"));
  const billing = createBillingService(pool, env);
  const provider = createReplyProvider(options.provider, billing);
  const tasks = createAgentTaskQueue({ pool, connectionString, provider, env, billing });
  let callbacks: Callbacks | undefined;
  const google = createGoogleConnector({ pool, cipher, env, signingKey: options.googleSigningKey });
  const browser = (options.browserFactory ?? createBrowserWorker)({ pool, cipher, env, billing });
  const browserOperations = createBrowserOperationQueue({ pool, cipher, env, browser, execute: (name, input, scope) =>
    name === "browser_task" ? runBrowserTask(browser, provider, input, scope) : browser.execute(name, input, scope) });
  const documents = createDocumentParser({ pool, cipher, env,
    resolveAttachment: (scope, messageId) => {
      if (!callbacks) throw new HttpError(503, "主服务暂时不可用", "COORDINATOR_UNAVAILABLE");
      return callbacks.resolveAttachment(scope, messageId);
    }, enqueue: id => tasks.enqueueDocument(id),
  });
  const modules = [google, browser, documents];
  let timer: ReturnType<typeof setInterval> | undefined;
  let commerceTimer: ReturnType<typeof setInterval> | undefined;
  let commerceMaintenance: Promise<void> | undefined;
  let commerceController: AbortController | undefined;
  let closing: Promise<void> | undefined;
  let draining = false;
  let closed = false;
  function maintainCommerce() {
    if (closed || serverless || apiOnly || commerceMaintenance || !billing.commerce.enabled) return;
    const controller = new AbortController();
    commerceController = controller;
    commerceMaintenance = billing.commerce.maintenance({ signal: controller.signal })
      .catch(() => { if (!controller.signal.aborted) console.error("Mewa commerce maintenance deferred; durable records will be retried"); })
      .finally(() => { commerceMaintenance = undefined; commerceController = undefined; });
  }
  function startCommerceMaintenance() {
    // Managed runtimes run commerce only after acquiring worker leadership in
    // runPending. Merely booting an API or standby worker must not execute it.
    if (serverless || managedState || apiOnly || closed || commerceTimer || !billing.commerce.enabled) return;
    commerceTimer = setInterval(maintainCommerce, 60000);
    commerceTimer.unref();
    maintainCommerce();
  }
  try { await billing.initialize(); await tasks.initialize(); for (const module of modules) await module.initialize(); await browserOperations.initialize(); }
  catch (error) { await Promise.allSettled([tasks.close(), ...modules.map(module => module.close())]); await pool.end(); throw error; }
  const definitions = (readOnly = false, allowBackgroundStart = false, allowBrowser = false) => [...modules.flatMap(module => module.definitions(module === browser && allowBrowser ? false : readOnly)), ...(readOnly ? TASK_TOOLS.filter(t => ["list_background_tasks", "get_background_task", "read_background_result"].includes(t.function.name) || (allowBackgroundStart && t.function.name === "start_background_task")) : TASK_TOOLS)];
  async function execute(name: string, args: unknown, scope: PlatformScope): Promise<Record<string, unknown>> {
    scope.signal?.throwIfAborted();
    if (name.startsWith("browser_") && name !== "browser_close") await billing.assertFeature(scope.ownerId, "browser");
    if (!definitions(scope.readOnly, scope.allowBackgroundStart === true, !!scope.browserRequest).some(t => t.function.name === name)) throw new HttpError(403, "工具没有授权", "TOOL_UNAVAILABLE");
    if (name === "browser_task" && browser.runTask) {
      if (!callbacks || !scope.browserRequest || scope.browserRequest.parentOperationId) throw new HttpError(403, "浏览器任务需要主人的新请求", "BROWSER_AUTH_REQUIRED");
      let request: ReturnType<typeof browserTaskInput>;
      try { request = browserTaskInput(args); }
      catch (error) { if (error instanceof BrowserPolicyError) return errorResult(error); throw error; }
      const snapshot = callbacks.snapshot(scope);
      const source = snapshot.messages.find(message => message.id === scope.browserRequest!.sourceMessageId && message.senderId === scope.ownerId && !message.deletedAt);
      if (!source) throw new HttpError(403, "浏览器任务原请求已失效", "BROWSER_AUTH_REQUIRED");
      snapshot.source = source;
      const input = { request, snapshot };
      return managedState || serverless ? browserOperations.submit(name, input, scope) : runBrowserTask(browser, provider, input, scope);
    }
    if (browser.definitions().some(t => t.function.name === name) && (managedState || serverless)) return browserOperations.submit(name, args, scope);
    const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
    if (name === "start_background_task") {
      if (!callbacks) throw new Error("Coordinator unavailable");
      const task = await tasks.submit(scope, callbacks.snapshot(scope, { instruction: typeof input.instruction === "string" ? input.instruction : "", workId: scope.taskWorkId }), input.instruction, scope.taskDedupeKey ?? `chat:${scope.runId}`);
      return { task: publicTask(task) };
    }
    if (name === "list_background_tasks") return { tasks: await tasks.list(scope.ownerId, scope.agentId, scope.conversationId) };
    if (name === "read_background_result") return tasks.readResult(args, scope.ownerId, scope.agentId, scope.conversationId);
    if (name === "get_background_task" || name === "cancel_background_task") {
      const id = typeof input.taskId === "string" ? input.taskId : "";
      const task = await tasks.get(id, scope.ownerId, scope.agentId, scope.conversationId);
      if (!task) throw new HttpError(404, "任务不存在", "TASK_NOT_FOUND");
      if (name === "cancel_background_task") return tasks.cancel(id, scope.ownerId, scope.agentId, scope.conversationId);
      return { task: publicTask(task), children: await tasks.children(id, scope.ownerId, scope.agentId), events: await tasks.events(id, scope.ownerId, scope.agentId) };
    }
    for (const module of modules) if (module.definitions(scope.readOnly).some(t => t.function.name === name)) return module.execute(name, args, scope);
    throw new Error("Tool unavailable");
  }
  async function drain() {
    if (apiOnly) return;
    if (draining || closed || !callbacks) return;
    draining = true;
    try {
      for (const task of await tasks.deliveries()) {
        if (closed) break;
        await callbacks.deliver(task); // The coordinator's durable commit must precede the PG delivery acknowledgement.
        await tasks.delivered(task.id);
      }
      if (callbacks.deliverBrowser) for (const operation of await browserOperations.deliveries()) {
        if (closed) break;
        await callbacks.deliverBrowser(operation);
        await browserOperations.delivered(operation.id);
      }
    } catch { /* Persisted results remain pending; retry without invoking the model again. */ }
    finally { draining = false; }
  }
  return {
    pool, tasks, documents, definitions, execute, billing,
    authorizeBrowser(operation: BrowserOperation) { return callbacks?.authorizeBrowser?.(operation) === true; },
    async runBrowserPending(deadline: number, authorize: (operation: BrowserOperation) => Promise<boolean>) {
      if (apiOnly) throw new Error("Background browser execution is disabled for the API role");
      await browser.maintenance?.(deadline);
      return browserOperations.runPending(deadline, authorize);
    },
    async statusActivities(ownerId: string, agentId: string): Promise<AgentStatusActivity[]> {
      const [activities, authorization, proposals, reading, browserWaiting, browserRunning] = await Promise.all([
        tasks.statusActivities(ownerId, agentId),
        pool.query("SELECT id,conversation_id,created_at FROM mewa_google_authorization_requests WHERE owner_id=$1 AND agent_id=$2 AND status='pending' AND expires_at>now() ORDER BY created_at DESC LIMIT 20", [ownerId, agentId]),
        pool.query("SELECT id,status,created_at,started_at FROM mewa_google_proposals WHERE owner_id=$1 AND agent_id=$2 AND ((status IN ('pending','approved') AND expires_at>now()) OR status IN ('executing','uncertain')) ORDER BY created_at DESC LIMIT 20", [ownerId, agentId]),
        pool.query("SELECT DISTINCT d.id,s.conversation_id,d.status,d.created_at,d.updated_at FROM mewa_documents d JOIN mewa_document_sources s ON s.document_id=d.id WHERE d.owner_id=$1 AND s.owner_id=$1 AND s.agent_id=$2 AND d.expires_at>now() AND (d.status IN ('pending','processing') OR d.updated_at>now()-interval '5 minutes') ORDER BY d.created_at DESC LIMIT 20", [ownerId, agentId]),
        pool.query("SELECT id,created_at,updated_at FROM mewa_browser_sessions WHERE owner_id=$1 AND agent_id=$2 AND status='active' AND paused=true AND lease_until>now() ORDER BY created_at DESC LIMIT 20", [ownerId, agentId]),
        pool.query("SELECT id,conversation_id,tool_name,status,created_at,updated_at FROM mewa_browser_operations WHERE owner_id=$1 AND agent_id=$2 AND status IN ('queued','running') AND deadline>now() ORDER BY created_at DESC LIMIT 20", [ownerId, agentId]),
      ]);
      return [...activities,
        ...browserRunning.rows.map(row => ({ id: `browser-operation:${row.id}`, principalId: agentId, conversationId: row.conversation_id, source: 'browser' as const, phase: row.status === 'queued' ? 'queued' as const : 'tool' as const, toolName: row.tool_name, startedAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), tools: [] })),
        ...reading.rows.map(row => ({ id: `document:${row.id}:${row.conversation_id}`, principalId: agentId, conversationId: row.conversation_id, source: 'document' as const, phase: row.status === 'pending' ? 'queued' as const : row.status === 'processing' ? 'tool' as const : row.status === 'failed' ? 'failed' as const : 'completed' as const, ...(row.status === 'processing' ? { toolName: 'read_document' } : {}), startedAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), tools: [] })),
        ...browserWaiting.rows.map(row => ({ id: `browser:${row.id}`, principalId: agentId, conversationId: '', source: 'browser' as const, phase: 'waiting_input' as const, startedAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), tools: [] })),
        ...authorization.rows.map(row => ({ id: `google-auth:${row.id}`, principalId: agentId, conversationId: row.conversation_id, source: 'approval' as const, phase: 'waiting_approval' as const, startedAt: row.created_at.toISOString(), updatedAt: row.created_at.toISOString(), tools: [] })),
        ...proposals.rows.map(row => ({ id: `google-action:${row.id}`, principalId: agentId, conversationId: '', source: 'approval' as const, phase: row.status === 'uncertain' || row.status === 'executing' && Date.now() - row.started_at?.getTime() > 120_000 ? 'blocked' as const : row.status === 'executing' ? 'running' as const : 'waiting_approval' as const, startedAt: row.created_at.toISOString(), updatedAt: (row.started_at ?? row.created_at).toISOString(), tools: [] })),
      ];
    },
    registerAuthentication(app: Express, auth: GoogleLoginAuth) { google.registerAuthentication(app, auth); },
    attach(value: Callbacks) {
      callbacks = value;
      startCommerceMaintenance();
      if (!serverless && !managedState && !apiOnly) { timer = setInterval(() => void drain(), 1000); timer.unref(); void drain(); }
    },
    async runPending(deadline: number, deliver = true) {
      if (apiOnly) throw new Error("Background task execution is disabled for the API role");
      // Payment-provider outages must not consume an agent invocation's deadline.
      maintainCommerce();
      for (const id of await documents.recoverPending()) await tasks.enqueueDocument(id);
      const result = await tasks.runPending({ deadline, processDocument: (id, signal) => documents.process(id, signal) });
      if (deliver) await drain();
      return result;
    },
    drain,
    async startWorkers() {
      if (serverless || apiOnly) return;
      startCommerceMaintenance();
      if (managedState) return;
      if (env.MEWA_AGENT_EMBEDDED_WORKER !== "false") await tasks.startWorkers((id, signal) => documents.process(id, signal));
      for (const id of await documents.recoverPending()) await tasks.enqueueDocument(id);
    },
    register(app: Express, auth: PlatformRouteAuth) {
      for (const module of modules) module.register(app, auth);
      app.get("/api/agent-platform/status", async (req, res) => {
        const owner = auth.actor(req);
        res.json({ enabled: true, modelConfigured: provider.mode === "openai-compatible", embeddedWorker: !serverless && !managedState && env.MEWA_AGENT_EMBEDDED_WORKER !== "false", executionMode: serverless || managedState ? "bounded-invocation" : "persistent-worker", capabilities: (await Promise.all(modules.map(module => module.capabilities(owner.id)))).flat() });
      });
      app.get("/api/agents/:agentId/tasks", async (req, res) => { const scope = auth.assertOwner(req); res.json({ tasks: await tasks.list(scope.ownerId, scope.agentId) }); });
      app.post("/api/agents/:agentId/tasks", async (req, res) => {
        const own = auth.assertOwner(req);
        const scope: PlatformScope = { ...own, conversationId: typeof req.body.conversationId === "string" ? req.body.conversationId : "", runId: randomUUID() };
        if (!callbacks) throw new HttpError(503, "后台任务暂不可用", "PLATFORM_UNAVAILABLE");
        // Validate ownership and select the requested shared chat before persisting anything.
        const snapshot = callbacks.snapshot(scope, { instruction: typeof req.body.instruction === "string" ? req.body.instruction : "" }); scope.conversationId = snapshot.conversation.id;
        const key = typeof req.body.requestId === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(req.body.requestId) ? req.body.requestId : scope.runId;
        res.status(202).json({ task: publicTask(await tasks.submit(scope, snapshot, req.body.instruction, `manual:${scope.agentId}:${key}`)) });
      });
      app.get("/api/agents/:agentId/tasks/:taskId", async (req, res) => {
        const own = auth.assertOwner(req), id = String(req.params.taskId);
        const task = await tasks.get(id, own.ownerId, own.agentId);
        if (!task) throw new HttpError(404, "任务不存在", "TASK_NOT_FOUND");
        res.json({ task: publicTask(task), children: await tasks.children(id, own.ownerId, own.agentId), events: await tasks.events(id, own.ownerId, own.agentId) });
      });
      app.get("/api/agents/:agentId/tasks/:taskId/result", async (req, res) => {
        const own = auth.assertOwner(req);
        if (Object.keys(req.query).some(key => key === "download" || key.startsWith("download["))) {
          if (req.query.download !== "1" || Object.keys(req.query).some(key => !["download", "version"].includes(key)) || req.query.version !== undefined && typeof req.query.version !== "string")
            throw new HttpError(400, "下载参数无效", "TASK_PAGE_INVALID");
          const task = await tasks.get(String(req.params.taskId), own.ownerId, own.agentId);
          if (!task) throw new HttpError(404, "任务不存在", "TASK_NOT_FOUND");
          if (task.result === null) throw new HttpError(409, "任务尚未产生可读取结果", "TASK_RESULT_NOT_READY");
          if (req.query.version !== undefined && req.query.version !== publicTask(task).resultRef!.version)
            throw new HttpError(409, "内容版本已变化，请从新版本重新读取", "TASK_RESULT_VERSION");
          res.set({ "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="task-${task.id}.txt"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
          res.send(task.result);
          return;
        }
        const input = { taskId: String(req.params.taskId), ...(req.query.offset !== undefined ? { offset: Number(req.query.offset) } : {}), ...(req.query.limit !== undefined ? { limit: Number(req.query.limit) } : {}), ...(req.query.version !== undefined ? { version: req.query.version } : {}) };
        res.json(await tasks.readResult(input, own.ownerId, own.agentId));
      });
      app.post("/api/agents/:agentId/tasks/:taskId/cancel", async (req, res) => { const own = auth.assertOwner(req); res.json(await tasks.cancel(String(req.params.taskId), own.ownerId, own.agentId)); });
    },
    close() {
      if (closing) return closing;
      closed = true;
      if (timer) clearInterval(timer);
      if (commerceTimer) clearInterval(commerceTimer);
      commerceController?.abort(new Error("Platform is stopping"));
      closing = (async () => {
        // Stop physical resources immediately; a slow payment provider must not
        // delay aborting browser operations or running agent tasks.
        await Promise.allSettled([browserOperations.close(), tasks.close(), ...modules.map(module => module.close()), commerceMaintenance]);
        while (draining) await new Promise(resolve => setTimeout(resolve, 10));
        await pool.end();
      })();
      return closing;
    },
  };
}
export type AgentPlatform = NonNullable<Awaited<ReturnType<typeof createAgentPlatform>>>;
