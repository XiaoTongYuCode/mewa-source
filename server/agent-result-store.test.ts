import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSeed } from "./seed.js";
import { createAgentResultStore, type AgentResultArtifact, type ResultScope } from "./agent-result-store.js";
import type { Message } from "../src/types.js";

const scope: ResultScope = { ownerId: "me", agentId: "corn", conversationId: "direct-corn" };
const foreign: ResultScope = { ownerId: "xia", agentId: "milo", conversationId: "xia-milo" };
const timestamp = Date.parse("2026-10-12T09:00:00Z");
const source = (id: string, extra: Partial<Message> = {}): Message => ({ id, conversationId: scope.conversationId, senderId: "me", text: `原消息 ${id}`, createdAt: new Date(timestamp).toISOString(), reactions: {}, ...extra });
function fixture() {
  const db = createSeed(); db.messages = [source("source-1"), source("source-2"), source("foreign-message", { conversationId: foreign.conversationId, senderId: foreign.ownerId })];
  db.conversations.push({ id: foreign.conversationId, kind: "direct", name: "Other private chat", memberIds: [foreign.ownerId, foreign.agentId], createdAt: new Date(timestamp).toISOString() });
  let writes = 0, failed = false, clock = timestamp, saved = structuredClone(db);
  const options = { db, now: () => clock++, commit() { if (failed) throw new Error("disk unavailable"); writes++; saved = structuredClone(db); } };
  return { db, options, service: createAgentResultStore(options), writes: () => writes, saved: () => saved, fail: () => { failed = true; }, recover: () => { failed = false; } };
}
function filler(runId: string, index: number): AgentResultArtifact {
  return { ...scope, id: `filler-${index}`, runId, toolName: "web_fetch", toolId: `call-${index}`, text: "{}", sources: [], length: 2,
    contentVersion: createHash("sha256").update("{}").digest("hex"), createdAt: new Date(index).toISOString() };
}

test("group receipts retain other participants' current-chat evidence, remain scoped, and revoke with membership", () => {
  const f = fixture(), groupScope = { ...scope, conversationId: "weekend" };
  const evidence = source("group-member", { conversationId: groupScope.conversationId, senderId: "xia", text: "群成员提供的公开网页资料" });
  f.db.messages.push(evidence);
  const ref = f.service.remember(groupScope, "group-run", "read_chat_message", "member-read", { messageId: evidence.id, content: evidence.text })!;
  assert.equal(f.service.execute({ resultId: ref.id }, groupScope).error, undefined);
  assert.equal(f.service.list({}, groupScope).total, 1);
  assert.equal(f.service.execute({ resultId: ref.id }, scope).code, "RESULT_NOT_FOUND");
  assert.equal(f.service.execute({ resultId: ref.id }, { ...groupScope, ownerId: "xia" }).code, "RESULT_SCOPE_DENIED");
  evidence.text = "群成员更正了资料";
  assert.equal(f.service.execute({ resultId: ref.id }, groupScope).code, "RESULT_SOURCE_STALE");
  assert.equal(f.service.list({}, groupScope).invalidated, 1);
  const fresh = f.service.remember(groupScope, "group-run", "read_chat_message", "fresh-member-read", { messageId: evidence.id, content: evidence.text })!;
  const group = f.db.conversations.find(item => item.id === groupScope.conversationId)!;
  for (const removed of ["me", "corn"]) {
    group.memberIds = ["me", "corn", "xia", "milo"].filter(id => id !== removed);
    assert.equal(f.service.execute({ resultId: fresh.id }, groupScope).code, "RESULT_SCOPE_DENIED");
    assert.equal(f.service.list({}, groupScope).code, "RESULT_SCOPE_DENIED");
    assert.equal(f.service.remember(groupScope, "revoked", "web_fetch", `revoked-${removed}`, { text: "blocked" }), undefined);
  }
});

test("results persist exact JSON, survive recovery and paginate Unicode without losing version-bound references", () => {
  const f = fixture(), record = { toolName: "web_fetch", arguments: { url: "https://example.test" }, result: { text: "🌱资料".repeat(3000) } };
  const ref = f.service.remember(scope, "run-a", "web_fetch", "call-a", record)!;
  assert.equal(f.writes(), 1);
  assert.deepEqual(f.service.remember(scope, "run-a", "web_fetch", "call-a", record), ref);
  assert.equal(f.writes(), 1);
  const recovered = createAgentResultStore({ ...f.options, db: structuredClone(f.saved()) });
  let offset: unknown = 0, complete = "";
  do {
    const page = recovered.execute({ resultId: ref.id, contentVersion: ref.contentVersion, offset, limit: 777 }, scope);
    assert.equal(page.error, undefined); complete += page.content; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(complete, JSON.stringify(record));
  assert.equal(ref.length, Array.from(complete).length);
  assert.equal(recovered.execute({ resultId: ref.id, contentVersion: "wrong" }, scope).code, "RESULT_VERSION_CONFLICT");
  assert.throws(() => f.service.remember(scope, "run-a", "web_fetch", "call-a", { different: true }), /已有不同内容/);
});

test("runtime scope capabilities stay live and never enter immutable evidence or its identity", () => {
  const f = fixture(), controller = new AbortController();
  const browserRequest = { sourceMessageId: "source-1", sourceVersion: "v1" };
  const runtimeScope = { ...scope, runId: "parent", signal: controller.signal, browserRequest, allowBackgroundStart: true };
  const ref = f.service.remember(runtimeScope, "browser-run", "browser_open", "initial", { text: "complete browser evidence" })!;
  const artifact = f.db.agentResultArtifacts![ref.id];
  for (const key of ["signal", "browserRequest", "allowBackgroundStart"]) assert(!Object.hasOwn(artifact, key));
  assert.equal(Object.isFrozen(controller.signal), false);
  assert.equal(Object.isFrozen(browserRequest), false);
  const combined = AbortSignal.any([controller.signal]);
  let aborted = false; combined.addEventListener("abort", () => { aborted = true; });
  assert.deepEqual(f.service.remember(scope, "browser-run", "browser_open", "initial", { text: "complete browser evidence" }), ref);
  assert.equal(f.writes(), 1);
  assert.equal(f.service.list({}, runtimeScope).cursor, f.service.list({}, scope).cursor);
  assert.match(String(f.service.execute({ resultId: ref.id }, runtimeScope).content), /complete browser evidence/);
  controller.abort(); assert(aborted);
});

test("another run cannot evict pinned evidence when retention reaches 1000 artifacts", () => {
  const f = fixture(); f.service.begin("run-a");
  const ref = f.service.remember(scope, "run-a", "web_fetch", "live-a", { text: "run A still needs this" })!;
  f.db.agentResultArtifacts![ref.id] = { ...f.db.agentResultArtifacts![ref.id], createdAt: new Date(0).toISOString() };
  for (let index = 1; index <= 999; index++) f.db.agentResultArtifacts![`filler-${index}`] = filler(`old-run-${index}`, index);
  f.service.begin("run-b");
  const second = f.service.remember(scope, "run-b", "web_fetch", "live-b", { text: "new evidence" })!;
  assert.equal(Object.keys(f.db.agentResultArtifacts!).length, 1000);
  assert.equal(f.service.execute({ resultId: ref.id }, scope).error, undefined);
  assert.equal(f.service.execute({ resultId: second.id }, scope).error, undefined);
  assert.equal(f.db.agentResultArtifacts!["filler-1"], undefined);
  f.service.end("run-b"); f.service.end("run-a");
});

test("nested pins permit temporary overage then prune after the last consumer releases", () => {
  const f = fixture(); f.service.begin("run-a"); f.service.begin("run-a"); f.service.begin("run-b");
  f.db.agentResultArtifacts = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => { const item = filler("run-a", index); return [item.id, item]; }));
  const added = f.service.remember(scope, "run-b", "web_fetch", "new", { text: "new evidence" })!;
  assert.equal(Object.keys(f.db.agentResultArtifacts!).length, 1001);
  f.service.end("run-a"); assert.equal(Object.keys(f.db.agentResultArtifacts!).length, 1001);
  f.service.end("run-a"); assert.equal(Object.keys(f.db.agentResultArtifacts!).length, 1000);
  assert.equal(f.db.agentResultArtifacts!["filler-0"], undefined);
  assert.equal(f.service.execute({ resultId: added.id }, scope).error, undefined);
});

test("arguments and nested quote/source references bind artifacts to original messages, and edits or deletion revoke them", () => {
  const f = fixture();
  const argumentRef = f.service.remember(scope, "args", "read_attachment", "one", { arguments: { messageId: "source-1" }, result: { content: "long attachment text" } })!;
  const quoteRef = f.service.remember(scope, "quotes", "search_context", "two", { result: { quotes: [{ messageId: "source-2", text: "原文摘录" }] } })!;
  const idsRef = f.service.remember(scope, "ids", "read_context_summary", "three", { result: { sourceMessageIds: ["source-1", "source-2"] } })!;
  assert.deepEqual(f.db.agentResultArtifacts![argumentRef.id].sources?.map(item => item.messageId), ["source-1"]);
  assert.deepEqual(f.db.agentResultArtifacts![idsRef.id].sources?.map(item => item.messageId), ["source-1", "source-2"]);
  f.db.messages[0].text = "主人已经更正原文";
  assert.equal(f.service.execute({ resultId: argumentRef.id }, scope).code, "RESULT_SOURCE_STALE");
  assert.equal(f.service.execute({ resultId: idsRef.id }, scope).code, "RESULT_SOURCE_STALE");
  assert.equal(f.service.execute({ resultId: quoteRef.id }, scope).error, undefined);
  f.db.messages[1].deletedAt = new Date(timestamp + 1000).toISOString();
  assert.equal(f.service.execute({ resultId: quoteRef.id }, scope).code, "RESULT_SOURCE_STALE");
  const listing = f.service.list({}, scope);
  assert.equal(listing.total, 0); assert.equal(listing.invalidated, 3);
  assert(!JSON.stringify(listing).includes("long attachment text"));
  assert.throws(() => f.service.remember(scope, "late", "read_attachment", "late", { arguments: { messageId: "source-2" }, result: { content: "stale" } }), /已变化/);
});

test("observed source fingerprints cannot be rebound to edited content during result retention", () => {
  const f = fixture(), message = f.db.messages[0];
  const fingerprint = createHash("sha256").update(JSON.stringify([message.id, message.conversationId, message.senderId, message.createdAt, message.text, message.replyToId, message.attachment, message.reactions])).digest("hex");
  message.text = "已经编辑";
  assert.throws(() => f.service.remember(scope, "stale-read", "read_chat_message", "one", { result: { messageId: message.id, fingerprint, content: "编辑前原文" } }), /已变化/);
  assert.equal(f.db.agentResultArtifacts, undefined);
});

test("external and foreign-chat message IDs do not create local source bindings or cross-chat result access", () => {
  const f = fixture();
  const external = f.service.remember(scope, "mail", "google_mail_read", "one", { arguments: { messageId: "provider-message-123" }, result: { id: "foreign-message", text: "connector data" } })!;
  assert.deepEqual(f.db.agentResultArtifacts![external.id].sources, []);
  const other = f.service.remember(foreign, "foreign-run", "web_fetch", "two", { text: "OTHER_PRIVATE_RESULT" })!;
  f.db.messages[2].deletedAt = new Date(timestamp).toISOString();
  assert.equal(f.service.execute({ resultId: external.id }, scope).error, undefined);
  assert.equal(f.service.execute({ resultId: other.id }, scope).code, "RESULT_NOT_FOUND");
  assert.equal(f.service.execute({ resultId: external.id }, { ...scope, ownerId: "xia" }).code, "RESULT_SCOPE_DENIED");
  assert.equal(f.service.list({}, { ...scope, conversationId: "weekend" }).total, 0);
  assert.equal(f.service.execute({ resultId: external.id }, { ...scope, conversationId: "weekend" }).code, "RESULT_NOT_FOUND");
  assert.equal(f.service.list({ runId: "foreign-run" }, scope).total, 0);
  assert(!JSON.stringify(f.service.list({}, scope)).includes(other.id));
});

test("the result directory pages every valid reference and rejects stale cursors without exposing result bodies", () => {
  const f = fixture();
  const refs = Array.from({ length: 23 }, (_, index) => f.service.remember(scope, index < 12 ? "run-a" : "run-b", "web_fetch", `call-${index}`, { text: `BODY_SECRET_${index}` })!);
  f.service.begin("run-a");
  let offset: unknown = 0, cursor: unknown, ids: string[] = [];
  do {
    const page = f.service.list({ offset, limit: 7, ...(cursor ? { cursor } : {}) }, scope);
    assert.equal(page.error, undefined); assert(!JSON.stringify(page).includes("BODY_SECRET"));
    const items = page.items as { resultRef: { id: string }; runId: string; active: boolean }[];
    ids.push(...items.map(item => item.resultRef.id));
    if (offset === 0) assert(items.every(item => item.runId === "run-a" && item.active));
    offset = page.nextOffset; cursor = page.cursor;
  } while (offset !== null);
  assert.equal(ids.length, 23); assert.equal(new Set(ids).size, 23);
  assert.deepEqual([...ids].sort(), refs.map(item => item.id).sort());
  assert.equal(f.service.list({ runId: "run-b" }, scope).total, 11);
  f.service.end("run-a");
  assert.equal(f.service.list({ offset: 7, cursor }, scope).code, "RESULT_LIST_STALE");
  assert.equal(f.service.list({ offset: -1 }, scope).code, "RESULT_INVALID_INPUT");
  assert.equal(f.service.list({ ownerId: "xia" }, scope).code, "RESULT_INVALID_INPUT");
});

test("retention and release persistence failures restore both new entries and evicted evidence", () => {
  const f = fixture(); f.fail();
  assert.throws(() => f.service.remember(scope, "first", "web_fetch", "first", { text: "new" }), /disk unavailable/);
  assert.equal(f.db.agentResultArtifacts, undefined);
  f.recover(); f.service.begin("run-a"); f.service.begin("run-b");
  f.db.agentResultArtifacts = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => { const item = filler("run-a", index); return [item.id, item]; }));
  f.service.remember(scope, "run-b", "web_fetch", "new", { text: "new" });
  const before = structuredClone(f.db.agentResultArtifacts); f.fail();
  assert.throws(() => f.service.end("run-a"), /disk unavailable/);
  assert.deepEqual(f.db.agentResultArtifacts, before);
  f.recover(); f.service.end("run-a");
  assert.equal(Object.keys(f.db.agentResultArtifacts!).length, 1000);
  const beforeInsert = structuredClone(f.db.agentResultArtifacts); f.fail();
  assert.throws(() => f.service.remember(scope, "new-run", "web_fetch", "newest", { text: "must rollback" }), /disk unavailable/);
  assert.deepEqual(f.db.agentResultArtifacts, beforeInsert);
});

test("legacy chat snapshots without provenance fail closed, while independent external evidence remains readable", () => {
  const f = fixture();
  const chat = f.service.remember(scope, "chat", "read_chat_message", "one", { messageId: "source-1", content: "old text" })!;
  const external = f.service.remember(scope, "public", "web_fetch", "two", { text: "public source" })!;
  const { sources: _chatSources, ...legacyChat } = f.db.agentResultArtifacts![chat.id];
  const { sources: _externalSources, ...legacyExternal } = f.db.agentResultArtifacts![external.id];
  f.db.agentResultArtifacts![chat.id] = legacyChat;
  f.db.agentResultArtifacts![external.id] = legacyExternal;
  assert.equal(f.service.execute({ resultId: chat.id }, scope).code, "RESULT_SOURCE_STALE");
  assert.equal(f.service.execute({ resultId: external.id }, scope).error, undefined);
  assert.equal(f.service.list({}, scope).total, 1);
});

test("single-result size limits and invalid paging never mutate the stored evidence", () => {
  const f = fixture();
  assert.throws(() => f.service.remember(scope, "large", "web_fetch", "large", { text: "x".repeat(2_000_000) }), /超过/);
  assert.equal(f.db.agentResultArtifacts, undefined);
  const ref = f.service.remember(scope, "valid", "web_fetch", "valid", { text: "ok" })!;
  assert.equal(f.service.execute({ resultId: ref.id, offset: ref.length + 1 }, scope).code, "RESULT_INVALID_OFFSET");
  assert.equal(f.service.execute({ resultId: ref.id, limit: 6001 }, scope).code, "RESULT_INVALID_INPUT");
  assert.equal(f.service.remember(scope, "read", "read_tool_result", "read", { content: "avoid recursive copies" }), undefined);
  assert.equal(f.service.remember(scope, "list", "list_tool_results", "list", { items: [] }), undefined);
  assert.equal(f.writes(), 1);
});


test("retained result directories never claim to be an exhaustive execution history", () => {
  const f = fixture();
  const absent = f.service.list({}, scope);
  assert.equal(absent.total, 0);
  assert.equal(absent.completeExecutionHistory, false);
  assert.equal(absent.absenceProvesNonExecution, false);
  const old = f.service.remember(scope, "old-run", "run_code", "old", { stdout: "5050" })!;
  f.db.agentResultArtifacts = { [old.id]: f.db.agentResultArtifacts![old.id], ...Object.fromEntries(Array.from({ length: 1000 }, (_, i) => { const item = filler("newer", i); item.createdAt = "2099-01-01T00:00:00Z"; return [item.id, item]; })) };
  f.service.begin("old-run"); f.service.end("old-run");
  const missing = f.service.list({ runId: "old-run" }, scope);
  assert.equal(missing.total, 0);
  assert.equal(missing.coverage, "retained_results_only");
  assert.equal(missing.completeExecutionHistory, false);
  assert.equal(missing.absenceProvesNonExecution, false);
});
