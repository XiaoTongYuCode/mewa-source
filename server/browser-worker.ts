import { randomUUID, createHash } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type ElementHandle, type Page, type Download } from "playwright";
import type { Express, Request, Response } from "express";
import type { PlatformModule, PlatformModuleOptions, PlatformRouteAuth, PlatformScope } from "./agent-platform-types.js";
import { BrowserPolicyError, browserPublicUrl, createBrowserEgress } from "./browser-egress.js";
import { createPublicDnsResolver } from "./public-dns.js";

import { PREFIX, MAX_DOWNLOAD, browserDefinitions as definitions, invalid, string, id, object, bounded, errorResult } from "./browser-tools.js";
import { initializeBrowserSchema } from "./browser-session-schema.js";
import { createBrowserbaseWorker } from "./browserbase-worker.js";
const MAX_STATE = 2 * 1024 * 1024;
type Ref = { element: ElementHandle<Element>; fingerprint: string };
interface Session {
  id: string; ownerId: string; agentId: string; browser: Browser; context: BrowserContext; page: Page;
  egress: Awaited<ReturnType<typeof createBrowserEgress>>; refs: Map<string, Ref>; revision: number;
  createdAt: number; touchedAt: number; leaseUntil: number; paused: boolean; persist: boolean; busy: boolean; closing?: Promise<void>; deadline?: ReturnType<typeof setTimeout>;
}
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");
async function boundedState(context: BrowserContext) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([context.storageState({ indexedDB: true }), new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new BrowserPolicyError("STATE_TIMEOUT", "保存网站登录状态超时。")), 5000);
  })]); } finally { if (timeout) clearTimeout(timeout); }
}

/** Browser resources exist only while a task uses them; identity/state reside in PostgreSQL. */
export interface BrowserWorkerOptions extends PlatformModuleOptions {
  /** Trusted dependency injection for integration tests; never sourced from model or HTTP input. */
  launch?: typeof chromium.launch;
}
export function createBrowserWorker(options: BrowserWorkerOptions): PlatformModule {
  const env = options.env ?? process.env;
  const provider = env.MEWA_BROWSER_PROVIDER || "local";
  if (!["local", "browserbase"].includes(provider)) throw new Error("MEWA_BROWSER_PROVIDER must be local or browserbase");
  if (provider === "browserbase") return createBrowserbaseWorker(options);
  const enabled = env.MEWA_BROWSER_ENABLED === "true";
  const resolveAddress = createPublicDnsResolver({ mode: env.MEWA_BROWSER_DNS_MODE, servers: env.MEWA_BROWSER_DNS_SERVERS });
  const maxSessions = bounded(env.MEWA_BROWSER_MAX_SESSIONS, 2, 1, 16);
  const idleMs = bounded(env.MEWA_BROWSER_IDLE_SECONDS, 300, 30, 3600) * 1000;
  const lifetimeMs = bounded(env.MEWA_BROWSER_LIFETIME_SECONDS, 1800, 60, 7200) * 1000;
  const instanceId = randomUUID();
  const sessions = new Map<string, Session>();
  const opening = new Set<Promise<Record<string, unknown>>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closing = false;
  let sweeping = false;
  const purpose = (session: Pick<Session, "id" | "ownerId" | "agentId">) => `browser-state:${session.ownerId}:${session.agentId}:${session.id}`;
  async function invalidate(session: Session) {
    const old = [...session.refs.values()]; session.refs.clear(); session.revision++;
    await Promise.allSettled(old.map(ref => ref.element.dispose()));
  }
  async function persist(session: Session) {
    if (!session.persist || session.context.pages().length === 0) return;
    const state = await boundedState(session.context);
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE) throw new BrowserPolicyError("STATE_TOO_LARGE", "网站登录状态超过 2 MiB 保存限制。");
    await options.pool.query("UPDATE mewa_browser_sessions SET state_cipher=$2, updated_at=now() WHERE id=$1 AND persist=true", [session.id, options.cipher.seal(state, purpose(session))]);
  }
  async function closeSession(session: Session, failed = false) {
    if (session.closing) return session.closing;
    session.closing = (async () => {
      try { await persist(session); } catch { /* Resource release must not depend on saving state. */ }
      await invalidate(session);
      const closed = await session.browser.close().then(() => true, () => false);
      if (closed && session.deadline) clearTimeout(session.deadline);
      await session.egress.close(); sessions.delete(session.id);
      if (closed) await options.billing?.finishBrowser(session.ownerId, session.id, failed).catch(() => console.error("Browser usage receipt pending reconciliation"));
      await options.pool.query("UPDATE mewa_browser_sessions SET status='closed', updated_at=now(), lease_until=now() WHERE id=$1", [session.id]);
    })();
    return session.closing;
  }
  function getSession(sessionId: unknown, ownerId: string, agentId?: string) {
    const session = sessions.get(id(sessionId));
    if (!session || session.ownerId !== ownerId || (agentId && session.agentId !== agentId) || session.closing) throw new BrowserPolicyError("NOT_FOUND", "浏览器会话不存在或已关闭。");
    if (Date.now() > session.leaseUntil || Date.now() - session.createdAt > lifetimeMs || Date.now() - session.touchedAt > idleMs) {
      void closeSession(session, true).catch(() => {}); throw new BrowserPolicyError("SESSION_EXPIRED", "浏览器会话已过期，请重新打开。");
    }
    return session;
  }
  async function snapshot(session: Session) {
    await invalidate(session);
    const elements: { ref: string; tag: string; role: string | null; name: string; type: string | null }[] = [];
    for (const frame of session.page.frames().slice(0, 12)) {
      const candidates = frame.locator('a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[contenteditable="true"]');
      const count = Math.min(await candidates.count(), 150);
      for (let index = 0; index < count && elements.length < 100; index++) {
        const element = await candidates.nth(index).elementHandle();
        if (!element) continue;
        if (!await element.isVisible().catch(() => false)) { await element.dispose(); continue; }
        const descriptor = await element.evaluate(node => ({ tag: (node as Element).tagName.toLowerCase(), role: (node as Element).getAttribute("role"), type: (node as Element).getAttribute("type"),
          name: ((node as Element).getAttribute("aria-label") || (node as Element).getAttribute("placeholder") || (node as HTMLInputElement).labels?.[0]?.textContent || node.textContent || "").trim().slice(0, 160), html: (node as Element).outerHTML })).catch(() => null);
        if (!descriptor) { await element.dispose(); continue; }
        const ref = `r${session.revision}-${elements.length + 1}`;
        session.refs.set(ref, { element: element as ElementHandle<Element>, fingerprint: fingerprint(descriptor.html) });
        const { html: _html, ...safe } = descriptor; elements.push({ ref, ...safe });
      }
    }
    const text = (await session.page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(0, 20000);
    const url = session.page.url();
    await options.pool.query("UPDATE mewa_browser_sessions SET url=$2, updated_at=now() WHERE id=$1", [session.id, url]);
    return { sessionId: session.id, url, title: await session.page.title(), text, elements, untrusted: true,
      screenshotUrl: `${PREFIX}/${session.id}/screenshot`, previewUrl: `${PREFIX}/${session.id}/screenshot`, paused: session.paused, persist: session.persist };
  }
  async function captureScreenshot(session: Session) {
    const png = await session.page.screenshot({ type: "png", timeout: 10000 });
    await options.pool.query("UPDATE mewa_browser_sessions SET preview=$2, updated_at=now() WHERE id=$1", [session.id, png]);
    return png;
  }
  async function getRef(session: Session, value: unknown): Promise<ElementHandle<Element>> {
    const ref = session.refs.get(string(value, 80));
    if (!ref || !await ref.element.evaluate(node => node.isConnected).catch(() => false)
      || fingerprint(await ref.element.evaluate(node => node.outerHTML).catch(() => "")) !== ref.fingerprint) {
      throw new BrowserPolicyError("STALE_REF", "页面元素已变化，请先调用 browser_snapshot 获取新引用。");
    }
    return ref.element;
  }
  async function saveDownload(session: Session, download: Download) {
    const filename = download.suggestedFilename().replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 180) || "download";
    const chunks: Buffer[] = []; let bytes = 0;
    const stream = await download.createReadStream();
    try {
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > MAX_DOWNLOAD) { await download.cancel(); throw new BrowserPolicyError("DOWNLOAD_TOO_LARGE", "下载文件超过 10 MiB 限制。"); }
        chunks.push(Buffer.from(chunk));
      }
      if (await download.failure()) throw new BrowserPolicyError("DOWNLOAD_FAILED", "文件下载未完成。");
      const downloadId = randomUUID();
      await options.pool.query("INSERT INTO mewa_browser_downloads(id,session_id,owner_id,agent_id,filename,content) VALUES($1,$2,$3,$4,$5,$6)",
        [downloadId, session.id, session.ownerId, session.agentId, filename, Buffer.concat(chunks)]);
      return { downloadId, filename, bytes, downloadUrl: `${PREFIX}/downloads/${downloadId}`, untrusted: true };
    } finally { await download.delete().catch(() => {}); }
  }
  async function open(args: Record<string, unknown>, scope: PlatformScope) {
    const limit = (await options.billing?.assertFeature(scope.ownerId, "browser"))?.browserConcurrency ?? 1;
    const url = browserPublicUrl(string(args.url)).href;
    if (closing || scope.signal?.aborted) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。");
    let storageState: Awaited<ReturnType<BrowserContext["storageState"]>> | undefined;
    if (args.restoreSessionId !== undefined) {
      const rows = await options.pool.query("SELECT id,owner_id,agent_id,state_cipher FROM mewa_browser_sessions WHERE id=$1 AND owner_id=$2 AND agent_id=$3 AND persist=true AND state_cipher IS NOT NULL", [id(args.restoreSessionId), scope.ownerId, scope.agentId]);
      if (!rows.rowCount) throw new BrowserPolicyError("NOT_FOUND", "没有此 Agent 可使用的已授权浏览器登录态。");
      const row = rows.rows[0]; storageState = options.cipher.open(row.state_cipher, purpose({ id: row.id, ownerId: scope.ownerId, agentId: scope.agentId }));
    }
    const sessionId = randomUUID(); const reservedAt = Date.now();
    const client = await options.pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(77201327)");
      await client.query("UPDATE mewa_browser_sessions SET status='closed',transport_cipher=NULL,refs_cipher=NULL,preview=NULL WHERE status IN ('active','closing') AND lease_until < now()");
      const counts = await client.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE owner_id=$1)::int AS owned FROM mewa_browser_sessions WHERE status IN ('active','closing')", [scope.ownerId]);
      if (counts.rows[0].total >= maxSessions || counts.rows[0].owned >= limit) throw new BrowserPolicyError("BROWSER_BUSY", "浏览器执行槽或套餐并发已满，请关闭旧会话后重试。");
      await client.query("INSERT INTO mewa_browser_sessions(id,owner_id,agent_id,instance_id,status,url,lease_until) VALUES($1,$2,$3,$4,'active',$5,now()+interval '90 seconds')", [sessionId, scope.ownerId, scope.agentId, instanceId, url]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    let browser: Browser | undefined; let egress: Awaited<ReturnType<typeof createBrowserEgress>> | undefined;
    let session: Session | undefined;
    let meter: Awaited<ReturnType<NonNullable<typeof options.billing>["begin"]>> | undefined;
    let launchAttempted = false;
    let resourceDeadline: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { if (session) void closeSession(session, true).catch(() => {}); else if (browser) void browser.close().catch(() => {}); };
    scope.signal?.addEventListener("abort", abort, { once: true });
    try {
      if (scope.signal?.aborted || closing) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。");
      meter = await options.billing?.begin({ ownerId: scope.ownerId, agentId: scope.agentId, conversationId: scope.conversationId, runId: scope.runId, source: "browser" }, "browser", null, `browser:${sessionId}`, { quantity: lifetimeMs / 1000 + 35 });
      egress = await createBrowserEgress(resolveAddress);
      if (scope.signal?.aborted || closing) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。");
      launchAttempted = true;
      browser = await (options.launch ?? chromium.launch.bind(chromium))({ headless: true, chromiumSandbox: true, timeout: 30000, ...(env.MEWA_BROWSER_EXECUTABLE_PATH ? { executablePath: env.MEWA_BROWSER_EXECUTABLE_PATH } : {}), proxy: egress.proxy,
        env: Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && ["HOME", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "FONTCONFIG_PATH", "PLAYWRIGHT_BROWSERS_PATH", "SYSTEMROOT", "WINDIR"].includes(key))) as Record<string, string>,
        args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--disable-background-networking", "--disable-extensions"] });
      // Bound resource life before context/page setup as well as during work.
      resourceDeadline = setTimeout(() => {
        void browser?.close().catch(() => {});
        if (session) void closeSession(session, true).catch(() => {});
      }, Math.max(1, reservedAt + lifetimeMs + 30_000 - Date.now()));
      resourceDeadline.unref();
      if (scope.signal?.aborted || closing) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。");
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block", acceptDownloads: true, storageState, permissions: [] });
      context.setDefaultTimeout(12000); context.setDefaultNavigationTimeout(25000);
      await context.route("**/*", async route => {
        try { browserPublicUrl(route.request().url()); await route.continue(); } catch { await route.abort("blockedbyclient").catch(() => {}); }
      });
      await context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "Mewa network policy" }));
      const page = await context.newPage();
      page.on("dialog", dialog => { void dialog.dismiss().catch(() => {}); });
      page.on("popup", popup => { void popup.close().catch(() => {}); });
      session = { id: sessionId, ownerId: scope.ownerId, agentId: scope.agentId, browser, context, page, egress, refs: new Map(), revision: 0,
        createdAt: Date.now(), touchedAt: Date.now(), leaseUntil: reservedAt + 90000, paused: false, persist: false, busy: true };
      session.deadline = resourceDeadline;
      sessions.set(sessionId, session);
      browser.on("disconnected", () => { if (session && !session.closing) void closeSession(session, true).catch(() => {}); });
      await page.goto(url, { waitUntil: "domcontentloaded" });
      if (scope.signal?.aborted) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。");
      return await snapshot(session);
    } catch (error) {
      if (session) await closeSession(session, true).catch(() => {});
      else {
        const released = browser ? await browser.close().then(() => true, () => false) : false;
        if (released && resourceDeadline) clearTimeout(resourceDeadline);
        if (released) await options.billing?.finishBrowser(scope.ownerId, sessionId, true).catch(() => console.error("Browser usage receipt pending reconciliation"));
        else if (!launchAttempted) await meter?.finish({ failed: true, notStarted: true }).catch(() => console.error("Browser usage receipt pending reconciliation"));
        await egress?.close(); await options.pool.query("UPDATE mewa_browser_sessions SET status='closed', lease_until=now() WHERE id=$1", [sessionId]); }
      throw error;
    } finally { scope.signal?.removeEventListener("abort", abort); if (session) session.busy = false; }
  }
  async function runWithSession<T>(session: Session, signal: AbortSignal | undefined, operation: () => Promise<T>, human = false) {
    if (session.busy) throw new BrowserPolicyError("SESSION_BUSY", "浏览器正在执行其他操作，请稍后重试。");
    if (!human && session.paused) throw new BrowserPolicyError("HUMAN_TAKEOVER", "用户正在接管浏览器，恢复后才能继续自动操作。");
    if (signal?.aborted) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。");
    session.busy = true; session.touchedAt = Date.now();
    const abort = () => { void closeSession(session, true).catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    try { const result = await operation(); if (signal?.aborted) throw new BrowserPolicyError("CANCELLED", "浏览器任务已取消。"); await persist(session); return result; }
    finally { session.busy = false; signal?.removeEventListener("abort", abort); }
  }
  async function execute(name: string, input: unknown, scope: PlatformScope): Promise<Record<string, unknown>> {
    try {
      if (!enabled || scope.readOnly || !definitions.some(item => item.function.name === name)) throw new BrowserPolicyError("UNAVAILABLE", "当前任务未启用交互浏览器。");
      const def = definitions.find(item => item.function.name === name)!;
      const args = object(input, Object.keys(def.function.parameters.properties as object));
      if (name === "browser_open") {
        const task = open(args, scope); opening.add(task);
        try { return await task; } finally { opening.delete(task); }
      }
      if (name !== "browser_close") await options.billing?.assertFeature(scope.ownerId, "browser");
      const session = getSession(args.sessionId, scope.ownerId, scope.agentId);
      if (session.paused) throw new BrowserPolicyError("HUMAN_TAKEOVER", "用户正在接管浏览器，恢复后才能继续自动操作。");
      if (name === "browser_close") { await closeSession(session); return { closed: true, sessionId: session.id }; }
      return await runWithSession(session, scope.signal, async () => {
        if (name === "browser_snapshot") return snapshot(session);
        if (name === "browser_screenshot") {
          await captureScreenshot(session);
          return { sessionId: session.id, screenshotUrl: `${PREFIX}/${session.id}/screenshot`, width: 1280, height: 800 };
        }
        if (name === "browser_scroll") {
          if (!Number.isInteger(args.deltaY) || Math.abs(args.deltaY as number) > 2000) throw invalid();
          await invalidate(session); await session.page.mouse.wheel(0, args.deltaY as number); return snapshot(session);
        }
        const element = await getRef(session, args.ref);
        // Remove references first, but retain this one handle until the action finishes.
        const retained = [...session.refs.values()].filter(ref => ref.element !== element); session.refs.clear(); session.revision++;
        await Promise.allSettled(retained.map(ref => ref.element.dispose()));
        try {
          if (name === "browser_fill") {
            if (typeof args.value !== "string" || args.value.length > 10000) throw invalid();
            await element.fill(args.value);
          } else if (name === "browser_download") {
            const downloading = session.page.waitForEvent("download", { timeout: 25000 });
            const [download] = await Promise.all([downloading, element.click()]);
            return { sessionId: session.id, ...await saveDownload(session, download) };
          } else await element.click();
          return snapshot(session);
        } finally { await element.dispose().catch(() => {}); }
      });
    } catch (error) { return scope.signal?.aborted ? { error: "浏览器任务已取消。", code: "CANCELLED" } : errorResult(error); }
  }
  function register(app: Express, auth: PlatformRouteAuth) {
    const route = (handler: (req: Request, res: Response, ownerId: string) => Promise<void>) => async (req: Request, res: Response) => {
      const fail = (error: unknown) => {
        if (error instanceof BrowserPolicyError) res.status(error.code === "NOT_FOUND" ? 404 : error.code === "SESSION_BUSY" ? 409 : 400).json(errorResult(error));
        else if (error && typeof error === "object" && "status" in error) res.status(Number(error.status)).json({ error: "请求未获授权。" });
        else res.status(500).json(errorResult(error));
      };
      try { const ownerId = auth.actor(req).id;
        const work = () => handler(req, res, ownerId).catch(fail);
        if (auth.detach) auth.detach(work); else await work();
      }
      catch (error) { fail(error); }
    };
    app.get(PREFIX, route(async (_req, res, ownerId) => {
      const rows = await options.pool.query("SELECT id,agent_id AS \"agentId\",status,url,paused,persist,created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM mewa_browser_sessions WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 30", [ownerId]);
      res.setHeader("Cache-Control", "private, no-store");
      res.json({ enabled, maxSessions, sessions: rows.rows.map(row => ({ ...row, activeHere: sessions.has(row.id), screenshotUrl: `${PREFIX}/${row.id}/screenshot` })) });
    }));
    app.get(`${PREFIX}/downloads/:downloadId`, route(async (req, res, ownerId) => {
      const rows = await options.pool.query("SELECT filename,content FROM mewa_browser_downloads WHERE id=$1 AND owner_id=$2 AND created_at > now()-interval '7 days'", [id(req.params.downloadId), ownerId]);
      if (!rows.rowCount) throw new BrowserPolicyError("NOT_FOUND", "下载文件不存在或已过期。");
      res.set({ "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(rows.rows[0].filename)}` }).send(rows.rows[0].content);
    }));
    app.get(`${PREFIX}/:sessionId/screenshot`, route(async (req, res, ownerId) => {
      const sessionId = id(req.params.sessionId);
      const active = sessions.get(sessionId);
      // Explicit screenshots survive closing the live page, just as they do for
      // the remote provider. Retain owner checks and the seven-day lifetime.
      let png: Buffer | undefined;
      if (active && !active.closing) {
        const session = getSession(sessionId, ownerId);
        png = await runWithSession(session, undefined, () => captureScreenshot(session), true);
      } else {
        const row = (await options.pool.query("SELECT preview FROM mewa_browser_sessions WHERE id=$1 AND owner_id=$2 AND provider='local' AND updated_at>now()-interval '7 days'", [sessionId, ownerId])).rows[0];
        png = row?.preview;
      }
      if (!png) throw new BrowserPolicyError("NOT_FOUND", "浏览器截图不存在或已过期。");
      res.set({ "Content-Type": "image/png", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" }).send(png);
    }));
    app.post(`${PREFIX}/:sessionId/actions`, route(async (req, res, ownerId) => {
      const args = object(req.body, ["action", "x", "y", "text", "key", "deltaY", "url", "enabled"]);
      const session = getSession(req.params.sessionId, ownerId); const action = string(args.action, 30);
      if (action !== "close") await options.billing?.assertFeature(ownerId, "browser");
      if (action === "close") { await closeSession(session); res.json({ closed: true }); return; }
      const result = await runWithSession(session, undefined, async () => {
        if (action === "takeover" || action === "resume") {
          session.paused = action === "takeover"; await invalidate(session);
          await options.pool.query("UPDATE mewa_browser_sessions SET paused=$2, updated_at=now() WHERE id=$1", [session.id, session.paused]);
          return { sessionId: session.id, paused: session.paused };
        }
        if (action === "persist") {
          if (typeof args.enabled !== "boolean") throw invalid(); session.persist = args.enabled;
          await options.pool.query("UPDATE mewa_browser_sessions SET persist=$2,state_cipher=CASE WHEN $2 THEN state_cipher ELSE NULL END,updated_at=now() WHERE id=$1", [session.id, session.persist]);
          return { sessionId: session.id, persist: session.persist };
        }
        if (!session.paused) throw new BrowserPolicyError("TAKEOVER_REQUIRED", "请先接管浏览器，再进行人工操作。");
        await invalidate(session);
        if (action === "click") {
          if (![args.x, args.y].every(Number.isFinite) || Number(args.x) < 0 || Number(args.x) > 1280 || Number(args.y) < 0 || Number(args.y) > 800) throw invalid();
          await session.page.mouse.click(Number(args.x), Number(args.y));
        } else if (action === "type") {
          if (typeof args.text !== "string" || args.text.length > 10000) throw invalid(); await session.page.keyboard.insertText(args.text);
        } else if (action === "key") {
          if (!["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ControlOrMeta+A"].includes(String(args.key))) throw invalid(); await session.page.keyboard.press(String(args.key));
        } else if (action === "scroll") {
          if (!Number.isInteger(args.deltaY) || Math.abs(Number(args.deltaY)) > 2000) throw invalid(); await session.page.mouse.wheel(0, Number(args.deltaY));
        } else if (action === "navigate") await session.page.goto(browserPublicUrl(string(args.url)).href, { waitUntil: "domcontentloaded" });
        else throw invalid();
        return { sessionId: session.id, paused: true, screenshotUrl: `${PREFIX}/${session.id}/screenshot`, url: session.page.url() };
      }, true);
      res.json(result);
    }));
  }
  return {
    async initialize() {
      await initializeBrowserSchema(options.pool);
      timer = setInterval(() => { if (sweeping) return; sweeping = true; void (async () => {
        for (const session of sessions.values()) {
          if (Date.now() - session.createdAt > lifetimeMs || Date.now() - session.touchedAt > idleMs) await closeSession(session);
        }
        const renewed = await options.pool.query<{ id: string; lease_until: Date }>("UPDATE mewa_browser_sessions SET lease_until=now()+interval '90 seconds' WHERE instance_id=$1 AND status='active' AND lease_until>now() RETURNING id,lease_until", [instanceId]);
        const leases = new Map(renewed.rows.map(row => [row.id, row.lease_until.getTime()]));
        for (const session of sessions.values()) {
          const until = leases.get(session.id);
          if (until) session.leaseUntil = until;
          else await closeSession(session);
        }
        await options.pool.query("UPDATE mewa_browser_sessions SET status='closed' WHERE provider='local' AND status='active' AND lease_until < now()");
        await options.pool.query("DELETE FROM mewa_browser_downloads WHERE created_at < now()-interval '7 days'");
        await options.pool.query("UPDATE mewa_browser_sessions SET preview=NULL WHERE provider='local' AND preview IS NOT NULL AND updated_at<now()-interval '7 days'");
      })().catch(() => { // Losing the database lease fails closed; do not leave unaccounted browsers running.
        for (const session of sessions.values()) void closeSession(session, true).catch(() => {});
      }).finally(() => { sweeping = false; }); }, 15000); timer.unref();
    },
    definitions: readOnly => enabled && !readOnly ? definitions : [],
    async capabilities() { return [{ name: "interactive_browser", label: "交互浏览器", description: "按任务启动 Playwright 浏览器，可读取、操作网页、截图下载和人工接管。", available: enabled, ...(enabled ? {} : { reason: "需要启用 MEWA_BROWSER_ENABLED 并安装 Chromium。" }), execution: "shared" }]; },
    execute, register,
    async close() {
      closing = true; if (timer) clearInterval(timer);
      await Promise.allSettled([...sessions.values()].map(session => closeSession(session)));
      await Promise.allSettled([...opening]);
      await Promise.allSettled([...sessions.values()].map(session => closeSession(session)));
    },
  };
}
