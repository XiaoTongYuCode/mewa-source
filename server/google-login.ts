import { isInvitationToken } from "../invitation-types.js";
import { createHash, randomBytes } from "node:crypto";
import type { Express, Request, Response } from "express";
import { jwtVerify, type JWTVerifyGetKey } from "jose";
import { createGoogleSigningKey } from "./google-transport.js";
import { normalizeEmail, type GoogleLoginIdentity } from "./auth.js";
import type { CredentialCipher } from "./agent-platform-types.js";
import type { Pool } from "pg";
import { HttpError } from "./http-error.js";

const CALLBACK = "/api/agent-platform/google/callback";
const LOGIN_COOKIE = "mewa_google_login";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const GOOGLE_LOGIN_SCOPES = ["openid", "email", "profile"];
export interface GoogleLoginAuth {
  googleLoginCookieName?: string;
  loginGoogle(req: Request, res: Response, identity: GoogleLoginIdentity): Promise<void>;
}
interface LoginOptions {
  pool: Pool;
  cipher: CredentialCipher;
  env: NodeJS.ProcessEnv;
  request(url: string, init?: RequestInit): Promise<Record<string, any>>;
  signingKey?: JWTVerifyGetKey;
}
interface PendingLogin { verifier: string; nonce: string; invite?: string }

export function createGoogleLogin(options: LoginOptions) {
  const { pool, cipher, env } = options;
  const googleKeys = options.signingKey || createGoogleSigningKey(env);
  const clientId = env.MEWA_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.MEWA_GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = env.MEWA_GOOGLE_REDIRECT_URI?.trim();
  let configured = Boolean(clientId && clientSecret && redirectUri);
  try {
    const url = new URL(redirectUri || "");
    configured &&= !url.username && !url.password && !url.search && !url.hash && url.pathname === CALLBACK
      && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { configured = false; }
  const cookieOptions = { httpOnly: true, sameSite: "lax" as const, path: "/api",
    secure: env.NODE_ENV === "production" || redirectUri?.startsWith("https:") === true || env.MEWA_PUBLIC_URL?.startsWith("https:") === true };
  const browserCookie = (req: Request, name: string) => req.headers.cookie?.split(";").map(value => value.trim())
    .find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
  const attempts = new Map<string, number[]>();
  function rateLimit(req: Request) {
    const now = Date.now();
    for (const [key, times] of attempts) if ((times.at(-1) || 0) < now - 60_000) attempts.delete(key);
    const limits = [[digest(req.ip || req.socket.remoteAddress || "unknown"), 20], ["global", 120]] as const;
    const recent = limits.map(([key, maximum]) => ({ key, maximum, times: (attempts.get(key) || []).filter(time => time > now - 60_000) }));
    if (recent.some(limit => limit.times.length >= limit.maximum)) throw new HttpError(429, "登录请求过于频繁，请稍后重试", "RATE_LIMITED");
    for (const limit of recent) attempts.set(limit.key, [...limit.times, now]);
  }
  async function identity(idToken: unknown, accessToken: unknown, nonce: string): Promise<GoogleLoginIdentity> {
    try {
      if (typeof idToken !== "string" || idToken.length > 16_384) throw new Error("missing token");
      const { payload } = await jwtVerify(idToken, options.signingKey || googleKeys, {
        algorithms: ["RS256"], issuer: ["https://accounts.google.com", "accounts.google.com"], audience: clientId!,
        requiredClaims: ["exp", "iat", "sub", "email", "email_verified", "nonce"], maxTokenAge: "10m",
      });
      if (payload.nonce !== nonce || payload.email_verified !== true || (payload.azp !== undefined && payload.azp !== clientId)
        || typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(payload.sub)) throw new Error("invalid identity");
      if (payload.at_hash !== undefined && (typeof accessToken !== "string" || !accessToken
        || payload.at_hash !== createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url"))) throw new Error("token mismatch");
      const email = normalizeEmail(payload.email);
      return { sub: payload.sub, email, emailVerified: true,
        ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
        ...(typeof payload.picture === 'string' ? { picture: payload.picture } : {}),
        authoritativeEmail: email.endsWith("@gmail.com") || (typeof payload.hd === "string" && payload.hd.length > 0) };
    } catch { throw new HttpError(403, "Google 身份验证失败，请重新登录", "GOOGLE_IDENTITY_INVALID"); }
  }
  return {
    async initialize() {
      await pool.query(`CREATE TABLE IF NOT EXISTS mewa_google_login_states (
        digest text PRIMARY KEY, browser_digest text NOT NULL UNIQUE, verifier text NOT NULL, expires_at timestamptz NOT NULL);
        CREATE INDEX IF NOT EXISTS mewa_google_login_states_expiry ON mewa_google_login_states(expires_at);`);
    },
    register(app: Express, auth: GoogleLoginAuth) {
      const loginCookie = auth.googleLoginCookieName || LOGIN_COOKIE;
      if (!/^[a-zA-Z0-9_-]+$/.test(loginCookie)) throw new Error("Invalid Google login cookie name");
      app.get("/api/auth/google/status", (_req, res) => {
        res.set("Cache-Control", "no-store").json({ enabled: configured, scopes: GOOGLE_LOGIN_SCOPES });
      });
      app.post("/api/auth/google/start", async (req, res) => {
        if (!configured) throw new HttpError(503, "Google 登录尚未配置", "GOOGLE_NOT_CONFIGURED");
        if (req.body.write !== undefined) throw new HttpError(400, "Google 登录仅验证身份，请在使用邮件或日历时授权", "INVALID_INPUT");
        if (req.body.invite !== undefined && !isInvitationToken(req.body.invite)) throw new HttpError(400, "邀请链接格式不正确。", "INVALID_INPUT");
        rateLimit(req);
        const previous = browserCookie(req, loginCookie);
        const browser = randomBytes(32).toString("base64url");
        const state = `login.${randomBytes(32).toString("base64url")}`;
        const verifier = randomBytes(48).toString("base64url");
        const nonce = randomBytes(32).toString("base64url");
        const scopes = [...GOOGLE_LOGIN_SCOPES];
        await pool.query("DELETE FROM mewa_google_login_states WHERE expires_at<now() OR browser_digest=$1", [digest(previous || "")]);
        await pool.query("INSERT INTO mewa_google_login_states(digest,browser_digest,verifier,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')",
          [digest(state), digest(browser), cipher.seal({ verifier, nonce, ...(req.body.invite ? { invite: req.body.invite } : {}) }, `google-login:${digest(state)}`)]);
        res.cookie(loginCookie, browser, { ...cookieOptions, maxAge: 10 * 60_000 });
        const params = new URLSearchParams({ client_id: clientId!, redirect_uri: redirectUri!, response_type: "code", scope: scopes.join(" "),
          prompt: "select_account", state, nonce,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
        res.set("Cache-Control", "no-store").json({ authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}`, scopes, expiresInSeconds: 600 });
      });
      // This shares the already registered Google redirect URI. Ordinary account
      // connections continue through the existing authenticated callback below.
      app.get(CALLBACK, async (req, res, next) => {
        if (typeof req.query.state !== "string" || !req.query.state.startsWith("login.")) return next();
        res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
        let invite: string | undefined;
        try {
          if (!configured) throw new HttpError(503, "Google 登录尚未配置", "GOOGLE_NOT_CONFIGURED");
          const state = req.query.state;
          const browser = browserCookie(req, loginCookie);
          if (state.length > 200 || !browser || !/^[a-zA-Z0-9_-]{43}$/.test(browser)) throw new HttpError(400, "Google 登录请求已失效", "GOOGLE_STATE_INVALID");
          const row = (await pool.query<{ verifier: string }>("DELETE FROM mewa_google_login_states WHERE digest=$1 AND browser_digest=$2 AND expires_at>now() RETURNING verifier", [digest(state), digest(browser)])).rows[0];
          if (!row) throw new HttpError(400, "Google 登录请求已失效", "GOOGLE_STATE_INVALID");
          res.clearCookie(loginCookie, cookieOptions);
          const pending = cipher.open<PendingLogin>(row.verifier, `google-login:${digest(state)}`);
          invite = isInvitationToken(pending.invite) ? pending.invite : undefined;
          if (req.query.error) throw new HttpError(400, "Google 授权未完成", "GOOGLE_CONSENT_DENIED");
          if (typeof req.query.code !== "string" || !req.query.code || req.query.code.length > 4096) throw new HttpError(400, "Google 授权码无效", "GOOGLE_STATE_INVALID");

          const data = await options.request("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: clientId!, client_secret: clientSecret!, redirect_uri: redirectUri!, grant_type: "authorization_code", code: req.query.code, code_verifier: pending.verifier }) });
          const user = await identity(data.id_token, data.access_token, pending.nonce);
          await auth.loginGoogle(req, res, user);
          res.redirect(303, `/?google=login${invite ? `&invite=${invite}` : ""}`);
        } catch (error) {
          const known = error instanceof HttpError ? error.code : "GOOGLE_INTERNAL_ERROR";
          // Only our stable error code is sent to the browser, never provider content.
          res.redirect(303, `/?google_login_error=${encodeURIComponent(known)}${invite ? `&invite=${invite}` : ""}`);
        }
      });
    },
  };
}
