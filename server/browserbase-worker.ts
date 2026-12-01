import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type Page, type BrowserContext } from "playwright";
import type { PlatformModule, PlatformModuleOptions, PlatformScope } from "./agent-platform-types.js";
import { BrowserPolicyError, browserPublicUrl, resolveBrowserAddress } from "./browser-egress.js";
import { createPublicDnsResolver, type PublicDnsResolver } from "./public-dns.js";
import { browserbaseConnectUrl, createBrowserbaseClient, type BrowserbaseClient } from "./browserbase-client.js";
import { BROWSER_TASK_TOOL, browserTaskError } from "./browser-task.js";
import { initializeBrowserSchema } from "./browser-session-schema.js";
import { PREFIX, MAX_DOWNLOAD, browserDefinitions, bounded, errorResult, id, invalid, object, string } from "./browser-tools.js";

const SELECTOR = 'a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[contenteditable="true"]';
const ATTRIBUTE = "data-mewa-browser-ref";
type SavedRef = { frame: number; frameUrl: string; fingerprint: string };

interface Row {
  id: string; owner_id: string; agent_id: string; remote_id: string | null;
  transport_cipher: string | null; refs_cipher: string | null; status: string; url: string;
  created_at: Date; touched_at: Date; lease_until: Date;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const purpose = (row: Pick<Row, "id" | "owner_id" | "agent_id">, kind: string) => `browserbase:${kind}:${row.owner_id}:${row.agent_id}:${row.id}`;
export interface BrowserbaseWorkerOptions extends PlatformModuleOptions {
  /** Trusted test seams, never configurable by HTTP/model input. */
  browserbase?: BrowserbaseClient;
  connect?: typeof chromium.connectOverCDP;
  resolveAddress?: PublicDnsResolver;
}

/** A task holds one CDP connection; no live page or connection credentials survive it. */
export function createBrowserbaseWorker(options: BrowserbaseWorkerOptions): PlatformModule {
  const env = options.env ?? process.env;
  const api = options.browserbase ?? createBrowserbaseClient(env);
  const enabled = env.MEWA_BROWSER_ENABLED === "true" && api.configured;
  const instanceId = randomUUID();
  const lifetime = bounded(env.MEWA_BROWSER_LIFETIME_SECONDS, 900, 60, 7200);

  const maxSessions = bounded(env.MEWA_BROWSER_MAX_SESSIONS, 2, 1, 16);
  const resolver = options.resolveAddress ?? createPublicDnsResolver({ mode: env.MEWA_BROWSER_DNS_MODE, servers: env.MEWA_BROWSER_DNS_SERVERS });
  const active = new Set<AbortController>();
  let closing = false;
  const definitions = browserDefinitions.map(def => ({ ...def, function: { ...def.function,
    description: def.function.name === "browser_open" ? "在当前任务的同一个临时浏览器中打开公共网页。再次调用仅导航当前页面，不创建其他会话。返回会话 ID；任务结束自动关闭，不能留到下一轮。不支持人工接管或保存登录状态。"
      : def.function.description.replace(/，用于预览或人工接管/, "，用于只读预览").replace(/只有用户明确启用的登录态才会加密保存。/, "当前不会保存网站登录状态。").replace(/登录请用户接管。/, "遇到登录要求时说明本任务不支持人工接管。"),
    parameters: def.function.name === "browser_open" ? { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false } : def.function.parameters,
  } }));
  async function release(row: Row, failed?: boolean) {
    // Retain failed releases for later reconciliation instead of forgetting a billable session.
    await options.pool.query("UPDATE mewa_browser_sessions SET status='closing',refs_cipher=NULL,transport_cipher=NULL WHERE id=$1", [row.id]);
    if (row.remote_id) await api.release(row.remote_id);
    if (row.remote_id && failed !== undefined) await options.billing?.finishBrowser(row.owner_id, row.id, failed).catch(() => console.error("Browser usage receipt pending reconciliation"));
    await options.pool.query("UPDATE mewa_browser_sessions SET status='closed',transport_cipher=NULL,lease_until=now(),updated_at=now() WHERE id=$1", [row.id]);
  }
  async function locked<T>(sessionId: string, work: () => Promise<T>, controller?: AbortController): Promise<T> {
    const client = await options.pool.connect(); const key = `mewa-browser:${sessionId}`;
    let acquired = false, broken = false;
    const lost = () => { broken = true; controller?.abort(); }; client.on("error", lost);
    try {
      acquired = (await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [key])).rows[0].locked;
      if (!acquired) throw new BrowserPolicyError("SESSION_BUSY", "浏览器正在执行其他操作，请稍后重试。");
      return await work();
    } finally {
      client.off("error", lost);
      if (acquired && !broken) { try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]); } catch { broken = true; } }
      client.release(broken);
    }
  }
  async function reap(deadline = Date.now() + 25_000) {
    const expired = await options.pool.query<Row>(`SELECT * FROM mewa_browser_sessions WHERE provider='browserbase'
      AND (status='closing' OR status='active') LIMIT 16`);
    for (const row of expired.rows) {
      if (Date.now() >= deadline) break;
      await locked(row.id, async () => {
        const current = (await options.pool.query<Row>(`SELECT * FROM mewa_browser_sessions WHERE id=$1 AND
          (status='closing' OR status='active')`, [row.id])).rows[0];
        if (!current) return;
        if (current.lease_until.getTime() <= Date.now()) {
          // The provider hard timeout confirms the end, even if reconciliation runs much later.
          // Keep the row retryable if receipt persistence fails.
          if (current.remote_id) await options.billing?.finishBrowser(current.owner_id, current.id, true, current.lease_until.getTime());
          await options.pool.query("UPDATE mewa_browser_sessions SET status='closed',transport_cipher=NULL,refs_cipher=NULL,preview=NULL WHERE id=$1", [row.id]);
        } else if (current.remote_id && Date.now() + 20_000 <= deadline) await release(current, true);
      }).catch(() => {});
    }
  }
  async function reserve(url: string, scope: PlatformScope) {
    const limit = (await options.billing?.assertFeature(scope.ownerId, "browser"))?.browserConcurrency ?? 1;
    await reap();
    const client = await options.pool.connect();
    try {
      await client.query("BEGIN"); await client.query("SELECT pg_advisory_xact_lock(77201327)");
      await client.query("UPDATE mewa_browser_sessions SET status='closed' WHERE provider='local' AND status='active' AND lease_until<=now()");
      const counts = (await client.query("SELECT count(*)::int total,count(*) FILTER(WHERE owner_id=$1)::int owned FROM mewa_browser_sessions WHERE status IN ('active','closing')", [scope.ownerId])).rows[0];
      if (counts.total >= maxSessions || counts.owned >= limit) throw new BrowserPolicyError("BROWSER_BUSY", "浏览器执行槽或套餐并发已满，请等待当前任务结束。");
      const row = (await client.query<Row>(`INSERT INTO mewa_browser_sessions(id,owner_id,agent_id,instance_id,status,url,lease_until,provider)
        VALUES($1,$2,$3,$4,'active',$5,now()+$6::int*interval '1 second','browserbase') RETURNING *`, [randomUUID(), scope.ownerId, scope.agentId, instanceId, url, lifetime + 30])).rows[0];
      await client.query("COMMIT"); return row;
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  async function configure(context: BrowserContext, page: Page) {
    context.setDefaultTimeout(12_000); context.setDefaultNavigationTimeout(25_000);
    await context.route("**/*", async route => {
      try { await resolveBrowserAddress(browserPublicUrl(route.request().url()), resolver); await route.continue(); }
      catch { await route.abort("blockedbyclient").catch(() => {}); }
    });
    await context.routeWebSocket("**/*", socket => socket.close({ code: 1008, reason: "Mewa network policy" }));
    page.on("dialog", dialog => { void dialog.dismiss().catch(() => {}); });
    page.on("popup", popup => { void popup.close().catch(() => {}); });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "downloads", eventsEnabled: true });
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    return cdp;
  }
  async function clearRefs(row: Row, page: Page) {
    await options.pool.query("UPDATE mewa_browser_sessions SET refs_cipher=NULL WHERE id=$1", [row.id]); row.refs_cipher = null;
    for (const frame of page.frames()) await frame.locator(`[${ATTRIBUTE}]`).evaluateAll((nodes, attribute) => nodes.forEach(node => node.removeAttribute(attribute)), ATTRIBUTE).catch(() => {});
  }
  async function snapshot(row: Row, page: Page) {
    await clearRefs(row, page);
    // Screenshot caret handling can normalize an input's style attribute. Hash
    // elements afterwards so our own preview does not invalidate their refs.
    const preview = await page.screenshot({ type: "png", timeout: 10_000 });
    const refs: Record<string, SavedRef> = {};
    const elements: Record<string, unknown>[] = [];
    for (const [frameIndex, frame] of page.frames().slice(0, 12).entries()) {
      if (frame.isDetached() || elements.length >= 100) continue;
      // One round trip per frame, rather than two per candidate over remote CDP.
      // Bound candidates/output as before; hidden elements never receive refs.
      const values = await frame.locator(SELECTOR).evaluateAll((nodes, { attribute, ids, limit }) => {
        const visible = nodes.slice(0, 150).filter(node => {
          const style = getComputedStyle(node), rect = node.getBoundingClientRect();
          return style.visibility === "visible" && rect.width > 0 && rect.height > 0;
        }).slice(0, limit);
        visible.forEach((node, index) => node.setAttribute(attribute, ids[index]));
        // Hash after assigning every ref, including refs on nested elements.
        return visible.map((node, index) => ({ ref: ids[index], tag: node.tagName.toLowerCase().slice(0, 64),
          role: node.getAttribute("role")?.slice(0, 64), type: node.getAttribute("type")?.slice(0, 64),
          name: (node.getAttribute("aria-label") || node.getAttribute("placeholder") || (node as HTMLInputElement).labels?.[0]?.textContent || node.textContent || "").trim().slice(0, 160), html: node.outerHTML }));
      }, { attribute: ATTRIBUTE, ids: Array.from({ length: 100 }, () => `r${randomUUID()}`), limit: 100 - elements.length }).catch(error => {
        // Ads and other transient subframes can disappear while a page loads.
        // Ignore only detached children; main-page/transport failures stay errors.
        if (frame !== page.mainFrame() && frame.isDetached()) return [];
        throw error;
      });
      if (frame.isDetached()) continue;
      for (const { html, ...value } of values) {
        refs[value.ref] = { frame: frameIndex, frameUrl: frame.url(), fingerprint: hash(html) };
        elements.push(value);
      }
    }
    const text = (await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(0, 20_000);
    const url = page.url(); browserPublicUrl(url);
    row.refs_cipher = options.cipher.seal(refs, purpose(row, "refs"));
    await options.pool.query("UPDATE mewa_browser_sessions SET url=$2,preview=$3,touched_at=now(),updated_at=now() WHERE id=$1", [row.id, url, preview]);
    return { sessionId: row.id, url, title: await page.title(), text, elements, untrusted: true, screenshotUrl: `${PREFIX}/${row.id}/screenshot`, paused: false, persist: false, humanControl: false };
  }
  async function reference(row: Row, page: Page, value: unknown) {
    const refId = string(value, 80);
    const ref = row.refs_cipher && options.cipher.open<Record<string, SavedRef>>(row.refs_cipher, purpose(row, "refs"))[refId];
    const frame = ref && page.frames()[ref.frame];
    if (!ref || !frame || frame.url() !== ref.frameUrl || !/^r[0-9a-f-]{36}$/i.test(refId)) throw new BrowserPolicyError("STALE_REF", "页面元素已变化，请先调用 browser_snapshot 获取新引用。");
    const element = frame.locator(`[${ATTRIBUTE}="${refId}"]`);
    if (await element.count() !== 1 || hash(await element.evaluate(node => node.outerHTML).catch(() => "")) !== ref.fingerprint)
      throw new BrowserPolicyError("STALE_REF", "页面元素已变化，请先调用 browser_snapshot 获取新引用。");
    // Invalidate before an external action. The task claim prevents crash replay.
    await options.pool.query("UPDATE mewa_browser_sessions SET refs_cipher=NULL WHERE id=$1", [row.id]); row.refs_cipher = null;
    return element;
  }
  async function operate(row: Row, page: Page, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (name === "browser_open") {
      const url = browserPublicUrl(string(args.url)); await resolveBrowserAddress(url, resolver);
      await page.goto(url.href, { waitUntil: "domcontentloaded" });
    }
    else if (name === "browser_scroll") {
      if (!Number.isInteger(args.deltaY) || Math.abs(Number(args.deltaY)) > 2000) throw invalid();
      await clearRefs(row, page); await page.mouse.wheel(0, Number(args.deltaY));
    } else if (["browser_click", "browser_fill", "browser_download"].includes(name)) {
      const element = await reference(row, page, args.ref);
      if (name === "browser_fill") {
        if (typeof args.value !== "string" || args.value.length > 10_000) throw invalid(); await element.fill(args.value);
      } else if (name === "browser_download") {
        const before = new Set((await api.downloads(row.remote_id!, signal)).map(file => file.id));
        const [download] = await Promise.all([page.waitForEvent("download", { timeout: 25_000 }), element.click()]);
        if (await download.failure()) throw new BrowserPolicyError("DOWNLOAD_FAILED", "文件下载未完成。");
        for (let attempt = 0; attempt < 20; attempt++) {
          signal.throwIfAborted();
          const file = (await api.downloads(row.remote_id!, signal)).find(file => !before.has(file.id) && file.filename === download.suggestedFilename());
          if (!file) { await delay(500, undefined, { signal }); continue; }
          if (file.size > MAX_DOWNLOAD) { await api.deleteDownload(file.id); throw new BrowserPolicyError("DOWNLOAD_TOO_LARGE", "下载文件超过 10 MiB 限制。"); }
          const content = await api.download(file.id, MAX_DOWNLOAD, signal);
          const downloadId = randomUUID(), filename = file.filename.replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 180) || "download";
          await options.pool.query("INSERT INTO mewa_browser_downloads(id,session_id,owner_id,agent_id,filename,content) VALUES($1,$2,$3,$4,$5,$6)", [downloadId, row.id, row.owner_id, row.agent_id, filename, content]);
          await api.deleteDownload(file.id).catch(() => {});
          return { sessionId: row.id, downloadId, filename, bytes: content.length, downloadUrl: `${PREFIX}/downloads/${downloadId}`, untrusted: true };
        }
        throw new BrowserPolicyError("DOWNLOAD_PENDING", "云端下载尚未同步，未保存附件；请勿重复触发下载。");
      } else await element.click();
    }
    signal.throwIfAborted();
    return await snapshot(row, page);
  }
  return {
    async initialize() { await initializeBrowserSchema(options.pool); },
    async maintenance(deadline) {
      await reap(Math.min(deadline ?? Infinity, Date.now() + 25_000));
      await options.pool.query("DELETE FROM mewa_browser_downloads WHERE created_at<now()-interval '7 days'");
      await options.pool.query("UPDATE mewa_browser_sessions SET preview=NULL WHERE provider='browserbase' AND updated_at<now()-interval '7 days' AND preview IS NOT NULL");
    },
    definitions: readOnly => enabled && !readOnly ? [BROWSER_TASK_TOOL] : [],
    async capabilities() { return [{ name: "interactive_browser", label: "浏览器", description: "在一次连接内完成网页操作，任务结束自动关闭；仅提供本人只读预览。", available: enabled, execution: "shared", ...(!enabled ? { reason: "需要启用浏览器并配置 Browserbase API Key 和 Project ID。" } : {}) }]; },
    async execute() { return { code: "BROWSER_TASK_REQUIRED", error: "云端浏览器只能在单次任务内操作，请使用 browser_task 发起新任务。" }; },
    async runTask(scope, work) {
      const controller = new AbortController(); active.add(controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(lifetime * 1000), ...(scope.signal ? [scope.signal] : [])]);
      try {
        if (!enabled || closing || scope.readOnly) throw new BrowserPolicyError("UNAVAILABLE", "当前任务未启用云端浏览器。");
        signal.throwIfAborted();
        const row = await reserve("about:blank", scope);
        return await locked(row.id, async () => {
          let browser: Browser | undefined, finished = false, releasePending = false, failed = false;
          let creationAttempted = false;
          let meter: Awaited<ReturnType<NonNullable<typeof options.billing>["begin"]>> | undefined;
          const live = new AbortController();
          const disconnect = () => { void browser?.close().catch(() => {}); };
          const finish = async () => {
            if (finished) return; finished = true; row.refs_cipher = null;
            live.abort(); // Cancel any tool promise still unwinding after a model timeout.
            try { await release(row, failed); }
            catch { releasePending = true; }
            finally { await browser?.close().catch(() => {}); }
          };
          signal.addEventListener("abort", disconnect, { once: true });
          let result: Record<string, unknown>;
          try {
            meter = await options.billing?.begin({ ownerId: scope.ownerId, agentId: scope.agentId, conversationId: scope.conversationId, runId: scope.runId, source: "browser" }, "browser", null, `browser:${row.id}`, { quantity: lifetime + 50 });
            signal.throwIfAborted();
            creationAttempted = true;
            const remote = await api.create(lifetime, row.id, signal); row.remote_id = remote.id;
            // Connection credentials and live element refs stay only in this invocation.
            await options.pool.query("UPDATE mewa_browser_sessions SET remote_id=$2,lease_until=$3 WHERE id=$1", [row.id, remote.id, new Date(remote.expiresAt)]);
            if (remote.keepAlive) throw new BrowserPolicyError("BROWSERBASE_SESSION_CONFIG", "云端浏览器未按临时会话配置创建，已停止任务。");
            signal.throwIfAborted();
            browser = await (options.connect ?? chromium.connectOverCDP.bind(chromium))(browserbaseConnectUrl(remote.connectUrl), { timeout: 20_000 });
            signal.throwIfAborted();
            const context = browser.contexts()[0]; if (!context) throw new Error("No browser context");
            const page = context.pages()[0] ?? await context.newPage();
            await configure(context, page);
            let steps = 0;
            result = await work({ definitions, signal, execute: async (name, input, stepSignal) => {
              signal.throwIfAborted();
              if (finished || !browser?.isConnected()) throw new BrowserPolicyError("SESSION_EXPIRED", "本次任务的浏览器已关闭，不能重连或恢复页面。");
              if (++steps > 32) throw new BrowserPolicyError("BROWSER_TASK_LIMIT", "本次浏览器任务已达到 32 步限制。");
              const def = definitions.find(def => def.function.name === name); if (!def) throw invalid();
              const args = object(input, Object.keys(def.function.parameters.properties as object));
              if (name !== "browser_open" && id(args.sessionId) !== row.id) return { code: "NOT_FOUND", error: "该页面不属于当前任务。" };
              if (name === "browser_close") { await finish(); return { sessionId: row.id, closed: true }; }
              await options.billing?.assertFeature(scope.ownerId, "browser");
              const operationSignal = AbortSignal.any([signal, live.signal, ...(stepSignal ? [stepSignal] : [])]);
              operationSignal.throwIfAborted();
              operationSignal.addEventListener("abort", disconnect, { once: true });
              try { return await operate(row, page, name, args, operationSignal); }
              catch (error) { if (operationSignal.aborted || !browser.isConnected()) throw error; return errorResult(error); }
              finally { operationSignal.removeEventListener("abort", disconnect); }
            } });
            signal.throwIfAborted();
            failed = !!result.error;
          } catch (error) {
            failed = true;
            result = signal.aborted ? { error: "浏览器任务已取消或超时，页面不会保留。", code: "CANCELLED" } : browserTaskError(error);
          } finally {
            signal.removeEventListener("abort", disconnect);
            if (row.remote_id) await finish();
            else if (!creationAttempted) {
              await meter?.finish({ failed: true, notStarted: true }).catch(() => console.error("Browser usage receipt pending reconciliation"));
              await options.pool.query("UPDATE mewa_browser_sessions SET status='closed',lease_until=now() WHERE id=$1", [row.id]);
            }
            else {
              // A lost create response may have allocated a browser. Reserve the
              // slot until its hard timeout; never create or replay it automatically.
              await options.pool.query("UPDATE mewa_browser_sessions SET status='closing',transport_cipher=NULL,refs_cipher=NULL WHERE id=$1", [row.id]);
            }
          }
          return { ...result, sessionId: row.id, closed: !releasePending && !!row.remote_id, resumable: false, ...(releasePending ? { releasePending: true } : {}) };
        }, controller);
      } catch (error) { return signal.aborted ? { code: "CANCELLED", error: "浏览器任务已取消或超时。", resumable: false } : browserTaskError(error); }
      finally { active.delete(controller); }
    },
    register(app, auth) {
      app.get(PREFIX, async (req, res) => {
        const owner = auth.actor(req);
        const rows = await options.pool.query("SELECT id,agent_id AS \"agentId\",status,url,paused,persist,lease_until,touched_at FROM mewa_browser_sessions WHERE owner_id=$1 AND provider='browserbase' ORDER BY created_at DESC LIMIT 30", [owner.id]);
        res.setHeader("Cache-Control", "private, no-store");
        res.json({ enabled, provider: "browserbase", humanControl: false, maxSessions, sessions: rows.rows.map(({ lease_until, touched_at, ...row }) => ({ ...row, status: row.status === 'active' && lease_until <= new Date() ? 'closed' : row.status, activeHere: true, humanControl: false, screenshotUrl: `${PREFIX}/${row.id}/screenshot` })) });
      });
      app.get(`${PREFIX}/:sessionId/screenshot`, async (req, res) => {
        const owner = auth.actor(req);
        const row = (await options.pool.query("SELECT preview FROM mewa_browser_sessions WHERE id=$1 AND owner_id=$2 AND provider='browserbase' AND updated_at>now()-interval '7 days'", [id(req.params.sessionId), owner.id])).rows[0];
        if (!row?.preview) { res.status(404).json({ error: "浏览器画面不存在或暂未生成。" }); return; }
        res.set({ "Content-Type": "image/png", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }).send(row.preview);
      });
      app.get(`${PREFIX}/downloads/:downloadId`, async (req, res) => {
        const owner = auth.actor(req);
        const row = (await options.pool.query("SELECT filename,content FROM mewa_browser_downloads WHERE id=$1 AND owner_id=$2 AND created_at>now()-interval '7 days'", [id(req.params.downloadId), owner.id])).rows[0];
        if (!row) { res.status(404).json({ error: "下载文件不存在或已过期。" }); return; }
        res.set({ "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}` }).send(row.content);
      });
      app.post(`${PREFIX}/:sessionId/actions`, (req, res) => { auth.actor(req); res.status(403).json({ code: "HUMAN_CONTROL_UNAVAILABLE", error: "当前云端浏览器仅在伙伴任务内操作，任务结束自动关闭，不支持人工控制。" }); });
    },
    async close() {
      closing = true; for (const controller of active) controller.abort();
      while (active.size) await delay(10);
      // All active tasks release their remote browser before shutdown returns.
    },
  };
}
