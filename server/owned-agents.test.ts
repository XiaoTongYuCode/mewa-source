import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMewaServer } from "./app.js";
import { createSeed, type Database } from "./seed.js";
import { ensureOwnAgent, migrateOwnedAgents, migrateAvatarAppearances } from "./owned-agents.js";

function oldDatabase(): Database {
  const seed = createSeed();
  const createdAt = "2026-10-09T12:00:00.000Z";
  return {
    version: 1,
    principals: [
      { id: "alice", kind: "human", name: "Alice", avatar: "/avatars/onboard-1.svg", bio: "", online: true },
      { id: "bob", kind: "human", name: "Bob", avatar: "/avatars/onboard-2.svg", bio: "", online: true },
      ...seed.principals.filter(p => p.kind === "agent").map(({ ownerId: _owner, ...p }) => p),
    ],
    conversations: [
      { id: "private-alice", name: "Corn", kind: "direct", memberIds: ["alice", "corn"], createdAt },
      { id: "private-bob", name: "Milo", kind: "direct", memberIds: ["bob", "milo"], createdAt },
      { id: "shared", name: "Shared history", kind: "group", memberIds: ["alice", "bob", "corn", "milo"], ownerId: "alice", createdAt },
    ],
    messages: [
      { id: "human", conversationId: "private-alice", senderId: "alice", text: "[Corn] 这是我输入的原文", createdAt, recipientIds: ["corn"], readBy: { corn: createdAt }, reactions: {} },
      { id: "answer", conversationId: "private-alice", senderId: "corn", text: "[Corn] [Corn] 你好", createdAt, recipientIds: ["alice"], readBy: { alice: createdAt }, reactions: { "❤️": ["corn", "alice"] }, replyToId: "human" },
      { id: "group-answer", conversationId: "shared", senderId: "corn", text: "大家好", createdAt, recipientIds: ["alice", "bob", "milo"], readBy: { milo: createdAt }, reactions: {} },
    ],
    friendsByActor: { alice: ["corn", "bob"], bob: ["milo", "corn"] },
    requests: {},
    pendingAgentReplies: { "pending-old": { messageId: "human", agentId: "corn" } },
    auth: { accounts: {
      "alice@example.test": { id: "alice", email: "alice@example.test", onboarded: true, createdAt: Date.parse(createdAt) },
      "bob@example.test": { id: "bob", email: "bob@example.test", onboarded: true, createdAt: Date.parse(createdAt) },
    }, sessions: {}, challenges: {}, limits: {} },
  };
}

test("legacy private chats move to distinct owned agents without losing history and restart is idempotent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mewa-owned-migration-"));
  const dataFile = join(directory, "db.json");
  const original = oldDatabase();
  const raw = JSON.stringify(original, null, 2);
  writeFileSync(dataFile, raw, { mode: 0o600 });
  const options = { dataFile, provider: {}, auth: { secret: "migration-tests-only-secret-at-least-32-characters" } };
  let server = createMewaServer(options);
  try {
    const db = JSON.parse(readFileSync(dataFile, "utf8")) as Database;
    const aliceAgent = db.principals.find(p => p.ownerId === "alice")!;
    const bobAgent = db.principals.find(p => p.ownerId === "bob")!;
    assert.equal(aliceAgent.name, "Corn");
    assert.equal(bobAgent.name, "Milo");
    assert.notEqual(aliceAgent.id, bobAgent.id);
    assert.deepEqual(db.conversations.map(c => c.id), original.conversations.map(c => c.id));
    assert.deepEqual(db.messages.map(m => m.id), original.messages.map(m => m.id));
    assert.deepEqual(db.conversations.find(c => c.id === "private-alice")?.memberIds, ["alice", aliceAgent.id]);
    assert.deepEqual(db.conversations.find(c => c.id === "shared")?.memberIds, original.conversations.find(c => c.id === "shared")?.memberIds);
    assert.equal(db.messages.find(m => m.id === "answer")?.senderId, aliceAgent.id);
    assert.equal(db.messages.find(m => m.id === "answer")?.text, "你好");
    assert.equal(db.messages.find(m => m.id === "human")?.text, "[Corn] 这是我输入的原文");
    assert.equal(db.messages.find(m => m.id === "group-answer")?.senderId, "corn");
    assert.equal(db.messages.find(m => m.id === "answer")?.replyToId, "human");
    assert.deepEqual(db.messages.find(m => m.id === "answer")?.reactions, { "❤️": [aliceAgent.id, "alice"] });
    assert.deepEqual(db.messages.find(m => m.id === "human")?.recipientIds, [aliceAgent.id]);
    assert.equal(db.messages.find(m => m.id === "human")?.readBy?.[aliceAgent.id], original.messages[0].readBy!.corn);
    assert.equal(db.pendingAgentReplies?.["pending-old"].agentId, aliceAgent.id);
    assert.deepEqual(db.friendsByActor.alice, [aliceAgent.id, "bob"]);
    assert.deepEqual(db.friendsByActor.bob, [bobAgent.id]);
    assert(!server.snapshot("bob").principals.some(p => p.id === aliceAgent.id), "private owned agents are not a public catalog");
    assert(server.snapshot("bob").principals.filter(p => p.id !== bobAgent.id).every(p => !p.soul));
    await server.close();
    server = createMewaServer(options);
    const restarted = JSON.parse(readFileSync(dataFile, "utf8")) as Database;
    assert.deepEqual(restarted.principals, db.principals);
    assert.deepEqual(restarted.conversations, db.conversations);
    assert.deepEqual(restarted.messages, db.messages);
    assert.deepEqual(restarted.pendingAgentReplies, db.pendingAgentReplies);
  } finally {
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("existing owned personality is preserved and repeated provisioning never creates a second agent", () => {
  const db = oldDatabase();
  const agent = ensureOwnAgent(db, "alice");
  agent.name = "芽";
  agent.soul = "Custom, private personality";
  assert.equal(ensureOwnAgent(db, "alice").id, agent.id);
  migrateOwnedAgents(db);
  assert.equal(ensureOwnAgent(db, "alice").soul, "Custom, private personality");
  assert.equal(db.principals.filter(p => p.ownerId === "alice").length, 1);
  assert.equal(migrateOwnedAgents(db), false);
});


test("avatar migration fills defaults without replacing existing customization", () => {
  const db = oldDatabase();
  const agent = ensureOwnAgent(db, "alice");
  agent.avatarAppearance = { shape: "goutte", color: "turquoise" };
  const legacy = db.principals.find(person => person.id === "corn")!;
  delete legacy.avatarAppearance;
  migrateAvatarAppearances(db);
  assert.deepEqual(agent.avatarAppearance, { shape: "goutte", color: "turquoise" });
  assert.deepEqual(legacy.avatarAppearance, { shape: "cercle", color: "bleu" });
  assert(db.principals.filter(person => person.kind === "human").every(person => !person.avatarAppearance));
  const once = structuredClone(db.principals);
  migrateAvatarAppearances(db);
  assert.deepEqual(db.principals, once);
});
