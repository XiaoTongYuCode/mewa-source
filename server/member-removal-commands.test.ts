import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMewaServer } from "./app.js";
import { createSeed } from "./seed.js";
import { createStateCommands } from "./state-commands.js";

const gate = () => { let open!: () => void; return { promise: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };
async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("member removal did not settle");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function fixture(t: TestContext) {
  const request = gate(), release = gate();
  let calls = 0, aborted = false, rejectRemoval = false;
  const gateway = createServer(async (req, res) => {
    calls++;
    for await (const _chunk of req) { /* Drain the real provider request. */ }
    if (calls === 1) {
      res.on("close", () => { aborted = !res.writableEnded; });
      request.open(); await release.promise;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "The original reply completed." } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const directory = mkdtempSync(join(tmpdir(), "mewa-member-command-"));
  const initial = createSeed();
  initial.conversations.push({ id: "member-command-group", name: "Membership command", kind: "group", ownerId: "me", memberIds: ["me", "xia", "corn"], createdAt: new Date().toISOString() });
  let app: ReturnType<typeof createMewaServer> | undefined;
  const commands = createStateCommands({ initial, onPublish: () => app?.publishCommittedState(), adapter: {
    async acquire() { return async () => {}; },
    async loadIfChanged() { return undefined; },
    async persist(draft) {
      if (rejectRemoval && !draft.conversations.find(chat => chat.id === "member-command-group")!.memberIds.includes("corn")) throw new Error("membership commit unavailable");
    },
  } });
  await commands.mutate(() => {
    app = createMewaServer({ auth: false, stateCommands: commands, database: commands.db, managedBackground: true, dataFile: join(directory, "unused.json"),
      provider: { baseUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`, apiKey: "test-only", model: "fixture" } });
    commands.markDirty();
  });
  await new Promise<void>(resolve => app!.httpServer.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app!.httpServer.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  t.after(async () => {
    release.open(); await app!.close(); await commands.close(); gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve())); rmSync(directory, { recursive: true, force: true });
  });
  const sent = await post("/api/messages", { actorId: "me", conversationId: "member-command-group", text: "@Corn check the documents", agentMentionIds: ["corn"] });
  assert.equal(sent.status, 201);
  const source = await sent.json() as { id: string }, replyId = `reply-${source.id}-corn`;
  await app!.maintenance(); await request.promise;
  return { app: app!, commands, release, replyId, calls: () => calls, aborted: () => aborted,
    remove: (fail: boolean) => { rejectRemoval = fail; return post("/api/conversations/member-command-group/members", { actorId: "me", principalId: "corn", action: "remove" }); } };
}

test("failed membership persistence preserves the in-flight reply without another model execution", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const response = await f.remove(true); assert.equal(response.status, 500); await response.text();
  assert.equal(f.commands.db.conversations.find(chat => chat.id === "member-command-group")!.memberIds.includes("corn"), true);
  assert.ok(f.commands.db.pendingAgentReplies![f.replyId]);
  f.release.open(); await f.app.waitForIdle(Date.now() + 5_000);
  assert.equal(f.aborted(), false, "a rolled-back membership command cannot cancel the provider");
  assert.equal(f.calls(), 1, "failure must not force replay of already started model or tool work");
  assert.equal(f.commands.db.messages.find(message => message.id === f.replyId)?.text, "The original reply completed.");
});

test("committed membership removal cancels the in-flight reply and removes its durable job", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const response = await f.remove(false); assert.equal(response.status, 200); await response.text();
  await until(f.aborted);
  assert.equal(f.commands.db.conversations.find(chat => chat.id === "member-command-group")!.memberIds.includes("corn"), false);
  assert.equal(f.commands.db.pendingAgentReplies![f.replyId], undefined);
  f.release.open(); await f.app.waitForIdle(Date.now() + 5_000);
  assert.equal(f.calls(), 1); assert.equal(f.commands.db.messages.some(message => message.id === f.replyId), false);
});
