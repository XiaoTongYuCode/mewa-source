import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import sharp from "sharp";
import { createMewaServerWithPostgres } from "./postgres-app.js";
import { createPostgresFileStoreFactory } from "./postgres-files.js";
import type { Bootstrap, Principal } from "../src/types.js";

const url = process.env.MEWA_TEST_DATABASE_URL;
type Coordinator = Awaited<ReturnType<typeof createMewaServerWithPostgres>>;
type Running = { coordinator: Coordinator; base: string };

async function fixture(t: TestContext, attachmentLimits?: { quotaBytes?: number; maxFilesPerOwner?: number }) {
  const admin = new Pool({ connectionString: url });
  const schema = `app_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(url!); scoped.searchParams.set("options", `-c search_path=${schema}`);
  const sql = new Pool({ connectionString: scoped.href });
  const directory = mkdtempSync(join(tmpdir(), "mewa-pg-app-"));
  const deliveries = new Map<string, string>();
  const smsDeliveries = new Map<string, string>();
  const nodes = new Set<Running>();
  t.after(async () => {
    for (const node of nodes) await node.coordinator.close();
    await sql.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
    rmSync(directory, { recursive: true, force: true });
  });
  const start = async (): Promise<Running> => {
    const files = attachmentLimits ? await createPostgresFileStoreFactory({ connectionString: scoped.href }) : undefined;
    if (files) t.after(() => files.close());
    const coordinator = await createMewaServerWithPostgres({ connectionString: scoped.href,
      dataFile: join(directory, "must-not-be-created.json"), provider: {},
      auth: { secret: "postgres-app-tests-only-stable-auth-secret", sendCode: async (email, code) => { deliveries.set(email, code); },
        sendSmsCode: async (phone, code) => { smsDeliveries.set(phone, code); } },
      ...(files ? { fileStoreFactory: (scope, limits) => files(scope, { ...limits, ...(scope === "attachments" ? attachmentLimits : {}) }) } : {}),
    });
    await new Promise<void>(resolve => coordinator.httpServer.listen(0, "127.0.0.1", resolve));
    const address = coordinator.httpServer.address(); assert(address && typeof address !== "string");
    const node = { coordinator, base: `http://127.0.0.1:${address.port}` };
    nodes.add(node);
    return node;
  };
  const stop = async (node: Running) => { await node.coordinator.close(); nodes.delete(node); };
  const api = async (node: Running, path: string, body?: unknown, cookie = "", method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${node.base}/api${path}`, { method, headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (node: Running, email: string, name: string) => {
    const issued = await api(node, "/auth/code", { email }); assert.equal(issued.status, 200);
    const code = deliveries.get(email); assert(code);
    assert(!JSON.stringify(issued.data).includes(code));
    const verified = await api(node, "/auth/verify", { challengeId: issued.data.challengeId, code }); assert.equal(verified.status, 200);
    const setCookie = verified.headers.get("set-cookie"); assert(setCookie);
    assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Lax/);
    const cookie = setCookie.split(";")[0];
    assert.equal((await api(node, "/auth/onboard", { name, avatar: "/avatars/onboard-1.svg", agent: { name: `${name} Bot`, avatar: "/avatars/corn.png" } }, cookie)).status, 200);
    const bootstrap = (await api(node, "/bootstrap", undefined, cookie)).data as Bootstrap;
    const owner = bootstrap.principals.find(person => person.kind === "human" && person.name === name) as Principal;
    const agent = bootstrap.principals.find(person => person.kind === "agent" && person.ownerId === owner?.id) as Principal;
    assert(owner); assert(agent);
    return { cookie, owner, agent, bootstrap };
  };
  return { start, stop, api, login, sql, directory, smsDeliveries };
}

test("phone OTP cooldown, verification and sessions survive coordinator changes and restarts", { skip: !url, timeout: 30000 }, async t => {
  const f = await fixture(t), first = await f.start(), second = await f.start();
  const results = await Promise.all([
    f.api(first, "/auth/code", { account: "13800138000" }),
    f.api(second, "/auth/code", { account: "+86 13800138000" }),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 429]);
  const issued = results.find(r => r.status === 200)!.data;
  const code = f.smsDeliveries.get("+8613800138000"); assert(code);
  await f.stop(first);
  const verified = await f.api(second, "/auth/verify", { challengeId: issued.challengeId, code });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.user.phone, "+8613800138000");
  const cookie = verified.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await f.api(second, "/auth/onboard", { name: "Phone", avatar: "/avatars/onboard-1.svg", agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie)).status, 200);
  await f.stop(second);
  const restarted = await f.start();
  assert.equal((await f.api(restarted, "/auth/session", undefined, cookie)).data.user.id, verified.data.user.id);
  assert.equal((await f.api(restarted, "/bootstrap", undefined, cookie)).status, 200);
  assert.equal((await f.api(restarted, "/auth/verify", { challengeId: issued.challengeId, code })).status, 400);
  await f.api(restarted, "/auth/logout", {}, cookie);
  assert.equal((await f.api(restarted, "/bootstrap", undefined, cookie)).status, 401);
  const rows = await f.sql.query("SELECT payload FROM mewa_accounts");
  assert.equal(rows.rowCount, 1);
  assert.equal(rows.rows[0].payload.phone, "+8613800138000");
  assert.equal(rows.rows[0].payload.email, undefined);
});

test("two PostgreSQL HTTP coordinators share durable identities, private workspaces, files and session revocation", { skip: !url, timeout: 30000 }, async t => {
  const f = await fixture(t);
  const first = await f.start();
  const second = await f.start();
  assert.equal((await f.api(first, "/bootstrap")).status, 401);
  const [alice, bob] = await Promise.all([f.login(first, "pg-alice@example.test", "Alice"), f.login(second, "pg-bob@example.test", "Bob")]);
  assert.equal((await f.api(second, "/auth/session", undefined, alice.cookie)).data.user.id, alice.owner.id);
  assert.equal((await f.api(first, "/auth/session", undefined, bob.cookie)).data.user.id, bob.owner.id);
  assert.equal((await f.api(first, `/agents/${alice.agent.id}/workspace`, undefined, bob.cookie)).status, 403);
  const workspace = await f.api(first, `/agents/${alice.agent.id}/workspace`, undefined, alice.cookie);
  assert.equal(workspace.status, 200);
  const identity = await f.api(first, `/agents/${alice.agent.id}/identity`, { revision: workspace.data.identity.revision, memory: "喜欢安静的早晨", mainPrompt: "OWNER PRIVATE PROMPT" }, alice.cookie, "PATCH");
  assert.equal(identity.status, 200);
  assert.equal((await f.api(second, `/agents/${alice.agent.id}/workspace`, undefined, alice.cookie)).data.identity.memory, "喜欢安静的早晨");
  const imageBytes = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#5096f0" } }).png().toBuffer();
  const uploaded = await f.api(first, "/auth/avatar", { image: `data:image/png;base64,${imageBytes.toString("base64")}` }, alice.cookie);
  assert.equal(uploaded.status, 200);
  const avatarUrl = uploaded.data.avatar as string;
  const avatar = await fetch(`${second.base}${avatarUrl}`, { headers: { Cookie: alice.cookie } });
  assert.equal(avatar.status, 200);
  assert.equal(avatar.headers.get("content-type"), "image/webp");
  const normalized = Buffer.from(await avatar.arrayBuffer());
  const metadata = await sharp(normalized).metadata();
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.width, 512); assert.equal(metadata.height, 512);
  assert.notDeepEqual(normalized, imageBytes);
  assert.equal((await fetch(`${second.base}${avatarUrl}`, { headers: { Cookie: bob.cookie } })).status, 404);
  const privateChat = alice.bootstrap.conversations.find(chat => chat.memberIds.includes(alice.agent.id)); assert(privateChat);
  const attachmentBytes = Buffer.from("private persisted attachment");
  const message = await f.api(first, "/messages", { conversationId: privateChat.id, requestId: randomUUID(), text: "请保存这个附件", attachment: { name: "private.txt", type: "file", url: `data:text/plain;base64,${attachmentBytes.toString("base64")}` } }, alice.cookie);
  assert.equal(message.status, 201);
  const fileUrl = message.data.attachment.url as string;
  const privateFile = await fetch(`${second.base}${fileUrl}`, { headers: { Cookie: alice.cookie } });
  assert.equal(privateFile.status, 200); assert.deepEqual(Buffer.from(await privateFile.arrayBuffer()), attachmentBytes);
  assert.equal((await fetch(`${second.base}${fileUrl}`, { headers: { Cookie: bob.cookie } })).status, 404);
  assert.equal((await f.api(first, "/friends", { principalId: bob.owner.id }, alice.cookie)).status, 200);
  assert.equal((await f.api(second, "/friends", { principalId: alice.owner.id }, bob.cookie)).status, 200);
  const direct = await f.api(first, "/conversations", { kind: "direct", memberIds: [bob.owner.id] }, alice.cookie);
  assert.equal(direct.status, 201);
  const [left, right] = await Promise.all([
    f.api(first, "/messages", { conversationId: direct.data.id, requestId: "alice-concurrent", text: "Alice concurrent message" }, alice.cookie),
    f.api(second, "/messages", { conversationId: direct.data.id, requestId: "bob-concurrent", text: "Bob concurrent message" }, bob.cookie),
  ]);
  assert.equal(left.status, 201); assert.equal(right.status, 201);
  const messages = (await f.api(first, "/bootstrap", undefined, alice.cookie)).data.messages;
  assert(messages.some((item: { id: string }) => item.id === left.data.id)); assert(messages.some((item: { id: string }) => item.id === right.data.id));
  assert.equal((await f.api(second, "/messages", { conversationId: direct.data.id, requestId: "alice-concurrent", text: "Alice concurrent message" }, alice.cookie)).data.id, left.data.id);
  await f.stop(first);
  const restarted = await f.start();
  const restored = await f.api(restarted, "/bootstrap", undefined, alice.cookie);
  assert.equal(restored.status, 200);
  assert(restored.data.messages.some((item: { id: string }) => item.id === message.data.id));
  assert.equal(restored.data.principals.find((item: { id: string }) => item.id === alice.owner.id).avatar, avatarUrl);
  assert.equal((await f.api(restarted, `/agents/${alice.agent.id}/workspace`, undefined, alice.cookie)).data.identity.mainPrompt, "OWNER PRIVATE PROMPT");
  assert.deepEqual(Buffer.from(await (await fetch(`${restarted.base}${fileUrl}`, { headers: { Cookie: alice.cookie } })).arrayBuffer()), attachmentBytes);
  assert.deepEqual(readdirSync(f.directory), [], "PostgreSQL runtime must not create state, attachment, avatar or quota files");
  assert.equal((await f.api(restarted, "/auth/logout", {}, alice.cookie)).status, 200);
  assert.equal((await f.api(second, "/auth/session", undefined, alice.cookie)).data.user, null);
  assert.equal((await f.api(second, "/bootstrap", undefined, alice.cookie)).status, 401);
  assert.equal((await f.api(second, "/bootstrap", undefined, bob.cookie)).status, 200);
});

test("resident HTTP stays responsive during background work without releasing the cross-process lease", { skip: !url, timeout: 30000 }, async t => {
  const f = await fixture(t);
  const first = await f.start(), second = await f.start();
  const alice = await f.login(first, "resident-alice@example.test", "Alice");
  const bob = await f.login(second, "resident-bob@example.test", "Bob");
  const workspacePath = `/agents/${alice.agent.id}/workspace`;
  const workspace = await f.api(first, workspacePath, undefined, alice.cookie);
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const work = first.coordinator.runExclusive(async () => { started(); await gate; });
  await entered;
  let otherFinished = false;
  const other = f.api(second, workspacePath, undefined, alice.cookie).then(value => { otherFinished = true; return value; });
  try {
    const checks = async () => {
      assert.equal((await f.api(second, "/health")).data.check, "liveness", "liveness bypasses another process's held lease");
      assert.equal((await f.api(first, "/bootstrap", undefined, alice.cookie)).status, 200);
      assert.equal((await f.api(first, workspacePath, undefined, bob.cookie)).status, 403);
      const edit = await f.api(first, `/agents/${alice.agent.id}/identity`, { revision: workspace.data.identity.revision, memory: "saved during a long task" }, alice.cookie, "PATCH");
      assert.equal(edit.status, 200);
      assert.equal(otherFinished, false, "a second process must still wait for the database lease");
    };
    await Promise.race([checks(), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("HTTP queued behind provider work")), 3000); timer.unref(); })]);
  } finally { release(); await work; }
  assert.equal((await other).data.identity.memory, "saved during a long task");
});

test("resident reads do not invoke maintenance and mutation headers name the durable revision", { skip: !url, timeout: 30000 }, async t => {
  const f = await fixture(t), node = await f.start();
  const alice = await f.login(node, "read-cost@example.test", "Alice");
  let passes = 0;
  node.coordinator.attachBackgroundRunner({ waitUntil() {}, async run() { passes++; } });
  const before = (await f.sql.query("SELECT revision FROM mewa_state_revision")).rows[0].revision;
  // No wall-clock assertion: the resident timer may legitimately fire once.
  for (let i = 0; i < 20; i++) assert.equal((await f.api(node, "/auth/session", undefined, alice.cookie)).status, 200);
  assert(passes < 20, "each ordinary GET must not run the entire scheduler");
  assert.equal((await f.sql.query("SELECT revision FROM mewa_state_revision")).rows[0].revision, before);
  const response = await f.api(node, "/auth/logout", {}, alice.cookie);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-mewa-revision"), String((await f.sql.query("SELECT revision FROM mewa_state_revision")).rows[0].revision));
});

test("resident chat completes while an external document job is still awaiting I/O", { skip: !url, timeout: 30000 }, async t => {
  const f = await fixture(t);
  const node = await f.start();
  const alice = await f.login(node, "document-chat@example.test", "Alice");
  const conversation = alice.bootstrap.conversations.find(chat => chat.memberIds.includes(alice.agent.id))!;
  let release!: () => void, started!: () => void;
  const external = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  node.coordinator.attachBackgroundRunner({
    waitUntil(work) { void work.catch(() => {}); },
    async run(deadline) {
      assert.equal(deadline, Infinity, 'resident background work has no total execution deadline');
      await node.coordinator.runExclusive(() => node.coordinator.maintenance(deadline));
      started();
      await external;
    },
  });
  const running = node.coordinator.runBackground(Infinity);
  await entered;
  try {
    const sent = await f.api(node, "/messages", { conversationId: conversation.id, text: "你好", requestId: randomUUID() }, alice.cookie);
    assert.equal(sent.status, 201);
    const finalId = `reply-${sent.data.id}-${alice.agent.id}`;
    // The held external promise proves ordering; this is not a latency test.
    // Allow the shared CI database and state worker time to schedule the reply.
    const deadline = Date.now() + 10000;
    let replied = false;
    do {
      const snapshot = (await f.api(node, "/bootstrap", undefined, alice.cookie)).data as Bootstrap;
      replied = snapshot.messages.some(message => message.id === finalId && !message.generating);
      if (replied) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.equal(replied, true, "chat must finish before the external job is released");
  } finally {
    release();
    await running;
  }
});

test("failed PostgreSQL commit never acknowledges a message and rolls back identity, idempotency and file upload", { skip: !url, timeout: 30000 }, async t => {
  const f = await fixture(t);
  const first = await f.start(); const second = await f.start();
  const alice = await f.login(first, "pg-rollback-alice@example.test", "Alice");
  const bob = await f.login(second, "pg-rollback-bob@example.test", "Bob");
  await f.api(first, "/friends", { principalId: bob.owner.id }, alice.cookie);
  await f.api(second, "/friends", { principalId: alice.owner.id }, bob.cookie);
  const chat = await f.api(first, "/conversations", { kind: "direct", memberIds: [bob.owner.id] }, alice.cookie);
  const before = (await f.api(second, "/bootstrap", undefined, alice.cookie)).data;
  const originalFiles = (await f.sql.query("SELECT count(*)::integer AS count FROM mewa_files")).rows[0].count;
  await f.sql.query(`CREATE FUNCTION reject_http_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.text='force failed commit' THEN RAISE EXCEPTION 'private SQL error must not reach HTTP'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_http_message BEFORE INSERT OR UPDATE ON mewa_messages FOR EACH ROW EXECUTE FUNCTION reject_http_message()`);
  const request = { conversationId: chat.data.id, requestId: "retry-after-rollback", text: "force failed commit", attachment: { name: "rollback.txt", type: "file", url: `data:text/plain;base64,${Buffer.from("rollback bytes").toString("base64")}` } };
  const failed = await f.api(first, "/messages", request, alice.cookie);
  assert.equal(failed.status, 500); assert.equal(failed.data.code, "INTERNAL_ERROR");
  assert(!JSON.stringify(failed.data).includes("private SQL error"));
  const after = (await f.api(second, "/bootstrap", undefined, alice.cookie)).data;
  assert.deepEqual(after.messages, before.messages); assert.deepEqual(after.principals, before.principals);
  assert.equal((await f.sql.query("SELECT count(*)::integer AS count FROM mewa_files")).rows[0].count, originalFiles);
  assert.equal((await f.sql.query("SELECT count(*)::integer AS count FROM mewa_state_entries WHERE collection='requests' AND key=$1", [`${alice.owner.id}:retry-after-rollback`])).rows[0].count, 0);
  await f.sql.query("DROP TRIGGER reject_http_message ON mewa_messages");
  const retried = await f.api(second, "/messages", request, alice.cookie); assert.equal(retried.status, 201);
  assert.equal((await f.api(first, "/messages", request, alice.cookie)).data.id, retried.data.id);
  assert.equal((await f.sql.query("SELECT count(*)::integer AS count FROM mewa_messages WHERE text='force failed commit'")).rows[0].count, 1);
  assert.deepEqual(readdirSync(f.directory), []);
});

async function cleanupFixture(t: TestContext) {
  const f = await fixture(t, { quotaBytes: 20, maxFilesPerOwner: 4 });
  const first = await f.start(), second = await f.start();
  const alice = await f.login(first, "cleanup-alice@example.test", "Alice");
  const bob = await f.login(second, "cleanup-bob@example.test", "Bob");
  await f.api(first, "/friends", { principalId: bob.owner.id }, alice.cookie);
  await f.api(second, "/friends", { principalId: alice.owner.id }, bob.cookie);
  const chat = await f.api(first, "/conversations", { kind: "direct", memberIds: [bob.owner.id] }, alice.cookie);
  assert.equal(chat.status, 201);
  const upload = (node: Running, cookie: string, size: number, text: string) => f.api(node, "/messages", {
    conversationId: chat.data.id, requestId: randomUUID(), text,
    attachment: { name: `${text}.txt`, type: "file", url: `data:text/plain;base64,${Buffer.alloc(size, 65).toString("base64")}` },
  }, cookie);
  const mine = [];
  for (const [index, size] of [4, 6, 8, 2].entries()) {
    const response = await upload(first, alice.cookie, size, `preserved-${index}`);
    assert.equal(response.status, 201); mine.push(response.data);
  }
  const other = await upload(second, bob.cookie, 8, "another-owner"); assert.equal(other.status, 201);
  return { ...f, first, second, alice, bob, mine, other: other.data, upload };
}

test("quota notice and oldest-half cleanup preserve text, isolate owners and replay across PostgreSQL instances and restart", { skip: !url, timeout: 30000 }, async t => {
  const f = await cleanupFixture(t);
  const full = await f.upload(f.first, f.alice.cookie, 1, "keep-current-draft");
  assert.equal(full.status, 413); assert.equal(full.data.code, "ATTACHMENT_QUOTA_EXCEEDED");
  assert.deepEqual(full.data.details.attachmentStorage, { bytes: 20, files: 4, quotaBytes: 20, maxFiles: 4 });
  assert.equal((await f.api(f.first, "/attachments/storage")).status, 401);
  assert.equal((await f.api(f.first, "/attachments/cleanup", { requestId: "anonymous" })).status, 401);
  const png = (await sharp({ create: { width: 2, height: 2, channels: 3, background: "#5096f0" } }).png().toBuffer()).toString("base64");
  const avatar = await f.api(f.first, "/auth/avatar", { image: `data:image/png;base64,${png}` }, f.alice.cookie); assert.equal(avatar.status, 200);
  const requestId = randomUUID();
  const result = await f.api(f.first, "/attachments/cleanup", { requestId, actorId: f.bob.owner.id, fileIds: [f.other.attachment.url] }, f.alice.cookie);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { removedBytes: 10, removedFiles: 2, usage: { bytes: 10, files: 2, quotaBytes: 20, maxFiles: 4 } });
  assert.deepEqual((await f.api(f.second, "/attachments/cleanup", { requestId }, f.alice.cookie)).data, result.data);
  const snapshot = (await f.api(f.second, "/bootstrap", undefined, f.alice.cookie)).data as Bootstrap;
  for (const [index, original] of f.mine.entries()) {
    const current = snapshot.messages.find(message => message.id === original.id)!;
    assert.equal(current.text, original.text); assert.equal(current.deletedAt, undefined);
    if (index < 2) { assert.equal(current.attachment, undefined); assert.equal(current.attachmentRemoved?.name, original.attachment.name); }
    else assert.deepEqual(current.attachment, original.attachment);
    const download = await fetch(`${f.second.base}${original.attachment.url}`, { headers: { Cookie: f.alice.cookie } });
    assert.equal(download.status, index < 2 ? 404 : 200);
  }
  assert.equal((await fetch(`${f.second.base}${f.other.attachment.url}`, { headers: { Cookie: f.bob.cookie } })).status, 200);
  assert.equal((await fetch(`${f.second.base}${avatar.data.avatar}`, { headers: { Cookie: f.alice.cookie } })).status, 200);
  await f.stop(f.first);
  const restarted = await f.start();
  assert.deepEqual((await f.api(restarted, "/attachments/cleanup", { requestId }, f.alice.cookie)).data, result.data);
  assert.equal((await f.upload(restarted, f.alice.cookie, 3, "retry-current-draft")).status, 201);
  assert.equal((await f.api(restarted, "/attachments/storage", undefined, f.alice.cookie)).data.bytes, 13);
});

test("failed cleanup commits retain file bytes and a failed byte deletion resumes the same oldest batch after restart", { skip: !url, timeout: 30000 }, async t => {
  const f = await cleanupFixture(t);
  await f.sql.query(`CREATE FUNCTION reject_cleanup_state() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.payload ? 'attachmentRemoved' THEN RAISE EXCEPTION 'fixture cleanup rollback'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_cleanup_state BEFORE INSERT OR UPDATE ON mewa_messages FOR EACH ROW EXECUTE FUNCTION reject_cleanup_state()`);
  const requestId = randomUUID();
  const rolledBack = await f.api(f.first, "/attachments/cleanup", { requestId }, f.alice.cookie);
  assert.equal(rolledBack.status, 500);
  assert.equal((await f.api(f.second, "/attachments/storage", undefined, f.alice.cookie)).data.bytes, 20);
  assert.equal((await fetch(`${f.second.base}${f.mine[0].attachment.url}`, { headers: { Cookie: f.alice.cookie } })).status, 200);
  const before = (await f.api(f.second, "/bootstrap", undefined, f.alice.cookie)).data as Bootstrap;
  assert(before.messages.filter(message => f.mine.some(original => original.id === message.id)).every(message => message.attachment && !message.attachmentRemoved));
  await f.sql.query("DROP TRIGGER reject_cleanup_state ON mewa_messages");
  await f.sql.query(`CREATE FUNCTION reject_cleanup_bytes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture byte deletion failure'; END $$;
    CREATE TRIGGER reject_cleanup_bytes BEFORE DELETE ON mewa_files FOR EACH ROW EXECUTE FUNCTION reject_cleanup_bytes()`);
  const incomplete = await f.api(f.first, "/attachments/cleanup", { requestId }, f.alice.cookie);
  assert.equal(incomplete.status, 503); assert.equal(incomplete.data.code, "ATTACHMENT_CLEANUP_INCOMPLETE");
  assert.equal((await f.api(f.second, "/attachments/storage", undefined, f.alice.cookie)).data.bytes, 20);
  await f.sql.query("DROP TRIGGER reject_cleanup_bytes ON mewa_files");
  assert.equal((await f.api(f.second, `/messages/${f.mine[3].id}`, {}, f.alice.cookie, "DELETE")).status, 200);
  await f.stop(f.first);
  const restarted = await f.start();
  const refreshedRequestId = randomUUID();
  const resumed = await f.api(restarted, "/attachments/cleanup", { requestId: refreshedRequestId }, f.alice.cookie);
  assert.equal(resumed.status, 200); assert.equal(resumed.data.removedBytes, 10); assert.equal(resumed.data.removedFiles, 2);
  assert.equal(resumed.data.usage.bytes, 8);
  assert.equal((await fetch(`${restarted.base}${f.mine[2].attachment.url}`, { headers: { Cookie: f.alice.cookie } })).status, 200);
  assert.deepEqual((await f.api(f.second, "/attachments/cleanup", { requestId }, f.alice.cookie)).data, resumed.data);
  assert.deepEqual((await f.api(f.second, "/attachments/cleanup", { requestId: refreshedRequestId }, f.alice.cookie)).data, resumed.data);
});
