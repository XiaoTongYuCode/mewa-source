import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Router } from "express";
import { createMewaServer } from "./app.js";
import { createSeed } from "./seed.js";
import { HttpError } from "./http-error.js";
import { errorResult } from "./browser-tools.js";
import type { BillingService } from "./billing.js";
import type { AgentPlatform } from "./agent-platform.js";
import type { AgentTask } from "./agent-task-queue.js";
import type { BrowserOperation } from "./browser-operation-queue.js";
import type { WakeInput } from "./agent-wake.js";

const resetAt = "2026-11-01T04:15:00.000Z";
const notice = { type: "credit_insufficient" as const, resetAt };
const insufficient = () => new HttpError(402, "PRIVATE_BILLING_DETAILS", "CREDIT_INSUFFICIENT", { resetAt, requiredCredits: 123456 });

function fixture(t: TestContext, withPlatform = false) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-credit-background-")), dataFile = join(directory, "db.json");
  const seed = createSeed(); seed.principals.find(person => person.id === "corn")!.ownerId = "me";
  const chat = { id: "credit-background-group", name: "Credit fixture", kind: "group" as const, ownerId: "me", memberIds: ["me", "xia", "corn"], createdAt: new Date().toISOString() };
  const source = { id: "credit-background-source", conversationId: chat.id, senderId: "me", text: "请继续执行已委托的任务", createdAt: new Date().toISOString(), reactions: {} };
  seed.conversations.push(chat); seed.messages.push(source); writeFileSync(dataFile, JSON.stringify(seed));
  let reservations = 0;
  const billing = { adminMessagesRouter: Router(), adminRouter: Router(), commerce: { enabled: false },
    async begin() { reservations++; throw insufficient(); },
  } as unknown as BillingService;
  let callbacks: Parameters<AgentPlatform["attach"]>[0] | undefined;
  const platform = { attach(value: Parameters<AgentPlatform["attach"]>[0]) { callbacks = value; }, definitions: () => [],
    registerAuthentication() {}, register() {}, async close() {}, async statusActivities() { return []; },
  } as unknown as AgentPlatform;
  const server = createMewaServer({ dataFile, managedBackground: true, billing,
    auth: withPlatform ? { secret: "credit-background-auth-test-secret-long-enough", async sendCode() {} } : false,
    ...(withPlatform ? { platform } : {}),
    provider: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture-only", model: "fixture" } });
  t.after(async () => { await server.close(); rmSync(directory, { recursive: true, force: true }); });
  return { server, source, chat, callbacks: () => callbacks!, reservations: () => reservations, stored: () => JSON.parse(readFileSync(dataFile, "utf8")) };
}

function verifyNotice(f: ReturnType<typeof fixture>, id: string) {
  for (const viewer of ["me", "xia"]) {
    const message = f.server.snapshot(viewer).messages.find(item => item.id === id);
    assert(message); assert.equal(message.text, "本次回复暂未完成。");
    assert.deepEqual(message.billingNotice, viewer === "me" ? notice : undefined);
    assert(!("billingNoticeOwnerId" in message));
    assert(!/PRIVATE_|requiredCredits|123456/.test(JSON.stringify(message)));
  }
  const stored = f.stored().messages.filter((message: { id: string }) => message.id === id);
  assert.equal(stored.length, 1); assert.equal(stored[0].billingNoticeOwnerId, "me");
}

for (const mode of ["requested", "quiet", "manual-review"] as const) test(`wake credit failure ${mode} keeps a durable notice and respects notification intent`, async t => {
  const f = fixture(t);
  const event: WakeInput = { id: `quota-wake-${mode}`, eventId: `quota-wake-${mode}`, ownerId: "me", agentId: "corn", conversationId: f.chat.id,
    kind: mode === "requested" ? "task_completed" : "heartbeat", summary: "Quota fixture", occurredAt: new Date().toISOString(),
    sourceMessageId: f.source.id, ...(mode === "requested" ? { notificationMode: "requested" } : { discovery: true, requestedReview: mode === "manual-review" }) };
  assert(f.server.agentWakes.enqueue(event)); await f.server.agentWakes.tick(false);
  const deadline = Date.now() + 5000;
  while (f.server.agentWakes.isBusy()) { assert(Date.now() < deadline); await new Promise(done => setTimeout(done, 10)); }
  const saved = f.stored().agentWakes.events.find((item: { id: string }) => item.id === event.id);
  assert.equal(saved.status, "failed"); assert.deepEqual(saved.result.billingNotice, notice);
  assert.equal(f.reservations(), 1);
  if (mode === "quiet") assert(!f.server.snapshot("me").messages.some(message => message.id === event.id));
  else verifyNotice(f, event.id);
  f.server.agentWakes.recover(); await f.server.agentWakes.tick(false);
  assert.equal(f.reservations(), 1, "settlement replay must not call the model");
  if (mode !== "quiet") verifyNotice(f, event.id);
});

test("background task credit delivery is idempotent and needs no paid continuation", async t => {
  const f = fixture(t, true);
  const task = { id: randomUUID(), owner_id: "me", agent_id: "corn", conversation_id: f.chat.id,
    status: "failed", instruction: "核对任务结果", result: null, error: "本次回复暂未完成。", billing_notice: notice,
  } as AgentTask;
  await f.callbacks().deliver(task); await f.callbacks().deliver(task);
  verifyNotice(f, `background-${task.id}`); assert.equal(f.reservations(), 0);
  assert(!f.stored().agentWakes?.events.some((event: { id: string }) => event.id === `background-${task.id}`));
  await f.callbacks().deliver({ ...task, id: randomUUID(), owner_id: "xia" });
  assert.equal(f.server.snapshot("me").messages.filter(message => message.billingNotice).length, 1);
});

test("browser quota failure carries only reset time and delivers directly to the original request", async t => {
  const f = fixture(t, true), result = errorResult(insufficient());
  assert.deepEqual(result, { error: "本次回复暂未完成。", code: "CREDIT_INSUFFICIENT", billingNotice: notice });
  const operation = { id: randomUUID(), owner_id: "me", agent_id: "corn", conversation_id: f.chat.id,
    source_message_id: f.source.id, source_version: `sha256:${createHash("sha256").update(f.source.text).digest("hex")}`,
    tool_name: "browser_task", result, run_id: "browser-fixture", input_cipher: "fixture-unused", status: "failed",
    deadline: new Date(Date.now() + 1000), provider: "fixture", executor_id: "fixture", created_at: new Date(),
  } satisfies BrowserOperation;
  await f.callbacks().deliverBrowser!(operation); await f.callbacks().deliverBrowser!(operation);
  verifyNotice(f, `browser-${operation.id}`); assert.equal(f.reservations(), 0);
  const message = f.server.snapshot("me").messages.find(item => item.id === `browser-${operation.id}`)!;
  assert.equal(message.replyToId, f.source.id);
  await f.callbacks().deliverBrowser!({ ...operation, id: randomUUID(), source_version: "stale" });
  assert.equal(f.server.snapshot("me").messages.filter(item => item.billingNotice).length, 1);
});
