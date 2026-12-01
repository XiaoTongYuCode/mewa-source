import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleTransport, createGoogleSigningKey } from "./google-transport.js";
import { generateKeyPair, exportJWK, SignJWT, jwtVerify } from "jose";
import { proxyGoogle, allowedGoogleTarget } from "../services/google-proxy/lib/proxy.js";

const secret = "test-secret-".repeat(4);
const endpoint = "https://proxy.example/api/proxy";
const env = { MEWA_GOOGLE_PROXY_URL: endpoint, MEWA_GOOGLE_PROXY_SECRET: secret };

test("real jose JWT verification obtains and caches keys through the proxy", async () => {
  const keys = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(keys.publicKey), kid: "test-key", alg: "RS256" };
  let calls = 0;
  const signingKey = createGoogleSigningKey(env, async (url, init) => proxyGoogle(new Request(url as string, init), secret, async target => {
    calls++; assert.equal(String(target), "https://www.googleapis.com/oauth2/v3/certs");
    return Response.json({ keys: [jwk] });
  }));
  const token = await new SignJWT({ nonce: "verified" }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer("https://accounts.google.com").setAudience("mewa").setExpirationTime("1m").sign(keys.privateKey);
  for (let n = 0; n < 2; n++) assert.equal((await jwtVerify(token, signingKey, { issuer: "https://accounts.google.com", audience: "mewa" })).payload.nonce, "verified");
  assert.equal(calls, 1);
});

test("Google transport forwards token, JWKS, Gmail and Calendar through the authenticated proxy", async () => {
  const seen: { url: string; method: string; body: string | null }[] = [];
  const upstream: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), method: init!.method!, body: init?.body?.toString() ?? null });
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("x-untrusted"), false);
    return Response.json({ ok: true }, { headers: { etag: '"v1"' } });
  };
  const transport = createGoogleTransport(env, async (url, init) => {
    assert.equal(String(url), endpoint);
    return proxyGoogle(new Request(url as string, init), secret, upstream);
  });
  for (const [url, method] of [
    ["https://oauth2.googleapis.com/token", "POST"], ["https://oauth2.googleapis.com/revoke", "POST"],
    ["https://www.googleapis.com/oauth2/v3/certs", "GET"], ["https://www.googleapis.com/oauth2/v3/userinfo", "GET"],
    ["https://gmail.googleapis.com/gmail/v1/users/me/messages/a/attachments/b", "GET"],
    ["https://gmail.googleapis.com/gmail/v1/users/me/drafts/send", "POST"],
    ["https://www.googleapis.com/calendar/v3/calendars/me%40example.com/events/id", "PATCH"],
    ["https://www.googleapis.com/calendar/v3/freeBusy", "POST"],
  ]) {
    const response = await transport(url, { method, headers: { Authorization: "Bearer google-token", "If-Match": '"v0"' },
      ...(method !== "GET" ? { body: new URLSearchParams({ token: "test" }) } : {}) });
    assert.equal(response.status, 200); assert.equal(response.headers.get("etag"), '"v1"');
  }
  assert.equal(seen.length, 8); assert.equal(seen[0].body, "token=test");
});

test("proxy denies missing authentication, arbitrary targets, headers and methods before network access", async () => {
  let calls = 0;
  const upstream: typeof fetch = async () => { calls++; return Response.json({}); };
  const request = (payload: unknown, auth = `Bearer ${secret}`) => new Request(endpoint, { method: "POST", headers: { authorization: auth }, body: JSON.stringify(payload) });
  assert.equal((await proxyGoogle(request({}, ""), secret, upstream)).status, 401);
  for (const url of ["http://www.googleapis.com/oauth2/v3/certs", "https://127.0.0.1/token", "https://www.googleapis.com.evil.test/oauth2/v3/certs", "https://gmail.googleapis.com/gmail/v1/users/another/messages", "https://www.googleapis.com/storage/v1/b", "https://www.googleapis.com/calendar/v3/calendars/x%2fy/events", "https://user@oauth2.googleapis.com/token"]) {
    assert.equal((await proxyGoogle(request({ url, method: "GET" }), secret, upstream)).status, 400);
  }
  assert.equal(allowedGoogleTarget("https://gmail.googleapis.com/gmail/v1/users/me/messages/a", "DELETE"), undefined);
  assert.equal((await proxyGoogle(request({ url: "https://www.googleapis.com/oauth2/v3/certs", headers: { host: "evil.test" } }), secret, upstream)).status, 400);
  assert.equal(calls, 0);
});

test("proxy returns upstream failures once, caps bodies, and never retries an uncertain mutation", async () => {
  let calls = 0;
  const run = (upstream: typeof fetch) => proxyGoogle(new Request(endpoint, { method: "POST", headers: { authorization: `Bearer ${secret}` }, body: JSON.stringify({ url: "https://oauth2.googleapis.com/token", method: "POST", body: "code=secret" }) }), secret, upstream);
  assert.equal((await run(async () => { calls++; throw new Error("secret-error"); })).status, 502);
  assert.equal(calls, 1);
  assert.equal((await run(async () => new Response("x".repeat(2 * 1024 * 1024 + 1)))).status, 502);
  const denied = await run(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  assert.equal(denied.status, 400); assert.equal((await denied.json()).error, "invalid_grant");
  assert.throws(() => createGoogleTransport({ MEWA_GOOGLE_PROXY_URL: endpoint }));
  assert.throws(() => createGoogleTransport({ ...env, MEWA_GOOGLE_PROXY_URL: "http://insecure.example" }));
});
