import { cloneStateValue } from './clone-state-value.js';
import { Router, type Request, type Response } from "express";
import type { IncomingMessage } from "node:http";
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Database } from "./seed.js";
import { HttpError } from "./http-error.js";
import { createCodeSender, mailFailureDetails } from "./mail.js";
import { createSmsCodeSender, smsFailureDetails } from "./sms.js";
import { parseLoginAccount, type LoginAccount } from "../account-identity.js";
import { agentAvatars, ensureOwnAgent, ownAgent, validateAgentProfile } from "./owned-agents.js";
import { saveAvatar } from "./avatars.js";
import { googleProfileDefaults } from "./google-profile.js";
import { attachmentId } from "./attachments.js";
import type { FileStore, createFileMutationQueue } from "./file-store.js";
import type { StateCommands, SyncResult } from './state-commands.js';

export interface Account { id: string; email?: string; phone?: string; onboarded: boolean; createdAt: number; registrationTrial?: true; googleSub?: string }
const accountIdentifier = (account: Account) => account.phone ?? account.email!;
/** Claims must be verified by the Google OAuth boundary before calling loginGoogle. */
export interface GoogleLoginIdentity { sub: string; email: string; emailVerified: boolean; authoritativeEmail: boolean; name?: string; picture?: string }
export interface AuthState {
  accounts: Record<string, Account>;
  sessions: Record<string, { actorId: string; expiresAt: number }>;
  challenges: Record<string, { account?: string; channel?: "email" | "phone"; email?: string; codeHash: string; expiresAt: number; attempts: number; delivered: boolean }>;
  limits: Record<string, number[]>;
}
export interface AuthOptions {
  sendCode?: (email: string, code: string, locale?: 'zh-CN' | 'en') => Promise<unknown>;
  sendSmsCode?: (phone: string, code: string) => Promise<unknown>;
  secret?: string;
  now?: () => number;
  cookieName?: string;
}
export const onboardingAvatars = Array.from({ length: 6 }, (_, i) => `/avatars/onboard-${i + 1}.svg`);
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const OTP_MS = 10 * 60 * 1000;
const requestLocale = (req: Request): 'zh-CN' | 'en' => !req.get('Accept-Language') || (req.acceptsLanguages('zh-CN', 'zh', 'en') || '').startsWith('zh') ? 'zh-CN' : 'en';

export function normalizeEmail(value: unknown): string {
  const account = parseLoginAccount(value);
  if (account?.kind !== "email")
    throw new HttpError(400, "请输入有效的邮箱地址", "INVALID_EMAIL");
  return account.value;
}

export function createAuth(db: Database, commit: () => void, options: AuthOptions, revoke: (hash: string) => void,
  avatars: { store: FileStore; mutate: ReturnType<typeof createFileMutationQueue>; canView: (viewerId: string, personId: string) => boolean }, commands?: StateCommands) {
  // Cookies are scoped by host, not port. Disposable local preview instances
  // may opt into a separate name without changing the production default.
  const cookieName = options.cookieName ?? "mewa_session";
  if (!/^[a-zA-Z0-9_-]+$/.test(cookieName)) throw new Error("Invalid auth cookie name");
  const secret = options.secret ?? process.env.MEWA_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("MEWA_AUTH_SECRET must contain at least 32 characters");
  const hash = (value: string) => createHmac("sha256", secret).update(value).digest("hex");
  const now = options.now ?? Date.now;
  const sendCode = options.sendCode ?? createCodeSender();
  const sendSmsCode = options.sendSmsCode ?? createSmsCodeSender();
  // Both methods share account creation and session rotation in one queue.
  let loginQueue = Promise.resolve();
  const mutateLogin = <T>(work: () => Promise<T>): Promise<T> => {
    const result = loginQueue.then(work);
    loginQueue = result.then(() => {}, () => {});
    return result;
  };
  if (!commands) db.auth ??= { accounts: {}, sessions: {}, challenges: {}, limits: {} };
  const mutate = async <T>(work: () => SyncResult<T>): Promise<T> => commands ? commands.mutate(work) : work();
  const state = () => db.auth!;
  const secure = process.env.NODE_ENV === "production" || process.env.MEWA_PUBLIC_URL?.startsWith("https:") === true;
  const cookieOptions = { httpOnly: true, secure, sameSite: "lax" as const, path: "/" };
  const tokenHash = (req: IncomingMessage): string | undefined => {
    const token = req.headers.cookie?.split(";").map(v => v.trim()).find(v => v.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    return token && /^[a-f0-9]{64}$/.test(token) ? hash(`session:${token}`) : undefined;
  };
  const accountForId = (id: string) => Object.values(state().accounts).find(a => a.id === id);
  const session = (req: IncomingMessage) => {
    const key = tokenHash(req);
    const stored = key && state().sessions[key];
    if (!stored || stored.expiresAt <= now()) return null;
    const account = accountForId(stored.actorId);
    return account ? { account, hash: key as string } : null;
  };
  const requireAccount = (req: IncomingMessage, onboarded = true) => {
    const current = session(req);
    if (!current) throw new HttpError(401, "请登录后继续", "AUTH_REQUIRED");
    if (onboarded && !current.account.onboarded) throw new HttpError(403, "先完善个人资料，再开始聊天", "ONBOARDING_REQUIRED");
    return current.account;
  };
  const accountView = (current?: Account) => {
    const principal = current && db.principals.find(p => p.id === current.id);
    return { demo: false, user: current && principal ? { id: current.id, account: accountIdentifier(current), email: current.email, phone: current.phone, onboarded: current.onboarded, name: principal.name, avatar: principal.avatar } : null };
  };
  const view = (req: IncomingMessage) => accountView(session(req)?.account);
  const prune = (revoked: Set<string>) => {
    const t = now();
    for (const [key, value] of Object.entries(state().challenges)) if (value.expiresAt <= t) delete state().challenges[key];
    for (const [key, value] of Object.entries(state().sessions)) if (value.expiresAt <= t) { delete state().sessions[key]; revoked.add(key); }
    for (const [key, values] of Object.entries(state().limits)) {
      const recent = values.filter(v => v > t - 3_600_000);
      if (recent.length) state().limits[key] = recent; else delete state().limits[key];
    }
  };
  const newAccount = (identity: LoginAccount): Account => ({ id: randomUUID(), [identity.kind]: identity.value, onboarded: false, createdAt: now(), registrationTrial: true });
  const saveAccount = (account: Account, locale: 'zh-CN' | 'en', profile?: { name?: string; avatar?: string }) => {
    const identifier = accountIdentifier(account);
    if (!state().accounts[identifier]) {
      state().accounts[identifier] = account;
      db.principals.push({ id: account.id, name: profile?.name ?? (locale === 'en' ? 'New friend' : '新朋友'), kind: "human", avatar: profile?.avatar ?? onboardingAvatars[0], bio: "", online: true });
      db.friendsByActor[account.id] = [];
    }
    ensureOwnAgent(db, account.id, locale);
  };
  const establishSession = (req: Request, account: Account, change: () => void, profile?: { name?: string; avatar?: string }) => {
    // Commands discard failed drafts. Standalone JSON callers retain their
    // existing rollback behavior without cloning these fields in production.
    const before = commands ? undefined : { auth: cloneStateValue(state()), principals: cloneStateValue(db.principals), friendsByActor: cloneStateValue(db.friendsByActor) };
    const revoked = new Set<string>();
    const token = randomBytes(32).toString("hex");
    try {
      change();
      saveAccount(account, requestLocale(req), profile);
      prune(revoked);
      const previous = tokenHash(req);
      if (previous) { delete state().sessions[previous]; revoked.add(previous); }
      const sessions = Object.entries(state().sessions).filter(([, s]) => s.actorId === account.id).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      for (const [old] of sessions.slice(0, Math.max(0, sessions.length - 9))) { delete state().sessions[old]; revoked.add(old); }
      state().sessions[hash(`session:${token}`)] = { actorId: account.id, expiresAt: now() + SESSION_MS };
      commit();
      if (commands) commands.afterCommit(() => { for (const key of revoked) revoke(key); });
    } catch (error) {
      if (before) {
        db.auth = before.auth;
        db.principals = before.principals;
        db.friendsByActor = before.friendsByActor;
      }
      throw error;
    }
    return { token, revoked: [...revoked], view: accountView(account) };
  };
  const publishSession = (res: Response, result: ReturnType<typeof establishSession>) => {
    if (!commands) for (const key of result.revoked) revoke(key);
    res.cookie(cookieName, result.token, { ...cookieOptions, maxAge: SESSION_MS });
  };
  const googleAccount = (req: Request, identity: GoogleLoginIdentity, email: string): Account => {
    const accounts = Object.values(state().accounts);
    const subjects = accounts.filter(account => account.googleSub === identity.sub);
    const byEmail = state().accounts[email];
    if (subjects.length > 1 || (byEmail?.googleSub && byEmail.googleSub !== identity.sub))
      throw new HttpError(409, "这个邮箱已关联其他 Google 账号，请使用原来的账号登录", "GOOGLE_ACCOUNT_CONFLICT");
    const bySubject = subjects[0];
    if (bySubject && byEmail && bySubject.id !== byEmail.id)
      throw new HttpError(409, "这个 Google 账号与已有邮箱账号冲突，请使用原来的账号登录", "GOOGLE_ACCOUNT_CONFLICT");
    const current = session(req)?.account;
    const target = bySubject ?? byEmail ?? newAccount({ kind: "email", value: email });
    if (current && current.id !== target.id)
      throw new HttpError(409, "当前已登录其他账号，请退出后再使用 Google 登录", "GOOGLE_ACCOUNT_CONFLICT");
    // Google is not authoritative for the ongoing ownership of an external
    // mailbox. Linking it requires proving that existing Mewa account first.
    if (!bySubject && byEmail && identity.authoritativeEmail !== true && current?.id !== byEmail.id)
      throw new HttpError(409, "请先通过原邮箱验证码登录，再连接这个 Google 账号", "ACCOUNT_LINK_REQUIRED");
    return target;
  };
  const loginGoogle = (req: Request, res: Response, identity: GoogleLoginIdentity): Promise<void> => mutateLogin(async () => {
    if (!identity || identity.emailVerified !== true || typeof identity.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(identity.sub))
      throw new HttpError(401, "Google 账号身份无法验证，请重新登录", "GOOGLE_IDENTITY_INVALID");
    let email: string;
    try { email = normalizeEmail(identity.email); }
    catch { throw new HttpError(401, "Google 账号邮箱无法验证，请重新登录", "GOOGLE_IDENTITY_INVALID"); }
    const result = await mutate(() => {
      const account = googleAccount(req, identity, email);
      return establishSession(req, account, () => {
        account.googleSub = identity.sub;
        if (account.email !== email && identity.authoritativeEmail === true) {
          // Retire the old OTP address without changing the stable account ID.
          if (account.email) delete state().accounts[account.email];
          account.email = email;
          state().accounts[email] = account;
        }
      }, googleProfileDefaults(identity.name, identity.picture));
    });
    publishSession(res, result);
  });
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.get("/session", async (req, res) => res.json(view(req)));
  router.get("/avatars/:id", async (req, res) => {
    const account = requireAccount(req, false);
    const url = `/api/auth/avatars/${req.params.id}`;
    const owner = db.principals.find(p => p.kind === "human" && p.avatar === url);
    if (!owner || !avatars.canView(account.id, owner.id)) throw new HttpError(404, "没有找到这个头像", "AVATAR_NOT_FOUND");
    const image = await avatars.store.read(String(req.params.id));
    await commands?.refresh();
    const current = requireAccount(req, false);
    if (!db.principals.some(p => p.id === owner.id && p.avatar === url) || !avatars.canView(current.id, owner.id)) throw new HttpError(404, "没有找到这个头像", "AVATAR_NOT_FOUND");
    res.set(image.headers).send(image.data);
  });
  router.post("/avatar", async (req, res) => avatars.mutate(async () => {
    const account = requireAccount(req, false);
    const key = hash(`avatar:${account.id}`);
    const t = now();
    const times = (state().limits[key] ?? []).filter(value => value > t - 60_000);
    if (times.length >= 20) throw new HttpError(429, "头像上传得有点频繁，请稍后再试", "RATE_LIMITED");
    const saved = await saveAvatar(avatars.store, account.id, req.body.image);
    if (saved.attachment.type !== "image") {
      await avatars.store.discard(saved.id);
      throw new HttpError(400, "图片无法读取，请重新选择", "INVALID_AVATAR");
    }
    const url = `/api/auth/avatars/${saved.id}`;
    let previous: string | undefined;
    try {
      previous = await mutate(() => {
        const current = requireAccount(req, false);
        if (current.id !== account.id) throw new HttpError(401, "请登录后继续", "AUTH_REQUIRED");
        const updatedAt = now();
        const recent = (state().limits[key] ?? []).filter(value => value > updatedAt - 60_000);
        if (recent.length >= 20) throw new HttpError(429, "头像上传得有点频繁，请稍后再试", "RATE_LIMITED");
        const person = db.principals.find(p => p.id === current.id)!;
        const previous = attachmentId(person.avatar.replace(/^\/api\/auth\/avatars\//, "/api/attachments/"));
        person.avatar = url;
        state().limits[key] = [...recent, updatedAt];
        commit();
        return previous;
      });
    }
    catch (error) { try { await avatars.store.discard(saved.id); } catch { /* Startup retries rollback cleanup. */ } throw error; }
    // Persistence succeeded. A failed cleanup is retried by startup pruning.
    if (previous) try { await avatars.store.discard(previous); } catch { /* Keep the new saved avatar. */ }
    res.json({ avatar: url });
  }));
  router.post("/code", async (req, res) => {
    // Keep the old email request shape working for already-open clients.
    const identity = req.body.account === undefined
      ? { kind: "email" as const, value: normalizeEmail(req.body.email) }
      : parseLoginAccount(req.body.account);
    if (!identity) throw new HttpError(400, "请输入有效的手机号（+86）或邮箱", "INVALID_ACCOUNT");
    const accountKey = hash(`${identity.kind}:${identity.value}`);
    const ipKey = hash(`ip:${req.ip ?? req.socket.remoteAddress ?? "unknown"}`);
    const reservation = await mutate(() => {
      const revoked = new Set<string>();
      prune(revoked);
      const t = now();
      const accountTimes = state().limits[accountKey] ?? [];
      const ipTimes = state().limits[ipKey] ?? [];
      const globalTimes = state().limits.global ?? [];
      if ((accountTimes.length && accountTimes.at(-1)! > t - 60_000) || accountTimes.length >= 5 || ipTimes.length >= 20 || globalTimes.length >= 200)
        throw new HttpError(429, "验证码发送得有点频繁，请稍后再试", "RATE_LIMITED");
      const challengeId = randomBytes(32).toString("hex");
      const key = hash(`challenge:${challengeId}`);
      const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      state().limits[accountKey] = [...accountTimes, t];
      state().limits[ipKey] = [...ipTimes, t];
      state().limits.global = [...globalTimes, t];
      state().challenges[key] = { account: identity.value, channel: identity.kind, codeHash: hash(`${key}:${code}`), expiresAt: t + OTP_MS, attempts: 0, delivered: false };
      commit();
      if (commands) commands.afterCommit(() => { for (const key of revoked) revoke(key); });
      return { challengeId, key, code, t, revoked: [...revoked] };
    }).catch(error => {
      if (error instanceof HttpError && error.status === 429) res.set("Retry-After", "60");
      throw error;
    });
    const { challengeId, key, code, t } = reservation;
    if (!commands) for (const expired of reservation.revoked) revoke(expired);
    try {
      if (identity.kind === "phone") await sendSmsCode(identity.value, code);
      else await sendCode(identity.value, code, requestLocale(req));
    }
    catch (error) {
      if (identity.kind === "phone") console.error("[sms] Verification SMS delivery failed", smsFailureDetails(error));
      else console.error("[mail] Verification email delivery failed", mailFailureDetails(error));
      await mutate(() => {
        delete state().challenges[key];
        // Keep the SMS cooldown on ambiguous errors to prevent duplicate charges.
        if (identity.kind === "email") state().limits[accountKey] = (state().limits[accountKey] ?? []).filter(value => value !== t);
        commit();
      });
      if (identity.kind === "phone") res.set("Retry-After", "60");
      throw new HttpError(503, "验证码没能发出，请稍后重试", identity.kind === "phone" ? "SMS_UNAVAILABLE" : "EMAIL_UNAVAILABLE");
    }
    const result = await mutate(() => {
      const pending = state().challenges[key];
      const siblings = Object.entries(state().challenges).filter(([other, value]) => other !== key && (value.account ?? value.email) === identity.value);
      // A slow older delivery must never retire a newer reserved challenge.
      if (!pending || pending.expiresAt <= now() || siblings.some(([, value]) => value.expiresAt > pending.expiresAt))
        throw new HttpError(410, "验证码已过期，请重新发送", "CODE_EXPIRED");
      for (const [other] of siblings) delete state().challenges[other];
      pending.delivered = true;
      commit();
      return { challengeId, channel: identity.kind, expiresAt: pending.expiresAt, resendAt: t + 60_000 };
    });
    res.json(result);
  });
  router.post("/verify", async (req, res) => mutateLogin(async () => {
    const { challengeId, code } = req.body;
    if (typeof challengeId !== "string" || !/^[a-f0-9]{64}$/.test(challengeId) || typeof code !== "string" || !/^\d{6}$/.test(code))
      throw new HttpError(400, "请输入收到的 6 位验证码", "INVALID_CODE");
    const key = hash(`challenge:${challengeId}`);
    const result = await mutate(() => {
      const challenge = state().challenges[key];
      if (!challenge || !challenge.delivered || challenge.expiresAt <= now() || challenge.attempts >= 5)
        throw new HttpError(400, "验证码已失效，请重新发送", "CODE_EXPIRED");
      const match = timingSafeEqual(Buffer.from(challenge.codeHash, "hex"), Buffer.from(hash(`${key}:${code}`), "hex"));
      if (!match) {
        const attempts = ++challenge.attempts;
        if (attempts >= 5) delete state().challenges[key];
        commit();
        // Returning an outcome commits the attempt. Throwing here would discard
        // the draft and accidentally restore the account's remaining attempts.
        return { error: { status: 400, message: attempts >= 5 ? "尝试次数过多，请重新发送验证码" : "验证码不正确，请检查后重试", code: attempts >= 5 ? "CODE_EXPIRED" : "INVALID_CODE" } };
      }
      const identity = parseLoginAccount(challenge.account ?? challenge.email);
      if (!identity || (challenge.channel && challenge.channel !== identity.kind))
        throw new HttpError(400, "验证码已失效，请重新发送", "CODE_EXPIRED");
      const account = state().accounts[identity.value] ?? newAccount(identity);
      return { session: establishSession(req, account, () => { delete state().challenges[key]; }) };
    });
    if (result.error) throw new HttpError(result.error.status, result.error.message, result.error.code);
    publishSession(res, result.session!);
    res.json(result.session!.view);
  }));
  router.get("/options", async (req, res) => {
    const account = requireAccount(req, false);
    const agent = ownAgent(db, account.id);
    if (!agent) throw new HttpError(503, "伙伴资料暂时无法加载，请稍后重试", "AGENT_PROFILE_UNAVAILABLE");
    res.json({ avatars: onboardingAvatars, avatar: db.principals.find(p => p.id === account.id)!.avatar, agentAvatars, agent });
  });
  router.post("/onboard", async (req, res) => {
    const result = await mutate(() => {
      const account = requireAccount(req, false);
      if (account.onboarded) return view(req);
      const name = typeof req.body.name === "string" ? req.body.name.trim().normalize("NFC") : "";
      if (Array.from(name).length < 2 || Array.from(name).length > 24 || /[\x00-\x1f\x7f]/.test(name)) throw new HttpError(400, "昵称需要 2–24 个字", "INVALID_NAME");
      const person = db.principals.find(p => p.id === account.id)!;
      if (!onboardingAvatars.includes(req.body.avatar) && req.body.avatar !== person.avatar) throw new HttpError(400, "请上传你的头像", "INVALID_AVATAR");
      const profile = validateAgentProfile(req.body.agent, requestLocale(req));
      person.name = name;
      person.avatar = req.body.avatar;
      account.onboarded = true;
      const agent = ensureOwnAgent(db, account.id);
      Object.assign(agent, profile);
      db.friendsByActor[account.id] = [agent.id];
      if (!db.conversations.some(chat => chat.kind === "direct" && !chat.thread && chat.memberIds.length === 2 && chat.memberIds.includes(account.id) && chat.memberIds.includes(agent.id))) {
        const chat = { id: randomUUID(), name: agent.name, kind: "direct" as const, memberIds: [account.id, agent.id], createdAt: new Date(now()).toISOString() };
        db.conversations.unshift(chat);
        const greeting = requestLocale(req) === 'en' ? `Hi ${name}, I'm ${agent.name}. What would you like to talk about?` : `你好，${name}，我是 ${agent.name}。想从什么聊起？`;
        db.messages.push({ id: randomUUID(), conversationId: chat.id, senderId: agent.id, text: greeting, createdAt: chat.createdAt, recipientIds: [account.id], readBy: {}, reactions: {} });
      }
      commit();
      return view(req);
    });
    res.json(result);
  });
  router.post("/logout", async (req, res) => {
    const key = await mutate(() => {
      const key = tokenHash(req);
      if (key && state().sessions[key]) { delete state().sessions[key]; commit(); }
      if (commands && key) commands.afterCommit(() => revoke(key));
      return key;
    });
    if (!commands && key) revoke(key);
    res.clearCookie(cookieName, cookieOptions);
    res.json({ ok: true });
  });
  const lookup = (email: string) => state().accounts[normalizeEmail(email)];
  return { router, session, requireAccount, tokenHash, lookup, view, accountForId, loginGoogle,
    googleLoginCookieName: cookieName === "mewa_session" ? "mewa_google_login" : `${cookieName}_google_login` };
}
