import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createAsyncMewaServerWithPostgres } from "./async-postgres-app.js";
import { createPostgresDatabaseStore } from "./database-store.js";
import { createDefaultAgentIdentity } from "./agent-identity.js";
import { attachmentHeaders } from "./attachments.js";
import { createSeed } from "./seed.js";
import type { FileStore } from "./file-store.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
const gate = () => { let open!: () => void; return { promise: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };
const blobId = "b".repeat(32), avatarId = "c".repeat(32), content = "PRIVATE_FILE_BYTES";
const secret = "file-download-test-secret-at-least-32-characters", token = "a".repeat(64), cookie = `mewa_session=${token}`;

async function fixture(t: TestContext) {
  // Exercise the supported PostgreSQL fallback, with no fanout to refresh API A.
  const previousRedisUrl = process.env.MEWA_REDIS_URL; delete process.env.MEWA_REDIS_URL;
  t.after(() => { if (previousRedisUrl === undefined) delete process.env.MEWA_REDIS_URL; else process.env.MEWA_REDIS_URL = previousRedisUrl; });
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `file_revoke_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(databaseUrl!); connection.searchParams.set("options", `-c search_path=${schema}`);
  const store = await createPostgresDatabaseStore({ connectionString: connection.href });
  const initial = createSeed(), now = new Date().toISOString(); initial.revision = 1; initial.ownedAgentsVersion = 1;
  initial.principals.find(person => person.id === "me")!.avatar = `/api/auth/avatars/${avatarId}`;
  const agent = initial.principals.find(person => person.id === "corn")!; agent.ownerId = "me";
  initial.auth = { accounts: { "files@example.test": { id: "me", email: "files@example.test", onboarded: true, createdAt: Date.now() } },
    sessions: { [createHmac("sha256", secret).update(`session:${token}`).digest("hex")]: { actorId: "me", expiresAt: Date.now() + 60_000 } }, challenges: {}, limits: {} };
  initial.conversations.push({ id: "file-scope-group", name: "File scope", kind: "group", ownerId: "me", memberIds: ["me", "xia", "corn"], createdAt: now });
  initial.messages.push({ id: "private-attachment", conversationId: "direct-corn", senderId: "me", text: "Private file", createdAt: now, reactions: {}, attachment: { type: "file", name: "private.txt", url: `/api/attachments/${blobId}` } });
  initial.agentWorkspaces = { corn: { agentId: "corn", identity: createDefaultAgentIdentity(agent, Date.now()), activities: [], approvals: [], schedules: [], claims: {}, toolResults: {},
    files: [{ id: "working-file", name: "private.txt", content: "", blobId, revision: 1, createdAt: now, updatedAt: now }],
    artifacts: [{ id: "private-artifact", agentId: "corn", fileId: "working-file", title: "Private result", name: "private.txt", summary: "Saved result", revision: 1, preview: "", content: "", blobId,
      conversationId: "file-scope-group", sourceMessageIds: [], runId: "file-run", createdAt: now, notification: "" }],
  } };
  await store.importDatabase(initial);
  let hold: { entered: ReturnType<typeof gate>; release: ReturnType<typeof gate> } | undefined;
  const held: NonNullable<typeof hold>[] = [];
  const fileStore: FileStore = {
    usage: () => ({ bytes: 0, files: 0, quotaBytes: 1_000_000, maxFiles: 100 }), list: () => [], prune: () => ({ removed: 0 }), discard: () => {},
    save: () => { throw new Error("This fixture does not upload"); },
    read: async () => {
      const pending = hold; hold = undefined;
      if (pending) { pending.entered.open(); await pending.release.promise; }
      return { data: Buffer.from(content), bytes: Buffer.byteLength(content),
        headers: attachmentHeaders({ id: blobId, ownerId: "me", name: "private.txt", type: "file", contentType: "text/plain", bytes: Buffer.byteLength(content) }) };
    },
  };
  const servers: Awaited<ReturnType<typeof createAsyncMewaServerWithPostgres>>[] = [];
  t.after(async () => {
    for (const pending of held) pending.release.open();
    for (const server of servers) server.httpServer.closeAllConnections();
    await Promise.all(servers.map(server => server.close())); await store.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });
  const start = async () => {
    const server = await createAsyncMewaServerWithPostgres({ connectionString: connection.href, runtimeRole: "api", auth: { secret }, provider: {}, fileStoreFactory: () => fileStore });
    servers.push(server); await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
  };
  const a = await start(), b = await start();
  const request = (base: string, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(base + path, {
    method, signal: AbortSignal.timeout(8_000), headers: { cookie, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const download = async (path: string) => {
    const allowed = await request(a, path); assert.equal(allowed.status, 200); assert.equal(await allowed.text(), content);
    const pending = { entered: gate(), release: gate() }; hold = pending; held.push(pending);
    const response = request(a, path); await pending.entered.promise;
    return { response, release: pending.release.open };
  };
  return { download, mutateOtherApi: (path: string, body: unknown = {}, method = "POST") => request(b, path, body, method), stored: () => store.load() };
}

for (const [label, path] of [["attachment", `/api/attachments/${blobId}`], ["avatar", `/api/auth/avatars/${avatarId}`]] as const) {
  test(`another API's committed logout revokes an awaiting ${label} download without Redis`, { skip: !databaseUrl, timeout: 20_000 }, async t => {
    const f = await fixture(t), pending = await f.download(path);
    const logout = await f.mutateOtherApi("/api/auth/logout"); assert.equal(logout.status, 200); await logout.text();
    assert.deepEqual((await f.stored())!.auth!.sessions, {}, "revocation is committed in PostgreSQL before file I/O completes");
    pending.release(); const response = await pending.response;
    assert.equal(response.status, 401); assert.equal((await response.json()).code, "AUTH_REQUIRED");
  });
}

test("another API's committed workspace file deletion revokes an awaiting blob download without Redis", { skip: !databaseUrl, timeout: 20_000 }, async t => {
  const f = await fixture(t), pending = await f.download("/api/agents/corn/files/working-file/download");
  const deleted = await f.mutateOtherApi("/api/agents/corn/files/working-file", { revision: 1 }, "DELETE"); assert.equal(deleted.status, 200); await deleted.text();
  assert.deepEqual((await f.stored())!.agentWorkspaces!.corn.files, []);
  pending.release(); const response = await pending.response;
  assert.equal(response.status, 404); assert.equal((await response.json()).code, "FILE_NOT_FOUND");
});

test("another API's committed scope removal revokes an awaiting artifact download without Redis", { skip: !databaseUrl, timeout: 20_000 }, async t => {
  const f = await fixture(t), pending = await f.download("/api/agents/corn/artifacts/private-artifact/download");
  const removed = await f.mutateOtherApi("/api/conversations/file-scope-group/members", { principalId: "corn", action: "remove" }); assert.equal(removed.status, 200); await removed.text();
  assert.equal((await f.stored())!.conversations.find(chat => chat.id === "file-scope-group")!.memberIds.includes("corn"), false);
  pending.release(); const response = await pending.response;
  assert.equal(response.status, 404); assert.equal((await response.json()).code, "ARTIFACT_NOT_FOUND");
});
