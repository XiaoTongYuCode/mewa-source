import { isConnectionErrorMessage } from "../lib/connection-error";
import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { appRouter, chatRoute } from '../lib/app-route';
import { InvitationScreen } from "./InvitationScreen";
import { readInvitation, saveInvitation, finishInvitation } from "../lib/invitation";
import { isInvitationToken } from "../../invitation-types";
import { t } from '../lib/i18n';
import { parseLoginAccount } from "../../account-identity";
import { useLocale } from '../lib/use-locale';
/**
 * 登录门控：决定当前标签页停留在登录、引导还是主应用。
 *
 * 身份只存在服务端 HttpOnly Cookie 里。本文件用 sessionStorage 记住验证码挑战、
 * Google 关联进度和引导草稿，刷新后能接着走，但从不存验证码或会话密钥。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowRight, Camera, Pencil, RefreshCw, UserRound } from "lucide-react";
import App from "../App";
import { ApiRequestError, AUTH_REQUIRED_EVENT, request, userFacingError } from "../lib/client";
import type { Principal } from "../types";
import { AVATAR_COLORS, AVATAR_SHAPES, DEFAULT_AVATAR_APPEARANCE, type AvatarAppearance } from "../avatar-types";
import { AvatarAppearanceEditor } from "./AvatarAppearanceEditor";
import { BloubAvatar } from "./BloubAvatar";
import { prepareAvatar } from "../lib/avatar-upload";
import { nameInitial } from "../lib/principal-presentation";
import { ProfileImage } from "./ProfileImage";
import { AppLoading } from "./AppLoading";
import "./auth.css";

interface AuthUser { id: string; account?: string; email?: string; phone?: string; onboarded: boolean; name: string; avatar: string }
const userAccount = (user: AuthUser) => user.account ?? user.phone ?? user.email ?? "";
interface AuthSession { user: AuthUser | null; demo: boolean }
interface GoogleLoginStatus { enabled: boolean }
/** 账号验证码挑战：过期前可校验，resendAt 之前不可重发。 */
interface Challenge { challengeId: string; expiresAt: number; resendAt: number }
interface OnboardOptions { avatars: string[]; avatar: string; agentAvatars?: string[]; agent: Principal }
interface CompanionDraft { name: string; avatar: string; avatarAppearance: AvatarAppearance; bio: string; soul: string }
function isAvatarAppearance(value: unknown): value is AvatarAppearance {
  if (!value || typeof value !== "object") return false;
  const appearance = value as AvatarAppearance;
  return AVATAR_SHAPES.includes(appearance.shape) && AVATAR_COLORS.includes(appearance.color);
}
interface OnboardDraft { name: string; avatar: string; agent: CompanionDraft | null; step: "profile" | "agent" }

/** 多标签页同步登录/退出，避免一个窗口登出后另一个仍显示旧账号。 */
const CHANNEL = "mewa-auth-session";
const CHALLENGE_STORAGE = "mewa-auth-challenge-v1";
/** Google 要求先验证已有邮箱时记下进度，OAuth 跳转回来后还能回到关联页。 */
const GOOGLE_LINK_STORAGE = "mewa-google-link-required-v1";
/** Google 回调错误码 → 用户可读说明。未知码走默认文案，避免把内部码直接展示。 */
const GOOGLE_LOGIN_ERRORS: Record<string, string> = {
  ACCOUNT_LINK_REQUIRED: "这个邮箱已有账号。请先用邮箱验证码验证邮箱，再继续 Google 授权完成账号关联。",
  GOOGLE_CONSENT_DENIED: "Google 授权没有完成。你可以重新尝试，或使用邮箱验证码登录。",
  GOOGLE_STATE_INVALID: "这次 Google 登录已过期，请重新尝试。",
  GOOGLE_SCOPE_MISSING: "Google 没有提供登录所需的基本账号信息，请重新尝试。",
  GOOGLE_OFFLINE_ACCESS_MISSING: "Google 没有提供持续访问授权，请重新登录并同意授权。",
  GOOGLE_NOT_CONFIGURED: "Google 登录暂时不可用，请使用邮箱验证码登录。",
  GOOGLE_UNREACHABLE: "暂时连不上 Google，请稍后重试，或使用邮箱验证码登录。",
  GOOGLE_INVALID_RESPONSE: "暂时无法验证 Google 授权，请重新尝试。",
  GOOGLE_IDENTITY_INVALID: "暂时无法验证 Google 账号，请重新尝试。",
  GOOGLE_ACCOUNT_CONFLICT: "这个 Google 账号与当前账号不匹配，请退出后重试。",
  GOOGLE_LOGIN_REQUIRED: "请先登录，再连接 Google 账号。",
  RATE_LIMITED: "尝试次数有点多，请稍后重新登录。",
  NETWORK_ERROR: "暂时连不上 mewa，请检查网络后重试。",
};
const googleLoginError = (code: string) => Object.hasOwn(GOOGLE_LOGIN_ERRORS, code)
  ? t(GOOGLE_LOGIN_ERRORS[code]) : t("Google 登录没有完成，请重新尝试，或使用邮箱验证码登录。");

/** 从 OAuth 回跳 URL 解析结果；未知错误码收成统一失败，避免把内部码暴露给用户。 */
function googleLoginCallback() {
  const params = new URL(location.href).searchParams;
  const rawCode = params.get("google_login_error");
  const code = rawCode === null ? "" : Object.hasOwn(GOOGLE_LOGIN_ERRORS, rawCode) ? rawCode : "GOOGLE_LOGIN_FAILED";
  const login = params.get("google") === "login" && rawCode === null;
  let savedLink = false;
  try { savedLink = sessionStorage.getItem(GOOGLE_LINK_STORAGE) === "1"; } catch { /* 无存储时仍可当场走关联流程。 */ }
  return { login, code, error: rawCode === null ? "" : googleLoginError(code), linkRequired: !login && (code === "ACCOUNT_LINK_REQUIRED" || savedLink) };
}
function saveGoogleLink(required: boolean) {
  try { if (required) sessionStorage.setItem(GOOGLE_LINK_STORAGE, "1"); else sessionStorage.removeItem(GOOGLE_LINK_STORAGE); } catch { /* 无法持久化时，刷新后可能丢失关联进度。 */ }
}

/** 刷新后恢复「已发验证码」步骤。只存挑战元数据，绝不存验证码本身。 */
function savedChallenge(): { account: string; challenge: Challenge } | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CHALLENGE_STORAGE) || 'null');
    const identity = parseLoginAccount(saved?.account ?? saved?.email);
    if (identity
      && typeof saved.challengeId === 'string' && saved.challengeId.length <= 256
      && Number.isFinite(saved.expiresAt) && Number.isFinite(saved.resendAt)
      && saved.expiresAt > Date.now() - 86_400_000 && saved.expiresAt < Date.now() + 86_400_000) {
      return { account: identity.value, challenge: { challengeId: saved.challengeId, expiresAt: saved.expiresAt, resendAt: saved.resendAt } };
    }
    sessionStorage.removeItem(CHALLENGE_STORAGE);
  } catch { /* 无存储时仍可当场发码、校验。 */ }
  return null;
}
function saveChallenge(account?: string, challenge?: Challenge) {
  try { if (account && challenge) sessionStorage.setItem(CHALLENGE_STORAGE, JSON.stringify({ account, ...challenge })); else sessionStorage.removeItem(CHALLENGE_STORAGE); } catch { /* 无法记住挑战时，当前页流程仍可用。 */ }
}

/** 换账号或退出时清掉本账号的引导草稿和聊天草稿，避免串到下一个登录者。 */
function clearAccountDrafts(actorId: string) {
  try {
    sessionStorage.removeItem(`mewa-onboarding-v1:${actorId}`);
    const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i));
    for (const key of keys) {
      if (!key?.startsWith("mewa-draft-v1:")) continue;
      try { if (JSON.parse(key.slice("mewa-draft-v1:".length))[0] === actorId) sessionStorage.removeItem(key); } catch { /* 无关或损坏的条目保持不动。 */ }
    }
  } catch { /* 浏览器可能禁用存储。 */ }
}

function AuthShell({ children, compact = false, busy = false }: { children: ReactNode; compact?: boolean; busy?: boolean }) {
  useLocale();
  return <main className="auth-screen">
    <a className="auth-brand" href="/" aria-label={t("mewa 首页")}><img src="/brand/logo.svg" alt="mewa" width="130" height="21" /></a>
    <section className={`auth-card ${compact ? "auth-card-wide" : ""} ${busy ? "auth-card-skeleton" : ""}`} aria-busy={busy}>{children}</section>
    <footer className="auth-footer"><nav aria-label={t("网站资料")}><a href="/about.html">{t("关于 mewa")}</a><a href="/privacy.html">{t("隐私说明")}</a><a href="/terms.html">{t("服务协议")}</a></nav><span>by xiaotongyu.com</span></footer>
  </main>;
}

export default function AuthGate() {
  useLocale();
  const [invitation, setInvitation] = useState(readInvitation);
  const [googleCallback, setGoogleCallback] = useState(googleLoginCallback);
  /** OAuth 成功回跳后，等 /auth/session 确认 Cookie 会话再清掉回调状态。 */
  const googleLoginPending = useRef(googleCallback.login);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sessionRef = useRef(session);
  sessionRef.current = session;
  /** 丢弃过期的会话请求，避免慢响应覆盖更新的登录结果。 */
  const sequence = useRef(0);
  const sessionRequest = useRef<AbortController | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const checkSession = useCallback(async () => {
    const current = ++sequence.current;
    // A newer cookie observation must not join a request sent with the old
    // cookie. Cancelling its last consumer evicts that in-flight cache entry.
    sessionRequest.current?.abort();
    const controller = new AbortController(); sessionRequest.current = controller;
    setLoading(true); setError("");
    try {
      const next = await request<AuthSession>("/auth/session", undefined, 'GET', { signal: controller.signal });
      if (current !== sequence.current) return;
      const previous = sessionRef.current?.user?.id;
      // Cookie 换成另一个账号时，先清掉上一个账号留在本标签的草稿。
      if (previous && previous !== next.user?.id) clearAccountDrafts(previous);
      setSession(next);
      if (googleLoginPending.current && next.user) {
        googleLoginPending.current = false;
        saveGoogleLink(false);
        setGoogleCallback({ login: false, code: "", error: "", linkRequired: false });
        saveChallenge();
        setNotice("");
        channelRef.current?.postMessage({ kind: 'login' });
      }
    } catch (cause) { if (current === sequence.current) setError(userFacingError(cause, t("暂时打不开 mewa，请稍后再试。"))); }
    finally { if (current === sequence.current) setLoading(false); }
  }, []);
  useEffect(() => {
    void checkSession();
    let channel: BroadcastChannel | null = null;
    try { channel = new BroadcastChannel(CHANNEL); channelRef.current = channel; } catch { /* 无 BroadcastChannel 时，靠窗口聚焦再拉一次会话。 */ }
    const url = new URL(location.href);
    if (googleCallback.linkRequired) saveGoogleLink(true);
    // 回跳参数只用于首屏解析，立刻从地址栏拿掉，避免刷新重复处理。
    if (url.searchParams.get('google') === 'login' || url.searchParams.has('google_login_error')) {
      if (url.searchParams.get('google') === 'login') url.searchParams.delete('google');
      url.searchParams.delete('google_login_error');
      history.replaceState(history.state, '', url);
    }
    const expired = () => {
      const previous = sessionRef.current?.user?.id;
      if (previous) clearAccountDrafts(previous);
      setSession(null); setNotice(t("登录已过期，请重新登录。"));
      void checkSession();
    };
    if (channel) channel.onmessage = (event) => {
      if (!['login', 'logout'].includes(event.data?.kind)) return;
      saveChallenge();
      const previous = sessionRef.current?.user?.id;
      if (previous) clearAccountDrafts(previous);
      setSession(null);
      setNotice(event.data.kind === 'logout' ? t("你已在其他窗口退出。请重新登录。") : t("正在切换到已登录的账号…"));
      void checkSession();
    };
    const focused = () => { if (!channel && document.visibilityState === 'visible') void checkSession(); };
    // bfcache 恢复的页面可能带着过期 UI，需要重新问服务端。
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void checkSession(); };
    window.addEventListener(AUTH_REQUIRED_EVENT, expired);
    window.addEventListener('focus', focused);
    window.addEventListener('pageshow', restored);
    return () => { sequence.current++; sessionRequest.current?.abort(); channel?.close(); channelRef.current = null; window.removeEventListener(AUTH_REQUIRED_EVENT, expired); window.removeEventListener('focus', focused); window.removeEventListener('pageshow', restored); };
  }, [checkSession]);
  /** 邮箱验证或引导完成后写入会话，并通知其他标签页切到同一账号。 */
  const acceptSession = (next: AuthSession) => {
    ++sequence.current;
    sessionRequest.current?.abort();
    setSession(next); setLoading(false); setError(""); setNotice("");
    googleLoginPending.current = false;
    setGoogleCallback(current => ({ ...current, login: false, code: "", error: "" }));
    channelRef.current?.postMessage({ kind: 'login' });
  };
  const dismissGoogleCallback = () => {
    googleLoginPending.current = false;
    saveGoogleLink(false);
    setGoogleCallback({ login: false, code: "", error: "", linkRequired: false });
  };
  const logout = async () => {
    await request('/auth/logout', {});
    const previous = sessionRef.current?.user?.id;
    if (previous) clearAccountDrafts(previous);
    ++sequence.current;
    sessionRequest.current?.abort();
    setSession({ user: null, demo: false }); setLoading(false); setError(""); setNotice("");
    dismissGoogleCallback();
    // 演示模式的 ?as= 和当前会话深链不能带到下一个登录者。
    appRouter().updateQuery({ as: null });
    appRouter().navigate(chatRoute(), true);
    channelRef.current?.postMessage({ kind: 'logout' });
  };
  const invitationScreen = (ready: boolean) => invitation && <AuthShell><InvitationScreen
    key={`${invitation.token}:${session?.user?.id ?? "guest"}`} token={invitation.token} ready={ready} email={session?.user ? userAccount(session.user) : undefined}
    onBegin={() => { const next = { ...invitation, accepted: true }; saveInvitation(next); setInvitation(next); }}
    onDone={conversationId => { finishInvitation(conversationId); setInvitation(null); }}
    onCancel={() => { finishInvitation(); setInvitation(null); }} onSwitchAccount={logout}
  /></AuthShell>;
  // 下面按优先级分流：加载/故障 → 演示 → 未登录 → Google 关联/失败 → 未完成引导 → 主应用。
  if (loading) return <AppLoading />;
  if (error) return <AuthShell><div className="auth-symbol"><RefreshCw size={26} /></div><h1>{t("暂时打不开 mewa")}</h1><RequestError as="p" className="auth-description" message={t(error)} /><button className="auth-primary" onClick={() => void checkSession()}>{t("再试一次")}</button></AuthShell>;
  if (invitation && !invitation.accepted) return invitationScreen(false);
  if (session?.demo && !session.user && !googleCallback.error && !googleCallback.linkRequired) return <App actorId="me" demo />;
  if (!session?.user) return <AccountSignIn notice={t(notice)} googleError={googleCallback.error} onVerified={acceptSession} />;
  if (googleCallback.linkRequired && session.user.email) return <GoogleLinkAccount key={session.user.id} email={session.user.email} initialError={googleCallback.code === "ACCOUNT_LINK_REQUIRED" ? "" : googleCallback.error} onSkip={dismissGoogleCallback} />;
  if (googleCallback.error) return <AuthShell>
    <div className="auth-symbol"><UserRound size={26} /></div>
    <h1>{t("Google 登录没有完成")}</h1>
    <RequestError as="p" className="auth-description" message={googleCallback.error} />
    <button className="auth-primary" onClick={dismissGoogleCallback}>{t("继续使用当前账号")}</button>
    <p className="auth-help">{t("当前账号：")}<span className="auth-email">{userAccount(session.user)}</span></p>
  </AuthShell>;
  if (!session.user.onboarded) return <Onboarding key={session.user.id} user={session.user} onComplete={acceptSession} onLogout={logout} />;
  if (invitation) return invitationScreen(true);
  return <App key={session.user.id} actorId={session.user.id} email={userAccount(session.user)} demo={session.demo} onLogout={logout} />;
}

function GoogleLogo() {
  useLocale();
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 48 48" focusable="false">
    <path fill="#4285F4" d="M43.61 24.46c0-1.36-.12-2.66-.35-3.92H24v7.42h11a9.41 9.41 0 0 1-4.08 6.18v5.14h6.61c3.87-3.56 6.08-8.82 6.08-14.82Z" />
    <path fill="#34A853" d="M24 44c5.51 0 10.13-1.83 13.53-4.96l-6.61-5.14c-1.83 1.23-4.18 1.97-6.92 1.97-5.32 0-9.83-3.59-11.45-8.42H5.73v5.29A20 20 0 0 0 24 44Z" />
    <path fill="#FBBC05" d="M12.55 27.45A12 12 0 0 1 11.91 24c0-1.2.22-2.36.64-3.45v-5.29H5.73A20 20 0 0 0 4 24c0 3.23.77 6.28 1.73 8.74l6.82-5.29Z" />
    <path fill="#EA4335" d="M24 12.13c3 0 5.69 1.03 7.81 3.06l5.86-5.86A19.52 19.52 0 0 0 24 4 20 20 0 0 0 5.73 15.26l6.82 5.29c1.62-4.83 6.13-8.42 11.45-8.42Z" />
  </svg>;
}

/** 向 Google 要授权地址前校验 origin，避免被错误响应带到任意站点。 */
function GoogleSignInControls({ disabled = false, divider = false, required = false, onBegin, onFailure }: {
  disabled?: boolean; divider?: boolean; required?: boolean; onBegin: () => boolean; onFailure: (message: string) => void;
}) {
  useLocale();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    void request<GoogleLoginStatus>("/auth/google/status").then(status => {
      if (active) setEnabled(status.enabled === true);
    }).catch(() => { if (active) setEnabled(false); });
    return () => { active = false; };
  }, []);
  async function signIn() {
    if (lock.current || disabled || !enabled || !onBegin()) return;
    lock.current = true; setPending(true);
    try {
      const invitation = readInvitation();
      const next = await request<{ authorizationUrl: string }>("/auth/google/start", invitation && isInvitationToken(invitation.token) ? { invite: invitation.token } : {});
      const url = new URL(next.authorizationUrl);
      if (url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth") throw new Error("Invalid Google authorization URL");
      location.assign(url.href);
    } catch (cause) {
      lock.current = false; setPending(false);
      onFailure(googleLoginError(cause instanceof ApiRequestError ? cause.code || "" : ""));
    }
  }
  if (enabled === false) return required ? <p className="auth-notice" role="status">{t("Google 登录暂时不可用。你可以暂时使用邮箱登录，稍后再关联。")}</p> : null;
  return <Skeleton active={enabled === null}>
    <div className="auth-google" aria-busy={pending}>
      <button className="auth-google-button" type="button" disabled={disabled || pending} onClick={() => void signIn()}>
        {pending ? <><span className="auth-spinner" />{t("正在前往 Google…")}</> : <><GoogleLogo />{t("使用 Google 继续")}</>}
      </button>
    </div>
    {divider && <div className="auth-divider" aria-hidden="true" />}
  </Skeleton>;
}

/** 该邮箱已有账号：先邮箱验证，再补一次 Google 授权完成关联。 */
function GoogleLinkAccount({ email, initialError, onSkip }: { email: string; initialError: string; onSkip: () => void }) {
  useLocale();
  const [error, setError] = useState(initialError);
  const [pending, setPending] = useState(false);
  return <AuthShell>
    <img className="auth-logo-icon" src="/brand/icon.svg" alt="" width="80" height="32" />
    <h1>{t("关联 Google 账号")}</h1>
    <p className="auth-description">{t("邮箱已验证，继续使用 Google 完成账号关联。")}<br /><strong className="auth-email">{email}</strong></p>
    {error && <RequestError as="p" className="auth-notice auth-google-error" message={t(error)} />}
    <GoogleSignInControls required disabled={pending} onBegin={() => { setPending(true); setError(""); return true; }} onFailure={message => { setPending(false); setError(message); }} />
    <button className="auth-text-button auth-google-skip" type="button" disabled={pending} onClick={onSkip}>{t("暂时使用邮箱登录")}</button>
  </AuthShell>;
}

/** 手机号或邮箱验证码登录/注册。同一表单先填账号发码，再填 6 位数字校验。 */
function AccountSignIn({ notice, googleError: callbackError, onVerified }: { notice: string; googleError: string; onVerified: (session: AuthSession) => void }) {
  useLocale();
  const [restored] = useState(savedChallenge);
  const [account, setAccount] = useState(restored?.account || "");
  const [challenge, setChallenge] = useState<Challenge | null>(restored?.challenge || null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [googleError, setGoogleError] = useState(callbackError);
  const [pending, setPending] = useState<"send" | "verify" | "google" | null>(null);
  const [now, setNow] = useState(Date.now());
  const [blockedUntil, setBlockedUntil] = useState(0);
  const [blockedAccount, setBlockedAccount] = useState("");
  const lock = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /** 校验失败后等 pending 结束再聚焦验证码，避免和 disabled 输入框抢焦点。 */
  const restoreCodeFocus = useRef(false);
  useEffect(() => { inputRef.current?.focus(); }, [challenge?.challengeId]);
  useEffect(() => { if (!pending && restoreCodeFocus.current) { restoreCodeFocus.current = false; inputRef.current?.focus(); inputRef.current?.select(); } }, [pending]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  // 冷却取服务端 resendAt 与本地限流较大值；同一手机号的不同写法共享等待时间。
  const identity = parseLoginAccount(account);
  const phone = identity?.kind === "phone";
  const cooldown = Math.max(0, Math.ceil((Math.max(challenge ? new Date(challenge.resendAt).getTime() : 0, blockedAccount === (identity?.value ?? account.trim().toLowerCase()) ? blockedUntil : 0) - now) / 1000));
  const expired = !!challenge && new Date(challenge.expiresAt).getTime() <= now;
  async function sendCode(event?: FormEvent) {
    event?.preventDefault();
    if (lock.current || cooldown > 0) return;
    if (!identity) { setError(t("请输入有效的手机号（+86）或邮箱")); inputRef.current?.focus(); return; }
    const address = identity.value;
    lock.current = true; setPending("send"); setError(""); setGoogleError("");
    try { const next = await request<Challenge>("/auth/code", { account: address }); saveChallenge(address, next); setAccount(address); setChallenge(next); setBlockedAccount(address); setBlockedUntil(next.resendAt); setCode(""); setNow(Date.now()); }
    catch (cause) { setError(userFacingError(cause, t("验证码暂时没有发出，请稍后重新发送。"))); if (cause instanceof ApiRequestError && cause.retryAfter) { setBlockedAccount(address); setBlockedUntil(Date.now() + cause.retryAfter * 1000); } }
    finally { lock.current = false; setPending(null); }
  }
  async function verify(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !challenge || expired || code.length !== 6) return;
    lock.current = true; setPending("verify"); setError(""); setGoogleError("");
    try { const next = await request<AuthSession>("/auth/verify", { challengeId: challenge.challengeId, code }); saveChallenge(); onVerified(next); }
    catch (cause) {
      setError(userFacingError(cause, t("暂时无法验证，请稍后重新输入验证码。")));
      if (cause instanceof ApiRequestError && cause.code === 'CODE_EXPIRED') {
        const ended = { ...challenge, expiresAt: Date.now() - 1 };
        saveChallenge(account, ended); setChallenge(ended); setNow(Date.now());
      }
      restoreCodeFocus.current = true;
    }
    finally { lock.current = false; setPending(null); }
  }
  return <AuthShell>
    <img className="auth-logo-icon" src="/brand/icon.svg" alt="" width="80" height="32" />
    <h1>{challenge ? (phone ? t("查看你的短信") : t("查看你的邮箱")) : t("与 Mewa 一起，聊想更多")}</h1>
    <p className="auth-description">{challenge ? <>{t("验证码已发送至")}{" "}<strong className="auth-email">{phone ? `+86 ${account.slice(3)}` : account}</strong></> : <>{t("您的 AI伙伴 与 朋友社区")}</>}</p>
    {!challenge && notice && <p className="auth-notice" role="status">{t(notice)}</p>}
    {googleError && <RequestError as="p" className="auth-notice auth-google-error" message={t(googleError)} />}
    {!challenge && <GoogleSignInControls divider disabled={!!pending} onBegin={() => {
      if (lock.current) return false;
      lock.current = true; setPending("google"); setError(""); setGoogleError(""); return true;
    }} onFailure={message => { setGoogleError(message); lock.current = false; setPending(null); }} />}
    <form onSubmit={challenge ? verify : sendCode} aria-busy={!!pending}>
      <label className="auth-label" htmlFor="auth-input">{challenge ? (phone ? t("短信验证码") : t("邮箱验证码")) : t("账号")}</label>
      {challenge ? <label className="auth-code-field" htmlFor="auth-input" data-invalid={!!error && !isConnectionErrorMessage(error)}>
        <input ref={inputRef} key="code" className="auth-input auth-code" id="auth-input" type="text" inputMode="numeric" autoComplete="one-time-code" placeholder="000000" value={code} maxLength={6} required pattern="[0-9]{6}" aria-invalid={!!error && !isConnectionErrorMessage(error)} aria-describedby={error ? 'auth-error' : expired ? 'auth-expired' : undefined} disabled={!!pending} onChange={(event) => { setCode(event.target.value.replace(/\D/g, '').slice(0, 6)); setError(""); }} onPaste={(event) => { const digits = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6); if (digits) { event.preventDefault(); setCode(digits); setError(""); } }} />
      </label> : <input ref={inputRef} key="account" className="auth-input" id="auth-input" type="text" autoComplete="username" inputMode="text" placeholder={t("手机号（+86）或邮箱")} autoCapitalize="none" spellCheck={false} value={account} maxLength={254} required aria-invalid={!!error && !isConnectionErrorMessage(error)} aria-describedby={error ? 'auth-error' : undefined} disabled={!!pending} onChange={(event) => { setAccount(event.target.value); setError(""); }} />}
      {error && <RequestError as="p" className="auth-error" id="auth-error" message={t(error)} />}
      {expired && !error && <p className="auth-error" id="auth-expired" role="status">{t("验证码已过期，请重新发送并使用最新的验证码。")}</p>}
      <button className="auth-primary" type="submit" disabled={!!pending || (challenge ? code.length !== 6 || expired : !account.trim() || cooldown > 0)}>{pending === "send" || pending === "verify" ? <><span className="auth-spinner" />{pending === "send" ? t("正在发送验证码…") : t("正在验证账号…")}</> : challenge ? <>{t("验证并继续")}<ArrowRight size={18} /></> : cooldown > 0 ? t("{0} 秒后可重试", { 0: cooldown }) : <>{t("继续")}<ArrowRight size={18} /></>}</button>
    </form>
    {challenge ? <div className="auth-code-footer">
      <div className="auth-code-actions">
        <button className="auth-text-button" disabled={!!pending} onClick={() => { saveChallenge(); setChallenge(null); setCode(""); setError(""); }}>{t("修改账号")}</button>
        <button className="auth-text-button" disabled={!!pending || cooldown > 0} onClick={() => void sendCode()}>{cooldown > 0 ? t("{0} 秒后重新发送", { 0: cooldown }) : t("重新发送验证码")}</button>
      </div>
    </div> : null}
  </AuthShell>;
}

/**
 * 新账号两步引导：自己的昵称/头像 → 专属伙伴外观。
 * 草稿按 user.id 隔离；旧版「从公共伙伴目录挑选」的 step 会落到资料步，避免恢复过期选项。
 */
function Onboarding({ user, onComplete, onLogout }: { user: AuthUser; onComplete: (session: AuthSession) => void; onLogout: () => Promise<void> }) {
  useLocale();
  const [saved] = useState<OnboardDraft | null>(() => {
    try {
      const draft = JSON.parse(sessionStorage.getItem(`mewa-onboarding-v1:${user.id}`) || 'null');
      if (typeof draft?.name !== 'string' || draft.name.length > 48 || typeof draft.avatar !== 'string' || draft.avatar.length > 2048) return null;
      const savedAgent = draft.agent;
      const agent = savedAgent && typeof savedAgent.name === 'string' && savedAgent.name.length <= 48
        && typeof savedAgent.avatar === 'string' && savedAgent.avatar.length <= 256
        && typeof savedAgent.bio === 'string' && savedAgent.bio.length <= 240
        && typeof savedAgent.soul === 'string' && savedAgent.soul.length <= 4000
        ? { name: savedAgent.name, avatar: savedAgent.avatar, avatarAppearance: isAvatarAppearance(savedAgent.avatarAppearance) ? savedAgent.avatarAppearance : { ...DEFAULT_AVATAR_APPEARANCE }, bio: savedAgent.bio, soul: savedAgent.soul } : null;
      const validName = Array.from(draft.name.trim().normalize("NFC")).length;
      // 保留本人草稿；旧的 companions 目录选择不恢复，只在昵称合法时进入伙伴步。
      return { name: draft.name, avatar: draft.avatar, agent, step: ['agent', 'companions'].includes(draft.step) && validName >= 2 && validName <= 24 ? 'agent' : 'profile' };
    } catch { return null; }
  });
  const [options, setOptions] = useState<OnboardOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [invalidField, setInvalidField] = useState<"name" | "agentName" | null>(null);
  const [step, setStep] = useState<"profile" | "agent">(saved?.step || "profile");
  const [name, setName] = useState(saved?.name ?? (["新朋友", "New friend"].includes(user.name) ? "" : user.name));
  const [avatar, setAvatar] = useState(saved?.avatar || "");
  const [agent, setAgent] = useState<CompanionDraft | null>(saved?.agent || null);
  const [pending, setPending] = useState<"save" | "logout" | "avatar" | null>(null);
  const lock = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const agentNameRef = useRef<HTMLSpanElement>(null);
  const previousAgentName = useRef("");
  const agentFormRef = useRef<HTMLFormElement>(null);
  const sequence = useRef(0);
  const nameLength = Array.from(name.trim().normalize("NFC")).length;
  const agentNameLength = Array.from((agent?.name || "").trim().normalize("NFC")).length;
  const validName = nameLength >= 2 && nameLength <= 24 && !/[\x00-\x1f\x7f]/.test(name);
  const validAgentName = agentNameLength >= 1 && agentNameLength <= 24 && !/[\x00-\x1f\x7f]/.test(agent?.name || "");
  const clearError = () => { setError(""); setInvalidField(null); };
  function updateAgent(patch: Partial<CompanionDraft>) {
    setAgent((current) => current ? { ...current, ...patch } : current);
    clearError();
  }
  function editAgentName() {
    const element = agentNameRef.current;
    if (!element) return;
    element.focus();
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  function confirmAgentName(value: string) {
    const normalized = value.trim().normalize("NFC");
    const length = Array.from(normalized).length;
    if (length < 1 || length > 24 || /[\x00-\x1f\x7f]/.test(value)) {
      setError(t("伙伴名字需要 1–24 个字，请调整后继续。"));
      setInvalidField("agentName");
      return false;
    }
    updateAgent({ name: normalized });
    return true;
  }
  async function loadOptions() {
    const current = ++sequence.current;
    setLoading(true); clearError();
    try {
      const next = await request<OnboardOptions>("/auth/options");
      if (current !== sequence.current) return;
      if (!next.agent || next.agent.kind !== "agent" || next.agent.ownerId !== user.id || !Array.isArray(next.avatars) || !next.avatars.length)
        throw new Error(t("资料暂时打不开，请重新加载。"));
      setOptions(next);
      setAvatar(next.avatar || next.avatars[0]);
      setAgent((previous) => ({
        name: previous?.name ?? next.agent.name,
        avatar: next.agent.avatar,
        avatarAppearance: previous?.avatarAppearance ?? (isAvatarAppearance(next.agent.avatarAppearance) ? next.agent.avatarAppearance : { ...DEFAULT_AVATAR_APPEARANCE }),
        bio: previous?.bio ?? next.agent.bio ?? "",
        soul: previous?.soul ?? next.agent.soul ?? "",
      }));
    } catch (cause) { if (current === sequence.current) setError(userFacingError(cause, t("资料暂时打不开，请重新加载。"))); }
    finally { if (current === sequence.current) setLoading(false); }
  }
  useEffect(() => { void loadOptions(); return () => { sequence.current++; }; }, []);
  useEffect(() => {
    try { sessionStorage.setItem(`mewa-onboarding-v1:${user.id}`, JSON.stringify({ version: 2, name, avatar, agent, step })); }
    catch { /* 草稿写失败不影响当场填写。 */ }
  }, [user.id, name, avatar, agent, step]);
  useEffect(() => {
    if (loading) return;
    if (step === 'profile') nameRef.current?.focus();
    else agentFormRef.current?.querySelector<HTMLInputElement>('.avatar-shape-choice input:checked')?.focus();
  }, [loading, step]);
  useLayoutEffect(() => {
    const element = agentNameRef.current;
    // contentEditable 不要整段替换文本节点，否则输入时会丢光标。
    if (element && element.textContent !== agent?.name) element.textContent = agent?.name || "";
  }, [agent?.name, step, loading]);
  function goToStep(target: "profile" | "agent") {
    if (lock.current || loading || !options || !agent || target === step) return;
    if (target === "agent") {
      if (!validName) { setError(t("昵称需要 2–24 个字，请调整后继续。")); setInvalidField("name"); nameRef.current?.focus(); return; }
      if (!avatar) { setError(t("请上传你的头像再继续。")); return; }
    }
    clearError(); setStep(target);
  }
  function next(event: FormEvent) {
    event.preventDefault();
    goToStep("agent");
  }
  async function finish(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !agent || !options) return;
    if (!validName || !avatar) { setStep("profile"); setError(t("请先确认你的昵称和头像。")); setInvalidField("name"); return; }
    if (!validAgentName) { setError(t("伙伴名字需要 1–24 个字，请调整后继续。")); setInvalidField("agentName"); agentNameRef.current?.focus(); return; }
    if (!isAvatarAppearance(agent.avatarAppearance)) { setError(t("请为伙伴选好形状和颜色。")); return; }
    if (agent.bio.length > 240 || agent.soul.length > 4000) { setError(t("介绍或个性内容太长，请精简后再试。")); return; }
    lock.current = true; setPending("save"); clearError();
    try {
      const next = await request<AuthSession>("/auth/onboard", {
        name: name.trim().normalize("NFC"), avatar,
        agent: { ...agent, name: agent.name.trim().normalize("NFC"), bio: agent.bio.trim(), soul: agent.soul.trim() },
      });
      try { sessionStorage.removeItem(`mewa-onboarding-v1:${user.id}`); } catch { /* 存储禁用时忽略。 */ }
      onComplete(next);
    } catch (cause) { setError(userFacingError(cause, t("资料暂时没能保存，请稍后再试。"))); }
    finally { lock.current = false; setPending(null); }
  }
  async function uploadAvatar(file: File) {
    if (lock.current) return;
    lock.current = true; setPending("avatar"); clearError();
    try {
      const image = await prepareAvatar(file);
      const result = await request<{ avatar: string }>("/auth/avatar", { image });
      setAvatar(result.avatar);
    } catch (cause) { setError(userFacingError(cause, t("头像暂时没能上传，请稍后再试。"))); }
    finally { lock.current = false; setPending(null); }
  }
  async function leave() {
    if (lock.current) return;
    lock.current = true; setPending("logout"); clearError();
    try { await onLogout(); }
    catch (cause) { setError(userFacingError(cause, t("暂时无法退出账号，请稍后再试。"))); }
    finally { lock.current = false; setPending(null); }
  }
  return <AuthShell compact busy={loading}>
    {loading && <span className="auth-visually-hidden" role="status">{t("正在准备你的资料…")}</span>}
    {step === 'agent' && loading && <div className="auth-agent-identity" aria-hidden="true">
      <div className="auth-agent-avatar-skeleton" />
      <div className="auth-agent-name"><span className="auth-agent-name-skeleton" /></div>
    </div>}
    {step === 'agent' && !loading && options && agent && <div className="auth-agent-identity">
      <BloubAvatar appearance={agent.avatarAppearance} size={144} label={t("伙伴外观预览")} />
      <div className="auth-agent-name"><div className="auth-agent-name-text">
        <span ref={agentNameRef} className="auth-agent-name-value" id="onboard-agent-name" role="textbox" aria-label={t("伙伴名字")} aria-multiline={false} aria-readonly={!!pending} aria-invalid={invalidField === "agentName"} aria-describedby={invalidField === "agentName" ? "onboard-error" : undefined} tabIndex={pending ? -1 : 0} contentEditable={pending ? false : "plaintext-only"} suppressContentEditableWarning spellCheck={false} onFocus={() => { previousAgentName.current = agent.name; clearError(); }} onInput={(event) => updateAgent({ name: event.currentTarget.textContent || "" })} onBlur={(event) => confirmAgentName(event.currentTarget.textContent || "")} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") { event.preventDefault(); if (confirmAgentName(event.currentTarget.textContent || "")) event.currentTarget.blur(); }
          if (event.key === "Escape") { event.preventDefault(); event.currentTarget.textContent = previousAgentName.current; updateAgent({ name: previousAgentName.current }); event.currentTarget.blur(); }
        }} />
        <button type="button" className="auth-agent-name-edit" aria-label={t("修改伙伴名字")} disabled={!!pending} onMouseDown={(event) => event.preventDefault()} onClick={editAgentName}><Pencil size={14} aria-hidden="true" /></button>
      </div></div>
    </div>}
    <h1 className={step === 'agent' ? "auth-visually-hidden" : undefined}>{step === 'profile' ? t("该怎么称呼你？") : t("你的专属 AI 伙伴")}</h1>
    <p className="auth-description">{step === 'profile' ? t("确认你的昵称和头像，也可以随时修改。") : t("你的专属AI伙伴")}</p>
    {!loading && (!options || !agent) ? <>
      <RequestError as="p" className="auth-error" message={t(error)} /><button className="auth-primary" disabled={!!pending} onClick={() => void loadOptions()}>{t("重新加载")}</button>
    </> : step === 'profile' ? <form onSubmit={next} aria-busy={loading || !!pending} inert={loading} aria-hidden={loading || undefined}>
      <fieldset className="auth-avatar-field" disabled={!!pending}>
        <legend className="auth-visually-hidden">{t("上传头像")}</legend>
        <input ref={avatarInputRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void uploadAvatar(file); }} />
        <button type="button" className="auth-avatar-upload" aria-label={t("上传头像")} aria-describedby="onboard-avatar-help" onClick={() => avatarInputRef.current?.click()}>
          <ProfileImage src={!loading && !options?.avatars.includes(avatar) ? avatar : undefined} alt={t("你的头像")} width="88" height="88"
            fallback={<span className="auth-avatar-placeholder" aria-hidden="true"><span>{nameInitial(name)}</span></span>} />
          <span className="auth-avatar-upload-badge">{pending === "avatar" ? <span className="auth-spinner" /> : <Camera size={16} />}</span>
        </button>
        <p id="onboard-avatar-help" className="auth-avatar-help" role="status">{pending === "avatar" ? t("正在上传…") : t("点击上传头像")}</p>
      </fieldset>
      <label className="auth-label" htmlFor="onboard-name">{t("你的昵称")}</label>
      <input ref={nameRef} className="auth-input" id="onboard-name" autoComplete="nickname" placeholder={t("大家会这样称呼你")} value={name} maxLength={48} disabled={!!pending} aria-invalid={invalidField === "name"} aria-describedby={invalidField === "name" ? "onboard-error" : undefined} onChange={(event) => { setName(event.target.value); clearError(); }} />
      {error && <RequestError as="p" className="auth-error" id="onboard-error" message={t(error)} />}
      <button className="auth-primary" type="submit" disabled={!!pending || !avatar || !validName}>{t("继续")}<ArrowRight size={18} /></button>
    </form> : <form ref={agentFormRef} id="onboard-agent-form" className="auth-agent-form" onSubmit={finish} aria-busy={loading || !!pending} inert={loading} aria-hidden={loading || undefined}>
      <AvatarAppearanceEditor value={agent?.avatarAppearance ?? DEFAULT_AVATAR_APPEARANCE} onChange={(avatarAppearance) => updateAgent({ avatarAppearance })} disabled={!!pending} showPreview={false} showLabel={false} />
      {error && <RequestError as="p" className="auth-error" id="onboard-error" message={t(error)} />}
      <button className="auth-primary" type="submit" disabled={loading || !!pending || !validAgentName || !isAvatarAppearance(agent?.avatarAppearance)}>{pending === "save" ? <><span className="auth-spinner" />{t("正在保存资料…")}</> : <>{t("进入 mewa")}<ArrowRight size={18} /></>}</button>
    </form>}
    <div className="auth-account">
      {step === "agent" && <button type="button" className="auth-text-button" disabled={!!pending || loading || !options || !agent} onClick={() => goToStep("profile")}>{t("返回")}</button>}
      <span title={userAccount(user)}>{userAccount(user)}</span>
      <button type="button" className="auth-text-button" disabled={!!pending} onClick={() => void leave()}>{pending === "logout" ? t("正在退出…") : t("更换账号")}</button>
    </div>
  </AuthShell>;
}
