import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { Pool } from "pg";
import { chromium, type BrowserContext } from "playwright";
import { createBillingService } from "./billing.js";
import { createBrowserbaseWorker } from "./browserbase-worker.js";
import { createCredentialCipher } from "./credential-cipher.js";
import type { BrowserbaseClient } from "./browserbase-client.js";
import type { PlatformScope } from "./agent-platform-types.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
test("one task uses one CDP connection and releases on completion, failure, cancellation and shutdown", { skip: !url || process.env.MEWA_TEST_BROWSER !== "true", timeout: 60_000 }, async t => {
  const admin = new Pool({ connectionString: url });
  const schema = `browserbase_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!); scoped.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new Pool({ connectionString: scoped.href });
  const cipher = createCredentialCipher(randomBytes(32).toString("base64"));
  const contexts = new Map<string, BrowserContext>();
  const ports = new Map<string, string>(); const directories: string[] = [];
  const downloadDirs = new Map<string, string>(); const deleted = new Set<string>();
  const releases: string[] = []; let connections = 0, stallDownload = false, downloadAborted = false, detachChild = false, childDetached = false;
  let downloadStarted!: () => void;
  const scope: PlatformScope = { ownerId: "alice", agentId: "agent-alice", conversationId: "chat", runId: "run" };
  const api: BrowserbaseClient = {
    configured: true,
    async create(timeout, localId) {
      assert.equal(timeout, 900);
      const directory = await mkdtemp(join(tmpdir(), "mewa-remote-browser-")); directories.push(directory);
      const context = await chromium.launchPersistentContext(directory, { headless: true, args: ["--remote-debugging-port=0"] });
      const [port] = (await readFile(join(directory, "DevToolsActivePort"), "utf8")).split("\n");
      contexts.set(localId, context); ports.set(localId, port); downloadDirs.set(localId, directory);
      return { id: localId, keepAlive: false, connectUrl: `wss://connect.browserbase.com?sessionId=${localId}&apiKey=transport-secret`, expiresAt: new Date(Date.now() + timeout * 1000).toISOString() };
    },
    async release(id) { releases.push(id); await contexts.get(id)?.close(); contexts.delete(id); },
    async downloads(sessionId) {
      const file = join(downloadDirs.get(sessionId)!, "proof.txt");
      if (deleted.has(sessionId) || !await stat(file).catch(() => undefined)) return [];
      return [{ id: sessionId, sessionId, filename: "proof.txt", size: 14 }];
    },
    async download(id, _maxBytes, signal) {
      if (stallDownload) {
        downloadStarted();
        await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort", () => { downloadAborted = true; reject(signal!.reason); }, { once: true }));
      }
      return readFile(join(downloadDirs.get(id)!, "proof.txt"));
    },
    async deleteDownload(id) { deleted.add(id); },
  };
  const html = '<!doctype html><title>Remote fixture</title><body><h1>Remote browser</h1><label>Name<input></label><button onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value">Apply</button><p></p><button style="display:none">Hidden</button><button style="visibility:hidden">Invisible</button><a href="/download">Download</a></body>';
  let hold!: () => void, started!: () => void;
  let gate: Promise<void> | undefined;
  const connect: typeof chromium.connectOverCDP = async endpoint => {
    connections++;
    const sessionId = new URL(String(endpoint)).searchParams.get("sessionId")!;
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${ports.get(sessionId)}`);
    const context = browser.contexts()[0], route = context.route.bind(context);
    const page = context.pages()[0], frames = page.frames.bind(page);
    page.frames = () => {
      const current = frames();
      const child = current.find(frame => frame !== page.mainFrame());
      if (detachChild && child) {
        detachChild = false;
        const locate = child.locator.bind(child);
        child.locator = (selector, options) => {
          const locator = locate(selector, options);
          if (selector.startsWith('a[href]')) {
            const evaluateAll = locator.evaluateAll.bind(locator);
            locator.evaluateAll = async (...args) => {
              await (await child.frameElement()).evaluate(node => node.parentNode?.removeChild(node));
              childDetached = true;
              return evaluateAll(...args);
            };
          }
          return locator;
        };
      }
      return current;
    };

    const newCDPSession = context.newCDPSession.bind(context);
    context.newCDPSession = async page => {
      const cdp = await newCDPSession(page); const send = cdp.send.bind(cdp);
      cdp.send = (async (method: string, params?: any) => {
        if (method === "Browser.setDownloadBehavior") { assert.equal(params.downloadPath, "downloads"); params = { ...params, downloadPath: downloadDirs.get(sessionId) }; }
        return (send as any)(method, params);
      }) as typeof cdp.send;
      return cdp;
    };
    context.route = async (pattern, handler) => route(pattern, async (requestRoute, request) => {
      requestRoute.continue = async () => {
        if (gate) { started(); await gate; }
        if (request.url().endsWith("/download")) await requestRoute.fulfill({ status: 200, headers: { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="proof.txt"' }, body: "download proof" });
        else await requestRoute.fulfill({ status: 200, contentType: "text/html", body: html });
      };
      await handler(requestRoute, request);
    });
    return browser;
  };
  const env = { MEWA_BROWSER_ENABLED: "true", MEWA_BROWSER_PROVIDER: "browserbase", MEWA_BROWSER_MAX_SESSIONS: "2" };
  const resolveAddress = async () => [{ address: "93.184.216.34", family: 4 }];
  const billing = createBillingService(pool, {});
  await billing.initialize();
  await billing.grant(scope.ownerId, "plus", new Date(Date.now() + 86400000).toISOString(), "browserbase metering fixture");
  const first = createBrowserbaseWorker({ pool, cipher, env, billing, browserbase: api, connect, resolveAddress });
  const second = createBrowserbaseWorker({ pool, cipher, env, billing, browserbase: api, connect, resolveAddress });
  await first.initialize(); await second.initialize();
  const app = express(); app.use(express.json()); second.register(app, { actor: req => ({ id: String(req.headers["x-owner"]) }), assertOwner: () => ({ ownerId: scope.ownerId, agentId: scope.agentId }) });
  const http = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => http.once("listening", resolve));
  const address = http.address(); assert(address && typeof address !== "string"); const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    hold?.(); await first.close(); await second.close();
    await Promise.allSettled([...contexts.values()].map(context => context.close()));
    http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve()));
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
    await Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true })));
  });
  type Snapshot = { sessionId: string; text: string; elements: { ref: string; tag: string }[]; error?: string };
  let sessionId = "", downloadUrl = "";
  let savedExecute: ((name: string, args: unknown) => Promise<Record<string, unknown>>) | undefined;
  const completed = await first.runTask!(scope, async tools => {
    savedExecute = tools.execute;
    const opened = await tools.execute("browser_open", { url: "https://example.com/" }) as unknown as Snapshot;
    assert.equal(opened.error, undefined, JSON.stringify(opened)); assert.match(opened.text, /Remote browser/);
    assert(!JSON.stringify(opened.elements).includes("Hidden")); assert(!JSON.stringify(opened.elements).includes("Invisible"));
    sessionId = opened.sessionId;
    const stored = (await pool.query("SELECT * FROM mewa_browser_sessions WHERE id=$1", [sessionId])).rows[0];
    assert.equal(stored.provider, "browserbase"); assert.equal(stored.status, "active");
    assert.equal(stored.transport_cipher, null); assert.equal(stored.refs_cipher, null); assert.equal(stored.state_cipher, null);
    assert.equal((await tools.execute("browser_snapshot", { sessionId: randomUUID() })).code, "NOT_FOUND");
    for (const other of [scope, { ...scope, ownerId: "bob" }, { ...scope, agentId: "other-agent" }])
      assert.equal((await second.execute("browser_snapshot", { sessionId }, other)).code, "BROWSER_TASK_REQUIRED");
    const filled = await tools.execute("browser_fill", { sessionId, ref: opened.elements.find(element => element.tag === "input")!.ref, value: "same connection" }) as unknown as Snapshot;
    assert.equal(filled.error, undefined, JSON.stringify(filled));
    const clicked = await tools.execute("browser_click", { sessionId, ref: filled.elements.find(element => element.tag === "button")!.ref }) as unknown as Snapshot;
    assert.match(clicked.text, /same connection/);
    assert.equal((await tools.execute("browser_click", { sessionId, ref: filled.elements.find(element => element.tag === "button")!.ref })).code, "STALE_REF");
    const downloaded = await tools.execute("browser_download", { sessionId, ref: clicked.elements.find(element => element.tag === "a")!.ref });
    assert.equal(downloaded.bytes, 14, JSON.stringify(downloaded)); assert(deleted.has(sessionId)); downloadUrl = String(downloaded.downloadUrl);
    assert.equal((await second.runTask!(scope, async () => ({}))).code, "BROWSER_BUSY");
    await second.maintenance!(); // Another instance must not reap an actively held task.
    assert.equal(releases.length, 0);
    const list = await (await fetch(`${base}/api/agent-platform/browser`, { headers: { "x-owner": scope.ownerId } })).json();
    assert.equal(list.sessions[0].humanControl, false);
    assert(!JSON.stringify(list).includes("connectUrl")); assert(!JSON.stringify(list).includes("transport-secret"));
    assert.equal((await fetch(`${base}/api/agent-platform/browser/${sessionId}/actions`, { method: "POST", headers: { "x-owner": scope.ownerId, "content-type": "application/json" }, body: JSON.stringify({ action: "takeover" }) })).status, 403);
    // A second URL navigates the same browser rather than opening a connection.
    const navigated = await tools.execute("browser_open", { url: "https://example.com/next" });
    assert.equal(navigated.sessionId, sessionId); assert.equal(connections, 1);
    await contexts.get(sessionId)!.pages()[0].evaluate(() => {
      const iframe = document.createElement('iframe'); iframe.srcdoc = '<button>Transient child</button>'; document.body.append(iframe);
    });
    detachChild = true;
    const stable = await tools.execute("browser_snapshot", { sessionId });
    assert.equal(stable.error, undefined, JSON.stringify(stable)); assert(childDetached);
    assert.match(String(stable.text), /Remote browser/);
    return { summary: "Finished" };
  });
  assert.equal(completed.error, undefined, JSON.stringify(completed)); assert.equal(completed.summary, "Finished");
  assert.equal(completed.closed, true); assert.equal(completed.resumable, false); assert.equal(contexts.size, 0);
  const receipt = (await billing.overview(scope.ownerId)).events.find(e => e.id === `browser:${sessionId}`)!;
  assert.equal(receipt.status, "measured"); assert.equal(receipt.outcome, "success"); assert(receipt.quantity! > 0);
  assert.deepEqual(releases, [sessionId]); assert.equal(connections, 1);
  assert.equal((await pool.query("SELECT status FROM mewa_browser_sessions WHERE id=$1", [sessionId])).rows[0].status, "closed");
  await assert.rejects(savedExecute!("browser_snapshot", { sessionId }), { code: "SESSION_EXPIRED" });
  for (const path of [downloadUrl, `/api/agent-platform/browser/${sessionId}/screenshot`]) {
    assert.equal((await fetch(`${base}${path}`, { headers: { "x-owner": "bob" } })).status, 404);
    const response = await fetch(`${base}${path}`, { headers: { "x-owner": scope.ownerId } });
    assert.equal(response.status, 200); assert((await response.arrayBuffer()).byteLength > 0);
  }
  assert.equal(await (await fetch(`${base}${downloadUrl}`, { headers: { "x-owner": scope.ownerId } })).text(), "download proof");
  const nextTask = await second.runTask!(scope, async tools => {
    assert.equal((await tools.execute("browser_snapshot", { sessionId })).code, "NOT_FOUND");
    const fresh = await tools.execute("browser_open", { url: "https://example.com/" });
    assert.notEqual(fresh.sessionId, sessionId); assert(!String(fresh.text).includes("same connection"));
    return fresh;
  });
  assert.equal(nextTask.error, undefined, JSON.stringify(nextTask));
  assert.equal(nextTask.closed, true); assert.equal(connections, 2); assert.equal(contexts.size, 0);
  const failed = await second.runTask!(scope, async () => { throw new Error("fixture task failure"); });
  assert(failed.error); assert.equal(failed.closed, true); assert.equal(contexts.size, 0);
  assert.equal((await billing.overview(scope.ownerId)).events.find(e => e.id === `browser:${failed.sessionId}`)?.outcome, "failed");

  gate = new Promise<void>(resolve => { hold = resolve; });
  const began = new Promise<void>(resolve => { started = resolve; });
  const controller = new AbortController();
  const pending = second.runTask!({ ...scope, signal: controller.signal }, async tools => tools.execute("browser_open", { url: "https://example.com/" }));
  await began; controller.abort(); hold();
  assert.equal((await pending).code, "CANCELLED"); assert.equal(contexts.size, 0); gate = undefined;

  // A model can time out while its download tool is still pending. Ending the
  // task must cancel that HTTP download, not leave it writing after completion.
  stallDownload = true;
  const downloadBegan = new Promise<void>(resolve => { downloadStarted = resolve; });
  const timedOutModel = await second.runTask!(scope, async tools => {
    const opened = await tools.execute("browser_open", { url: "https://example.com/" }) as unknown as Snapshot;
    const download = tools.execute("browser_download", { sessionId: opened.sessionId, ref: opened.elements.find(element => element.tag === "a")!.ref });
    await Promise.race([download, downloadBegan.then(() => { throw new Error("model deadline"); })]);
    return {};
  });
  assert(timedOutModel.error); assert.equal(timedOutModel.closed, true); assert(downloadAborted); assert.equal(contexts.size, 0);
  stallDownload = false;

  const connectionCount = connections;
  const disconnected = await second.runTask!(scope, async tools => {
    const page = await tools.execute("browser_open", { url: "https://example.com/" });
    await contexts.get(String(page.sessionId))!.close();
    return tools.execute("browser_snapshot", { sessionId: page.sessionId });
  });
  assert.equal(disconnected.code, "SESSION_EXPIRED"); assert.equal(connections, connectionCount + 1, "lost connections must never reconnect");

  // Recover an abandoned session with a confirmed release and settle its original receipt.
  const abandoned = randomUUID();
  await pool.query(`INSERT INTO mewa_browser_sessions(id,owner_id,agent_id,instance_id,status,url,lease_until,provider,remote_id)
    VALUES($1,$2,$3,$4,'closing','https://example.com',now()+interval '5 minutes','browserbase',$5)`,
    [abandoned,scope.ownerId,scope.agentId,randomUUID(),abandoned]);
  await billing.begin({ ...scope, source: "browser" }, "browser", null, `browser:${abandoned}`);
  await second.maintenance!();
  const recovered = (await billing.overview(scope.ownerId)).events.find(e => e.id === `browser:${abandoned}`)!;
  assert.equal(recovered.status, "measured"); assert.equal(recovered.outcome, "failed");
  assert(releases.includes(abandoned));
  assert.equal((await pool.query("SELECT status FROM mewa_browser_sessions WHERE id=$1", [abandoned])).rows[0].status, "closed");

  // A hard provider deadline settles only the bounded lifetime, not the later reap time.
  const timedOut = randomUUID();
  const resourceStarted = new Date(Date.now() - 60 * 60_000);
  const ended = new Date(resourceStarted.getTime() + 15 * 60_000);
  await pool.query(`INSERT INTO mewa_browser_sessions(id,owner_id,agent_id,instance_id,status,url,lease_until,provider,remote_id)
    VALUES($1,$2,$3,$4,'active','https://example.com',$5,'browserbase',$6)`,
    [timedOut,scope.ownerId,scope.agentId,randomUUID(),ended,timedOut]);
  await billing.begin({ ...scope, source: "browser" }, "browser", null, `browser:${timedOut}`);
  await pool.query("UPDATE mewa_usage_events SET started_at=$2,event=event || jsonb_build_object('startedAt',$3::text) WHERE id=$1",
    [`browser:${timedOut}`,resourceStarted,resourceStarted.toISOString()]);
  await second.maintenance!();
  const bounded = (await billing.overview(scope.ownerId)).events.find(e => e.id === `browser:${timedOut}`)!;
  assert.equal(bounded.status, "measured"); assert.equal(bounded.outcome, "failed");
  assert.equal(bounded.quantity, 900); assert.equal(bounded.credits, 150); assert.equal(bounded.finishedAt, ended.toISOString());
  assert(!releases.includes(timedOut), "an expired provider resource needs no further release");
  assert.equal((await pool.query("SELECT status FROM mewa_browser_sessions WHERE id=$1", [timedOut])).rows[0].status, "closed");
  await second.maintenance!();
  assert.deepEqual((await billing.overview(scope.ownerId)).events.find(e => e.id === `browser:${timedOut}`), bounded);

  let taskStarted!: () => void;
  const taskReady = new Promise<void>(resolve => { taskStarted = resolve; });
  const shuttingDown = first.runTask!(scope, async tools => {
    taskStarted(); await new Promise<void>(resolve => tools.signal.addEventListener("abort", () => resolve(), { once: true }));
    return {};
  });
  await taskReady; await first.close();
  assert.equal((await shuttingDown).code, "CANCELLED"); assert.equal(contexts.size, 0);
});
