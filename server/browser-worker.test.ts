import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import express from "express";
import { Pool } from "pg";
import { chromium, type BrowserContext } from "playwright";
import { browserPublicUrl, createBrowserEgress, resolveBrowserAddress } from "./browser-egress.js";
import { createBrowserWorker } from "./browser-worker.js";
import type { CredentialCipher, PlatformScope } from "./agent-platform-types.js";

test("browser network policy rejects encoded private hosts, credentials, non-web schemes and ports", async () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,test", "ftp://example.com", "http://127.1", "http://2130706433", "http://0x7f000001", "http://169.254.169.254", "http://localhost.", "http://service.internal", "https://user:secret@example.com", "http://example.com:2375", "https://[::ffff:127.0.0.1]"]) {
    assert.throws(() => browserPublicUrl(url), { code: "UNSAFE_URL" }, url);
  }
  await assert.rejects(resolveBrowserAddress(new URL("https://example.com"), async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]), { code: "UNSAFE_URL" });
  await assert.rejects(resolveBrowserAddress(new URL("https://example.com"), async () => []), { code: "UNSAFE_URL" });
  assert.deepEqual(await resolveBrowserAddress(new URL("https://example.com"), async () => [{ address: "8.8.8.8", family: 4 }]), { address: "8.8.8.8", family: 4 });
});

test("authenticated loopback proxy fails closed for local HTTP and CONNECT, with no direct fallback", async () => {
  const egress = await createBrowserEgress(); const endpoint = new URL(egress.proxy.server);
  const proxyAuth = `Basic ${Buffer.from(`${egress.proxy.username}:${egress.proxy.password}`).toString("base64")}`;
  const response = (url: string, auth?: string) => new Promise<number>((resolve, reject) => {
    const req = request({ hostname: endpoint.hostname, port: endpoint.port, path: url, headers: auth ? { "proxy-authorization": auth } : {}, timeout: 2000 }, res => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject); req.end();
  });
  try {
    assert.equal(await response("http://127.0.0.1/"), 407);
    assert.equal(await response("http://127.0.0.1/", proxyAuth), 403);
    assert.equal(await response("http://169.254.169.254/latest/meta-data", proxyAuth), 403);
    for (const target of ["127.0.0.1:443", "169.254.169.254:443", "example.com:22"]) {
      const status = await new Promise<string>((resolve, reject) => {
        const socket = connect({ host: endpoint.hostname, port: Number(endpoint.port) }, () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${proxyAuth}\r\n\r\n`));
        socket.setTimeout(2000, () => socket.destroy(new Error("timeout"))); socket.once("error", reject);
        socket.once("data", data => { resolve(data.toString().split("\r\n")[0]); socket.destroy(); });
      });
      assert.match(status, /403/);
    }
  } finally { await egress.close(); }
});

test("unconfigured browsers advertise no executable tools; delegated read-only scope cannot launch", async () => {
  const pool = new Pool({ connectionString: "postgresql://unused" });
  const cipher: CredentialCipher = { seal: () => "unused", open: () => { throw new Error("unused"); } };
  const module = createBrowserWorker({ pool, cipher, env: {} });
  assert.equal(module.definitions().length, 0);
  assert.equal((await module.capabilities("owner"))[0].available, false);
  assert.equal((await module.execute("browser_open", { url: "https://example.com" }, { ownerId: "owner", agentId: "agent", conversationId: "conversation", runId: "run" })).code, "UNAVAILABLE");
  const enabled = createBrowserWorker({ pool, cipher, env: { MEWA_BROWSER_ENABLED: "true" } });
  assert.equal(enabled.definitions().length, 8); assert.equal(enabled.definitions(true).length, 0);
  assert.equal((await enabled.execute("browser_open", { url: "https://example.com" }, { ownerId: "owner", agentId: "agent", conversationId: "conversation", runId: "run", readOnly: true })).code, "UNAVAILABLE");
  await pool.end();
});

function makeCipher(): CredentialCipher {
  const key = randomBytes(32);
  return {
    seal(value, purpose) {
      const iv = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(Buffer.from(purpose));
      return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
    },
    open<T>(value: string, purpose: string): T {
      const data = Buffer.from(value, "base64"); const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12)); cipher.setAAD(Buffer.from(purpose)); cipher.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString());
    },
  };
}

test("real Chromium + PostgreSQL: isolated sessions, refs, takeover, encrypted restore, capacity, downloads and cleanup", {
  skip: !process.env.MEWA_TEST_DATABASE_URL || process.env.MEWA_TEST_BROWSER !== "true",
  timeout: 90000,
}, async () => {
  const pool = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL });
  const ownerId = `browser-test-${randomUUID()}`; const otherOwner = `browser-test-${randomUUID()}`;
  const scope: PlatformScope = { ownerId, agentId: `agent-${randomUUID()}`, conversationId: "conversation", runId: "run" };
  const cipher = makeCipher(); let launches = 0; const contexts: BrowserContext[] = [];
  const fixture = '<!DOCTYPE html><html><title>Mewa fixture</title><body><h1>Browser integration</h1><label>Name<input id="name"></label><button onclick="document.querySelector(\'#out\').textContent=document.querySelector(\'#name\').value">Apply</button><p id="out"></p><a href="/download">Download</a></body></html>';
  const module = createBrowserWorker({ pool, cipher, env: { MEWA_BROWSER_ENABLED: "true", MEWA_BROWSER_MAX_SESSIONS: "2", ...(process.env.MEWA_BROWSER_EXECUTABLE_PATH ? { MEWA_BROWSER_EXECUTABLE_PATH: process.env.MEWA_BROWSER_EXECUTABLE_PATH } : {}) },
    launch: async options => {
      assert.equal(options?.chromiumSandbox, true); assert.match(options!.proxy!.server, /^http:\/\/127\.0\.0\.1:/);
      launches++; const browser = await chromium.launch(options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async options => {
        assert.equal(options?.serviceWorkers, "block"); const context = await newContext(options); contexts.push(context);
        const newPage = context.newPage.bind(context);
        context.newPage = async () => {
          // Real Chromium DOM/browser operations with deterministic public-site fixture responses.
          // Network SSRF enforcement is tested independently against the live forward proxy above.
          await context.route("https://example.com/**", route => route.request().url().endsWith("/download")
            ? route.fulfill({ status: 200, headers: { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="proof.txt"' }, body: "download proof" })
            : route.fulfill({ status: 200, contentType: "text/html", body: fixture }));
          return newPage();
        }; return context;
      }; return browser;
    },
  });
  await module.initialize();
  const app = express(); app.use(express.json()); module.register(app, { actor: req => ({ id: String(req.headers["x-owner"] ?? "") }), assertOwner: () => ({ ownerId, agentId: scope.agentId }) });
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address(); assert(address && typeof address !== "string"); const base = `http://127.0.0.1:${address.port}/api/agent-platform/browser`;
  async function action(sessionId: unknown, body: Record<string, unknown>, owner = ownerId) {
    return fetch(`${base}/${sessionId}/actions`, { method: "POST", headers: { "Content-Type": "application/json", "x-owner": owner }, body: JSON.stringify(body) });
  }
  type Snapshot = { sessionId: string; elements: { ref: string; tag: string; name: string }[] } & Record<string, unknown>;
  try {
    const unsafe = await module.execute("browser_open", { url: "http://127.0.0.1" }, scope); assert.equal(unsafe.code, "UNSAFE_URL"); assert.equal(launches, 0);
    const first = await module.execute("browser_open", { url: "https://example.com/" }, scope) as Snapshot;
    assert.equal(first.error, undefined, JSON.stringify(first)); assert.match(String(first.text), /Browser integration/); assert.equal(launches, 1);
    assert.equal((await module.execute("browser_snapshot", { sessionId: first.sessionId }, { ...scope, ownerId: otherOwner })).code, "NOT_FOUND");
    assert.equal((await module.execute("browser_snapshot", { sessionId: first.sessionId }, { ...scope, agentId: "different-agent" })).code, "NOT_FOUND");
    assert.equal((await module.execute("browser_open", { url: "https://example.com/" }, scope)).code, "BROWSER_BUSY");
    const inputRef = first.elements.find(item => item.tag === "input")!.ref;
    const filled = await module.execute("browser_fill", { sessionId: first.sessionId, ref: inputRef, value: "works" }, scope) as Snapshot;
    assert.equal(filled.error, undefined);
    assert.equal((await module.execute("browser_fill", { sessionId: first.sessionId, ref: inputRef, value: "stale" }, scope)).code, "STALE_REF");
    const clicked = await module.execute("browser_click", { sessionId: first.sessionId, ref: filled.elements.find(item => item.tag === "button")!.ref }, scope) as Snapshot;
    assert.match(String(clicked.text), /works/);
    const downloaded = await module.execute("browser_download", { sessionId: first.sessionId, ref: clicked.elements.find(item => item.tag === "a")!.ref }, scope);
    assert.equal(downloaded.bytes, 14, JSON.stringify(downloaded));
    assert.equal((await fetch(`http://127.0.0.1:${address.port}${downloaded.downloadUrl}`, { headers: { "x-owner": otherOwner } })).status, 404);
    assert.equal(await (await fetch(`http://127.0.0.1:${address.port}${downloaded.downloadUrl}`, { headers: { "x-owner": ownerId } })).text(), "download proof");
    const screenshot = await module.execute("browser_screenshot", { sessionId: first.sessionId }, scope);
    assert.equal(screenshot.error, undefined);
    const captured = (await pool.query("SELECT preview FROM mewa_browser_sessions WHERE id=$1", [first.sessionId])).rows[0].preview;
    assert(captured.length > 100, "screenshot tool must capture bytes before reporting success");
    assert.equal((await fetch(`${base}/${first.sessionId}/screenshot`, { headers: { "x-owner": otherOwner } })).status, 404);
    const png = await fetch(`${base}/${first.sessionId}/screenshot`, { headers: { "x-owner": ownerId } }); assert.equal(png.headers.get("content-type"), "image/png"); assert((await png.arrayBuffer()).byteLength > 100);
    assert.equal((await action(first.sessionId, { action: "type", text: "unsafe before takeover" })).status, 400);
    assert.equal((await action(first.sessionId, { action: "takeover" })).status, 200);
    assert.equal((await module.execute("browser_snapshot", { sessionId: first.sessionId }, scope)).code, "HUMAN_TAKEOVER");
    assert.equal((await module.execute("browser_close", { sessionId: first.sessionId }, scope)).code, "HUMAN_TAKEOVER");
    assert.equal((await action(first.sessionId, { action: "navigate", url: "http://169.254.169.254/" })).status, 400);
    assert.equal((await action(first.sessionId, { action: "resume" })).status, 200);
    await contexts[0].addCookies([{ name: "private-login", value: "very-secret-cookie", domain: "example.com", path: "/" }]);
    let stored = await pool.query("SELECT state_cipher,persist FROM mewa_browser_sessions WHERE id=$1", [first.sessionId]); assert.equal(stored.rows[0].state_cipher, null); assert.equal(stored.rows[0].persist, false);
    assert.equal((await action(first.sessionId, { action: "persist", enabled: true })).status, 200);
    stored = await pool.query("SELECT state_cipher FROM mewa_browser_sessions WHERE id=$1", [first.sessionId]); assert(stored.rows[0].state_cipher); assert(!stored.rows[0].state_cipher.includes("very-secret-cookie"));
    const state = cipher.open<{ cookies: { value: string }[] }>(stored.rows[0].state_cipher, `browser-state:${ownerId}:${scope.agentId}:${first.sessionId}`); assert.equal(state.cookies[0].value, "very-secret-cookie");
    assert.throws(() => cipher.open(stored.rows[0].state_cipher, `browser-state:${otherOwner}:${scope.agentId}:${first.sessionId}`));
    const second = await module.execute("browser_open", { url: "https://example.com/" }, { ...scope, ownerId: otherOwner }) as Snapshot;
    assert.equal(second.error, undefined); assert.equal((await contexts[1].cookies()).length, 0); assert.equal(launches, 2);
    assert.equal((await module.execute("browser_open", { url: "https://example.com/" }, { ...scope, ownerId: "third-owner" })).code, "BROWSER_BUSY");
    assert.equal((await module.execute("browser_close", { sessionId: first.sessionId }, scope)).closed, true);
    const closedScreenshot = await fetch(`${base}/${first.sessionId}/screenshot`, { headers: { "x-owner": ownerId } });
    assert.equal(closedScreenshot.status, 200);
    assert.equal(closedScreenshot.headers.get('content-type'), 'image/png');
    const savedPreview = (await pool.query("SELECT preview FROM mewa_browser_sessions WHERE id=$1", [first.sessionId])).rows[0].preview;
    assert.deepEqual(Buffer.from(await closedScreenshot.arrayBuffer()), savedPreview);
    assert.equal((await fetch(`${base}/${first.sessionId}/screenshot`, { headers: { "x-owner": otherOwner } })).status, 404);
    await pool.query("UPDATE mewa_browser_sessions SET updated_at=now()-interval '8 days' WHERE id=$1", [first.sessionId]);
    assert.equal((await fetch(`${base}/${first.sessionId}/screenshot`, { headers: { "x-owner": ownerId } })).status, 404);
    const restored = await module.execute("browser_open", { url: "https://example.com/", restoreSessionId: first.sessionId }, scope) as Snapshot;
    assert.equal(restored.error, undefined); assert.equal((await contexts[2].cookies())[0].value, "very-secret-cookie");
    const controller = new AbortController(); controller.abort(); assert.equal((await module.execute("browser_snapshot", { sessionId: restored.sessionId }, { ...scope, signal: controller.signal })).code, "CANCELLED");
    const changed = restored.elements.find(item => item.tag === "button")!.ref;
    await contexts[2].pages()[0].locator("button").evaluate(node => { node.textContent = "Changed"; });
    assert.equal((await module.execute("browser_click", { sessionId: restored.sessionId, ref: changed }, scope)).code, "STALE_REF");
    const fresh = await module.execute("browser_snapshot", { sessionId: restored.sessionId }, scope) as Snapshot;
    await contexts[2].pages()[0].evaluate(() => {
      const overlay = document.createElement("div"); overlay.style.cssText = "position:fixed;inset:0;z-index:100000;background:red"; document.body.append(overlay);
    });
    const running = new AbortController();
    const pendingClick = module.execute("browser_click", { sessionId: restored.sessionId, ref: fresh.elements.find(item => item.tag === "button")!.ref }, { ...scope, signal: running.signal });
    // The click is now waiting for actionability behind the overlay.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await module.execute("browser_snapshot", { sessionId: restored.sessionId }, scope)).code, "SESSION_BUSY");
    running.abort(); assert.equal((await pendingClick).code, "CANCELLED");
    await module.close(); assert(contexts.every(context => context.browser() === null || !context.browser()!.isConnected()));
    const active = await pool.query("SELECT id FROM mewa_browser_sessions WHERE owner_id=ANY($1) AND status='active'", [[ownerId, otherOwner]]); assert.equal(active.rowCount, 0);
  } finally {
    await module.close(); await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.query("DELETE FROM mewa_browser_downloads WHERE owner_id=ANY($1)", [[ownerId, otherOwner]]);
    await pool.query("DELETE FROM mewa_browser_sessions WHERE owner_id=ANY($1)", [[ownerId, otherOwner]]); await pool.end();
  }
});
