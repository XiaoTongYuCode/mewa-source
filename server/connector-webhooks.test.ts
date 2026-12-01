import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { connectorWebhookSigningPayload, createConnectorWebhookService, type ConnectorWebhookState } from "./connector-webhooks.js";
import type { WakeInput } from "./agent-wake.js";
import { HttpError } from "./http-error.js";

type Json = Record<string, any>;
async function fixture(t: TestContext) {
  let clock = Date.parse("2026-10-12T04:00:00Z"), state: ConnectorWebhookState = { subscriptions: [] };
  let disk = structuredClone(state), wakeDisk: WakeInput[] = [];
  let queue: WakeInput[] = [], valid = true, failCommit = false, commits = 0;
  const app = express(); app.use(express.json({ limit: "32kb" }));
  const service = createConnectorWebhookService({ state: () => state, now: () => clock,
    commit() {
      if (failCommit) { failCommit = false; state = structuredClone(disk); queue = structuredClone(wakeDisk); throw new Error("disk unavailable"); }
      disk = structuredClone(state); wakeDisk = structuredClone(queue); commits++;
    }, enqueue(event) {
      if (!valid) return false;
      if (!queue.some(item => item.id === event.id)) queue.push(structuredClone(event));
      return true;
    },
  });
  service.registerPublic(app);
  // Public HMAC deliveries must work without an authenticated browser session.
  app.use((req, res, next) => { if (!req.get("X-Test-Owner")) { res.status(401).json({ error: "Login required" }); return; } next(); });
  service.registerOwner(app, {
    actor: req => ({ id: req.get("X-Test-Owner")! }),
    assertOwner: req => {
      const ownerId = req.get("X-Test-Owner")!;
      if (req.params.agentId !== `agent-${ownerId}`) throw new HttpError(403, "Not owned", "FORBIDDEN");
      return { ownerId, agentId: String(req.params.agentId) };
    }, conversation: (ownerId, agentId) => `chat:${ownerId}:${agentId}`,
  });
  const server = createServer(app); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert(address && typeof address !== "string");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${address.port}`;
  const api = async (path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const response = await fetch(base + path, { method: options.method ?? (options.body ? "POST" : "GET"), headers: { "Content-Type": "application/json", ...options.headers }, ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    return { status: response.status, data: await response.json() as Json, cache: response.headers.get("Cache-Control") };
  };
  const create = async (ownerId = "owner-a", label = "Project activity") => {
    const result = await api(`/api/agents/agent-${ownerId}/event-hooks`, { body: { label }, headers: { "X-Test-Owner": ownerId } });
    assert.equal(result.status, 201); return result.data;
  };
  const event = { eventId: "delivery-123", type: "issue.updated", summary: "Issue #12 was updated.", occurredAt: new Date(clock).toISOString() };
  const deliver = (hook: Json, body = event, extra: Record<string, string> = {}) => {
    const stamp = String(Math.floor(clock / 1000));
    const signature = createHmac("sha256", hook.secret).update(connectorWebhookSigningPayload(stamp, body)).digest("hex");
    return api(hook.hook.endpoint, { body, headers: { "X-Mewa-Timestamp": stamp, "X-Mewa-Signature": `sha256=${signature}`, ...extra } });
  };
  return { api, create, deliver, event, get state() { return state; }, get queue() { return queue; }, get disk() { return disk; }, get commits() { return commits; },
    advance(ms: number) { clock += ms; }, invalidateOwner() { valid = false; }, failCommit() { failCommit = true; }, restart() { state = structuredClone(disk); queue = structuredClone(wakeDisk); } };
}

test("owner-created hooks return a 32-byte key once, never expose it on GET, and remain owner isolated", async t => {
  const f = await fixture(t), hook = await f.create();
  assert.equal(Buffer.from(hook.secret, "base64url").length, 32);
  assert.equal(hook.requiresApproval, false); assert.equal(hook.signing.algorithm, "HMAC-SHA256");
  const list = await f.api("/api/agents/agent-owner-a/event-hooks", { headers: { "X-Test-Owner": "owner-a" } });
  assert.equal(list.status, 200); assert.equal(list.cache, "no-store"); assert.equal(list.data.hooks.length, 1);
  assert(!JSON.stringify(list.data).includes(hook.secret)); assert(!("secret" in list.data.hooks[0]));
  assert.equal((await f.api("/api/agents/agent-owner-a/event-hooks")).status, 401);
  assert.equal((await f.api("/api/agents/agent-owner-a/event-hooks", { headers: { "X-Test-Owner": "owner-b" } })).status, 403);
  assert.equal((await f.api("/api/agents/agent-owner-b/event-hooks", { headers: { "X-Test-Owner": "owner-b" } })).data.hooks.length, 0);
  const inject = await f.api("/api/agents/agent-owner-a/event-hooks", { body: { label: "Bad", ownerId: "owner-b" }, headers: { "X-Test-Owner": "owner-a" } });
  assert.equal(inject.status, 400); assert.equal(f.state.subscriptions.length, 1);
});

test("a signed public delivery queues only the server-stored owner and chat, commits before ACK, and is deduplicated across restart", async t => {
  const f = await fixture(t), hook = await f.create();
  const result = await f.deliver(hook);
  assert.equal(result.status, 202); assert.equal(result.data.duplicate, false);
  assert.equal(f.queue.length, 1); assert.equal(f.commits, 2); assert.equal(Object.keys(f.disk.subscriptions[0].receipts).length, 1);
  const wake = f.queue[0];
  assert.equal(wake.ownerId, "owner-a"); assert.equal(wake.agentId, "agent-owner-a"); assert.equal(wake.conversationId, "chat:owner-a:agent-owner-a");
  assert.equal(wake.kind, "connector"); assert.equal(wake.eventId, wake.id);
  assert.equal(JSON.parse(wake.summary).untrustedContent, true); assert.equal(JSON.parse(wake.summary).summary, f.event.summary);
  f.restart();
  assert.equal((await f.deliver(hook)).data.duplicate, true); assert.equal(f.queue.length, 1); assert.equal(f.commits, 2);
});

test("tampered signatures, stale timestamps, replay with changed contents, and spoofed ownership fields are rejected", async t => {
  const f = await fixture(t), hook = await f.create();
  assert.equal((await f.deliver(hook, f.event, { "X-Mewa-Signature": "f".repeat(64) })).status, 401);
  assert.equal((await f.deliver(hook, f.event, { "X-Mewa-Signature": "bad" })).status, 401);
  assert.equal((await f.deliver(hook, f.event, { "X-Mewa-Timestamp": "1" })).status, 401);
  const old = "1791777299";
  const staleSignature = createHmac("sha256", hook.secret).update(connectorWebhookSigningPayload(old, f.event)).digest("hex");
  assert.equal((await f.deliver(hook, f.event, { "X-Mewa-Timestamp": old, "X-Mewa-Signature": staleSignature })).status, 401);
  assert.equal((await f.deliver(hook, { ...f.event, ownerId: "victim" } as typeof f.event)).status, 400);
  assert.equal((await f.deliver(hook, { ...f.event, summary: "x".repeat(8001) })).status, 400);
  assert.equal((await f.deliver(hook, { ...f.event, occurredAt: "tomorrow" })).status, 400);
  assert.equal(f.queue.length, 0);
  assert.equal((await f.deliver(hook)).status, 202);
  assert.equal((await f.deliver(hook, { ...f.event, summary: "Different content with reused event ID" })).status, 409);
  assert.equal(f.queue.length, 1);
});

test("revocation is owner bound, erases the signing key, and disables public delivery immediately", async t => {
  const f = await fixture(t), hook = await f.create();
  const root = `/api/agents/agent-owner-a/event-hooks/${hook.hook.id}`;
  assert.equal((await f.api(root, { method: "DELETE", headers: { "X-Test-Owner": "owner-b" } })).status, 403);
  const removed = await f.api(root, { method: "DELETE", headers: { "X-Test-Owner": "owner-a" } });
  assert.equal(removed.status, 200); assert.equal(removed.data.disabled, true); assert.equal(f.state.subscriptions[0].secret, "");
  assert(!JSON.stringify(removed.data).includes(hook.secret));
  assert.equal((await f.deliver(hook)).status, 410); assert.equal(f.queue.length, 0);
});

test("deleted owners are rejected by the wake coordinator without a receipt or successful acknowledgement", async t => {
  const f = await fixture(t), hook = await f.create(); f.invalidateOwner();
  const result = await f.deliver(hook);
  assert.equal(result.status, 403); assert.equal(result.data.code, "EVENT_HOOK_OWNER_UNAVAILABLE");
  assert.equal(f.queue.length, 0); assert.equal(Object.keys(f.state.subscriptions[0].receipts).length, 0);
});

test("storage failure never acknowledges the event, then an identical signed retry queues exactly once", async t => {
  const f = await fixture(t), hook = await f.create(); f.failCommit();
  assert.equal((await f.deliver(hook)).status, 503);
  assert.equal(f.queue.length, 0); assert.equal(Object.keys(f.state.subscriptions[0].receipts).length, 0);
  assert.equal((await f.deliver(hook)).status, 202); assert.equal(f.queue.length, 1);
  assert.equal((await f.deliver(hook)).data.duplicate, true); assert.equal(f.queue.length, 1);
});

test("subscription and durable deduplication limits are explicit instead of evicting prior receipts", async t => {
  const f = await fixture(t), hook = await f.create();
  for (let i = 1; i < 10; i++) await f.create("owner-a", `hook-${i}`);
  const full = await f.api("/api/agents/agent-owner-a/event-hooks", { body: { label: "extra" }, headers: { "X-Test-Owner": "owner-a" } });
  assert.equal(full.status, 429); assert.equal(full.data.code, "EVENT_HOOK_LIMIT");
  const target = f.state.subscriptions.find(item => item.id === hook.hook.id)!;
  for (let i = 0; i < 5000; i++) target.receipts[String(i)] = { fingerprint: "fixture", receivedAt: f.event.occurredAt };
  const exhausted = await f.deliver(hook);
  assert.equal(exhausted.status, 429); assert.equal(exhausted.data.code, "EVENT_HOOK_RECEIPT_LIMIT");
  assert.equal(f.queue.length, 0); assert.equal(Object.keys(target.receipts).length, 5000);
});
