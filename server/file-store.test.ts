import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configuredFileStoreFactory, createOssFileStore, type ObjectStorageClient } from "./file-store.js";
import { createMewaServer } from "./app.js";

class TestTransport implements ObjectStorageClient {
  objects = new Map<string, Buffer>();
  uploads: { key: string; acl?: string }[] = [];
  failMetadata = false;
  failReads = false;
  async put(key: string, bytes: Buffer, options?: { headers: Record<string, string> }) {
    if (this.failMetadata && key.endsWith(".json")) throw new Error("test credential must stay private");
    this.uploads.push({ key, acl: options?.headers["x-oss-object-acl"] });
    this.objects.set(key, Buffer.from(bytes));
  }
  async get(key: string) {
    if (this.failReads) throw new Error("test credential must stay private");
    const content = this.objects.get(key);
    if (!content) throw Object.assign(new Error("missing"), { code: "NoSuchKey" });
    return { content };
  }
  async delete(key: string) { this.objects.delete(key); }
  async listV2(query: { prefix: string; "continuation-token"?: string }) {
    // Small pages exercise continuation tokens even with only a few files.
    const names = [...this.objects.keys()].filter(key => key.startsWith(query.prefix)).sort();
    const start = Number(query["continuation-token"] ?? 0);
    return { objects: names.slice(start, start + 2).map(name => ({ name })), isTruncated: start + 2 < names.length, nextContinuationToken: String(start + 2) };
  }
}
const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMImPbhPwgzwBgAYTgLVciXctYAAAAASUVORK5CYII=", "base64");
const image = `data:image/png;base64,${bytes.toString("base64")}`;
const attachment = { name: "头像.png", type: "image" as const, url: image };

test("file backend defaults to local and rejects unknown or incomplete OSS configuration", () => {
  assert.equal(typeof configuredFileStoreFactory({}), "function");
  assert.throws(() => configuredFileStoreFactory({ MEWA_FILE_STORE_BACKEND: "typo" }), /local or oss/);
  assert.throws(() => configuredFileStoreFactory({ MEWA_FILE_STORE_BACKEND: "oss" }), /MEWA_OSS_REGION/);
  assert.throws(() => configuredFileStoreFactory({ MEWA_FILE_STORE_BACKEND: "oss", MEWA_OSS_ENDPOINT: "http://insecure.example" }), /HTTPS/);
});

test("OSS stores private objects, restores quota on restart, paginates and prunes only its own namespace", async () => {
  const client = new TestTransport();
  const store = createOssFileStore(client, "installation/attachments");
  const first = await store.save(attachment, "alice");
  const second = await store.save(attachment, "bob");
  const orphan = await store.save(attachment, "alice");
  const foreign = `other/attachments/${"f".repeat(32)}.bin`;
  client.objects.set(foreign, Buffer.from("unrelated"));
  client.objects.set("installation/attachments/unrelated.txt", Buffer.from("keep"));
  assert(client.uploads.every(upload => upload.acl === "private"));
  assert.deepEqual((await store.read(first.id)).data, bytes);
  assert.equal((await store.read(first.id)).headers["Content-Type"], "image/png");
  const restarted = createOssFileStore(client, "installation/attachments");
  assert.equal((await restarted.usage("alice")).bytes, bytes.length * 2);
  assert.deepEqual(await restarted.prune([first.attachment.url, second.attachment.url]), { removed: 1 });
  assert(!client.objects.has(`installation/attachments/${orphan.id}.bin`));
  assert(client.objects.has(foreign) && client.objects.has("installation/attachments/unrelated.txt"));
  await restarted.discard(first.id);
  assert.equal((await restarted.usage("alice")).bytes, 0);
  await assert.rejects(restarted.read(first.id), { status: 404 });
});

test("OSS rejects invalid payloads, serializes quota reservations and rolls back a failed metadata write", async () => {
  const client = new TestTransport();
  const store = createOssFileStore(client, "files", { maxFilesPerOwner: 1 });
  await assert.rejects(Promise.resolve().then(() => store.save({ ...attachment, url: "data:image/png;base64,???" }, "alice")), { status: 400 });
  const results = await Promise.allSettled([store.save(attachment, "alice"), store.save(attachment, "alice")]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  client.failMetadata = true;
  await assert.rejects(store.save(attachment, "bob"), { status: 503, code: "FILE_STORAGE_UNAVAILABLE" });
  assert.equal(client.objects.size, 2);
  client.failMetadata = false;
  assert.equal((await store.usage("bob")).files, 0);
  await store.save(attachment, "bob");
});

test("authenticated avatar and attachment flows work through asynchronous OSS without local file copies", async t => {
  const directory = mkdtempSync(join(tmpdir(), "mewa-oss-test-"));
  const dataFile = join(directory, "accounts.json");
  const client = new TestTransport();
  let code = "";
  const options = { dataFile, provider: {}, fileStoreFactory: (scope: "avatars" | "attachments", limits: { quotaBytes?: number; maxFilesPerOwner?: number }) => createOssFileStore(client, `test/${scope}`, limits), auth: { secret: "test-only-oss-auth-secret-at-least-32-characters", sendCode: async (_email: string, value: string) => { code = value; } } };
  const server = createMewaServer(options);
  let restored: ReturnType<typeof createMewaServer> | undefined;
  t.after(async () => { await restored?.close(); await server.close(); rmSync(directory, { recursive: true, force: true }); });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  let cookie = "";
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { Cookie: cookie, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { response, data: await response.json() };
  };
  const challenge = await api("/auth/code", { email: "oss@example.test" });
  const verified = await api("/auth/verify", { challengeId: challenge.data.challengeId, code });
  cookie = verified.response.headers.get("set-cookie")!.split(";", 1)[0];
  const uploaded = await api("/auth/avatar", { image });
  assert.equal(uploaded.response.status, 200);
  const onboard = await api("/auth/onboard", { name: "OSS User", avatar: uploaded.data.avatar, agent: { name: "Mewa", avatar: "/avatars/corn.png" } });
  assert.equal(onboard.response.status, 200);
  assert.equal((await fetch(`${base}${uploaded.data.avatar}`, { headers: { Cookie: cookie } })).status, 200);
  const bootstrap = await api("/bootstrap");
  const body = { conversationId: bootstrap.data.conversations[0].id, text: "", requestId: "same-oss-upload", attachment };
  const sends = await Promise.all([api("/messages", body), api("/messages", body)]);
  assert.deepEqual(sends.map(result => result.response.status).sort(), [200, 201]);
  assert.equal(sends[0].data.id, sends[1].data.id);
  assert.equal([...client.objects.keys()].filter(key => key.startsWith("test/attachments/") && key.endsWith(".bin")).length, 1);
  const downloaded = await fetch(`${base}${sends[0].data.attachment.url}`, { headers: { Cookie: cookie } });
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal((await fetch(`${base}${sends[0].data.attachment.url}`)).status, 401);
  client.failReads = true;
  const failure = await fetch(`${base}${uploaded.data.avatar}`, { headers: { Cookie: cookie } });
  assert.equal(failure.status, 503);
  assert(!(await failure.text()).includes("test credential"));
  client.failReads = false;
  const replacement = await api("/auth/avatar", { image });
  assert.equal(replacement.response.status, 200);
  assert.equal([...client.objects.keys()].filter(key => key.startsWith("test/avatars/") && key.endsWith(".bin")).length, 1);
  assert.equal((await fetch(`${base}${uploaded.data.avatar}`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await api(`/messages/${sends[0].data.id}`, {}, "DELETE")).response.status, 200);
  assert.equal([...client.objects.keys()].filter(key => key.startsWith("test/attachments/")).length, 0);
  assert(!existsSync(`${dataFile}.avatars`) && !existsSync(`${dataFile}.attachments`));
  assert(!readFileSync(dataFile, "utf8").includes(bytes.toString("base64")));
  restored = createMewaServer(options);
  await new Promise<void>(resolve => restored!.httpServer.listen(0, "127.0.0.1", resolve));
  const restartedAddress = restored.httpServer.address(); assert(restartedAddress && typeof restartedAddress !== "string");
  assert.equal((await fetch(`http://127.0.0.1:${restartedAddress.port}${replacement.data.avatar}`, { headers: { Cookie: cookie } })).status, 200);
});
