import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import express, { type ErrorRequestHandler } from "express";
import { Pool } from "pg";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { createGoogleLogin, GOOGLE_LOGIN_SCOPES } from "./google-login.js";
import { createAgentPlatform } from "./agent-platform.js";
import { createMewaServer } from "./app.js";
import { createCredentialCipher } from "./credential-cipher.js";
import { HttpError } from "./http-error.js";
import type { Database } from "./seed.js";

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
const CALLBACK = "/api/agent-platform/google/callback";
const CLIENT = "google-login-contract-client";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const cookies = (headers: Headers) => headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]);
const sessionCookie = (headers: Headers) => cookies(headers).find(cookie => /^mewa_session=[a-f0-9]{64}$/.test(cookie));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

test("Google login missing or unsafe configuration stays unavailable without PostgreSQL or Google requests", async () => {
  const good = { MEWA_GOOGLE_CLIENT_ID: CLIENT, MEWA_GOOGLE_CLIENT_SECRET: "contract-only-secret", MEWA_GOOGLE_REDIRECT_URI: `http://localhost${CALLBACK}` };
  const noDb = { query() { throw new Error("Unavailable login must not query PostgreSQL"); } } as unknown as Pool;
  for (const env of [{}, { ...good, MEWA_GOOGLE_REDIRECT_URI: `http://public.example${CALLBACK}` }, { ...good, MEWA_GOOGLE_REDIRECT_URI: "https://example.com/wrong" }, { ...good, MEWA_GOOGLE_REDIRECT_URI: `https://example.com${CALLBACK}?unexpected=1` }]) {
    const app = express(); app.use(express.json());
    createGoogleLogin({ pool: noDb, cipher: createCredentialCipher(randomBytes(32).toString("base64")), env,
      request: async () => { throw new Error("Unavailable login must not contact Google"); },
    }).register(app, { loginGoogle: async () => { throw new Error("Unavailable login must not establish a session"); } });
    app.use(((error, _req, res, _next) => res.status(error instanceof HttpError ? error.status : 500).json({ code: error.code })) as ErrorRequestHandler);
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const status = await fetch(`${base}/api/auth/google/status`);
      assert.equal(status.status, 200); assert.equal((await status.json()).enabled, false);
      assert.equal(status.headers.get("Cache-Control"), "no-store");
      const start = await fetch(`${base}/api/auth/google/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(start.status, 503); assert.equal((await start.json()).code, "GOOGLE_NOT_CONFIGURED");
      assert.equal(start.headers.get("set-cookie"), null);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }
});

test("verified Google name and picture reach the new account without skipping onboarding", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const picture = "https://lh3.googleusercontent.com/a/signed-profile=s96-c";
  const response = await f.callback(await f.start({ claims: { name: "Google Alice", picture } }));
  assert.equal(response.headers.get("location"), "/?google=login");
  const cookie = sessionCookie(response.headers); assert(cookie);
  const session = (await f.api("/api/auth/session", undefined, cookie)).data.user;
  assert.equal(session.name, "Google Alice");
  assert.equal(session.avatar, picture);
  assert.equal(session.onboarded, false);
  assert.equal((await f.api("/api/auth/options", undefined, cookie)).data.avatar, picture);
});

interface TokenOptions {
  email?: string;
  sub?: string;
  claims?: Record<string, unknown>;
  grantedScopes?: string[];
  wrongSignature?: boolean;
  omitRefresh?: boolean;
  omitAccess?: boolean;
  idTokenOnly?: boolean;
  omitIdentity?: boolean;
  googleFailure?: boolean;
}
interface StartedLogin { url: URL; browserCookie: string; code: string; options: TokenOptions }

// This suite uses real application middleware, PostgreSQL transactions, JSON
// persistence, session cookies and signed RSA ID tokens. Every Google HTTP
// request is intercepted; neither live accounts nor live OAuth keys are used.
async function fixture(t: TestContext) {
  assert(databaseUrl);
  const admin = new Pool({ connectionString: databaseUrl });
  const schema = `google_login_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(databaseUrl); connection.searchParams.set("options", `-c search_path=${schema},public`);
  const directory = mkdtempSync(join(tmpdir(), "mewa-google-login-"));
  const dataFile = join(directory, "accounts.json");
  const key = await generateKeyPair("RS256", { modulusLength: 2048 });
  const wrongKey = await generateKeyPair("RS256", { modulusLength: 2048 });
  const jwk = { ...await exportJWK(key.publicKey), kid: "contract-google-key", alg: "RS256", use: "sig" };
  const signingKey: JWTVerifyGetKey = createLocalJWKSet({ keys: [jwk] });
  const encryptionKey = randomBytes(32).toString("base64");
  const env = { MEWA_DATABASE_URL: connection.href, MEWA_CREDENTIAL_KEY: encryptionKey, MEWA_TASK_QUEUE_SCHEMA: `${schema}_jobs`,
    MEWA_GOOGLE_CLIENT_ID: CLIENT, MEWA_GOOGLE_CLIENT_SECRET: "contract-only-secret", MEWA_GOOGLE_REDIRECT_URI: `http://localhost${CALLBACK}`,
    MEWA_AGENT_EMBEDDED_WORKER: "false" };
  const platform = (await createAgentPlatform({ env, provider: {}, googleSigningKey: signingKey }))!;
  const deliveries: { email: string; code: string }[] = [];
  const app = createMewaServer({ dataFile, platform, provider: {}, auth: {
    secret: "google-login-tests-only-stable-secret-at-least-32-characters",
    sendCode: async (email, code) => { deliveries.push({ email, code }); },
  } });
  await new Promise<void>(resolve => app.httpServer.listen(0, "127.0.0.1", resolve));
  const address = app.httpServer.address(); assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const grants = new Map<string, StartedLogin>();
  const calls: { url: URL; init: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  const accessToken = "contract-only-access-token";
  const refreshToken = "contract-only-refresh-token";
  t.mock.method(globalThis, "fetch", async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
    if (url.origin === base) return realFetch(input, init);
    assert.equal(url.origin, "https://oauth2.googleapis.com", `Identity login must not call resource APIs: ${url.origin}`);
    assert.equal(init.redirect, "error"); calls.push({ url, init });
    if (url.pathname === "/token") {
      const body = new URLSearchParams(String(init.body));
      const grant = grants.get(body.get("code") || ""); assert(grant, "Only fixture authorization codes may be exchanged");
      const { options } = grant;
      assert.equal(body.get("client_id"), CLIENT); assert.equal(body.get("client_secret"), "contract-only-secret");
      assert.equal(body.get("redirect_uri"), env.MEWA_GOOGLE_REDIRECT_URI); assert.equal(body.get("grant_type"), "authorization_code");
      const verifier = body.get("code_verifier"); assert(verifier);
      assert.equal(createHash("sha256").update(verifier).digest("base64url"), grant.url.searchParams.get("code_challenge"));
      if (options.googleFailure) return json({ error: "contract-secret-upstream-message" }, 500);
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: "https://accounts.google.com", aud: CLIENT, sub: options.sub ?? "contract-google-sub", email: options.email ?? "alice@gmail.com",
        email_verified: true, nonce: grant.url.searchParams.get("nonce"), iat: now, exp: now + 300,
        ...(!options.omitAccess && !options.idTokenOnly ? { at_hash: createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url") } : {}), ...options.claims };
      const idToken = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(options.wrongSignature ? wrongKey.privateKey : key.privateKey);
      if (options.idTokenOnly) return json({ id_token: idToken });
      return json({ ...(options.omitAccess ? {} : { access_token: accessToken }), ...(options.omitRefresh === false ? { refresh_token: refreshToken } : {}), expires_in: 3600,
        ...(options.omitIdentity ? {} : { id_token: idToken }), scope: (options.grantedScopes ?? grant.url.searchParams.get("scope")!.split(" ")).join(" ") });
    }
    throw new Error("Unexpected fixture Google request");
  });
  t.after(async () => {
    t.mock.restoreAll();
    await app.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema}_jobs CASCADE`);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end(); rmSync(directory, { recursive: true, force: true });
  });
  async function api(path: string, body?: unknown, cookie = "", origin?: string) {
    const response = await realFetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", redirect: "manual",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, headers: response.headers, data: response.status === 303 ? null : await response.json() as any };
  }
  async function start(options: TokenOptions = {}, cookie = "") {
    const response = await api("/api/auth/google/start", {}, cookie); assert.equal(response.status, 200);
    const url = new URL(response.data.authorizationUrl);
    assert.equal(url.origin, "https://accounts.google.com"); assert.equal(url.searchParams.get("redirect_uri"), env.MEWA_GOOGLE_REDIRECT_URI);
    assert.equal(url.searchParams.get("response_type"), "code"); assert.equal(url.searchParams.get("access_type"), null);
    assert.equal(url.searchParams.get("prompt"), "select_account");
    assert.equal(url.searchParams.get("include_granted_scopes"), null);
    assert.deepEqual(url.searchParams.get("scope")!.split(" "), GOOGLE_LOGIN_SCOPES);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256"); assert.match(url.searchParams.get("state")!, /^login\.[a-zA-Z0-9_-]{43}$/);
    assert.match(url.searchParams.get("nonce")!, /^[a-zA-Z0-9_-]{43}$/);
    const browserCookie = cookies(response.headers).find(cookie => cookie.startsWith("mewa_google_login=")); assert(browserCookie);
    assert.match(response.headers.get("set-cookie")!, /HttpOnly/); assert.match(response.headers.get("set-cookie")!, /SameSite=Lax/);
    assert.match(response.headers.get("set-cookie")!, /Path=\/api/);
    const grant = { url, browserCookie, code: randomUUID(), options }; grants.set(grant.code, grant); return grant;
  }
  const callback = (grant: StartedLogin, cookie = grant.browserCookie, query: Record<string, string> = {}) => {
    const params = new URLSearchParams({ state: grant.url.searchParams.get("state")!, code: grant.code, ...query });
    return api(`${CALLBACK}?${params}`, undefined, cookie);
  };
  const stored = () => JSON.parse(readFileSync(dataFile, "utf8")) as Database;
  async function pristine() {
    const state = stored(); assert.equal(Object.keys(state.auth!.accounts).length, 0); assert.equal(Object.keys(state.auth!.sessions).length, 0);
    assert.equal(state.principals.length, 0);
    assert.equal((await platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
  }
  async function rejected(grant: StartedLogin, error: string, cookie = grant.browserCookie, query: Record<string, string> = {}) {
    const response = await callback(grant, cookie, query); assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), `/?google_login_error=${error}`); assert.equal(sessionCookie(response.headers), undefined);
    assert(!JSON.stringify(Object.fromEntries(response.headers)).includes("contract-secret-upstream-message"));
    await pristine(); return response;
  }
  async function otp(email: string) {
    const challenge = await api("/api/auth/code", { email }); assert.equal(challenge.status, 200);
    const verified = await api("/api/auth/verify", { challengeId: challenge.data.challengeId, code: deliveries.at(-1)!.code });
    assert.equal(verified.status, 200); const cookie = sessionCookie(verified.headers); assert(cookie); return { ...verified, cookie };
  }
  async function onboard(cookie: string) {
    const response = await api("/api/auth/onboard", { name: "Google 用户", avatar: "/avatars/onboard-1.svg", agent: { name: "Mewa", avatar: "/avatars/corn.png" } }, cookie);
    assert.equal(response.status, 200); return response;
  }
  return { app, platform, base, schema, admin, dataFile, api, start, callback, stored, pristine, rejected, otp, onboard, calls,
    cipher: createCredentialCipher(encryptionKey), accessToken, refreshToken };
}

test("anonymous Google login reaches session and onboarding without resource authorization or stored Google tokens", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  assert.equal((await f.api("/api/bootstrap")).status, 401);
  const advertised = await f.api("/api/auth/google/status"); assert.equal(advertised.status, 200); assert.equal(advertised.data.enabled, true);
  assert.deepEqual(advertised.data.scopes, GOOGLE_LOGIN_SCOPES);
  const grant = await f.start({ email: " ALICE@GMAIL.COM ", omitRefresh: true });
  const pending = (await f.platform.pool.query("SELECT * FROM mewa_google_login_states WHERE digest=$1", [sha(grant.url.searchParams.get("state")!)])).rows[0];
  assert(pending); assert.equal(pending.browser_digest, sha(grant.browserCookie.split("=", 2)[1]));
  assert(!pending.verifier.includes(grant.url.searchParams.get("nonce")!));
  assert.deepEqual(grant.url.searchParams.get("scope")!.split(" "), GOOGLE_LOGIN_SCOPES);
  const loggedIn = await f.callback(grant); assert.equal(loggedIn.status, 303); assert.equal(loggedIn.headers.get("location"), "/?google=login");
  assert.equal(loggedIn.headers.get("referrer-policy"), "no-referrer"); assert.equal(loggedIn.headers.get("cache-control"), "no-store");
  const cookie = sessionCookie(loggedIn.headers); assert(cookie);
  const session = await f.api("/api/auth/session", undefined, cookie); assert.equal(session.data.user.email, "alice@gmail.com"); assert.equal(session.data.user.onboarded, false);
  assert.equal((await f.api("/api/bootstrap", undefined, cookie)).status, 403);
  const userId = session.data.user.id;
  await f.onboard(cookie);
  const bootstrap = await f.api("/api/bootstrap", undefined, cookie); assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.data.principals.filter((person: { kind: string; official?: boolean }) => person.kind === "human" && !person.official).length, 1);
  assert.equal(bootstrap.data.principals.filter((person: { kind: string; ownerId?: string }) => person.kind === "agent" && person.ownerId === userId).length, 1);
  const status = await f.api("/api/agent-platform/google/status", undefined, cookie);
  assert.equal(status.data.connected, false); assert.equal(status.data.email, undefined); assert.deepEqual(status.data.scopes, []);
  assert(status.data.capabilities.every((capability: { name: string; available: boolean }) => capability.available === (capability.name === "google_request_authorization")));
  assert(!JSON.stringify(status.data).includes(f.accessToken)); assert(!JSON.stringify(status.data).includes(f.refreshToken));
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
  assert(f.calls.every(call => call.url.pathname === "/token"), "Login only exchanges the authorization code, without calling Gmail or Calendar");
  const persisted = JSON.stringify(f.stored());
  assert(!persisted.includes(cookie.split("=", 2)[1]), "The local database must persist only a session HMAC");
  assert(!persisted.includes(f.accessToken)); assert(!persisted.includes(f.refreshToken));
});

test("Google login browser state rejects missing or wrong cookie, expiry, replay and consent denial", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const grant = await f.start();
  await f.rejected(grant, "GOOGLE_STATE_INVALID", "");
  const wrong = `mewa_google_login=${randomBytes(32).toString("base64url")}`;
  await f.rejected(grant, "GOOGLE_STATE_INVALID", wrong);
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_login_states WHERE digest=$1", [sha(grant.url.searchParams.get("state")!)])).rows[0].total, 1);
  assert.equal(f.calls.length, 0);
  const accepted = await f.callback(grant); assert.equal(accepted.headers.get("location"), "/?google=login");
  const replay = await f.callback(grant); assert.equal(replay.headers.get("location"), "/?google_login_error=GOOGLE_STATE_INVALID"); assert.equal(sessionCookie(replay.headers), undefined);
  assert.equal(f.calls.filter(call => call.url.pathname === "/token").length, 1);
  // Existing sessions and connections must survive later invalid attempts.
  const cookie = sessionCookie(accepted.headers); assert(cookie);
  const ownerId = (await f.api("/api/auth/session", undefined, cookie)).data.user.id;
  const expired = await f.start({ email: "expired@gmail.com", sub: "expired-sub" });
  await f.platform.pool.query("UPDATE mewa_google_login_states SET expires_at=now()-interval '1 second' WHERE digest=$1", [sha(expired.url.searchParams.get("state")!)]);
  const expiry = await f.callback(expired); assert.equal(expiry.headers.get("location"), "/?google_login_error=GOOGLE_STATE_INVALID"); assert.equal(sessionCookie(expiry.headers), undefined);
  const denied = await f.start({ email: "denied@gmail.com", sub: "denied-sub" });
  const denial = await f.callback(denied, denied.browserCookie, { error: "access_denied" });
  assert.equal(denial.headers.get("location"), "/?google_login_error=GOOGLE_CONSENT_DENIED"); assert.equal(sessionCookie(denial.headers), undefined);
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_login_states WHERE digest=$1", [sha(denied.url.searchParams.get("state")!)])).rows[0].total, 0);
  assert.equal(f.calls.filter(call => call.url.pathname === "/token").length, 1);
  assert.equal((await f.api("/api/auth/session", undefined, cookie)).data.user.id, ownerId);
  assert.equal(Object.keys(f.stored().auth!.accounts).length, 1);
});

test("Google ID token verification rejects nonce, RSA signature, audience, issuer, expiry and unverified identity", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const invalid: [string, TokenOptions][] = [
    ["nonce", { claims: { nonce: "unbound-nonce" } }],
    ["signature", { wrongSignature: true }],
    ["audience", { claims: { aud: "another-oauth-client" } }],
    ["issuer", { claims: { iss: "https://attacker.example" } }],
    ["expired token", { claims: { exp: Math.floor(Date.now() / 1000) - 60 } }],
    ["email verification", { claims: { email_verified: false } }],
    ["authorized party", { claims: { azp: "another-presenter" } }],
    ["access token binding", { claims: { at_hash: "wrong-access-token-hash" } }],
    ["access token binding without access token", { omitAccess: true, claims: { at_hash: "unavailable-access-token-hash" } }],
    ["missing identity token", { omitIdentity: true }],
    ["empty subject", { claims: { sub: "" } }],
  ];
  for (const [name, options] of invalid) await t.test(name, async () => { await f.rejected(await f.start(options), "GOOGLE_IDENTITY_INVALID"); });
  assert.equal(f.calls.filter(call => call.url.pathname.endsWith("/profile")).length, 0);
});

test("Google login accepts an ID token alone, rejects write escalation, and retains origin and upstream failure checks", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.rejected(await f.start({ googleFailure: true }), "GOOGLE_HTTP_500");
  for (const write of [true, false, "true"]) {
    const invalidStart = await f.api("/api/auth/google/start", { write });
    assert.equal(invalidStart.status, 400); assert.equal(invalidStart.data.code, "INVALID_INPUT");
    assert.equal(invalidStart.headers.get("set-cookie"), null);
  }
  await f.pristine();
  const crossOrigin = await f.api("/api/auth/google/start", {}, "", "https://attacker.example"); assert.equal(crossOrigin.status, 403);
  const grant = await f.start({ email: "identity-only@gmail.com", sub: "identity-only-sub", idTokenOnly: true });
  assert.deepEqual(grant.url.searchParams.get("scope")!.split(" "), GOOGLE_LOGIN_SCOPES);
  const response = await f.callback(grant); assert.equal(response.headers.get("location"), "/?google=login");
  const cookie = sessionCookie(response.headers); assert(cookie); await f.onboard(cookie);
  const status = await f.api("/api/agent-platform/google/status", undefined, cookie);
  assert.equal(status.data.connected, false);
  assert(status.data.capabilities.every((capability: { name: string; available: boolean }) => capability.available === (capability.name === "google_request_authorization")));
});

test("identity login does not write resource connections even when that table rejects all writes", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  await f.platform.pool.query(`CREATE FUNCTION deny_google_connection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic credential save failure'; END $$;
    CREATE TRIGGER deny_google_connection BEFORE INSERT OR UPDATE ON mewa_google_connections FOR EACH ROW EXECUTE FUNCTION deny_google_connection()`);
  const grant = await f.start();
  const response = await f.callback(grant);
  assert.equal(response.headers.get("location"), "/?google=login");
  const cookie = sessionCookie(response.headers); assert(cookie);
  assert.equal((await f.api("/api/auth/session", undefined, cookie)).data.user.email, "alice@gmail.com");
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
});

test("repeated identity login leaves existing resource authorization and encrypted credentials untouched", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const otp = await f.otp("alice@gmail.com");
  await f.onboard(otp.cookie);
  const credentials = f.cipher.seal({ accessToken: "existing-resource-access", refreshToken: "existing-resource-refresh", expiresAt: Date.now() + 3600_000 }, `google-credentials:${otp.data.user.id}`);
  await f.platform.pool.query("INSERT INTO mewa_google_connections(owner_id,id,email,scopes,credentials) VALUES($1,$2,$3,$4::jsonb,$5)",
    [otp.data.user.id, randomUUID(), "tools-account@gmail.com", JSON.stringify(["https://www.googleapis.com/auth/gmail.readonly"]), credentials]);
  const previous = (await f.platform.pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [otp.data.user.id])).rows[0];
  await f.platform.pool.query(`CREATE FUNCTION deny_google_connection_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'identity login cannot mutate resource authorization'; END $$;
    CREATE TRIGGER deny_google_connection_change BEFORE INSERT OR UPDATE OR DELETE ON mewa_google_connections FOR EACH ROW EXECUTE FUNCTION deny_google_connection_change()`);
  // Even if Google returns a previously granted resource scope or an unasked-for
  // refresh token, login must ignore it and keep the resource connection intact.
  const grant = await f.start({ omitRefresh: false, grantedScopes: [...GOOGLE_LOGIN_SCOPES, "https://www.googleapis.com/auth/gmail.modify"] });
  const response = await f.callback(grant);
  assert.equal(response.headers.get("location"), "/?google=login");
  const cookie = sessionCookie(response.headers); assert(cookie);
  assert.equal((await f.api("/api/auth/session", undefined, cookie)).data.user.id, otp.data.user.id);
  const after = (await f.platform.pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [otp.data.user.id])).rows[0];
  assert.deepEqual(after, previous);
  const status = await f.api("/api/agent-platform/google/status", undefined, cookie);
  assert.equal(status.data.connected, true);
  assert.equal(status.data.email, "tools-account@gmail.com");
  assert.deepEqual(status.data.scopes, ["https://www.googleapis.com/auth/gmail.readonly"]);
  assert.equal(f.calls.length, 1);
  assert(!JSON.stringify(f.stored()).includes(f.accessToken));
  assert(!JSON.stringify(f.stored()).includes(f.refreshToken));
});

test("local JSON persistence failure rolls back a new account and preserves an existing account and session", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  async function failingCommit(grant: StartedLogin, cookie = grant.browserCookie) {
    const backup = `${f.dataFile}.before-failure`;
    renameSync(f.dataFile, backup);
    // The application writes a temporary file and then atomically renames it.
    // A directory at the destination makes that real filesystem commit fail.
    mkdirSync(f.dataFile);
    try {
      const response = await f.callback(grant, cookie);
      assert.equal(response.headers.get("location"), "/?google_login_error=GOOGLE_INTERNAL_ERROR");
      assert.equal(sessionCookie(response.headers), undefined);
    } finally { rmSync(f.dataFile, { recursive: true }); renameSync(backup, f.dataFile); }
  }
  await failingCommit(await f.start());
  await f.pristine();
  assert.equal((await f.api("/api/auth/session")).data.user, null);
  const first = await f.callback(await f.start()); const cookie = sessionCookie(first.headers); assert(cookie);
  const ownerId = (await f.api("/api/auth/session", undefined, cookie)).data.user.id;
  const persistedBefore = f.stored();
  const retry = await f.start();
  await failingCommit(retry, `${retry.browserCookie}; ${cookie}`);
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
  assert.deepEqual(f.stored(), persistedBefore);
  assert.equal((await f.api("/api/auth/session", undefined, cookie)).data.user.id, ownerId);
});

test("Google sign-in links an existing Gmail OTP account, preserves history and retains stable subject across repeated logins", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const otp = await f.otp("alice@gmail.com"); await f.onboard(otp.cookie);
  const before = f.stored();
  const grant = await f.start();
  const login = await f.callback(grant); assert.equal(login.headers.get("location"), "/?google=login");
  const cookie = sessionCookie(login.headers); assert(cookie);
  const session = await f.api("/api/auth/session", undefined, cookie); assert.equal(session.data.user.id, otp.data.user.id); assert.equal(session.data.user.onboarded, true);
  const after = f.stored(); assert.equal(Object.keys(after.auth!.accounts).length, 1); assert.equal(after.auth!.accounts["alice@gmail.com"].googleSub, "contract-google-sub");
  assert.deepEqual(after.principals, before.principals); assert.deepEqual(after.conversations, before.conversations); assert.deepEqual(after.messages, before.messages);
  const repeated = await f.callback(await f.start()); const repeatedCookie = sessionCookie(repeated.headers); assert(repeatedCookie);
  assert.equal((await f.api("/api/auth/session", undefined, repeatedCookie)).data.user.id, otp.data.user.id);
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
  const conflict = await f.callback(await f.start({ sub: "different-google-sub" }));
  assert.equal(conflict.headers.get("location"), "/?google_login_error=GOOGLE_ACCOUNT_CONFLICT"); assert.equal(sessionCookie(conflict.headers), undefined);
  assert.equal(f.stored().auth!.accounts["alice@gmail.com"].googleSub, "contract-google-sub");
});

test("external mailbox Google login requires the matching OTP session before linking identity", { skip: !databaseUrl }, async t => {
  const f = await fixture(t);
  const otp = await f.otp("alice@external.example");
  await f.onboard(otp.cookie);
  const before = f.stored();
  const options = { email: "alice@external.example", sub: "external-google-sub", idTokenOnly: true };
  const rejected = await f.callback(await f.start(options));
  assert.equal(rejected.headers.get("location"), "/?google_login_error=ACCOUNT_LINK_REQUIRED");
  assert.equal(sessionCookie(rejected.headers), undefined);
  assert.deepEqual(f.stored(), before);
  const continued = await f.start(options, otp.cookie);
  const linked = await f.callback(continued, `${continued.browserCookie}; ${otp.cookie}`);
  assert.equal(linked.headers.get("location"), "/?google=login");
  const cookie = sessionCookie(linked.headers); assert(cookie);
  assert.equal((await f.api("/api/auth/session", undefined, cookie)).data.user.id, otp.data.user.id);
  assert.equal(f.stored().auth!.accounts[options.email].googleSub, options.sub);
  assert.deepEqual(f.stored().conversations, before.conversations);
  assert.equal((await f.platform.pool.query("SELECT count(*)::int AS total FROM mewa_google_connections")).rows[0].total, 0);
});

test('Google login carries only a validated invite token through success and consent-error callbacks', async t => {
  const states = new Map<string, { browser: string; verifier: string }>();
  const pool = { async query(sql: string, values: string[] = []) {
    if (sql.startsWith('INSERT INTO')) { states.set(values[0], { browser: values[1], verifier: values[2] }); return { rows: [] }; }
    if (sql.includes('RETURNING verifier')) {
      const row = states.get(values[0]);
      if (row?.browser !== values[1]) return { rows: [] };
      states.delete(values[0]); return { rows: [{ verifier: row.verifier }] };
    }
    return { rows: [] };
  } } as unknown as Pool;
  const key = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(key.publicKey), kid: 'invite-test' };
  let nonce = '', signedIn = false;
  const app = express(); app.use(express.json());
  createGoogleLogin({ pool, cipher: createCredentialCipher(randomBytes(32).toString('base64')),
    env: { MEWA_GOOGLE_CLIENT_ID: CLIENT, MEWA_GOOGLE_CLIENT_SECRET: 'test-only', MEWA_GOOGLE_REDIRECT_URI: `http://localhost${CALLBACK}` },
    signingKey: createLocalJWKSet({ keys: [jwk] }),
    request: async () => ({ id_token: await new SignJWT({ nonce, email: 'invite@gmail.com', email_verified: true }).setProtectedHeader({ alg: 'RS256', kid: 'invite-test' }).setIssuer('https://accounts.google.com').setAudience(CLIENT).setSubject('invite-sub').setIssuedAt().setExpirationTime('5m').sign(key.privateKey) }),
  }).register(app, { async loginGoogle() { signedIn = true; } });
  app.use(((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code })) as ErrorRequestHandler);
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const invite = randomBytes(32).toString('base64url');
  for (const error of [false, true]) {
    const start = await fetch(`${base}/api/auth/google/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invite }) });
    assert.equal(start.status, 200);
    const url = new URL((await start.json()).authorizationUrl);
    nonce = url.searchParams.get('nonce')!;
    const state = url.searchParams.get('state')!;
    const callback = await fetch(`${base}${CALLBACK}?state=${state}&${error ? 'error=access_denied' : 'code=fixture'}`, { redirect: 'manual', headers: { Cookie: cookies(start.headers).join('; ') } });
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), `/?${error ? 'google_login_error=GOOGLE_CONSENT_DENIED' : 'google=login'}&invite=${invite}`);
  }
  assert(signedIn);
  const invalid = await fetch(`${base}/api/auth/google/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invite: '//untrusted.test' }) });
  assert.equal(invalid.status, 400);
});
