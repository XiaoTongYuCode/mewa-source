import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMewaServer } from "./app.js";
import { createSeed } from "./seed.js";
import { createStateCommands } from "./state-commands.js";

test("authenticated message queue admission preserves owner and global limits for human and agent chats", async t => {
  const secret = "reply-queue-tests-only-secret-at-least-thirty-two-characters", token = "a".repeat(64);
  const initial = createSeed(), directory = mkdtempSync(join(tmpdir(), "mewa-queue-limits-"));
  initial.auth = { accounts: { "me@example.test": { id: "me", email: "me@example.test", onboarded: true, createdAt: Date.now() } },
    sessions: { [createHmac("sha256", secret).update(`session:${token}`).digest("hex")]: { actorId: "me", expiresAt: Date.now() + 60_000 } }, challenges: {}, limits: {} };
  initial.conversations.push({ id: "queue-human", name: "Queue test", kind: "direct", memberIds: ["me", "xia"], createdAt: new Date().toISOString() });
  let app: ReturnType<typeof createMewaServer> | undefined, writes = 0;
  const commands = createStateCommands({ initial, onPublish: (database, publication) => app?.publishCommittedState(database, publication), adapter: {
    async acquire() { return async () => {}; }, async loadIfChanged() { return undefined; }, async persist() { writes++; },
  } });
  t.after(async () => { await app?.close(); await commands.close(); rmSync(directory, { recursive: true, force: true }); });
  await commands.mutate(() => {
    app = createMewaServer({ database: commands.db, stateCommands: commands, managedBackground: true, dataFile: join(directory, "unused.json"), auth: { secret }, provider: {} });
  });
  await new Promise<void>(resolve => app!.httpServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app!.httpServer.address() as { port: number }).port}`;
  for (const [own, others, agent] of [[0, 0, false], [10, 0, false], [10, 0, true], [9, 0, true], [0, 11, false], [11, 0, false], [0, 100, false], [0, 100, true]] as const) {
    await commands.mutate(() => {
      commands.db.pendingAgentReplies = {};
      commands.db.messages = Array.from({ length: own + others }, (_, index) => ({ id: `queued-source-${index}`, senderId: index < own ? "me" : "xia", conversationId: "queue-human", text: "prior message", createdAt: new Date().toISOString(), reactions: {} }));
      for (const message of commands.db.messages) commands.db.pendingAgentReplies[message.id] = { messageId: message.id, agentId: "corn" };
      commands.markDirty();
    });
    const expected = own + others + Number(agent) > 100 || own + Number(agent) > 10 ? 429 : 201, before = writes;
    const response = await fetch(base + "/api/messages", { method: "POST", headers: { "Content-Type": "application/json", Cookie: `mewa_session=${token}` },
      body: JSON.stringify({ conversationId: agent ? "direct-corn" : "queue-human", text: "你好", requestId: `${own}-${others}-${agent}` }) });
    const body = await response.json() as { code?: string; id?: string };
    assert.equal(response.status, expected, JSON.stringify({ own, others, agent, body }));
    assert.equal(writes, before + Number(expected === 201), "a rejected queue admission cannot persist a partial message");
    if (expected === 429) assert.equal(body.code, "REPLY_QUEUE_FULL");
    else assert(commands.snapshot().messages.some(message => message.id === body.id), "successful response follows durable publication");
  }
});
