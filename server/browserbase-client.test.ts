import test from "node:test";
import assert from "node:assert/strict";
import { browserbaseConnectUrl, createBrowserbaseClient } from "./browserbase-client.js";

test("Browserbase API uses the fixed origin, ephemeral sessions, explicit limits and no leaked errors", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const api = createBrowserbaseClient({ BROWSERBASE_API_KEY: "server-secret", BROWSERBASE_PROJECT_ID: "project" }, async (input, init) => {
    seen.push({ url: String(input), init: init! });
    return Response.json({ id: "remote-id", connectUrl: "wss://connect.browserbase.com?apiKey=secret", expiresAt: new Date(Date.now() + 60000).toISOString(), keepAlive: false });
  });
  await api.create(900, "public-local-id"); await api.release("remote-id");
  assert.equal(seen[0].url, "https://api.browserbase.com/v1/sessions");
  assert.equal(seen[0].init.redirect, "error");
  const body = JSON.parse(String(seen[0].init.body));
  assert.equal(body.keepAlive, false); assert.equal(body.timeout, 900); assert.equal(body.proxies, false);
  assert.equal(body.browserSettings.recordSession, false); assert.equal(body.browserSettings.logSession, false);
  assert.equal(JSON.parse(String(seen[1].init.body)).status, "REQUEST_RELEASE");
  const failed = createBrowserbaseClient({ BROWSERBASE_API_KEY: "secret", BROWSERBASE_PROJECT_ID: "p" }, async () => new Response("private provider details", { status: 403 }));
  await assert.rejects(failed.create(60, "id"), error => error instanceof Error && !error.message.includes("private provider") && (error as any).code === "BROWSERBASE_PLAN_OR_PERMISSION");
});

test("CDP endpoints reject credential exfiltration, private hosts and lookalike domains", () => {
  for (const value of ["ws://127.0.0.1:9222", "wss://evil.test", "wss://connect.browserbase.com.evil.test", "wss://secret@connect.browserbase.com", "wss://connect.browserbase.com:1234"]) assert.throws(() => browserbaseConnectUrl(value));
  assert.match(browserbaseConnectUrl("wss://connect.ap-southeast-1.browserbase.com?sessionId=x"), /^wss:/);
});

test("cloud downloads enforce the streamed byte limit even without Content-Length", async () => {
  const api = createBrowserbaseClient({ BROWSERBASE_API_KEY: "secret", BROWSERBASE_PROJECT_ID: "p" }, async () => new Response(new Uint8Array(11)));
  await assert.rejects(api.download("file", 10), { code: "DOWNLOAD_TOO_LARGE" });
});
