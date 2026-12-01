import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import express, { type ErrorRequestHandler } from "express";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth, type GoogleLoginIdentity } from "./auth.js";
import { createAttachmentStore } from "./attachments.js";
import { createFileMutationQueue } from "./file-store.js";
import { HttpError } from "./http-error.js";
import type { Database } from "./seed.js";
import { googleProfileDefaults } from "./google-profile.js";

const identity = (email = "alice@gmail.com", sub = "google-alice", authoritativeEmail = true): GoogleLoginIdentity => ({ sub, email, emailVerified: true, authoritativeEmail });
const cookieOf = (response: { headers: Headers }) => {
  const header = response.headers.get("set-cookie");
  assert(header);
  return header.split(";", 1)[0];
};

// This harness exercises the real auth router, local file store, JSON commit,
// and HTTP cookies. Only Google's already-verified identity boundary is mocked.
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-google-auth-"));
  const dataFile = join(directory, "db.json");
  const db: Database = { version: 1, principals: [], conversations: [], messages: [], friendsByActor: {}, requests: {} };
  const deliveries: { email: string; code: string }[] = [];
  const revoked: string[] = [];
  let clock = Date.UTC(2026, 9, 12, 12);
  let failCommit = false;
  const commit = () => {
    if (failCommit) throw new HttpError(503, "Synthetic JSON persistence failure", "PERSIST_FAILED");
    writeFileSync(dataFile, JSON.stringify(db), { mode: 0o600 });
  };
  const auth = createAuth(db, commit, {
    secret: "google-auth-tests-only-long-stable-secret",
    now: () => clock,
    sendCode: async (email, code) => { deliveries.push({ email, code }); },
  }, key => revoked.push(key), {
    store: createAttachmentStore({ directory: join(directory, "avatars") }),
    mutate: createFileMutationQueue(), canView: (viewer, person) => viewer === person,
  });
  commit();
  const app = express();
  app.use(express.json());
  app.use("/auth", auth.router);
  app.post("/google-test", async (req, res) => {
    await auth.loginGoogle(req, res, req.body.identity);
    // The caller owns the final response, as with the production OAuth redirect.
    assert.equal(res.headersSent, false);
    res.json({ user: Object.values(db.auth!.accounts).find(account => account.googleSub === req.body.identity.sub) });
  });
  app.use(((error, _req, res, _next) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ code: error.code ?? "SERVER_ERROR" });
  }) as ErrorRequestHandler);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  async function api(path: string, body?: unknown, cookie?: string) {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  const google = (claims: GoogleLoginIdentity, cookie?: string) => api("/google-test", { identity: claims }, cookie);
  async function challenge(email: string) {
    const result = await api("/auth/code", { email });
    assert.equal(result.status, 200);
    return { challengeId: result.data.challengeId, code: deliveries.at(-1)!.code };
  }
  async function otp(email: string, cookie?: string) {
    const issued = await challenge(email);
    const result = await api("/auth/verify", issued, cookie);
    assert.equal(result.status, 200);
    return result;
  }
  async function onboard(cookie: string) {
    const result = await api("/auth/onboard", { name: "Alice", avatar: "/avatars/onboard-1.svg", agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie);
    assert.equal(result.status, 200);
    return result;
  }
  return { db, dataFile, auth, revoked, api, google, challenge, otp, onboard,
    advance: (ms: number) => { clock += ms; },
    setFailCommit: (fail: boolean) => { failCommit = fail; },
  };
}

test("Google login creates a persisted unonboarded account and exactly one private companion", async t => {
  const f = await fixture(t);
  const result = await f.google(identity(" ALICE@GMAIL.COM "));
  assert.equal(result.status, 200);
  const account = result.data.user;
  const cookie = cookieOf(result);
  assert.equal(account.email, "alice@gmail.com");
  assert.equal(account.onboarded, false);
  assert.equal(account.googleSub, "google-alice");
  assert.equal(f.db.principals.filter(p => p.kind === "human").length, 1);
  assert.equal(f.db.principals.filter(p => p.kind === "agent" && p.ownerId === account.id).length, 1);
  assert.equal((await f.api("/auth/session", undefined, cookie)).data.user.id, account.id);
  assert.equal((await f.api("/auth/session", undefined, cookie)).data.user.onboarded, false);
  await f.onboard(cookie);
  assert.equal(f.db.conversations.length, 1);
  assert.equal(f.db.messages.length, 1);
  const stored = readFileSync(f.dataFile, "utf8");
  assert(!stored.includes(cookie.slice(cookie.indexOf("=") + 1)), "Only the session HMAC is persisted");
});

test('Google profile defaults survive session/options reads and remain editable during onboarding', async t => {
  const f = await fixture(t);
  const claims = { ...identity(), name: '  Alice 谷歌  ', picture: 'https://lh3.googleusercontent.com/a/profile=s96-c' };
  const first = await f.google(claims);
  const cookie = cookieOf(first);
  const session = (await f.api('/auth/session', undefined, cookie)).data.user;
  assert.equal(session.name, 'Alice 谷歌');
  assert.equal(session.avatar, claims.picture);
  assert.equal(session.onboarded, false);
  assert.equal((await f.api('/auth/options', undefined, cookie)).data.avatar, claims.picture);
  const persisted = JSON.parse(readFileSync(f.dataFile, 'utf8')) as Database;
  assert.equal(persisted.principals.find(p => p.id === session.id)?.avatar, claims.picture);
  const completed = await f.api('/auth/onboard', { name: '我的昵称', avatar: claims.picture, agent: { name: 'Mewa', avatar: '/avatars/corn.png' } }, cookie);
  assert.equal(completed.status, 200);
  assert.equal(completed.data.user.name, '我的昵称');
  assert.equal(completed.data.user.avatar, claims.picture);
  const again = await f.google({ ...claims, name: 'Changed at Google', picture: 'https://lh3.googleusercontent.com/a/changed' });
  const after = (await f.api('/auth/session', undefined, cookieOf(again))).data.user;
  assert.equal(after.name, '我的昵称');
  assert.equal(after.avatar, claims.picture);
});

test('Google profile defaults never overwrite an existing account or an uploaded onboarding avatar', async t => {
  const f = await fixture(t);
  const first = await f.otp('alice@gmail.com');
  const person = f.db.principals.find(p => p.id === first.data.user.id)!;
  person.name = '已设置昵称';
  person.avatar = '/api/auth/avatars/' + 'a'.repeat(32);
  const before = structuredClone(f.db.principals);
  await f.google({ ...identity(), name: 'Google Name', picture: 'https://lh3.googleusercontent.com/a/google' });
  assert.deepEqual(f.db.principals, before);
});

test('optional Google profile defaults normalize names and ignore unsafe or malformed pictures', () => {
  assert.deepEqual(googleProfileDefaults(undefined, undefined), {});
  assert.deepEqual(googleProfileDefaults({}, 123), {});
  assert.deepEqual(googleProfileDefaults('  Cafe\u0301\n ', undefined), { name: 'Café' });
  assert.equal(Array.from(googleProfileDefaults('😀'.repeat(30), undefined).name!).length, 24);
  for (const picture of ['javascript:alert(1)', 'data:image/png;base64,AA==', 'http://lh3.googleusercontent.com/a', 'https://evil.test/a', 'https://googleusercontent.com.evil.test/a', 'https://lh3.googleusercontent.com@evil.test/a', 'https://user:password@lh3.googleusercontent.com/a', 'https://lh3.googleusercontent.com:8443/a', 'https://lh3.googleusercontent.com/' + 'a'.repeat(2048)]) {
    assert.deepEqual(googleProfileDefaults('Alice', picture), { name: 'Alice' }, picture);
  }
});

test("stable Google subject retains history and safely retires an authoritative renamed mailbox", async t => {
  const f = await fixture(t);
  const first = await f.google(identity());
  await f.onboard(cookieOf(first));
  const history = structuredClone({ messages: f.db.messages, conversations: f.db.conversations });
  const renamed = await f.google(identity("renamed@workspace.example"));
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.user.id, first.data.user.id);
  assert.equal(renamed.data.user.onboarded, true);
  assert.equal(renamed.data.user.email, "renamed@workspace.example");
  assert.equal(f.auth.lookup("alice@gmail.com"), undefined);
  assert.equal(f.auth.lookup("renamed@workspace.example")?.id, first.data.user.id);
  assert.equal(Object.keys(f.db.auth!.accounts).length, 1);
  assert.equal(f.db.principals.length, 2);
  assert.deepEqual({ messages: f.db.messages, conversations: f.db.conversations }, history);
  const oldAddress = await f.otp("alice@gmail.com");
  assert.notEqual(oldAddress.data.user.id, first.data.user.id, "A reassigned old mailbox cannot regain the renamed account via OTP");
});

test("a nonauthoritative subject email change keeps the original OTP address without creating an alias", async t => {
  const f = await fixture(t);
  const first = await f.google(identity("old@external.example", "external-sub", false));
  const changed = await f.google(identity("new@external.example", "external-sub", false));
  assert.equal(changed.status, 200);
  assert.equal(changed.data.user.id, first.data.user.id);
  assert.equal(changed.data.user.email, "old@external.example");
  assert.equal(f.auth.lookup("new@external.example"), undefined);
  assert.equal(Object.keys(f.db.auth!.accounts).length, 1);
});

test("authoritative verified email links an existing OTP account while preserving its companion and chats", async t => {
  const f = await fixture(t);
  const first = await f.otp("alice@gmail.com");
  await f.onboard(cookieOf(first));
  const history = structuredClone({ principals: f.db.principals, messages: f.db.messages, conversations: f.db.conversations });
  const linked = await f.google(identity());
  assert.equal(linked.status, 200);
  assert.equal(linked.data.user.id, first.data.user.id);
  assert.equal(linked.data.user.onboarded, true);
  assert.equal(f.auth.lookup("alice@gmail.com")?.googleSub, "google-alice");
  assert.deepEqual({ principals: f.db.principals, messages: f.db.messages, conversations: f.db.conversations }, history);
});

test("external email requires its existing OTP session before Google linking", async t => {
  const f = await fixture(t);
  const first = await f.otp("alice@external.example");
  const claims = identity("alice@external.example", "external-sub", false);
  const rejected = await f.google(claims);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.data.code, "ACCOUNT_LINK_REQUIRED");
  assert.equal(rejected.headers.get("set-cookie"), null);
  assert.equal(f.auth.lookup(claims.email)?.googleSub, undefined);
  const linked = await f.google(claims, cookieOf(first));
  assert.equal(linked.status, 200);
  assert.equal(linked.data.user.id, first.data.user.id);
  assert.equal(linked.data.user.googleSub, claims.sub);
});

test("subject and signed-in account conflicts cannot merge or bind another person's account", async t => {
  const f = await fixture(t);
  const alice = await f.google(identity());
  const bob = await f.otp("bob@gmail.com");
  const before = structuredClone(f.db.auth);
  for (const [claims, cookie] of [
    [identity("alice@gmail.com", "different-sub"), undefined],
    [identity("bob@gmail.com", "google-alice"), undefined],
    [identity(), cookieOf(bob)],
    [identity("charlie@gmail.com", "google-charlie"), cookieOf(bob)],
  ] as const) {
    const rejected = await f.google(claims, cookie);
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.code, "GOOGLE_ACCOUNT_CONFLICT");
    assert.equal(rejected.headers.get("set-cookie"), null);
  }
  assert.deepEqual(f.db.auth, before);
});

test("unverified or malformed Google identity never creates an account or session", async t => {
  const f = await fixture(t);
  for (const claims of [
    { ...identity(), emailVerified: false },
    { ...identity(), emailVerified: "true" },
    { ...identity(), sub: "" },
    { ...identity(), sub: "google sub" },
    { ...identity(), sub: "google\nsub" },
    { ...identity(), sub: "x".repeat(256) },
    { ...identity(), email: "invalid@" },
  ]) {
    const rejected = await f.google(claims as GoogleLoginIdentity);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.data.code, "GOOGLE_IDENTITY_INVALID");
    assert.equal(rejected.headers.get("set-cookie"), null);
  }
  assert.equal(Object.keys(f.db.auth!.accounts).length, 0);
  assert.equal(Object.keys(f.db.auth!.sessions).length, 0);
});

test("the stable Google subject accepts visible ASCII punctuation without treating it as an account address", async t => {
  const f = await fixture(t);
  const claims = identity("alice@gmail.com", "opaque.subject:+/=?#%[]{}@!~");
  const first = await f.google(claims);
  const repeated = await f.google(claims);
  assert.equal(first.status, 200);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.data.user.id, first.data.user.id);
  assert.equal(f.auth.lookup("alice@gmail.com")?.googleSub, claims.sub);
  assert.equal(Object.keys(f.db.auth!.accounts).length, 1);
});

test("JSON persistence failure rolls back Google linking and session rotation without discarding existing profile and history", async t => {
  const f = await fixture(t);
  const first = await f.otp("alice@gmail.com");
  await f.onboard(cookieOf(first));
  const oldSessions = structuredClone(f.db.auth!.sessions);
  const originalSub = f.auth.lookup("alice@gmail.com")?.googleSub;
  f.db.principals.find(p => p.id === first.data.user.id)!.bio = "existing profile write";
  f.db.messages.push({ ...f.db.messages[0], id: "existing-message", text: "existing business write" });
  f.setFailCommit(true);
  const failed = await f.google(identity(), cookieOf(first));
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("set-cookie"), null);
  assert.equal(f.auth.lookup("alice@gmail.com")?.googleSub, originalSub);
  assert.deepEqual(f.db.auth!.sessions, oldSessions);
  assert.equal(f.revoked.length, 0);
  assert.equal(f.db.principals.find(p => p.id === first.data.user.id)?.bio, "existing profile write");
  assert(f.db.messages.some(m => m.id === "existing-message"));
  assert.equal((await f.api("/auth/session", undefined, cookieOf(first))).data.user.id, first.data.user.id);
});

test("a failed new-account JSON commit leaves no account or companion and the login queue recovers", async t => {
  const f = await fixture(t);
  f.setFailCommit(true);
  const failed = await f.google(identity());
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("set-cookie"), null);
  assert.equal(Object.keys(f.db.auth!.accounts).length, 0);
  assert.equal(Object.keys(f.db.auth!.sessions).length, 0);
  assert.equal(f.db.principals.length, 0);
  assert.deepEqual(f.db.friendsByActor, {});
  f.setFailCommit(false);
  assert.equal((await f.google(identity())).status, 200);
});

test("Google and OTP logins share secure 30-day cookies, session rotation, and a ten-session limit", async t => {
  const oldPublicUrl = process.env.MEWA_PUBLIC_URL;
  process.env.MEWA_PUBLIC_URL = "https://mewa.example";
  t.after(() => { if (oldPublicUrl === undefined) delete process.env.MEWA_PUBLIC_URL; else process.env.MEWA_PUBLIC_URL = oldPublicUrl; });
  const f = await fixture(t);
  const first = await f.otp("alice@gmail.com");
  const second = await f.google(identity(), cookieOf(first));
  const header = second.headers.get("set-cookie")!;
  assert.match(header, /;\s*HttpOnly/i);
  assert.match(header, /;\s*Secure/i);
  assert.match(header, /;\s*SameSite=Lax/i);
  assert.match(header, /;\s*Path=\//i);
  assert.match(header, /;\s*Max-Age=2592000/i);
  assert.notEqual(cookieOf(first), cookieOf(second));
  assert.equal((await f.api("/auth/session", undefined, cookieOf(first))).data.user, null);
  f.advance(61_000);
  const third = await f.otp("alice@gmail.com", cookieOf(second));
  assert.equal(third.data.user.id, first.data.user.id);
  assert.equal((await f.api("/auth/session", undefined, cookieOf(second))).data.user, null);
  const cookies: string[] = [cookieOf(third)];
  for (let i = 0; i < 11; i++) { f.advance(1); cookies.push(cookieOf(await f.google(identity()))); }
  assert.equal(Object.keys(f.db.auth!.sessions).length, 10);
  assert.equal((await f.api("/auth/session", undefined, cookies[0])).data.user, null);
  assert.equal((await f.api("/auth/session", undefined, cookies.at(-1))).data.user.id, first.data.user.id);
  f.advance(30 * 24 * 60 * 60 * 1000 + 1);
  assert.equal((await f.api("/auth/session", undefined, cookies.at(-1))).data.user, null);
});

test("parallel OTP and Google logins converge on one canonical account", async t => {
  const f = await fixture(t);
  const issued = await f.challenge("alice@gmail.com");
  const googleResult = f.google(identity());
  const otpResult = f.api("/auth/verify", issued);
  const [google, otp] = await Promise.all([googleResult, otpResult]);
  assert.equal(google.status, 200);
  assert.equal(otp.status, 200);
  assert.equal(google.data.user.id, otp.data.user.id);
  assert.equal(Object.keys(f.db.auth!.accounts).length, 1);
  assert.equal(f.db.principals.filter(p => p.kind === "human").length, 1);
  assert.equal(f.db.principals.filter(p => p.kind === "agent").length, 1);
  assert.equal((await f.api("/auth/session", undefined, cookieOf(google))).data.user.id, otp.data.user.id);
  assert.equal((await f.api("/auth/session", undefined, cookieOf(otp))).data.user.id, otp.data.user.id);
});

test("parallel Google logins serialize to the same canonical subject account", async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.google(identity()), f.google(identity()), f.google(identity())]);
  assert(results.every(result => result.status === 200));
  assert.equal(new Set(results.map(result => result.data.user.id)).size, 1);
  assert.equal(Object.keys(f.db.auth!.accounts).length, 1);
  assert.equal(f.db.principals.length, 2);
});
