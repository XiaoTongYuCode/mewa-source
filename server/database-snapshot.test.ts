import test from "node:test";
import assert from "node:assert/strict";
import { cloneDatabaseState } from "./database-snapshot.js";
import { createSeed } from "./seed.js";

test("rollback snapshots share immutable evidence while isolating all mutable state and collections", () => {
  const database = createSeed();
  database.agentResultArtifacts = { evidence: { id: "evidence", ownerId: "me", agentId: "corn", conversationId: "direct-corn", runId: "run", toolName: "web_fetch", toolId: "tool", text: "evidence".repeat(100_000), contentVersion: "v1", createdAt: "2026-10-28", sources: [{ messageId: "message", fingerprint: "v1" }] } };
  const snapshot = cloneDatabaseState(database);
  assert.equal(snapshot.agentResultArtifacts!.evidence, database.agentResultArtifacts.evidence);
  assert.throws(() => { database.agentResultArtifacts!.evidence.text = "tampered"; }, TypeError);
  assert.throws(() => { database.agentResultArtifacts!.evidence.sources![0].fingerprint = "tampered"; }, TypeError);
  database.messages[0].text = "changed";
  delete database.agentResultArtifacts.evidence;
  assert.notEqual(snapshot.messages[0].text, "changed");
  assert.equal(snapshot.agentResultArtifacts!.evidence.contentVersion, "v1");
  const restored = cloneDatabaseState(snapshot);
  assert.deepEqual(restored, snapshot);
  assert.notEqual(restored.messages, snapshot.messages);
  assert.notEqual(restored.agentResultArtifacts, snapshot.agentResultArtifacts);
  assert.equal(restored.agentResultArtifacts!.evidence, snapshot.agentResultArtifacts!.evidence);
});

test("rollback snapshots retain optional-field shape without creating evidence collections", () => {
  const database = createSeed();
  assert.equal(Object.hasOwn(cloneDatabaseState(database), "agentResultArtifacts"), false);
  database.agentResultArtifacts = undefined;
  assert.equal(Object.hasOwn(cloneDatabaseState(database), "agentResultArtifacts"), true);
});
