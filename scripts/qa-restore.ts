import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMewaServer } from "../server/app.js";
import type { Bootstrap } from "../src/types.js";

// Actual stopped-service file copy and recovery, confined to temporary stores.
// No .env loading, real SMTP/model calls, preview DB access or live service stop.
const directory = mkdtempSync(join(tmpdir(), "mewa-restore-acceptance-"));
const original = join(directory, "original", "db.json");
const backup = join(directory, "backup", "db.json");
const restored = join(directory, "restored", "db.json");
const codeByEmail = new Map<string, string>();
const auth = {
  secret: "restore-acceptance-only-long-secret-never-used-for-live-accounts",
  sendCode: async (email: string, code: string) => { codeByEmail.set(email, code); },
};
let server = createMewaServer({ dataFile: original, provider: {}, auth });
let base = "";
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
async function listen() {
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
}
async function api(path: string, body?: unknown, cookie?: string, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json(), cookie: response.headers.get("set-cookie")?.split(";", 1)[0] };
}
async function register(email: string, name: string) {
  const challenge = await api("/auth/code", { email });
  assert.equal(challenge.status, 200);
  const verified = await api("/auth/verify", { challengeId: challenge.data.challengeId, code: codeByEmail.get(email) });
  assert.equal(verified.status, 200);
  assert(verified.cookie);
  const onboarded = await api("/auth/onboard", { name, avatar: "/avatars/onboard-1.svg", companionIds: [] }, verified.cookie);
  assert.equal(onboarded.status, 200);
  return { id: verified.data.user.id as string, cookie: verified.cookie };
}
function copyStore(source: string, target: string) {
  mkdirSync(resolve(target, ".."), { recursive: true, mode: 0o700 });
  cpSync(source, target, { preserveTimestamps: true });
  cpSync(`${source}.attachments`, `${target}.attachments`, { recursive: true, preserveTimestamps: true });
}
function manifest(dataFile: string) {
  return [
    { name: "db.json", bytes: statSync(dataFile).size, mode: statSync(dataFile).mode & 0o777, sha256: digest(readFileSync(dataFile)) },
    ...readdirSync(`${dataFile}.attachments`).sort().map(name => {
      const filename = join(`${dataFile}.attachments`, name);
      return { name: `db.json.attachments/${name}`, bytes: statSync(filename).size, mode: statSync(filename).mode & 0o777, sha256: digest(readFileSync(filename)) };
    }),
  ];
}
try {
  await listen();
  const alice = await register("restore-alice@example.test", "Restore Alice");
  const outsider = await register("restore-outsider@example.test", "Restore Outsider");
  assert.equal((await api(`/principals/${alice.id}`, { bio: "Synthetic restore profile" }, alice.cookie, "PATCH")).status, 200);
  const group = await api("/conversations", { kind: "group", name: "恢复演练临时群", memberIds: ["corn"] }, alice.cookie);
  assert.equal(group.status, 201);
  const payload = Buffer.from("Synthetic recovery payload — never from a real user.\n");
  const attachment = { type: "file", name: "恢复演练.txt", url: `data:text/plain;base64,${payload.toString("base64")}` };
  const request = { conversationId: group.data.id, text: "Synthetic recovery message", attachment, requestId: "restore-persisted-request" };
  const sent = await api("/messages", request, alice.cookie);
  assert.equal(sent.status, 201);
  assert.match(sent.data.attachment.url, /^\/api\/attachments\/[a-f0-9]{32}$/);
  assert.equal((await api("/reactions", { messageId: sent.data.id, emoji: "💚" }, alice.cookie)).status, 200);
  await server.close();

  // Copy only after graceful stop. DB and attachment files form one backup set.
  const sourceManifest = manifest(original);
  assert(sourceManifest.every(file => file.mode === 0o600));
  assert.equal(sourceManifest.length, 3, "one database, one private payload and one metadata file");
  copyStore(original, backup);
  assert.deepEqual(manifest(backup), sourceManifest);
  copyStore(backup, restored);
  assert.deepEqual(manifest(restored), sourceManifest);

  server = createMewaServer({ dataFile: restored, provider: {}, auth });
  await listen();
  const session = await api("/auth/session", undefined, alice.cookie);
  assert.equal(session.status, 200);
  assert.equal(session.data.user.id, alice.id);
  assert.equal(session.data.user.onboarded, true);
  const snapshot = await api("/bootstrap", undefined, alice.cookie);
  assert.equal(snapshot.status, 200);
  const state = snapshot.data as Bootstrap;
  assert.equal(state.principals.find(person => person.id === alice.id)?.bio, "Synthetic restore profile");
  assert.equal(state.conversations.find(chat => chat.id === group.data.id)?.ownerId, alice.id);
  const message = state.messages.find(value => value.id === sent.data.id);
  assert(message);
  assert.equal(message.text, request.text);
  assert.equal(message.attachment?.url, sent.data.attachment.url);
  assert.deepEqual(message.reactions["💚"], [alice.id]);
  const other = await api("/bootstrap", undefined, outsider.cookie);
  assert.equal(other.status, 200);
  assert.equal(other.data.conversations.length, 0);
  assert.equal(other.data.messages.length, 0);
  const url = `${base}${sent.data.attachment.url}`;
  const response = await fetch(url, { headers: { Cookie: alice.cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Cookie: outsider.cookie } })).status, 404);
  const replay = await api("/messages", request, alice.cookie);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, sent.data.id);
  assert.equal(readdirSync(`${restored}.attachments`).filter(name => name.endsWith(".bin")).length, 1);
  const continued = await api("/messages", { conversationId: group.data.id, text: "The restored instance accepts new writes.", requestId: "restore-new-request" }, alice.cookie);
  assert.equal(continued.status, 201);
  await server.close();
  assert.deepEqual(manifest(original), sourceManifest, "recovered service must not write back to the original store");
  assert.deepEqual(manifest(backup), sourceManifest, "backup set must remain unchanged after recovery");
  const persisted = JSON.parse(readFileSync(restored, "utf8")) as { messages: { id: string }[] };
  assert(persisted.messages.some(value => value.id === continued.data.id));

  const report = {
    recordedAt: new Date().toISOString(), timezone: "Asia/Shanghai", passed: true,
    scope: "isolated single-instance stopped-service file backup and restore; not a production infrastructure drill",
    method: "register synthetic accounts -> write profile/group/message/reaction/private attachment -> stop -> copy DB+attachment directory to backup -> copy to a new store -> start with same auth secret -> verify old cookies/data/permissions/idempotency/new writes",
    fixture: { accounts: 2, conversations: 1, backedUpMessages: 1, attachmentBytes: payload.length, backupFileCount: sourceManifest.length },
    integrity: { sourceBackupAndRestoredCopyMatch: true, backupUnchangedAfterRecovery: true, originalUnchangedAfterRecovery: true, manifest: sourceManifest },
    checks: { oldCookieAccepted: true, onboardingPreserved: true, profilePreserved: true, groupOwnershipPreserved: true, messageAndReactionPreserved: true, attachmentBytesMatch: true, attachmentRemainsPrivate: true, otherAccountIsolated: true, idempotentReplayNoDuplicateFile: true, restoredNewWritesPersist: true },
    limits: ["Temporary local files only; no user database, real email, model request, or production service touched", "Backup is made only after graceful stop; live-file copy is not established as safe", "Same synthetic auth secret was supplied separately; no secret or cookie is written to this report", "No pending model job in this fixture; existing process-crash/reply-recovery tests cover that boundary", "Does not establish production object storage, encryption, remote backup retention, disaster RPO/RTO or HTTPS deployment"],
  };
  const target = resolve("docs/qa/prelaunch-restore.json");
  mkdirSync(resolve("docs/qa"), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: true, report: target, fixture: report.fixture, checks: report.checks }, null, 2));
} finally {
  await server.close();
  rmSync(directory, { recursive: true, force: true });
}
