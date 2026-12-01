import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { createServer } from "node:http";
import { Pool } from "pg";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createGoogleConnector, GOOGLE_SCOPES } from "./google-connector.js";
import type { CredentialCipher, PlatformScope } from "./agent-platform-types.js";
import { HttpError } from "./http-error.js";

const env = { MEWA_GOOGLE_CLIENT_ID: "test-client", MEWA_GOOGLE_CLIENT_SECRET: "test-secret", MEWA_GOOGLE_REDIRECT_URI: "http://localhost/api/agent-platform/google/callback" };
function cipher(): CredentialCipher {
  const key = randomBytes(32);
  return {
    seal(value, purpose) {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(Buffer.from(purpose));
      return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString("base64");
    },
    open<T>(value: string, purpose: string): T {
      const data = Buffer.from(value, "base64"), decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(purpose)); decipher.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString("utf8")) as T;
    },
  };
}
const prefix = "/api/agent-platform/google";
const noDb = { query() { throw new Error("Database must not be accessed"); } } as unknown as Pool;

test("Google missing or unsafe configuration does not advertise working tools", async () => {
  for (const config of [{}, { ...env, MEWA_GOOGLE_REDIRECT_URI: "http://public.example/api/agent-platform/google/callback" }, { ...env, MEWA_GOOGLE_REDIRECT_URI: "https://example.com/wrong" }]) {
    const module = createGoogleConnector({ pool: noDb, cipher: cipher(), env: config });
    assert.deepEqual(module.definitions(), []);
    assert((await module.capabilities("owner")).every(c => !c.available));
  }
});

test("Google background tool set cannot prepare writes and no model tool approves actions", async () => {
  const module = createGoogleConnector({ pool: noDb, cipher: cipher(), env });
  assert.equal(module.definitions().length, 9);
  assert.equal(module.definitions(true).length, 6);
  assert(module.definitions().every(t => !/approve|execute/.test(t.function.name)));
  assert(module.definitions(true).every(t => !t.function.name.endsWith("prepare")));
  assert(module.definitions(true).every(t => t.function.name !== "google_request_authorization"));
  const scope = { ownerId: "owner", agentId: "agent", conversationId: "chat", runId: "run", readOnly: true };
  assert.equal((await module.execute("google_mail_prepare", {}, scope)).code, "GOOGLE_READ_ONLY");
  assert.equal((await module.execute("google_calendar_prepare", {}, scope)).code, "GOOGLE_READ_ONLY");
  assert.equal((await module.execute("google_request_authorization", { capability: "mail.read", reason: "read mail" }, scope)).code, "GOOGLE_READ_ONLY");
});

// PostgreSQL is real; only the Google HTTP service is replaced. These tests never authorize a real account.
test("Google connector PostgreSQL + OAuth/REST transport contracts", { skip: !process.env.MEWA_TEST_DATABASE_URL }, async t => {
  const admin = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL });
  const schema = `google_connector_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(process.env.MEWA_TEST_DATABASE_URL!); connection.searchParams.set("options", `-c search_path=${schema},public`);
  const pool = new Pool({ connectionString: connection.href }), encryption = cipher();
  const keys = await generateKeyPair("RS256", { modulusLength: 2048 });
  const jwk = { ...await exportJWK(keys.publicKey), kid: "connector-contract-key", use: "sig", alg: "RS256" };
  const module = createGoogleConnector({ pool, cipher: encryption, env, signingKey: createLocalJWKSet({ keys: [jwk] }) });
  await module.initialize();
  const ownerId = `google-test-${randomUUID()}`, otherId = `google-test-${randomUUID()}`;
  const scope: PlatformScope = { ownerId, agentId: "google-test-agent", conversationId: "google-test-chat", runId: "google-test-run" };
  const app = express(); app.use(express.json());
  module.register(app, { actor: req => ({ id: String(req.headers["x-test-owner"] ?? ownerId) }), assertOwner: () => ({ ownerId, agentId: scope.agentId }),
    assertGoogleConversation: (req, conversationId) => {
      const owner = String(req.headers["x-test-owner"] ?? ownerId);
      if (owner !== ownerId || conversationId !== scope.conversationId) throw new HttpError(403, "Only the owner private chat is allowed", "GOOGLE_PRIVATE_CHAT_REQUIRED");
      return { ownerId, agentId: scope.agentId };
    },
  });
  const server = createServer(app); await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const realFetch = globalThis.fetch;
  type Call = { url: URL; init: RequestInit };
  const calls: Call[] = [];
  let transport: (url: URL, init: RequestInit) => Promise<Response> = async () => { throw new Error("Unexpected Google request"); };
  t.mock.method(globalThis, "fetch", async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
    if (url.origin === base) return realFetch(input, init);
    assert(["https://oauth2.googleapis.com", "https://gmail.googleapis.com", "https://www.googleapis.com"].includes(url.origin));
    assert.equal(init.redirect, "error"); calls.push({ url, init });
    return transport(url, init);
  });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
  const browserCookies = new Map<string, string>();
  async function api(path: string, body?: unknown, owner = ownerId, cookieOverride?: string) {
    const response = await realFetch(`${base}${prefix}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", "x-test-owner": owner, Cookie: cookieOverride ?? browserCookies.get(owner) ?? "" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual" });
    const browser = response.headers.getSetCookie().find(value => /^mewa_google_connect=[A-Za-z0-9_-]{43};/.test(value));
    if (browser) browserCookies.set(owner, browser.split(";", 1)[0]);
    return { status: response.status, headers: response.headers, data: response.status === 303 ? {} : await response.json() as any };
  }
  async function idToken(url: URL, email = "owner@example.test", claims: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: "https://accounts.google.com", aud: "test-client", sub: "connector-sub", email, email_verified: true, nonce: url.searchParams.get("nonce"), iat: now, exp: now + 300, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(keys.privateKey);
  }
  async function connect(write = true) {
    const start = await api("/connect", { write }); assert.equal(start.status, 200);
    const url = new URL(start.data.authorizationUrl);
    transport = async (url, init) => {
      if (url.pathname === "/token") {
        const body = new URLSearchParams(String(init.body));
        assert.equal(body.get("client_secret"), "test-secret");
        assert(body.get("code_verifier"));
        return json({ access_token: "secret-access-token", refresh_token: "secret-refresh-token", expires_in: 3600, id_token: await idToken(new URL(start.data.authorizationUrl)), scope: (write ? Object.values(GOOGLE_SCOPES) : [GOOGLE_SCOPES.mailRead]).join(" ") });
      }
      if (url.pathname.endsWith("/userinfo")) return json({ sub: "connector-sub", email: "owner@example.test", email_verified: true });
      if (url.pathname.endsWith("/profile")) return json({ emailAddress: "owner@example.test" });
      throw new Error("Unexpected request");
    };
    const response = await api(`/callback?state=${url.searchParams.get("state")}&code=test-code`);
    assert.equal(response.status, 303); return url;
  }
  function oauthResponse(url: URL, grantedScopes: string[], options: { email?: string; refresh?: string | null; claims?: Record<string, unknown>; userinfoEmail?: string; userinfoSub?: string } = {}) {
    transport = async target => {
      const email = options.email ?? "owner@example.test";
      if (target.pathname === "/token") return json({ access_token: "secret-access-token", ...(options.refresh === null ? {} : { refresh_token: options.refresh ?? "secret-refresh-token" }), expires_in: 3600, id_token: await idToken(url, email, options.claims), scope: grantedScopes.join(" ") });
      if (target.pathname.endsWith("/userinfo")) return json({ sub: options.userinfoSub ?? "connector-sub", email: options.userinfoEmail ?? email, email_verified: true });
      if (target.pathname.endsWith("/profile")) return json({ emailAddress: email });
      throw new Error("Unexpected OAuth identity request");
    };
  }
  const callback = (url: URL, query: Record<string, string> = {}, owner = ownerId, cookie?: string) => api(`/callback?${new URLSearchParams({ state: url.searchParams.get("state")!, code: "test-code", ...query })}`, undefined, owner, cookie);
  t.after(async () => {
    t.mock.restoreAll();
    await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r()));
    await module.close(); await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  });

  await t.test("OAuth state is owner-bound, single use, PKCE protected and credentials encrypted", async () => {
    const url = await connect();
    assert.equal(url.origin, "https://accounts.google.com"); assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const tokenCall = calls.find(c => c.url.pathname === "/token")!;
    const { createHash } = await import("node:crypto");
    assert.equal(createHash("sha256").update(new URLSearchParams(String(tokenCall.init.body)).get("code_verifier")!).digest("base64url"), url.searchParams.get("code_challenge"));
    assert.equal((await api(`/callback?state=${url.searchParams.get("state")}&code=again`)).status, 400);
    const start = await api("/connect", {}), second = new URL(start.data.authorizationUrl);
    assert.equal((await api(`/callback?state=${second.searchParams.get("state")}&code=stolen`, undefined, otherId)).status, 400);
    const row = (await pool.query("SELECT credentials FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0];
    assert(!row.credentials.includes("secret-access")); assert(!row.credentials.includes("secret-refresh"));
    const status = await api("/status"); assert.equal(status.data.email, "owner@example.test"); assert(!JSON.stringify(status.data).includes("secret-"));
    assert.equal((await api("/status", undefined, otherId)).data.connected, false);
  });

  await t.test("read routes constrain paths, paging and fields; attachments remain owner isolated", async () => {
    transport = async (url, init) => {
      assert.equal((init.headers as Record<string, string>).Authorization, "Bearer secret-access-token");
      if (url.pathname.endsWith("/attachments/attachment1")) return json({ data: Buffer.from("attachment text").toString("base64url"), size: 15 });
      if (url.pathname.endsWith("/messages/msg1")) return json({ id: "msg1", threadId: "thread1", payload: { headers: [{ name: "Subject", value: "Mail" }], parts: [{ mimeType: "text/plain", body: { data: Buffer.from("Email body").toString("base64url") } }, { filename: "a.txt", mimeType: "text/plain", body: { attachmentId: "attachment1", size: 15 } }] } });
      if (url.pathname.endsWith("/messages")) return json({ messages: [{ id: "msg1" }], nextPageToken: "page2" });
      if (url.pathname.endsWith("/events")) return json({ items: [{ id: "event1", summary: "Meeting", start: { dateTime: "2026-10-11T09:00:00Z" }, end: { dateTime: "2026-10-11T10:00:00Z" } }], nextPageToken: "calendar2" });
      if (url.pathname.endsWith("/freeBusy")) return json({ calendars: { primary: { busy: [] } } });
      throw new Error("Unexpected read");
    };
    assert.equal((await module.execute("google_mail_search", { query: "from:alice", limit: 10 }, scope)).nextPageToken, "page2");
    const read = await module.execute("google_mail_read", { messageId: "msg1" }, scope); assert.equal(read.text, "Email body"); assert.equal(read.untrustedContent, true);
    const attachment = await module.execute("google_mail_attachment", { messageId: "msg1", attachmentId: "attachment1" }, scope); assert.equal(attachment.text, "attachment text"); assert(attachment.downloadUrl);
    const unauthorized = await module.execute("google_mail_read", { messageId: "msg1" }, { ...scope, ownerId: otherId });
    assert.equal(unauthorized.code, "GOOGLE_AUTHORIZATION_REQUIRED"); assert(unauthorized.authorizationRequest);
    assert.equal((await module.execute("google_mail_search", { limit: 51 }, scope)).code, "INVALID_INPUT");
    const dates = { timeMin: "2026-10-11T00:00:00+08:00", timeMax: "2026-10-12T00:00:00+08:00" };
    assert.equal((await module.execute("google_calendar_events", dates, scope)).nextPageToken, "calendar2");
    assert((await module.execute("google_calendar_freebusy", dates, scope)).calendars);
    assert.equal((await module.execute("google_calendar_events", { ...dates, timeMin: "tomorrow" }, scope)).code, "INVALID_INPUT");
  });

  await t.test("mail proposals cannot execute until owner approval; concurrent approvals send once", async () => {
    let sends = 0, drafts = 0; calls.length = 0;
    transport = async (url, init) => {
      if (url.pathname.endsWith("/drafts/send")) { sends++; assert.deepEqual(JSON.parse(String(init.body)), { id: "draft1" }); return json({ id: "sent1", threadId: "thread1" }); }
      if (url.pathname.endsWith("/drafts")) { drafts++; const raw = JSON.parse(String(init.body)).message.raw; assert(Buffer.from(raw, "base64url").toString().includes("Message-ID:")); return json({ id: "draft1" }); }
      throw new Error("Unexpected write");
    };
    const prepared = await module.execute("google_mail_prepare", { to: ["recipient@example.test"], subject: "Subject", body: "Reviewed body" }, scope);
    const proposal = prepared.proposal as any; assert.equal(calls.length, 0); assert.equal(proposal.status, "pending"); assert(!("raw" in proposal.payload));
    assert.equal((await api(`/proposals/${proposal.id}/approve`, {}, otherId)).status, 404); assert.equal(sends, 0);
    await Promise.all([api(`/proposals/${proposal.id}/approve`, { body: "Injected replacement" }), api(`/proposals/${proposal.id}/approve`, {})]);
    assert.equal(sends, 1); assert.equal(drafts, 1);
    const completed = await api(`/proposals/${proposal.id}`); assert.equal(completed.data.proposal.status, "completed"); assert.equal(completed.data.proposal.payload.body, "Reviewed body");
    await api(`/proposals/${proposal.id}/approve`, {}); assert.equal(sends, 1);
    assert.equal((await module.execute("google_action_status", { proposalId: proposal.id }, { ...scope, agentId: "other-agent" })).code, "GOOGLE_PROPOSAL_NOT_FOUND");
  });

  await t.test("uncertain sends are persisted and never replayed automatically", async () => {
    let sends = 0;
    transport = async url => {
      if (url.pathname.endsWith("/drafts")) return json({ id: "uncertain-draft" });
      if (url.pathname.endsWith("/drafts/send")) { sends++; throw new Error("Socket disconnected after accepting request; secret-provider-response"); }
      throw new Error("unexpected");
    };
    const proposal = (await module.execute("google_mail_prepare", { to: ["recipient@example.test"], subject: "Unknown", body: "Result" }, scope)).proposal as any;
    const response = await api(`/proposals/${proposal.id}/approve`, {}); assert.equal(response.data.proposal.status, "uncertain"); assert.equal(response.data.proposal.result.draftId, "uncertain-draft");
    assert(!JSON.stringify(response).includes("secret-provider-response"));
    await api(`/proposals/${proposal.id}/approve`, {}); assert.equal(sends, 1);
  });

  await t.test("calendar creates stable IDs and updates reject changed etags", async () => {
    const event = { summary: "Review meeting", start: { dateTime: "2026-10-11T09:00:00+08:00" }, end: { dateTime: "2026-10-11T10:00:00+08:00" }, attendees: ["invitee@example.test"], sendUpdates: "all" };
    let insertId: string | undefined, patches = 0;
    transport = async (url, init) => {
      if (init.method === "POST") { insertId = JSON.parse(String(init.body)).id; assert.equal(url.searchParams.get("sendUpdates"), "all"); return json({ ...JSON.parse(String(init.body)), htmlLink: "https://calendar.google.com/event" }); }
      if (init.method === "PATCH") { patches++; assert.equal((init.headers as Record<string, string>)["If-Match"], '"original-etag"'); return json({ error: "changed" }, 412); }
      return json({ id: "existing-event", etag: '"original-etag"', summary: "Before", start: event.start, end: event.end });
    };
    const create = (await module.execute("google_calendar_prepare", { ...event, action: "create" }, scope)).proposal as any;
    assert.match(create.payload.eventId, /^[0-9a-v]{5,1024}$/);
    const saved = await api(`/proposals/${create.id}/approve`, {}); assert.equal(saved.data.proposal.status, "completed"); assert.equal(insertId, create.payload.eventId);
    const update = (await module.execute("google_calendar_prepare", { ...event, action: "update", eventId: "existing-event" }, scope)).proposal as any;
    assert.equal(update.payload.previous.summary, "Before");
    const failed = await api(`/proposals/${update.id}/approve`, {}); assert.equal(failed.data.proposal.status, "failed"); assert.equal(patches, 1);
  });

  await t.test("expired/rejected proposals and replaced account cannot perform writes", async () => {
    const prepare = async () => (await module.execute("google_mail_prepare", { to: ["recipient@example.test"], subject: "Pending", body: "Do not send" }, scope)).proposal as any;
    const expired = await prepare(); await pool.query("UPDATE mewa_google_proposals SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
    assert.equal((await api(`/proposals/${expired.id}/approve`, {})).data.proposal.status, "expired");
    const rejected = await prepare(); await api(`/proposals/${rejected.id}/reject`, {}); assert.equal((await api(`/proposals/${rejected.id}/approve`, {})).data.proposal.status, "rejected");
    const replaced = await prepare(); await pool.query("UPDATE mewa_google_connections SET id=$2 WHERE owner_id=$1", [ownerId, randomUUID()]);
    calls.length = 0; assert.equal((await api(`/proposals/${replaced.id}/approve`, {})).data.proposal.status, "failed"); assert.equal(calls.length, 0);
    const stale = await prepare(); await pool.query("UPDATE mewa_google_proposals SET status='executing',started_at=now()-interval '3 minutes' WHERE id=$1", [stale.id]);
    assert.equal((await api(`/proposals/${stale.id}`)).data.proposal.status, "uncertain");
  });

  await t.test("refresh tokens are exchanged once under a PostgreSQL row lock", async () => {
    await pool.query("UPDATE mewa_google_connections SET credentials=$2 WHERE owner_id=$1", [ownerId, encryption.seal({ accessToken: "expired", refreshToken: "refresh-secret", expiresAt: 0 }, `google-credentials:${ownerId}`)]);
    let refreshes = 0;
    transport = async (url, init) => {
      if (url.pathname === "/token") { refreshes++; assert.equal(new URLSearchParams(String(init.body)).get("grant_type"), "refresh_token"); return json({ access_token: "refreshed-token", expires_in: 3600 }); }
      assert.equal((init.headers as Record<string, string>).Authorization, "Bearer refreshed-token"); return json({ messages: [] });
    };
    await Promise.all([module.execute("google_mail_search", {}, scope), module.execute("google_mail_search", {}, scope)]); assert.equal(refreshes, 1);
  });

  await t.test("invalid inputs never reach Google, revoke deletes credentials even if upstream fails", async () => {
    calls.length = 0;
    assert.equal((await module.execute("google_mail_prepare", { to: ["recipient@example.test\r\nBcc: x@evil.test"], subject: "Test", body: "Text" }, scope)).code, "INVALID_INPUT");
    assert.equal((await module.execute("google_mail_prepare", { to: ["recipient@example.test"], subject: "Test\r\nBcc: x@evil.test", body: "Text" }, scope)).code, "INVALID_INPUT");
    assert.equal(calls.length, 0);
    transport = async () => { throw new Error("upstream secret"); };
    const result = await api("/revoke", {}); assert.equal(result.data.disconnected, true); assert.equal(result.data.remoteRevoked, false);
    assert.equal((await api("/status")).data.connected, false);
    assert.equal((await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rowCount, 0);
  });

  let mailRequestId = "";
  await t.test("missing grant creates one durable private-chat card without contacting Google; readonly tasks never create it", async () => {
    calls.length = 0;
    const before = (await pool.query("SELECT count(*)::int AS total FROM mewa_google_authorization_requests WHERE owner_id=$1", [ownerId])).rows[0].total;
    const readonly = await module.execute("google_mail_search", {}, { ...scope, readOnly: true });
    assert.equal(readonly.code, "GOOGLE_NOT_CONNECTED"); assert(!readonly.authorizationRequest);
    assert.equal((await pool.query("SELECT count(*)::int AS total FROM mewa_google_authorization_requests WHERE owner_id=$1", [ownerId])).rows[0].total, before);
    const [missing, explicit] = await Promise.all([
      module.execute("google_mail_search", {}, scope),
      module.execute("google_request_authorization", { capability: "mail.read", reason: "查看你提出的邮件" }, scope),
    ]);
    assert.equal(missing.code, "GOOGLE_AUTHORIZATION_REQUIRED"); assert.match(String(missing.error), /尚未读取/);
    assert.equal((missing.authorizationRequest as any).id, (explicit.authorizationRequest as any).id);
    mailRequestId = (missing.authorizationRequest as any).id;
    assert.equal((missing.authorizationRequest as any).capability, "mail.read");
    assert.equal(calls.length, 0);
    const visible = await api(`/authorization-requests?conversationId=${scope.conversationId}`);
    assert.equal(visible.status, 200); assert.equal(visible.data.requests.length, 1); assert.equal(visible.data.requests[0].id, mailRequestId);
    assert.equal((await api(`/authorization-requests?conversationId=${scope.conversationId}`, undefined, otherId)).status, 403);
    assert.equal((await api(`/authorization-requests/${mailRequestId}/connect`, {}, otherId)).status, 404);
    assert.equal((await api(`/authorization-requests/${mailRequestId}/reject`, {}, otherId)).status, 404);
    assert.equal((await api(`/authorization-requests?conversationId=someone-elses-private-chat`)).status, 403);
    const rejected = await api(`/authorization-requests/${mailRequestId}/reject`, {}); assert.equal(rejected.data.request.status, "rejected");
    const repeated = await module.execute("google_mail_search", {}, scope); assert.equal(repeated.code, "GOOGLE_AUTHORIZATION_DECLINED"); assert.equal(repeated.authorizationDeclined, true);
    assert.equal((await pool.query("SELECT count(*)::int AS total FROM mewa_google_authorization_requests WHERE owner_id=$1 AND status='pending'", [ownerId])).rows[0].total, 0);
    const retry = await module.execute("google_mail_search", {}, { ...scope, runId: "new-user-message" });
    mailRequestId = (retry.authorizationRequest as any).id; assert.notEqual(mailRequestId, rejected.data.request.id);
    assert.equal(calls.length, 0);
  });

  await t.test("mail authorization requests only mail permission; denial and missing scope return to private chat and permit retry", async () => {
    calls.length = 0;
    const start = await api(`/authorization-requests/${mailRequestId}/connect`, { actorId: otherId }); assert.equal(start.status, 200);
    const url = new URL(start.data.authorizationUrl);
    assert.deepEqual(url.searchParams.get("scope")!.split(" "), ["openid", "email", "profile", GOOGLE_SCOPES.mailRead]);
    assert.equal(url.searchParams.get("include_granted_scopes"), "true");
    const denied = await callback(url, { error: "access_denied" });
    assert.equal(denied.status, 303); assert.equal(new URL(denied.headers.get("location")!, base).searchParams.get("conversation"), scope.conversationId);
    assert.equal(new URL(denied.headers.get("location")!, base).searchParams.get("google_authorization_error"), "GOOGLE_CONSENT_DENIED");
    assert.equal(calls.length, 0);
    const retry = await api(`/authorization-requests/${mailRequestId}/connect`, {}); const retryUrl = new URL(retry.data.authorizationUrl);
    oauthResponse(retryUrl, []);
    const missing = await callback(retryUrl); assert.equal(missing.status, 303);
    assert.equal(new URL(missing.headers.get("location")!, base).searchParams.get("google_authorization_error"), "GOOGLE_SCOPE_MISSING");
    assert.equal(calls.length, 1); assert.equal(calls[0].url.pathname, "/token");
    assert.equal((await pool.query("SELECT status FROM mewa_google_authorization_requests WHERE id=$1", [mailRequestId])).rows[0].status, "pending");
    const finalStart = await api(`/authorization-requests/${mailRequestId}/connect`, {}); const finalUrl = new URL(finalStart.data.authorizationUrl);
    oauthResponse(finalUrl, [GOOGLE_SCOPES.mailRead]);
    const final = await callback(finalUrl); assert.equal(final.status, 303);
    assert.equal(new URL(final.headers.get("location")!, base).searchParams.get("google"), "connected");
    assert.equal((await pool.query("SELECT status FROM mewa_google_authorization_requests WHERE id=$1", [mailRequestId])).rows[0].status, "completed");
    const status = await api("/status"); assert.deepEqual(status.data.scopes, [GOOGLE_SCOPES.mailRead]);
    assert(status.data.capabilities.filter((c: any) => c.name.startsWith("google_calendar_")).every((c: any) => !c.available));
    assert.equal((await api(`/authorization-requests/${mailRequestId}/connect`, {})).status, 409);
  });

  await t.test("calendar-only authorization uses OIDC identity without calling Gmail; default and capability selections stay narrow", async () => {
    await pool.query("DELETE FROM mewa_google_connections WHERE owner_id=$1", [ownerId]);
    calls.length = 0;
    const start = await api("/connect", { capability: "calendar.read" }); const url = new URL(start.data.authorizationUrl);
    assert.deepEqual(url.searchParams.get("scope")!.split(" "), ["openid", "email", "profile", GOOGLE_SCOPES.calendarRead]);
    oauthResponse(url, [GOOGLE_SCOPES.calendarRead]);
    const accepted = await callback(url); assert.equal(accepted.status, 303);
    assert.equal(calls.filter(call => call.url.origin === "https://gmail.googleapis.com").length, 0);
    assert.deepEqual((await api("/status")).data.scopes, [GOOGLE_SCOPES.calendarRead]);
    for (const [capability, expected] of [["mail.read", GOOGLE_SCOPES.mailRead], ["calendar.freebusy", GOOGLE_SCOPES.freebusy], ["mail.write", GOOGLE_SCOPES.mailWrite], ["calendar.write", GOOGLE_SCOPES.calendarWrite]]) {
      const next = await api("/connect", { capability }); assert.equal(next.status, 200);
      assert.deepEqual(new URL(next.data.authorizationUrl).searchParams.get("scope")!.split(" "), ["openid", "email", "profile", expected]);
    }
    const defaultStart = await api("/connect", {}); assert.deepEqual(defaultStart.data.scopes, [GOOGLE_SCOPES.mailRead]);
    assert.equal((await api("/connect", { capability: "all-google-data" })).status, 400);
    assert.equal((await api("/connect", { conversationId: "someone-elses-private-chat" })).status, 403);
  });

  await t.test("incremental consent preserves grants and same-mailbox refresh token; narrower or changed-mailbox missing refresh leaves old connection intact", async () => {
    const start = await api("/connect", { capability: "mail.read" }); const url = new URL(start.data.authorizationUrl);
    oauthResponse(url, [GOOGLE_SCOPES.calendarRead, GOOGLE_SCOPES.mailRead], { refresh: null });
    assert.equal((await callback(url)).status, 303);
    let previous = (await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0];
    const saved = encryption.open<{ refreshToken: string }>(previous.credentials, `google-credentials:${ownerId}`);
    assert.equal(saved.refreshToken, "secret-refresh-token"); assert.deepEqual(previous.scopes, [GOOGLE_SCOPES.calendarRead, GOOGLE_SCOPES.mailRead]);
    const narrowStart = await api("/connect", { capability: "calendar.freebusy" }); const narrowUrl = new URL(narrowStart.data.authorizationUrl);
    oauthResponse(narrowUrl, [GOOGLE_SCOPES.freebusy]);
    const narrow = await callback(narrowUrl); assert.equal(narrow.status, 403); assert.equal(narrow.data.code, "GOOGLE_SCOPE_MISSING");
    assert.deepEqual((await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0], previous);
    const newMailbox = await api("/connect", { capability: "calendar.freebusy" }); const changed = new URL(newMailbox.data.authorizationUrl);
    oauthResponse(changed, [GOOGLE_SCOPES.freebusy], { email: "other-mailbox@example.test", refresh: null });
    const missing = await callback(changed); assert.equal(missing.status, 409); assert.equal(missing.data.code, "GOOGLE_OFFLINE_ACCESS_MISSING");
    assert.deepEqual((await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0], previous);
    const upgrade = await api("/connect", { capability: "calendar.freebusy" }); const upgradeUrl = new URL(upgrade.data.authorizationUrl);
    oauthResponse(upgradeUrl, [GOOGLE_SCOPES.calendarRead, GOOGLE_SCOPES.mailRead, GOOGLE_SCOPES.freebusy], { refresh: "new-offline-token" });
    assert.equal((await callback(upgradeUrl)).status, 303);
    previous = (await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0];
    assert.equal(encryption.open<{ refreshToken: string }>(previous.credentials, `google-credentials:${ownerId}`).refreshToken, "new-offline-token");
  });

  await t.test("connect state requires same owner browser cookie, expires, rejects invalid nonce and userinfo identity", async () => {
    calls.length = 0;
    const start = await api("/connect", { capability: "calendar.freebusy" }); const url = new URL(start.data.authorizationUrl);
    const scopeList = [GOOGLE_SCOPES.calendarRead, GOOGLE_SCOPES.mailRead, GOOGLE_SCOPES.freebusy];
    oauthResponse(url, scopeList);
    assert.equal((await callback(url, {}, ownerId, "")).status, 400);
    assert.equal((await callback(url, {}, ownerId, `mewa_google_connect=${randomBytes(32).toString("base64url")}`)).status, 400);
    assert.equal((await callback(url, {}, otherId, browserCookies.get(ownerId))).status, 400);
    assert.equal(calls.length, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS total FROM mewa_google_oauth_states WHERE owner_id=$1", [ownerId])).rows[0].total, 1);
    assert.equal((await callback(url)).status, 303); assert.equal((await callback(url)).status, 400);
    const previous = (await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0];
    for (const options of [{ claims: { nonce: "other-request" } }, { claims: { email_verified: false } }, { userinfoEmail: "different@example.test" }, { userinfoSub: "different-sub" }]) {
      const next = await api("/connect", { capability: "calendar.freebusy" }); const nextUrl = new URL(next.data.authorizationUrl);
      oauthResponse(nextUrl, scopeList, options);
      const invalid = await callback(nextUrl); assert.equal(invalid.status, 403); assert.equal(invalid.data.code, "GOOGLE_IDENTITY_INVALID");
      assert.deepEqual((await pool.query("SELECT * FROM mewa_google_connections WHERE owner_id=$1", [ownerId])).rows[0], previous);
    }
    const expired = await api("/connect", { capability: "calendar.freebusy" }); const expiredUrl = new URL(expired.data.authorizationUrl);
    await pool.query("UPDATE mewa_google_oauth_states SET expires_at=now()-interval '1 second' WHERE owner_id=$1", [ownerId]);
    assert.equal((await callback(expiredUrl)).status, 400);
  });

  await t.test("a rejected or expired authorization card cannot finish its already-started OAuth callback", async () => {
    const first = await module.execute("google_request_authorization", { capability: "mail.write", reason: "发送前明确取得邮件写入授权" }, { ...scope, runId: "writes-request" });
    const request = first.authorizationRequest as any;
    const start = await api(`/authorization-requests/${request.id}/connect`, {}); const url = new URL(start.data.authorizationUrl);
    const before = calls.length;
    await api(`/authorization-requests/${request.id}/reject`, {});
    oauthResponse(url, Object.values(GOOGLE_SCOPES));
    const rejectedCallback = await callback(url); assert.equal(rejectedCallback.status, 303);
    assert.equal(new URL(rejectedCallback.headers.get("location")!, base).searchParams.get("conversation"), scope.conversationId);
    assert.equal(new URL(rejectedCallback.headers.get("location")!, base).searchParams.get("google_authorization_error"), "GOOGLE_AUTHORIZATION_REQUEST_INVALID");
    assert.equal(calls.length, before);
    assert.equal((await pool.query("SELECT status FROM mewa_google_authorization_requests WHERE id=$1", [request.id])).rows[0].status, "rejected");
    const next = await module.execute("google_request_authorization", { capability: "mail.write", reason: "用户新消息主动重新请求" }, { ...scope, runId: "new-writes-request" });
    const nextRequest = next.authorizationRequest as any;
    const started = await api(`/authorization-requests/${nextRequest.id}/connect`, {}); const nextUrl = new URL(started.data.authorizationUrl);
    await pool.query("UPDATE mewa_google_authorization_requests SET expires_at=now()-interval '1 second' WHERE id=$1", [nextRequest.id]);
    const expiry = await callback(nextUrl); assert.equal(expiry.status, 303);
    assert.equal(new URL(expiry.headers.get("location")!, base).searchParams.get("google_authorization_error"), "GOOGLE_AUTHORIZATION_REQUEST_NOT_FOUND");
    assert.equal(calls.length, before);
  });

  await t.test("preparing a reply with write permission alone requests mail reading and does not read the original message", async () => {
    await pool.query("UPDATE mewa_google_connections SET scopes=$2::jsonb WHERE owner_id=$1", [ownerId, JSON.stringify([GOOGLE_SCOPES.mailWrite])]);
    calls.length = 0;
    const result = await module.execute("google_mail_prepare", { to: ["recipient@example.test"], subject: "Reply", body: "Reviewed reply", replyToMessageId: "original-message" }, { ...scope, runId: "reply-needs-reading" });
    assert.equal(result.code, "GOOGLE_AUTHORIZATION_REQUIRED"); assert.equal((result.authorizationRequest as any).capability, "mail.read");
    assert.equal(calls.length, 0);
  });
});
