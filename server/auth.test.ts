import { OFFICIAL_ID } from "../src/official-types.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import sharp from "sharp";
import { createMewaServer } from "./app.js";
import type { Bootstrap, Principal, SnapshotEvent } from "../src/types.js";

// Every test uses its own temporary store and an injected mail transport.
// Neither the running preview database nor a real mailbox is touched.
async function fixture(t: TestContext, options: { failedMailDeliveries?: number; failedSmsDeliveries?: number; cookieName?: string; language?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-auth-test-"));
  const dataFile = join(directory, "db.json");
  let clock = Date.UTC(2026, 9, 9, 12);
  let failedMailDeliveries = options.failedMailDeliveries ?? 0;
  const smsDeliveries: { phone: string; code: string }[] = [];
  let failedSmsDeliveries = options.failedSmsDeliveries ?? 0;
  const deliveries: { email: string; code: string; locale?: 'zh-CN' | 'en' }[] = [];
  const server = createMewaServer({
    dataFile,
    provider: {},
    auth: {
      cookieName: options.cookieName,
      secret: "auth-tests-only-a-long-stable-secret-not-used-outside-tests",
      now: () => clock,
      sendSmsCode: async (phone, code) => {
        if (failedSmsDeliveries-- > 0) throw Object.assign(new Error(`private ${phone} ${code} credential`), { code: "isv.BUSINESS_LIMIT_CONTROL" });
        smsDeliveries.push({ phone, code });
      },
      sendCode: async (email: string, code: string, locale?: 'zh-CN' | 'en') => {
        if (failedMailDeliveries > 0) {
          failedMailDeliveries--;
          throw Object.assign(new Error(`synthetic SMTP failure: ${email}, code ${code}, credential test-secret`), {
            code: "EAUTH", responseCode: 535,
          });
        }
        deliveries.push({ email, code, locale });
      },
    },
  });
  await new Promise<void>(resolve => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const sockets = new Set<WebSocket>();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function api(path: string, body?: unknown, cookie?: string, method = body === undefined ? "GET" : "POST", origin?: string) {
    const response = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(options.language ? { 'Accept-Language': options.language } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    return { status: response.status, data, headers: response.headers };
  }
  async function challenge(email: string) {
    const result = await api("/auth/code", { email });
    assert.equal(result.status, 200);
    assert.equal(typeof result.data.challengeId, "string");
    const delivery = deliveries.at(-1);
    assert(delivery);
    assert.match(delivery.code, /^\d{6}$/);
    assert(!JSON.stringify(result.data).includes(delivery.code), "OTP must only leave through the mail transport");
    return { ...result.data, code: delivery.code } as { challengeId: string; code: string; expiresAt: string; resendAt: string };
  }
  async function login(email: string, name: string) {
    const issued = await challenge(email);
    const verified = await api("/auth/verify", { challengeId: issued.challengeId, code: issued.code });
    assert.equal(verified.status, 200);
    const setCookie = verified.headers.get("set-cookie");
    assert(setCookie, "verification must establish a cookie session");
    assert.match(setCookie, /;\s*HttpOnly/i);
    assert.match(setCookie, /;\s*SameSite=Lax/i);
    assert.match(setCookie, /;\s*Path=\//i);
    const cookie = setCookie.split(";", 1)[0];
    const onboard = await api("/auth/onboard", { name, avatar: "/avatars/onboard-1.svg", agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie);
    assert.equal(onboard.status, 200);
    const bootstrap = await api("/bootstrap", undefined, cookie);
    assert.equal(bootstrap.status, 200);
    const data = bootstrap.data as Bootstrap;
    const self = data.principals.find(person => person.kind === "human" && person.name === name);
    assert(self);
    const agent = data.principals.find(person => person.kind === "agent" && person.ownerId === self.id);
    assert(agent);
    return { cookie, self, agent, data, issued, setCookie };
  }
  async function connect(cookie?: string, query = "", origin = base) {
    const socket = new WebSocket(`${base.replace("http:", "ws:")}/ws${query}`, {
      origin,
      ...(cookie ? { headers: { Cookie: cookie } } : {}),
    });
    sockets.add(socket);
    return new Promise<{ socket: WebSocket; snapshot?: Bootstrap; status: number }>((resolve, reject) => {
      const timer = setTimeout(() => { socket.terminate(); reject(new Error("WebSocket authorization timed out")); }, 2_000);
      socket.on("error", () => {});
      socket.once("unexpected-response", (_request, response) => {
        clearTimeout(timer);
        response.resume();
        socket.terminate();
        resolve({ socket, status: response.statusCode! });
      });
      socket.once("message", raw => {
        clearTimeout(timer);
        const event = JSON.parse(raw.toString()) as SnapshotEvent;
        assert.equal(event.type, "snapshot");
        resolve({ socket, status: 101, snapshot: event.data });
      });
    });
  }
  return { api, challenge, login, connect, dataFile, base, deliveries, smsDeliveries, now: () => clock, advance: (milliseconds: number) => { clock += milliseconds; } };
}

test("phone registration, onboarding, logout and returning login preserve the same private account", async t => {
  const f = await fixture(t);
  const sent = await f.api("/auth/code", { account: "138 0013 8000" });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.channel, "phone");
  assert.equal(f.deliveries.length, 0, "phone codes never go through SMTP");
  assert.equal(f.smsDeliveries[0].phone, "+8613800138000");
  const code = f.smsDeliveries[0].code;
  assert(!JSON.stringify(sent.data).includes(code));
  for (const account of ["+8613800138000", "0086 13800138000"])
    assert.equal((await f.api("/auth/code", { account })).status, 429, "all formats share cooldown");
  const verified = await f.api("/auth/verify", { challengeId: sent.data.challengeId, code, account: "someone@example.test" });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.user.account, "+8613800138000");
  assert.equal(verified.data.user.phone, "+8613800138000");
  assert.equal(verified.data.user.email, undefined, "never put a phone into the email field");
  const storedAccount = Object.values(JSON.parse(readFileSync(f.dataFile, 'utf8')).auth.accounts).find((a: any) => a.id === verified.data.user.id) as any;
  assert.equal(storedAccount.registrationTrial, true);
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0];
  assert.match(verified.headers.get("set-cookie")!, /HttpOnly/);
  assert.equal((await f.api("/auth/verify", { challengeId: sent.data.challengeId, code })).status, 400, "single use");
  assert.equal((await f.api("/auth/onboard", { name: "Phone Friend", avatar: "/avatars/onboard-1.svg", agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie)).status, 200);
  const original = await f.api("/bootstrap", undefined, cookie);
  assert.equal(original.status, 200);
  assert.equal((await f.connect(cookie)).status, 101);
  const mail = await f.login("13800138000@example.test", "Mail Friend");
  assert.notEqual(mail.self.id, verified.data.user.id);
  assert(!mail.data.principals.some(p => p.id === verified.data.user.id), "phone registration remains private");
  assert.equal((await f.api("/people/search?q=Phone", undefined, mail.cookie)).status, 200, "phone accounts do not crash name search");
  await f.api("/auth/logout", {}, cookie);
  assert.equal((await f.api("/bootstrap", undefined, cookie)).status, 401);
  f.advance(61_000);
  const again = await f.api("/auth/code", { account: "+86 13800138000" });
  assert.equal(again.status, 200);
  const returning = await f.api("/auth/verify", { challengeId: again.data.challengeId, code: f.smsDeliveries.at(-1)!.code });
  assert.equal(returning.data.user.id, verified.data.user.id);
  assert.equal(returning.data.user.onboarded, true);
  const nextCookie = returning.headers.get("set-cookie")!.split(";", 1)[0];
  assert.equal((await f.api("/auth/session", undefined, nextCookie)).data.user.phone, "+8613800138000");
  const stored = JSON.parse(readFileSync(f.dataFile, "utf8"));
  assert.equal(stored.auth.accounts["+8613800138000"].id, verified.data.user.id);
  assert(!stored.auth.accounts["13800138000"]);
});

test("phone challenges enforce failed attempts, expiration and replacement on resend", async t => {
  const f = await fixture(t);
  const send = async () => {
    const result = await f.api("/auth/code", { account: "13900139000" });
    assert.equal(result.status, 200);
    return { challengeId: result.data.challengeId, code: f.smsDeliveries.at(-1)!.code };
  };
  const first = await send();
  f.advance(61_000);
  const second = await send();
  assert.equal((await f.api("/auth/verify", first)).status, 400);
  const wrong = second.code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal((await f.api("/auth/verify", { ...second, code: wrong })).status, 400);
  assert.equal((await f.api("/auth/verify", second)).data.code, "CODE_EXPIRED");
  f.advance(61_000);
  const third = await send();
  f.advance(10 * 60_000);
  assert.equal((await f.api("/auth/verify", third)).status, 400);
  assert.equal((await f.api("/auth/session")).data.user, null);
});

test("invalid accounts never send and failed SMS is private, fails closed and keeps cooldown", async t => {
  const log = t.mock.method(console, "error", () => {});
  const f = await fixture(t, { failedSmsDeliveries: 1 });
  for (const account of ["", "not-an-account", "+14155551234", "123456", { phone: "13800138000" }])
    assert.equal((await f.api("/auth/code", { account })).status, 400);
  assert.equal(f.smsDeliveries.length + f.deliveries.length, 0);
  const failure = await f.api("/auth/code", { account: "13800138000" });
  assert.equal(failure.status, 503);
  assert.equal(failure.data.code, "SMS_UNAVAILABLE");
  assert.equal(failure.headers.get("retry-after"), "60");
  assert.equal(failure.data.challengeId, undefined);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [["[sms] Verification SMS delivery failed", { code: "isv.BUSINESS_LIMIT_CONTROL" }]]);
  assert.equal((await f.api("/auth/code", { account: "+86 13800138000" })).status, 429);
  f.advance(61_000);
  assert.equal((await f.api("/auth/code", { account: "13800138000" })).status, 200);
  assert.equal(f.smsDeliveries.length, 1);
  const email = await f.api("/auth/code", { account: "New@Example.test" });
  assert.equal(email.data.channel, "email");
  assert.equal(f.deliveries[0].email, "new@example.test");
});

test("default authentication rejects anonymous API and WebSocket access; fresh registration has no demo people or messages", async t => {
  const { api, connect, login } = await fixture(t);
  assert.equal((await api("/health")).status, 200);
  assert.equal((await api("/bootstrap?actorId=me")).status, 401);
  assert.equal((await api("/messages", { actorId: "me", conversationId: "weekend", text: "anonymous" })).status, 401);
  assert.equal((await api("/principals/me")).status, 401);
  assert([401, 403].includes((await connect(undefined, "?actorId=me")).status));
  const alice = await login("alice@example.test", "Alice");
  assert.equal(alice.data.conversations.length, 2);
  assert(alice.data.conversations.some(chat => chat.memberIds.includes(OFFICIAL_ID)));
  assert.equal(alice.data.messages.length, 1);
  assert.equal(alice.data.messages[0].senderId, alice.agent.id);
  assert.deepEqual(alice.data.friendIds, [alice.agent.id]);
  assert.deepEqual(alice.data.principals.filter(person => person.kind === "human" && person.id !== OFFICIAL_ID).map(person => person.id), [alice.self.id]);
  assert(!alice.data.principals.some(person => ["me", "xia", "chen", "kai"].includes(person.id)));
  assert.deepEqual(alice.data.principals.filter(person => person.kind === "agent").map(person => person.id), [alice.agent.id]);
  assert(alice.agent.soul);
});

test("English registration localizes email and starter copy without rewriting existing profiles or messages", async t => {
  const { login, base, deliveries } = await fixture(t, { language: 'en-GB,en;q=0.9,zh;q=0.5' });
  const alice = await login('english@example.test', '中文 Alice');
  assert.equal(deliveries[0].locale, 'en');
  assert.equal(alice.agent.bio, 'Here for everyday chats and fresh ideas together.');
  assert.equal(alice.self.name, '中文 Alice');
  assert.equal(alice.data.messages[0].text, "Hi 中文 Alice, I'm Mewa. What would you like to talk about?");
  const response = await fetch(`${base}/api/bootstrap`, { headers: { Cookie: alice.cookie, 'Accept-Language': 'zh-CN' } });
  assert.equal(response.status, 200);
  const chineseView = await response.json() as Bootstrap;
  assert.equal(chineseView.principals.find(person => person.id === alice.agent.id)?.bio, alice.agent.bio);
  assert.equal(chineseView.messages[0].text, alice.data.messages[0].text);
});

test("cookies determine API and WebSocket identity; unrelated accounts and private Soul cannot be read", async t => {
  const { api, connect, login } = await fixture(t);
  const alice = await login("alice@example.test", "Alice");
  const bob = await login("bob@example.test", "Bob");
  const spoofed = await api(`/bootstrap?actorId=${alice.self.id}`, undefined, bob.cookie);
  assert.equal(spoofed.status, 200);
  assert.deepEqual((spoofed.data as Bootstrap).principals.filter(person => person.kind === "human" && person.id !== OFFICIAL_ID).map(person => person.id), [bob.self.id]);
  assert.equal((await api(`/principals/${alice.self.id}`, undefined, bob.cookie)).status, 404);
  assert([403, 404].includes((await api(`/principals/${alice.self.id}`, { actorId: alice.self.id, bio: "unauthorized" }, bob.cookie, "PATCH")).status));
  assert(!bob.data.principals.some(person => person.id === alice.agent.id));
  assert([403, 404].includes((await api(`/principals/${alice.agent.id}/soul`, undefined, bob.cookie)).status));
  const connection = await connect(bob.cookie, `?actorId=${alice.self.id}`);
  assert.equal(connection.status, 101);
  assert.deepEqual(connection.snapshot!.principals.filter(person => person.kind === "human" && person.id !== OFFICIAL_ID).map(person => person.id), [bob.self.id]);
  const serialized = JSON.stringify(connection.snapshot);
  assert(!serialized.includes("alice@example.test") && !serialized.includes("bob@example.test"));
  connection.socket.close();
});

test("mailbox OTP is rate limited, one-use, and never persisted as plaintext; returning login preserves the same account", async t => {
  const { api, login, deliveries, advance, dataFile } = await fixture(t);
  const alice = await login("alice@example.test", "Alice");
  assert.equal((await api("/auth/code", { email: " ALICE@EXAMPLE.TEST " })).status, 429);
  assert.equal(deliveries.length, 1);
  assert([400, 401, 410].includes((await api("/auth/verify", { challengeId: alice.issued.challengeId, code: alice.issued.code })).status));
  const stored = readFileSync(dataFile, "utf8");
  assert(!stored.includes(`"code": "${alice.issued.code}"`));
  assert(!stored.includes(alice.cookie.split("=", 2)[1]), "raw session token must not be stored");
  advance(61_000);
  const next = await api("/auth/code", { email: "alice@example.test" });
  assert.equal(next.status, 200);
  const code = deliveries.at(-1)!.code;
  const verified = await api("/auth/verify", { challengeId: next.data.challengeId, code });
  assert.equal(verified.status, 200);
  const returningCookie = verified.headers.get("set-cookie")!.split(";", 1)[0];
  const again = await api("/bootstrap", undefined, returningCookie);
  assert.equal(again.status, 200);
  assert.deepEqual((again.data as Bootstrap).principals.filter(person => person.kind === "human" && person.id !== OFFICIAL_ID).map(person => person.id), [alice.self.id]);
});

test("five wrong OTP attempts exhaust a challenge and an expired challenge cannot establish a session", async t => {
  const { api, challenge, advance } = await fixture(t);
  const issued = await challenge("attempts@example.test");
  const wrong = issued.code === "000000" ? "111111" : "000000";
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await api("/auth/verify", { challengeId: issued.challengeId, code: wrong });
    assert(result.status >= 400 && result.status < 500);
    assert.equal(result.headers.get("set-cookie"), null);
  }
  const exhausted = await api("/auth/verify", { challengeId: issued.challengeId, code: issued.code });
  assert(exhausted.status >= 400 && exhausted.status < 500);
  assert.equal(exhausted.headers.get("set-cookie"), null);
  const expiring = await challenge("expired@example.test");
  advance(31 * 60_000);
  const expired = await api("/auth/verify", { challengeId: expiring.challengeId, code: expiring.code });
  assert(expired.status >= 400 && expired.status < 500);
  assert.equal(expired.headers.get("set-cookie"), null);
});

test("resending a code invalidates the previous challenge while preserving only the newest login attempt", async t => {
  const { api, challenge, advance } = await fixture(t);
  const first = await challenge("resend@example.test");
  advance(61_000);
  const second = await challenge("resend@example.test");
  assert.notEqual(second.challengeId, first.challengeId);
  const previous = await api("/auth/verify", { challengeId: first.challengeId, code: first.code });
  assert(previous.status >= 400 && previous.status < 500);
  assert.equal(previous.headers.get("set-cookie"), null);
  const current = await api("/auth/verify", { challengeId: second.challengeId, code: second.code });
  assert.equal(current.status, 200);
  assert(current.headers.get("set-cookie"));
});

test("invalid email never invokes SMTP and a failed delivery does not leave an unusable resend cooldown", async t => {
  const log = t.mock.method(console, "error", () => {});
  const { api, challenge, deliveries } = await fixture(t, { failedMailDeliveries: 1 });
  for (const email of ["", "not-an-email", "missing@", "a\r\nBcc:other@example.test"]) {
    assert.equal((await api("/auth/code", { email })).status, 400);
  }
  assert.equal(deliveries.length, 0);
  const failed = await api("/auth/code", { email: "mail-retry@example.test" });
  assert(failed.status >= 500);
  assert(!JSON.stringify(failed.data).includes("synthetic SMTP failure"), "transport errors must be sanitized");
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ["[mail] Verification email delivery failed", { code: "EAUTH", responseCode: 535 }],
  ], "logs must identify the SMTP failure without exposing the email, OTP or credentials");
  await challenge("mail-retry@example.test");
  assert.equal(deliveries.length, 1);
});

test("logout revokes the existing HTTP session and already-open WebSocket, including a later reconnect", async t => {
  const { api, connect, login } = await fixture(t);
  const alice = await login("logout@example.test", "Alice");
  const connection = await connect(alice.cookie);
  assert.equal(connection.status, 101);
  const closed = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("logout did not close the active WebSocket")), 2_000);
    connection.socket.once("close", code => { clearTimeout(timer); resolve(code); });
  });
  const result = await api("/auth/logout", {}, alice.cookie);
  assert.equal(result.status, 200);
  assert.match(result.headers.get("set-cookie") ?? "", /Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  assert.notEqual(await closed, 1006);
  assert.equal((await api("/bootstrap", undefined, alice.cookie)).status, 401);
  assert([401, 403].includes((await connect(alice.cookie)).status));
});

test("session expiration is checked on HTTP and WebSocket reconnect; a modified cookie cannot impersonate a user", async t => {
  const { api, connect, login, advance } = await fixture(t);
  const alice = await login("expiry@example.test", "Alice");
  const separator = alice.cookie.indexOf("=");
  const token = alice.cookie.slice(separator + 1);
  const altered = `${alice.cookie.slice(0, separator + 1)}${token[0] === "a" ? "b" : "a"}${token.slice(1)}`;
  assert.equal((await api("/bootstrap", undefined, altered)).status, 401);
  assert([401, 403].includes((await connect(altered)).status));
  advance(31 * 24 * 60 * 60_000);
  assert.equal((await api("/bootstrap", undefined, alice.cookie)).status, 401);
  assert([401, 403].includes((await connect(alice.cookie)).status));
  const session = await api("/auth/session", undefined, alice.cookie);
  assert.equal(session.status, 200);
  assert.equal(session.data.user, null);
});

test("cross-origin mutations are rejected even with a valid session cookie", async t => {
  const { api, login } = await fixture(t);
  const alice = await login("origin@example.test", "Alice");
  const result = await api(`/principals/${alice.self.id}`, { bio: "foreign mutation" }, alice.cookie, "PATCH", "https://foreign.example.test");
  assert.equal(result.status, 403);
  const bootstrap = await api("/bootstrap", undefined, alice.cookie);
  assert.notEqual((bootstrap.data as Bootstrap).principals.find(person => person.id === alice.self.id)?.bio, "foreign mutation");
});

test("proxied WebSocket accepts the configured public origin and still requires an authenticated session", async t => {
  const previous = process.env.MEWA_PUBLIC_URL;
  process.env.MEWA_PUBLIC_URL = "https://mewa.example.test";
  t.after(() => {
    if (previous === undefined) delete process.env.MEWA_PUBLIC_URL;
    else process.env.MEWA_PUBLIC_URL = previous;
  });
  const { connect, login } = await fixture(t);
  const alice = await login("proxy-origin@example.test", "Alice");
  const connected = await connect(alice.cookie, "", "https://mewa.example.test");
  assert.equal(connected.status, 101);
  assert(connected.snapshot?.principals.some(person => person.id === alice.self.id));
  assert.equal((await connect(undefined, "", "https://mewa.example.test")).status, 403);
  for (const origin of ["https://foreign.example.test", "https://mewa.example.test.evil.test", "http://mewa.example.test"]) {
    assert.equal((await connect(alice.cookie, "", origin)).status, 403);
  }
});

test("onboarding creates one owned companion and is account-scoped, persisted, and idempotent", async t => {
  const { api, login, dataFile } = await fixture(t);
  const alice = await login("onboard@example.test", "Alice");
  assert.equal(alice.data.conversations.filter(chat => chat.memberIds.includes(alice.agent.id)).length, 1);
  assert(alice.data.conversations.every(chat => chat.memberIds.includes(alice.self.id)));
  assert(!alice.data.messages.some(message => message.senderId === "me"));
  const repeated = await api("/auth/onboard", { name: "Alice", avatar: "/avatars/onboard-1.svg", agent: { name: "Unwanted replacement", avatar: "/avatars/nova.png" } }, alice.cookie);
  assert(repeated.status === 200 || repeated.status === 409);
  const current = (await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap;
  assert.equal(current.conversations.filter(chat => chat.memberIds.includes(alice.agent.id)).length, 1);
  const db = JSON.parse(readFileSync(dataFile, "utf8")) as { principals: Principal[] };
  assert.equal(db.principals.find(person => person.id === alice.self.id)?.name, "Alice");
});

test("uploaded avatars survive onboarding and reload, stay account scoped, and replace old files", async t => {
  const { api, challenge, login, base, dataFile, now } = await fixture(t);
  const issued = await challenge("avatar-alice@example.test");
  const verified = await api("/auth/verify", issued);
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0];
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMImPbhPwgzwBgAYTgLVciXctYAAAAASUVORK5CYII=", "base64");
  const image = `data:image/png;base64,${bytes.toString("base64")}`;
  assert.equal((await api("/auth/avatar", { image })).status, 401);
  for (const value of [null, "https://example.test/avatar.png", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,aGVsbG8="]) {
    assert.equal((await api("/auth/avatar", { image: value }, cookie)).status, 400);
  }
  assert.equal((await api("/auth/avatar", { image: `data:image/png;base64,${Buffer.alloc(3 * 1024 * 1024 + 1).toString("base64")}` }, cookie)).status, 413);
  const uploaded = await api("/auth/avatar", { image }, cookie);
  assert.equal(uploaded.status, 200);
  const url = uploaded.data.avatar as string;
  assert.match(url, /^\/api\/auth\/avatars\/[a-f0-9]{32}$/);
  assert.equal((await api("/auth/options", undefined, cookie)).data.avatar, url);
  const downloaded = await fetch(`${base}${url}`, { headers: { Cookie: cookie } });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("content-type"), "image/webp");
  const normalized = Buffer.from(await downloaded.arrayBuffer());
  const metadata = await sharp(normalized).metadata();
  assert.equal(metadata.width, 512);
  assert.equal(metadata.height, 512);
  assert.notDeepEqual(normalized, bytes);
  assert.equal((await fetch(`${base}${url}`)).status, 401);
  const bob = await login("avatar-bob@example.test", "Bob");
  assert.equal((await fetch(`${base}${url}`, { headers: { Cookie: bob.cookie } })).status, 404);
  const bobUpload = await api("/auth/avatar", { image }, bob.cookie);
  assert.equal((await api("/auth/onboard", { name: "Alice", avatar: bobUpload.data.avatar, agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie)).status, 400);
  const onboard = await api("/auth/onboard", { name: "Alice", avatar: url, agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie);
  assert.equal(onboard.status, 200);
  const id = onboard.data.user.id;
  assert.equal((await api(`/principals/${id}`, { name: "Alice", avatar: url }, cookie, "PATCH")).status, 200);
  await api("/friends", { principalId: id }, bob.cookie);
  assert.equal((await fetch(`${base}${url}`, { headers: { Cookie: bob.cookie } })).status, 200);
  assert(!readFileSync(dataFile, "utf8").includes(bytes.toString("base64")));

  const backup = `${dataFile}.backup`;
  renameSync(dataFile, backup); mkdirSync(dataFile);
  try { assert.equal((await api("/auth/avatar", { image }, cookie)).status, 500); }
  finally { rmSync(dataFile, { recursive: true }); renameSync(backup, dataFile); }
  assert.equal((await api("/auth/session", undefined, cookie)).data.user.avatar, url);
  assert.equal(readdirSync(`${dataFile}.avatars`).filter(name => name.endsWith(".bin")).length, 2);
  const replacement = await api("/auth/avatar", { image }, cookie);
  assert.equal(replacement.status, 200);
  assert.notEqual(replacement.data.avatar, url);
  assert.equal((await fetch(`${base}${url}`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal(readdirSync(`${dataFile}.avatars`).filter(name => name.endsWith(".bin")).length, 2);
  const restored = createMewaServer({ dataFile, provider: {}, auth: { now, secret: "auth-tests-only-a-long-stable-secret-not-used-outside-tests" } });
  t.after(() => restored.close());
  await new Promise<void>(resolve => restored.httpServer.listen(0, "127.0.0.1", resolve));
  const address = restored.httpServer.address(); assert(address && typeof address !== "string");
  const afterRestart = await fetch(`http://127.0.0.1:${address.port}${replacement.data.avatar}`, { headers: { Cookie: cookie } });
  assert.equal(afterRestart.status, 200);
  assert.deepEqual(Buffer.from(await afterRestart.arrayBuffer()), normalized);
});

test("profile avatar uploads save with profile fields atomically and preserve the old image on failure", async t => {
  const { api, login, base, dataFile } = await fixture(t);
  const alice = await login("profile-avatar-alice@example.test", "Alice");
  const bob = await login("profile-avatar-bob@example.test", "Bob");
  const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMImPbhPwgzwBgAYTgLVciXctYAAAAASUVORK5CYII=";
  const path = `/principals/${alice.self.id}`;
  const update = { name: "Alice Updated", bio: "My new profile", avatarImage: image };
  assert.equal((await api(path, update, undefined, "PATCH")).status, 401);
  assert.equal((await api(path, update, bob.cookie, "PATCH")).status, 403);
  assert.equal((await api(`/principals/${alice.agent.id}`, { avatarImage: image }, alice.cookie, "PATCH")).status, 400);
  assert.equal((await api(path, { ...update, name: "x" }, alice.cookie, "PATCH")).status, 400);
  for (const avatarImage of [null, "https://example.test/avatar.png", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,aGVsbG8="]) {
    assert.equal((await api(path, { ...update, avatarImage }, alice.cookie, "PATCH")).status, 400);
  }
  const fileCount = () => readdirSync(`${dataFile}.avatars`).filter(name => name.endsWith(".bin")).length;
  assert.equal(fileCount(), 0);
  const first = await api(path, update, alice.cookie, "PATCH");
  assert.equal(first.status, 200);
  assert.equal(first.data.name, update.name);
  assert.equal(first.data.bio, update.bio);
  assert.match(first.data.avatar, /^\/api\/auth\/avatars\/[a-f0-9]{32}$/);
  assert.equal(fileCount(), 1);
  assert(!readFileSync(dataFile, "utf8").includes(image));

  const backup = `${dataFile}.backup`;
  renameSync(dataFile, backup); mkdirSync(dataFile);
  try { assert.equal((await api(path, { ...update, name: "Must roll back" }, alice.cookie, "PATCH")).status, 500); }
  finally { rmSync(dataFile, { recursive: true }); renameSync(backup, dataFile); }
  const afterFailure = (await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap;
  const restored = afterFailure.principals.find(person => person.id === alice.self.id)!;
  assert.equal(restored.name, update.name);
  assert.equal(restored.avatar, first.data.avatar);
  assert.equal(fileCount(), 1);
  const avatarResponse = await fetch(`${base}${first.data.avatar}`, { headers: { Cookie: alice.cookie } });
  assert.equal(avatarResponse.status, 200);
  assert.equal(avatarResponse.headers.get("content-type"), "image/webp");
  assert.equal((await sharp(Buffer.from(await avatarResponse.arrayBuffer())).metadata()).width, 512);

  const second = await api(path, { ...update, name: "Alice Final" }, alice.cookie, "PATCH");
  assert.equal(second.status, 200);
  assert.notEqual(second.data.avatar, first.data.avatar);
  assert.equal(fileCount(), 1);
  assert.equal((await fetch(`${base}${first.data.avatar}`, { headers: { Cookie: alice.cookie } })).status, 404);
  const renameOnly = await api(path, { name: "Alice", bio: "" }, alice.cookie, "PATCH");
  assert.equal(renameOnly.status, 200);
  assert.equal(renameOnly.data.avatar, second.data.avatar);
  const persisted = JSON.parse(readFileSync(dataFile, "utf8")) as { principals: Principal[] };
  assert.equal(persisted.principals.find(person => person.id === alice.self.id)?.avatar, second.data.avatar);
});

test("stored attachments leave snapshots compact and require current chat membership for every download", async t => {
  const { api, login, base, dataFile } = await fixture(t);
  const alice = await login("file-alice@example.test", "Alice");
  const bob = await login("file-bob@example.test", "Bob");
  const outsider = await login("file-outsider@example.test", "Outsider");
  const discovery = await api("/people/search?email=file-bob%40example.test", undefined, alice.cookie);
  assert.equal(discovery.status, 200);
  assert.equal(discovery.data.person.id, bob.self.id);
  await api("/friends", { principalId: bob.self.id }, alice.cookie);
  const group = await api("/conversations", { name: "Attachment access", kind: "group", memberIds: [bob.self.id, alice.agent.id] }, alice.cookie);
  assert.equal(group.status, 201);
  const bytes = Buffer.from("synthetic private payload");
  const body = { conversationId: group.data.id, text: "", requestId: "private-file", attachment: { name: "私密文件.txt", type: "file", url: `data:text/plain;base64,${bytes.toString("base64")}` } };
  const sent = await api("/messages", body, alice.cookie);
  assert.equal(sent.status, 201);
  assert.match(sent.data.attachment.url, /^\/api\/attachments\/[a-f0-9]{32}$/);
  assert(!readFileSync(dataFile, "utf8").includes(bytes.toString("base64")), "base64 payload must not be copied into the JSON database");
  const retry = await api("/messages", body, alice.cookie);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.id, sent.data.id);
  assert.equal(retry.data.attachment.url, sent.data.attachment.url);
  assert.equal(readdirSync(`${dataFile}.attachments`).filter(name => name.endsWith(".bin")).length, 1);
  const url = `${base}${sent.data.attachment.url}`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Cookie: outsider.cookie } })).status, 404);
  assert.equal((await fetch(`${url}?actorId=${alice.self.id}`, { headers: { Cookie: outsider.cookie } })).status, 404);
  const downloaded = await fetch(url, { headers: { Cookie: bob.cookie } });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("x-content-type-options"), "nosniff");
  assert.match(downloaded.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.equal((await api(`/conversations/${group.data.id}/members`, { principalId: bob.self.id, action: "remove" }, alice.cookie)).status, 200);
  assert.equal((await fetch(url, { headers: { Cookie: bob.cookie } })).status, 404);
  assert.equal((await fetch(url, { headers: { Cookie: alice.cookie } })).status, 200);
  assert.equal((await api(`/messages/${sent.data.id}`, {}, alice.cookie, "DELETE")).status, 200);
  assert.equal((await fetch(url, { headers: { Cookie: alice.cookie } })).status, 404);
  assert.deepEqual(readdirSync(`${dataFile}.attachments`), []);
});

test("failed message persistence rolls back newly saved attachments, while failed deletion preserves the existing download", async t => {
  const { api, login, dataFile, base } = await fixture(t);
  const alice = await login("file-rollback@example.test", "Alice");
  const group = await api("/conversations", { name: "Rollback", kind: "group", memberIds: [alice.agent.id] }, alice.cookie);
  assert.equal(group.status, 201);
  const body = { conversationId: group.data.id, text: "", requestId: "rolled-back-file", attachment: { name: "rollback.txt", type: "file", url: "data:text/plain;base64,c2FmZQ==" } };
  async function withBrokenDatabase<T>(operation: () => Promise<T>) {
    const backup = `${dataFile}.backup`;
    renameSync(dataFile, backup);
    mkdirSync(dataFile);
    try { return await operation(); }
    finally { rmSync(dataFile, { recursive: true }); renameSync(backup, dataFile); }
  }
  const failure = await withBrokenDatabase(() => api("/messages", body, alice.cookie));
  assert.equal(failure.status, 500);
  assert.deepEqual(readdirSync(`${dataFile}.attachments`), []);
  const retried = await api("/messages", body, alice.cookie);
  assert.equal(retried.status, 201);
  const failedDeletion = await withBrokenDatabase(() => api(`/messages/${retried.data.id}`, {}, alice.cookie, "DELETE"));
  assert.equal(failedDeletion.status, 500);
  const restored = await fetch(`${base}${retried.data.attachment.url}`, { headers: { Cookie: alice.cookie } });
  assert.equal(restored.status, 200);
  assert.equal(await restored.text(), "safe");
  const snapshot = await api("/bootstrap", undefined, alice.cookie);
  assert((snapshot.data as Bootstrap).messages.some(message => message.id === retried.data.id && !message.deletedAt));
});

test("members can rename their group while administration stays with its owner", async t => {
  const { api, login } = await fixture(t);
  const alice = await login("group-owner@example.test", "Alice");
  const bob = await login("group-member@example.test", "Bob");
  const outsider = await login("group-outsider@example.test", "Outsider");
  await api("/people/search?email=group-member%40example.test", undefined, alice.cookie);
  await api("/friends", { principalId: bob.self.id }, alice.cookie);
  const result = await api("/conversations", { kind: "group", name: "Owner controlled", memberIds: [bob.self.id, alice.agent.id] }, alice.cookie);
  assert.equal(result.status, 201);
  const chat = result.data;
  assert.equal(chat.ownerId, alice.self.id);
  const renamed = await api(`/conversations/${chat.id}`, { name: "  Our weekend  " }, bob.cookie, "PATCH");
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.name, "Our weekend");
  assert.equal((await api("/bootstrap", undefined, alice.cookie)).data.conversations.find((value: { id: string }) => value.id === chat.id)?.name, "Our weekend");
  assert.equal((await api(`/conversations/${chat.id}`, { name: "Outsider name" }, outsider.cookie, "PATCH")).status, 403);
  assert.equal((await api(`/conversations/${chat.id}`, { name: "   " }, bob.cookie, "PATCH")).status, 400);
  assert.equal((await api(`/conversations/${chat.id}`, { name: "x".repeat(81) }, bob.cookie, "PATCH")).status, 400);
  assert.equal((await api(`/conversations/${chat.id}`, { description: "Owner only" }, bob.cookie, "PATCH")).status, 403);
  assert.equal((await api(`/conversations/${chat.id}`, { name: "Must not persist", description: "Owner only" }, bob.cookie, "PATCH")).status, 403);
  assert.equal((await api("/bootstrap", undefined, bob.cookie)).data.conversations.find((value: { id: string }) => value.id === chat.id)?.name, "Our weekend");
  const direct = await api("/conversations", { kind: "direct", memberIds: [bob.self.id] }, alice.cookie);
  assert.equal((await api(`/conversations/${direct.data.id}`, { name: "Cannot rename private chat" }, bob.cookie, "PATCH")).status, 403);
  assert.equal((await api(`/conversations/${chat.id}`, { pinned: true, muted: true }, bob.cookie, "PATCH")).status, 200);
  assert.equal((await api(`/conversations/${chat.id}/members`, { principalId: alice.self.id, action: "remove" }, bob.cookie)).status, 403);
  assert.equal((await api(`/conversations/${chat.id}/members`, { principalId: outsider.agent.id, action: "add" }, bob.cookie)).data.code, "AGENT_APPROVAL_REQUIRED");
  for (let i = 0; i < 2; i++)
    assert.equal((await api(`/conversations/${chat.id}/members`, { principalId: bob.agent.id, action: "add" }, bob.cookie)).status, 200);
  const notices = ((await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap).messages.filter(m => m.conversationId === chat.id && m.system);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].text, "Bob 邀请 Mewa 加入了群聊");
  assert.equal(notices[0].system?.inviterId, bob.self.id);
  assert.equal(notices[0].system?.memberId, bob.agent.id);
  assert.deepEqual(notices[0].recipientIds, []);
  assert.equal((await api(`/messages/${notices[0].id}`, {}, bob.cookie, "DELETE")).data.code, "SYSTEM_MESSAGE");
  assert.equal((await api("/reactions", { messageId: notices[0].id, emoji: "👋" }, bob.cookie)).data.code, "SYSTEM_MESSAGE");
  assert.equal((await api("/messages", { conversationId: chat.id, text: "quote notice", replyToId: notices[0].id }, bob.cookie)).data.code, "SYSTEM_MESSAGE");
  assert.equal((await api(`/conversations/${chat.id}/members`, { principalId: outsider.self.id, action: "add" }, outsider.cookie)).status, 403);
  assert.equal((await api(`/conversations/${chat.id}/members`, { principalId: alice.self.id, action: "remove" }, alice.cookie)).status, 400);
  assert.equal((await api(`/conversations/${chat.id}`, { name: "Renamed by owner" }, alice.cookie, "PATCH")).status, 200);
  const mine = (await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap;
  assert.equal(mine.conversations.find(value => value.id === chat.id)?.pinned, undefined);
  assert.equal((await api(`/conversations/${chat.id}/members`, { principalId: bob.self.id, action: "remove" }, bob.cookie)).status, 200);
  const theirs = (await api("/bootstrap", undefined, bob.cookie)).data as Bootstrap;
  assert(!theirs.conversations.some(value => value.id === chat.id));
  assert.equal((await api(`/conversations/${chat.id}`, { name: "After leaving" }, bob.cookie, "PATCH")).status, 403);
  assert.equal((await api("/messages", { conversationId: chat.id, text: "after leaving", actorId: alice.self.id }, bob.cookie)).status, 403);
});


test("own profile changes validate unicode names and avatar choices without permitting another account to edit", async t => {
  const { api, login } = await fixture(t);
  const alice = await login("profile@example.test", "Alice");
  const bob = await login("other-profile@example.test", "Bob");
  const name = "🌼".repeat(24);
  const changed = await api(`/principals/${alice.self.id}`, { name, avatar: "/avatars/onboard-6.svg", bio: "新的简介" }, alice.cookie, "PATCH");
  assert.equal(changed.status, 200);
  assert.equal(changed.data.name, name);
  assert.equal(changed.data.avatar, "/avatars/onboard-6.svg");
  assert.equal((await api("/auth/session", undefined, alice.cookie)).data.user.name, name);
  assert.equal((await api(`/principals/${alice.self.id}`, { name: "🌼".repeat(25) }, alice.cookie, "PATCH")).status, 400);
  assert.equal((await api(`/principals/${alice.self.id}`, { avatar: "https://foreign.test/tracker.png" }, alice.cookie, "PATCH")).status, 400);
  assert.equal((await api(`/principals/${alice.self.id}`, { bio: "x".repeat(241) }, alice.cookie, "PATCH")).status, 400);
  assert.equal((await api(`/principals/${alice.self.id}`, { name: "Impersonated" }, bob.cookie, "PATCH")).status, 403);
});

test("human presence reflects live sockets rather than the persisted seed status", async t => {
  const { api, login, connect } = await fixture(t);
  const alice = await login("presence-a@example.test", "Alice");
  const bob = await login("presence-b@example.test", "Bob");
  await api("/friends", { principalId: bob.self.id }, alice.cookie);
  const online = async () => ((await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap).principals.find(p => p.id === bob.self.id)!.online;
  assert.equal(await online(), false);
  const live = await connect(bob.cookie);
  assert.equal(await online(), true);
  const closed = new Promise<void>(resolve => live.socket.once("close", () => resolve()));
  live.socket.close(); await closed;
  assert.equal(await online(), false);
});

test("each account owns one customizable agent and newly provisioned agents participate in receipts and pending replies", async t => {
  const { api, login } = await fixture(t);
  const alice = await login("owned-alice@example.test", "Alice");
  const bob = await login("owned-bob@example.test", "Bob");
  assert.notEqual(alice.agent.id, bob.agent.id);
  const options = (await api("/auth/options", undefined, alice.cookie)).data;
  assert.equal(options.agent.id, alice.agent.id);
  assert.equal(options.companions, undefined);
  assert(options.agentAvatars.includes("/avatars/corn.png"));
  const profile = { name: "芽", avatar: "/avatars/onboard-5.svg", bio: "一起发现日常的灵感", soul: "Only Alice may read this private personality." };
  assert.equal((await api(`/principals/${alice.agent.id}`, profile, bob.cookie, "PATCH")).status, 403);
  const saved = await api(`/principals/${alice.agent.id}`, profile, alice.cookie, "PATCH");
  assert.equal(saved.status, 200);
  assert.equal(saved.data.soul, profile.soul);
  assert.equal((await api(`/principals/${alice.agent.id}`, { name: "x".repeat(25) }, alice.cookie, "PATCH")).status, 400);
  assert.equal((await api(`/principals/${alice.agent.id}`, { avatar: "https://foreign.test/pixel" }, alice.cookie, "PATCH")).status, 400);
  const snapshot = (await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap;
  assert.equal(snapshot.principals.filter(p => p.kind === "agent" && p.ownerId === alice.self.id).length, 1);
  assert.equal(snapshot.conversations[0].name, profile.name);
  const sent = await api("/messages", { conversationId: snapshot.conversations[0].id, text: "你好" }, alice.cookie);
  assert.equal(sent.status, 201);
  assert(sent.data.readBy[alice.agent.id], "the agent created after startup receives an immediate read receipt");
  const replying = (await api("/bootstrap", undefined, alice.cookie)).data as Bootstrap;
  assert(replying.replying?.some(p => p.principalIds.includes(alice.agent.id)), "new agents must be included in pending state");
});

test("another person's agent requires its owner's approval without actor spoofing, direct-chat or group-invite bypasses", async t => {
  const { api, login, connect } = await fixture(t);
  const alice = await login("approval-alice@example.test", "Alice");
  const bob = await login("approval-bob@example.test", "Bob");
  const outsider = await login("approval-outsider@example.test", "Outsider");
  await api(`/principals/${bob.agent.id}`, { soul: "Bob's private personality" }, bob.cookie, "PATCH");
  const discovery = (await api("/people/search?email=approval-bob%40example.test", undefined, alice.cookie)).data;
  assert.equal(discovery.person.id, bob.self.id);
  assert.equal(discovery.agent.id, bob.agent.id);
  assert.equal(discovery.agent.soul, undefined);
  assert.equal((await api(`/principals/${bob.agent.id}/soul`, undefined, alice.cookie)).status, 403);
  const first = await api("/friends", { principalId: bob.agent.id, actorId: bob.self.id }, alice.cookie);
  assert.equal(first.status, 202);
  assert.equal(first.data.request.status, "pending");
  assert.equal(first.data.request.requesterId, alice.self.id);
  assert(!first.data.friendIds.includes(bob.agent.id));
  const repeated = await api("/friends", { principalId: bob.agent.id }, alice.cookie);
  assert.equal(repeated.data.request.id, first.data.request.id);
  const ownPending = (await api("/bootstrap", undefined, bob.cookie)).data as Bootstrap;
  assert(ownPending.agentRequests?.some(r => r.id === first.data.request.id));
  assert(ownPending.principals.some(p => p.id === alice.self.id), "owner can see who requested access");
  const unrelated = (await api("/bootstrap", undefined, outsider.cookie)).data as Bootstrap;
  assert(!unrelated.agentRequests?.length);
  assert(!unrelated.principals.some(p => p.id === bob.agent.id));
  for (const kind of ["direct", "group"])
    assert.equal((await api("/conversations", { memberIds: [bob.agent.id], kind, actorId: bob.self.id }, alice.cookie)).data.code, "AGENT_APPROVAL_REQUIRED");
  const group = await api("/conversations", { memberIds: [alice.agent.id], kind: "group" }, alice.cookie);
  assert.equal((await api(`/conversations/${group.data.id}/members`, { principalId: bob.agent.id, action: "add" }, alice.cookie)).data.code, "AGENT_APPROVAL_REQUIRED");
  const requestPath = `/agent-requests/${first.data.request.id}`;
  assert.equal((await api(requestPath, { action: "accept", actorId: bob.self.id }, alice.cookie)).status, 404);
  assert.equal((await api(requestPath, { action: "accept", actorId: bob.self.id }, outsider.cookie)).status, 404);
  const connected = await connect(alice.cookie);
  const update = new Promise<Bootstrap>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("approval was not broadcast")), 2_000);
    connected.socket.on("message", raw => {
      const event = JSON.parse(raw.toString()) as SnapshotEvent;
      if (event.data.friendIds.includes(bob.agent.id)) { clearTimeout(timer); resolve(event.data); }
    });
  });
  assert.equal((await api(requestPath, { action: "accept" }, bob.cookie)).data.request.status, "accepted");
  const acceptedSnapshot = await update;
  assert.equal(acceptedSnapshot.principals.find(p => p.id === bob.agent.id)?.soul, undefined);
  assert.equal((await api(requestPath, { action: "accept" }, bob.cookie)).status, 200);
  assert.equal((await api(requestPath, { action: "decline" }, bob.cookie)).status, 409);
  const direct = await api("/conversations", { memberIds: [bob.agent.id], kind: "direct" }, alice.cookie);
  assert.equal(direct.status, 201);
  assert.equal((await api(`/conversations/${group.data.id}/members`, { principalId: bob.agent.id, action: "add" }, alice.cookie)).status, 200);
  const ownerSnapshot = (await api("/bootstrap", undefined, bob.cookie)).data as Bootstrap;
  assert(!ownerSnapshot.conversations.some(c => c.id === direct.data.id), "ownership must not expose other people's private chats with an agent");
  assert.equal((await api(`/principals/${bob.agent.id}`, { soul: "attempted overwrite" }, alice.cookie, "PATCH")).status, 403);
  connected.socket.close();
});

test("declined agent requests do not grant access and a later request needs a fresh decision", async t => {
  const { api, login } = await fixture(t);
  const alice = await login("decline-a@example.test", "Alice");
  const bob = await login("decline-b@example.test", "Bob");
  const first = (await api("/friends", { principalId: bob.agent.id }, alice.cookie)).data.request;
  assert.equal((await api(`/agent-requests/${first.id}`, { action: "decline" }, bob.cookie)).data.request.status, "declined");
  assert.equal((await api("/conversations", { memberIds: [bob.agent.id], kind: "direct" }, alice.cookie)).status, 403);
  const second = (await api("/friends", { principalId: bob.agent.id }, alice.cookie)).data.request;
  assert.notEqual(second.id, first.id);
  assert.equal(second.status, "pending");
  assert.equal((await api("/conversations", { memberIds: [bob.agent.id], kind: "direct" }, alice.cookie)).status, 403);
});

test("onboarding validates a single owned profile and ignores attempts to assign someone else's agent", async t => {
  const { api, challenge } = await fixture(t);
  const issued = await challenge("new-profile@example.test");
  const verified = await api("/auth/verify", { challengeId: issued.challengeId, code: issued.code });
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0];
  const options = (await api("/auth/options", undefined, cookie)).data;
  assert.equal(options.agent.ownerId, verified.data.user.id);
  assert.equal(options.companions, undefined);
  assert.equal((await api("/bootstrap", undefined, cookie)).data.code, "ONBOARDING_REQUIRED");
  const base = { name: "New friend", avatar: "/avatars/onboard-2.svg" };
  assert.equal((await api("/auth/onboard", { ...base, companionIds: ["corn"] }, cookie)).status, 400);
  assert.equal((await api("/auth/onboard", { ...base, agent: { name: "Bad", avatar: "https://foreign.test/avatar" } }, cookie)).status, 400);
  assert.equal((await api("/auth/session", undefined, cookie)).data.user.onboarded, false);
  assert.equal((await api("/auth/options", undefined, cookie)).data.agent.id, options.agent.id);
  const result = await api("/auth/onboard", { ...base, agent: { id: "corn", ownerId: "someone-else", name: "新芽", avatar: options.agentAvatars[0], soul: "A private customization" } }, cookie);
  assert.equal(result.status, 200);
  const snapshot = (await api("/bootstrap", undefined, cookie)).data as Bootstrap;
  const agent = snapshot.principals.find(p => p.kind === "agent")!;
  assert.equal(agent.id, options.agent.id);
  assert.equal(agent.ownerId, verified.data.user.id);
  assert.equal(agent.soul, "A private customization");
  assert.equal(snapshot.conversations.length, 2);
  assert(snapshot.conversations.some(chat => chat.memberIds.includes(OFFICIAL_ID)));
});

test("a disposable auth instance uses an isolated cookie and logout clears only that instance's session", async t => {
  const live = await fixture(t);
  const qa = await fixture(t, { cookieName: "mewa_qa_session" });
  const liveUser = await live.login("live-cookie@example.test", "Live user");
  const qaUser = await qa.login("qa-cookie@example.test", "QA user");
  assert.match(liveUser.cookie, /^mewa_session=/);
  assert.match(qaUser.cookie, /^mewa_qa_session=/);
  const both = `${liveUser.cookie}; ${qaUser.cookie}`;
  assert.equal((await live.api("/auth/session", undefined, both)).data.user.id, liveUser.self.id);
  assert.equal((await qa.api("/auth/session", undefined, both)).data.user.id, qaUser.self.id);
  assert.equal((await qa.api("/auth/session", undefined, liveUser.cookie)).data.user, null);
  assert.equal((await live.api("/auth/session", undefined, qaUser.cookie)).data.user, null);
  const logout = await qa.api("/auth/logout", {}, both);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie") ?? "", /^mewa_qa_session=;/);
  assert(!logout.headers.get("set-cookie")?.includes("mewa_session="));
  assert.equal((await qa.api("/auth/session", undefined, both)).data.user, null);
  assert.equal((await live.api("/auth/session", undefined, both)).data.user.id, liveUser.self.id);
  const liveLogout = await live.api("/auth/logout", {}, both);
  assert.match(liveLogout.headers.get("set-cookie") ?? "", /^mewa_session=;/);
  assert(!liveLogout.headers.get("set-cookie")?.includes("mewa_qa_session="));
});

test("only an agent's owner can change persisted shape and color; arbitrary styles and expressions are rejected", async t => {
  const { api, login, dataFile } = await fixture(t);
  const alice = await login("avatar-alice@example.test", "Alice");
  const bob = await login("avatar-bob@example.test", "Bob");
  assert.deepEqual(alice.agent.avatarAppearance, { shape: "cercle", color: "bleu" });
  const path = `/principals/${alice.agent.id}`;
  const appearance = { shape: "nuage", color: "violet" };
  assert.equal((await api(path, { avatarAppearance: appearance }, bob.cookie, "PATCH")).status, 403);
  assert.equal((await api(`/principals/${alice.self.id}`, { avatarAppearance: appearance }, alice.cookie, "PATCH")).status, 400);
  for (const invalid of [null, "blue", { shape: "random", color: "bleu" }, { shape: "nuage", color: "url(secret)" }, { ...appearance, expression: "wink" }]) {
    assert.equal((await api(path, { avatarAppearance: invalid }, alice.cookie, "PATCH")).status, 400);
  }
  const saved = await api(path, { avatarAppearance: appearance }, alice.cookie, "PATCH");
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.avatarAppearance, appearance);
  const persisted = JSON.parse(readFileSync(dataFile, "utf8"));
  assert.deepEqual(persisted.principals.find((p: Principal) => p.id === alice.agent.id).avatarAppearance, appearance);
  assert.deepEqual((await api("/auth/options", undefined, alice.cookie)).data.agent.avatarAppearance, appearance);
});

test("onboarding accepts shape and color without requiring a static companion picture", async t => {
  const { api, challenge } = await fixture(t);
  const issued = await challenge("avatar-onboard@example.test");
  const verified = await api("/auth/verify", { challengeId: issued.challengeId, code: issued.code });
  const cookie = verified.headers.get("set-cookie")!.split(";", 1)[0];
  const base = { name: "新朋友", avatar: "/avatars/onboard-2.svg", agent: { name: "小云", avatarAppearance: { shape: "nuage", color: "creme" } } };
  assert.equal((await api("/auth/onboard", { ...base, agent: { ...base.agent, avatarAppearance: { shape: "nuage", color: "not-a-color" } } }, cookie)).status, 400);
  assert.equal((await api("/auth/onboard", base, cookie)).status, 200);
  const data = (await api("/bootstrap", undefined, cookie)).data as Bootstrap;
  const agent = data.principals.find(person => person.kind === "agent")!;
  assert.equal(agent.name, "小云");
  assert.deepEqual(agent.avatarAppearance, base.agent.avatarAppearance);
});

test('fuzzy people search lists matching onboarded humans and companions without exposing emails or private Soul', async t => {
  const { api, login, challenge } = await fixture(t);
  const alice = await login('alice@example.test', 'Alice');
  const bob = await login('bob.team@example.test', '林小夏');
  const ben = await login('ben.team@example.test', '林小雨');
  const unfinished = await challenge('unfinished.team@example.test');
  await api('/auth/verify', { challengeId: unfinished.challengeId, code: unfinished.code });
  for (const query of ['.TEAM@', '林小']) {
    const result = await api(`/people/search?q=${encodeURIComponent(query)}`, undefined, alice.cookie);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.people.filter((p: Principal) => p.kind === 'human').map((p: Principal) => p.id).sort(), [bob.self.id, ben.self.id].sort());
    assert.equal(result.data.people.length, 4);
    assert.equal(result.data.hasMore, false);
    assert(!JSON.stringify(result.data).includes('soul'));
    assert(!JSON.stringify(result.data).includes('@example.test'));
    assert(!result.data.people.some((p: Principal) => p.id === alice.self.id || p.ownerId === alice.self.id));
  }
  assert.deepEqual((await api('/people/search?q=a', undefined, alice.cookie)).data.people, []);
  assert.deepEqual((await api('/people/search?q=not-a-match', undefined, alice.cookie)).data.people, []);
  assert.equal((await api('/people/search?q=team')).status, 401);
  assert.equal((await api('/people/search?email=bob.team@example.test', undefined, alice.cookie)).data.person.id, bob.self.id, 'old clients remain compatible');
});

test('friend invite survives full registration, adds mutual friends, and retries are idempotent', async t => {
  const { api, login, challenge, dataFile, advance } = await fixture(t);
  const alice = await login('alice@example.test', 'Alice');
  const created = await api('/invitations', {}, alice.cookie);
  assert.equal(created.status, 201);
  const token = new URL(created.data.path, 'https://mewa.test').searchParams.get('invite');
  assert.match(token!, /^[A-Za-z0-9_-]{43}$/);
  const stored = readFileSync(dataFile, 'utf8');
  assert(!stored.includes(token!), 'store only a hash of the bearer token');
  const preview = await api(`/invitations/${token}`);
  assert.equal(preview.status, 200);
  assert.deepEqual(Object.keys(preview.data).sort(), ['expiresAt', 'inviter']);
  assert.deepEqual(preview.data.inviter, { id: alice.self.id, name: 'Alice' });
  assert.equal((await api(`/invitations/${token}/accept`, {})).status, 401);
  assert.equal((await api(`/invitations/${token}/accept`, {}, alice.cookie)).data.code, 'SELF_INVITATION');
  const issued = await challenge('guest@example.test');
  const verified = await api('/auth/verify', { challengeId: issued.challengeId, code: issued.code });
  const cookie = verified.headers.get('set-cookie')!.split(';', 1)[0];
  assert.equal((await api(`/invitations/${token}/accept`, {}, cookie)).status, 403, 'profile and companion onboarding must finish first');
  const options = await api('/auth/options', undefined, cookie);
  assert.equal((await api('/auth/onboard', { name: 'Guest', avatar: options.data.avatars[0], agent: options.data.agent }, cookie)).status, 200);
  const accepted = await api(`/invitations/${token}/accept`, {}, cookie);
  assert.equal(accepted.status, 200);
  const again = await api(`/invitations/${token}/accept`, {}, cookie);
  assert.deepEqual(again.data, accepted.data);
  const guest = (await api('/bootstrap', undefined, cookie)).data as Bootstrap;
  const self = guest.principals.find(p => p.name === 'Guest')!;
  assert.equal(guest.friendIds.filter(id => id === alice.self.id).length, 1);
  assert(!guest.friendIds.includes(alice.agent.id), 'inviting must not bypass agent approval');
  const owner = (await api('/bootstrap', undefined, alice.cookie)).data as Bootstrap;
  assert(owner.friendIds.includes(self.id));
  assert.equal(guest.conversations.filter(c => c.id === accepted.data.conversationId).length, 1);
  advance(7 * 86_400_000 + 1);
  assert.equal((await api(`/invitations/${token}`)).status, 410);
  assert.equal((await api('/invitations/not-a-token')).status, 410);
});

test('group members can share invites and atomically join guests with one durable notice', async t => {
  const { api, login, dataFile } = await fixture(t);
  const alice = await login('alice@example.test', 'Alice');
  const bob = await login('bob@example.test', 'Bob');
  const chat = await api('/conversations', { kind: 'group', name: 'Invite group', memberIds: [alice.agent.id] }, alice.cookie);
  assert.equal(chat.status, 201);
  assert.equal((await api('/invitations', { conversationId: chat.data.id }, bob.cookie)).status, 403);
  assert.equal((await api('/invitations', { conversationId: alice.data.conversations[0].id }, alice.cookie)).status, 403);
  const created = await api('/invitations', { conversationId: chat.data.id }, alice.cookie);
  const token = new URL(created.data.path, 'https://mewa.test').searchParams.get('invite');
  assert.deepEqual((await api(`/invitations/${token}`)).data.group, { name: 'Invite group' });
  for (let i = 0; i < 2; i++) {
    const accepted = await api(`/invitations/${token}/accept`, {}, bob.cookie);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.conversationId, chat.data.id);
  }
  const bobData = (await api('/bootstrap', undefined, bob.cookie)).data as Bootstrap;
  assert.equal(bobData.conversations.find(c => c.id === chat.data.id)!.memberIds.filter(id => id === bob.self.id).length, 1);
  assert(bobData.friendIds.includes(alice.self.id));
  assert((await api('/bootstrap', undefined, alice.cookie)).data.friendIds.includes(bob.self.id));
  const memberInvite = await api('/invitations', { conversationId: chat.data.id }, bob.cookie);
  assert.equal(memberInvite.status, 201);
  const memberToken = new URL(memberInvite.data.path, 'https://mewa.test').searchParams.get('invite');
  const charlie = await login('charlie@example.test', 'Charlie');
  assert.equal((await api(`/invitations/${memberToken}/accept`, {}, charlie.cookie)).status, 200);
  assert.equal((await api(`/invitations/${memberToken}/accept`, {}, charlie.cookie)).status, 200);
  const notices = ((await api('/bootstrap', undefined, charlie.cookie)).data as Bootstrap).messages.filter(m => m.conversationId === chat.data.id && m.system);
  assert.deepEqual(notices.map(m => m.text), ['Alice 邀请 Bob 加入了群聊', 'Bob 邀请 Charlie 加入了群聊']);
  const stored = JSON.parse(readFileSync(dataFile, 'utf8'));
  assert.equal(stored.messages.filter((m: { system?: unknown }) => m.system).length, 2);
  assert.deepEqual(stored.pendingAgentReplies, {}, 'membership notices must not trigger an AI reply');
  assert.equal((await api(`/conversations/${chat.data.id}/members`, { principalId: bob.self.id, action: 'remove' }, bob.cookie)).status, 200);
  assert.equal((await api(`/invitations/${memberToken}`)).status, 410);
  assert.equal((await api(`/invitations/${memberToken}/accept`, {}, charlie.cookie)).status, 410);
});

test('a failed invite acceptance commit rolls back both friendships and membership, then succeeds on retry', async t => {
  const { api, login, dataFile } = await fixture(t);
  const alice = await login('alice@example.test', 'Alice');
  const bob = await login('bob@example.test', 'Bob');
  const group = await api('/conversations', { kind: 'group', name: 'Atomic invite', memberIds: [alice.agent.id] }, alice.cookie);
  const created = await api('/invitations', { conversationId: group.data.id }, alice.cookie);
  const token = new URL(created.data.path, 'https://mewa.test').searchParams.get('invite');
  const before = JSON.parse(readFileSync(dataFile, 'utf8'));
  const backup = `${dataFile}.backup`;
  renameSync(dataFile, backup); mkdirSync(dataFile);
  try { assert.equal((await api(`/invitations/${token}/accept`, {}, bob.cookie)).status, 500); }
  finally { rmSync(dataFile, { recursive: true }); renameSync(backup, dataFile); }
  const bobAfter = (await api('/bootstrap', undefined, bob.cookie)).data as Bootstrap;
  assert.deepEqual(bobAfter.friendIds, before.friendsByActor[bob.self.id]);
  assert(!bobAfter.conversations.some(c => c.id === group.data.id));
  const ownerAfter = (await api('/bootstrap', undefined, alice.cookie)).data as Bootstrap;
  assert.deepEqual(ownerAfter.friendIds, before.friendsByActor[alice.self.id]);
  assert(!ownerAfter.conversations.find(c => c.id === group.data.id)!.memberIds.includes(bob.self.id));
  assert(!ownerAfter.messages.some(m => m.conversationId === group.data.id && m.system));
  assert.equal((await api(`/invitations/${token}/accept`, {}, bob.cookie)).status, 200);
  assert.equal(((await api('/bootstrap', undefined, alice.cookie)).data as Bootstrap).messages.filter(m => m.conversationId === group.data.id && m.system).length, 1);
});
