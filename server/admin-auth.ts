import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { Pool } from "pg";
import { parseLoginAccount } from "../account-identity.js";
import { HttpError } from "./http-error.js";
import { createCodeSender, mailFailureDetails } from "./mail.js";

export type AdminCodeSender = (email: string, code: string) => Promise<void>;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const sessionCookie = "mewa_billing_admin";
const challengeCookie = "mewa_admin_challenge";
const readCookie = (req: Request, name: string) =>
  req.headers.cookie
    ?.split(";")
    .map((v) => v.trim())
    .find((v) => v.startsWith(`${name}=`))
    ?.slice(name.length + 1) ?? "";

export function createAdminAuth(
  pool: Pool,
  env: NodeJS.ProcessEnv,
  sendCode: AdminCodeSender = createCodeSender(env, "admin"),
) {
  const router = Router();
  const account = parseLoginAccount(env.MEWA_ADMIN_EMAIL);
  const adminEmail = account?.kind === "email" ? account.value : "";
  const secret = env.MEWA_AUTH_SECRET ?? "";
  const digest = (value: string) =>
    createHmac("sha256", secret)
      .update(`mewa-admin-email-v1:${adminEmail}:${value}`)
      .digest("hex");
  const authTag = digest("session-version");
  const publicUrl = env.MEWA_PUBLIC_URL
    ? new URL(env.MEWA_PUBLIC_URL)
    : undefined;
  const localHttp =
    publicUrl?.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(publicUrl.hostname);
  const cookieOptions = {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: env.NODE_ENV === "production" && !localHttp,
    path: "/api/billing-admin",
  };
  async function budget(
    req: Request,
    res: Response,
    action: string,
    max: number,
  ) {
    // Shared across workers; arbitrary forwarded IP headers do not reset the budget.
    const key = hash(`admin-${action}:${req.ip ?? req.socket.remoteAddress}`);
    const { rows } = await pool.query(
      `INSERT INTO mewa_admin_login_limits(key,attempts,window_start) VALUES($1,1,now())
      ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN mewa_admin_login_limits.window_start<now()-interval '15 minutes' THEN 1 ELSE mewa_admin_login_limits.attempts+1 END,
      window_start=CASE WHEN mewa_admin_login_limits.window_start<now()-interval '15 minutes' THEN now() ELSE mewa_admin_login_limits.window_start END RETURNING attempts`,
      [key],
    );
    if (rows[0].attempts > max) {
      res.set("Retry-After", "900");
      throw new HttpError(
        429,
        "尝试次数过多，请 15 分钟后再试。",
        "ADMIN_RATE_LIMITED",
      );
    }
  }
  router.use((req, res, next) => {
    res.set({
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (secret.length < 32 || !adminEmail)
      throw new HttpError(
        503,
        "管理入口尚未启用，请配置服务端认证密钥及管理邮箱。",
        "ADMIN_UNAVAILABLE",
      );
    if (!["GET", "HEAD"].includes(req.method)) {
      const allowed =
        publicUrl?.origin ?? `${req.protocol}://${req.headers.host}`;
      if (
        req.headers["sec-fetch-site"] === "cross-site" ||
        !req.headers.origin ||
        req.headers.origin !== allowed
      )
        throw new HttpError(
          403,
          "请从管理页面提交操作。",
          "ADMIN_ORIGIN_INVALID",
        );
      if (!req.is("application/json"))
        throw new HttpError(415, "请求格式无效。", "INVALID_CONTENT_TYPE");
    }
    next();
  });
  router.post("/login", () => {
    throw new HttpError(404, "密码登录已停用，请使用邮箱验证码。", "NOT_FOUND");
  });
  router.post("/code", async (req, res) => {
    if (req.body?.email !== undefined)
      throw new HttpError(
        400,
        "验证码仅发送至固定管理邮箱。",
        "ADMIN_EMAIL_FIXED",
      );
    await budget(req, res, "send", 10);
    // Reserve before SMTP so concurrent requests cannot send duplicate mail.
    const reserved =
      await pool.query(`INSERT INTO mewa_admin_mail_limit(singleton,next_send_at,window_start,sends)
      VALUES(true,now()+interval '60 seconds',now(),1)
      ON CONFLICT(singleton) DO UPDATE SET next_send_at=now()+interval '60 seconds',
      sends=CASE WHEN mewa_admin_mail_limit.window_start<=now()-interval '1 hour' THEN 1 ELSE mewa_admin_mail_limit.sends+1 END,
      window_start=CASE WHEN mewa_admin_mail_limit.window_start<=now()-interval '1 hour' THEN now() ELSE mewa_admin_mail_limit.window_start END
      WHERE mewa_admin_mail_limit.next_send_at<=now() AND (mewa_admin_mail_limit.sends<10 OR mewa_admin_mail_limit.window_start<=now()-interval '1 hour') RETURNING singleton`);
    if (!reserved.rowCount) {
      const { rows } = await pool.query(
        `SELECT ceil(greatest(1,extract(epoch FROM (CASE WHEN sends>=10 THEN greatest(next_send_at,window_start+interval '1 hour') ELSE next_send_at END)-now()))) AS seconds FROM mewa_admin_mail_limit`,
      );
      res.set("Retry-After", String(rows[0].seconds));
      throw new HttpError(
        429,
        "验证码发送过于频繁，请稍后重试。",
        "ADMIN_RATE_LIMITED",
      );
    }
    const token = randomBytes(32).toString("base64url");
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    await pool.query(
      "DELETE FROM mewa_admin_challenges WHERE expires_at<=now()",
    );
    await pool.query(
      "DELETE FROM mewa_admin_login_limits WHERE window_start<now()-interval '1 day'",
    );
    await pool.query(
      "INSERT INTO mewa_admin_challenges(token_hash,code_hash,expires_at,attempts) VALUES($1,$2,now()+interval '10 minutes',0)",
      [hash(token), digest(`${token}:${code}`)],
    );
    try {
      await sendCode(adminEmail, code);
    } catch (error) {
      await pool.query(
        "DELETE FROM mewa_admin_challenges WHERE token_hash=$1",
        [hash(token)],
      );
      console.warn("[admin-mail] delivery failed", mailFailureDetails(error));
      throw new HttpError(
        503,
        "验证码暂时无法发送，请稍后重试。",
        "ADMIN_EMAIL_UNAVAILABLE",
      );
    }
    res
      .cookie(challengeCookie, token, { ...cookieOptions, maxAge: 600_000 })
      .json({ email: adminEmail, expiresIn: 600, retryAfter: 60 });
  });
  router.post("/verify", async (req, res) => {
    await budget(req, res, "verify", 30);
    const challenge = readCookie(req, challengeCookie);
    const code =
      typeof req.body?.code === "string" && /^\d{6}$/.test(req.body.code)
        ? req.body.code
        : "";
    const token = randomBytes(32).toString("base64url");
    const client = await pool.connect();
    let accepted = false;
    try {
      await client.query("BEGIN");
      const row = (
        await client.query(
          "SELECT * FROM mewa_admin_challenges WHERE token_hash=$1 AND expires_at>now() FOR UPDATE",
          [hash(challenge)],
        )
      ).rows[0];
      if (row && row.attempts < 5) {
        accepted =
          Boolean(code) &&
          timingSafeEqual(
            Buffer.from(row.code_hash, "hex"),
            Buffer.from(digest(`${challenge}:${code}`), "hex"),
          );
        if (accepted) {
          await client.query(
            "DELETE FROM mewa_admin_challenges WHERE token_hash=$1",
            [hash(challenge)],
          );
          await client.query(
            "DELETE FROM mewa_admin_sessions WHERE expires_at<=now() OR token_hash=$1",
            [hash(readCookie(req, sessionCookie))],
          );
          await client.query(
            "INSERT INTO mewa_admin_sessions(token_hash,auth_tag,expires_at) VALUES($1,$2,now()+interval '8 hours')",
            [hash(token), authTag],
          );
        } else
          await client.query(
            "UPDATE mewa_admin_challenges SET attempts=attempts+1 WHERE token_hash=$1",
            [hash(challenge)],
          );
      }
      // Incorrect attempts must commit too; rolling them back would allow unlimited guesses.
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (!accepted)
      throw new HttpError(
        401,
        "验证码错误、已过期或尝试次数过多，请重新获取。",
        "ADMIN_CODE_INVALID",
      );
    res
      .clearCookie(challengeCookie, cookieOptions)
      .cookie(sessionCookie, token, { ...cookieOptions, maxAge: 8 * 3600_000 })
      .json({ authenticated: true });
  });
  router.use(async (req, res, next) => {
    const token = readCookie(req, sessionCookie);
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      !(
        await pool.query(
          "SELECT 1 FROM mewa_admin_sessions WHERE token_hash=$1 AND auth_tag=$2 AND expires_at>now()",
          [hash(token), authTag],
        )
      ).rowCount
    )
      throw new HttpError(401, "请先验证管理邮箱。", "ADMIN_SESSION_REQUIRED");
    res.locals.adminEmail = adminEmail;
    next();
  });
  router.get("/session", (_req, res) => res.json({ authenticated: true }));
  router.post("/logout", async (req, res) => {
    await pool.query("DELETE FROM mewa_admin_sessions WHERE token_hash=$1", [
      hash(readCookie(req, sessionCookie)),
    ]);
    res
      .clearCookie(sessionCookie, cookieOptions)
      .json({ authenticated: false });
  });
  return router;
}
