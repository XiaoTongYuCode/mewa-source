import { RequestError } from "./ConnectionBanner";
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarBlank, CheckCircle, EnvelopeSimple } from '@phosphor-icons/react';
import { ApiRequestError, isQueryCancelled, request, userFacingError } from '../lib/client';
import { pollWhenVisible } from '../lib/query-cache-polling';
import './google-authorization-prompt.css';

interface PromptProps { conversationId: string; viewerId: string; agentId?: string; onContinue: () => Promise<void> }
type Capability = 'mail.read' | 'calendar.read' | 'calendar.freebusy' | 'mail.write' | 'calendar.write';
interface AuthorizationRequest {
  id: string; capability: Capability; label: string; reason: string; status: 'pending' | 'completed' | 'rejected';
  expiresAt: string; createdAt?: string; conversationId?: string;
}
interface AuthorizationSnapshot { requests: AuthorizationRequest[]; enabled?: boolean }
const ROOT = '/agent-platform/google/authorization-requests';
const LABELS: Record<Capability, string> = {
  'mail.read': '授权读取邮件', 'calendar.read': '授权读取日历', 'calendar.freebusy': '授权查询忙闲',
  'mail.write': '授权发送邮件', 'calendar.write': '授权修改日历',
};
const CALLBACK_ERRORS: Record<string, string> = {
  GOOGLE_CONSENT_DENIED: 'Google 授权没有完成，你可以重新授权。',
  GOOGLE_STATE_INVALID: '这次 Google 授权已过期，请重新尝试。',
  GOOGLE_SCOPE_MISSING: 'Google 没有提供这项权限，请重新授权。',
  GOOGLE_OFFLINE_ACCESS_MISSING: 'Google 没有提供持续访问授权，请重新尝试。',
  GOOGLE_ACCOUNT_CONFLICT: '请使用当前账号关联的 Google 账号完成授权。',
  GOOGLE_IDENTITY_INVALID: '暂时无法验证 Google 账号，请重新尝试。',
  GOOGLE_UNREACHABLE: '暂时连不上 Google，请稍后重试。',
  GOOGLE_INVALID_RESPONSE: '暂时无法验证 Google 授权，请重新尝试。',
  GOOGLE_NOT_CONFIGURED: 'Google 授权暂时不可用，请稍后重试。',
  GOOGLE_AUTHORIZATION_REQUEST_INVALID: '这次授权请求已过期，请让伙伴重新发起。',
  GOOGLE_AUTHORIZATION_REQUEST_NOT_FOUND: '这次授权请求已失效，请让伙伴重新发起。',
  GOOGLE_AUTH_EXPIRED: '当前登录已过期，请重新登录后授权。',
  GOOGLE_PRIVATE_CHAT_REQUIRED: '请在你和伙伴共同参与的聊天中完成这次授权。',
  GOOGLE_PRIVATE_CHAT_UNAVAILABLE: '这段聊天暂时不可用，请重新打开后授权。',
  GOOGLE_HTTP_401: 'Google 授权已失效，请重新授权。',
  GOOGLE_HTTP_403: 'Google 没有提供这项权限，请重新授权。',
  GOOGLE_HTTP_500: 'Google 暂时无法完成授权，请稍后重试。',
  GOOGLE_INTERNAL_ERROR: 'Google 授权暂时没有完成，请稍后重试。',
  GOOGLE_REQUEST_INVALID: '这次授权请求已过期，请让伙伴重新发起。',
};
function callbackError(conversationId: string) {
  const params = new URL(location.href).searchParams;
  if (params.get('conversation') !== conversationId || !params.has('google_authorization_error')) return '';
  const code = params.get('google_authorization_error') || '';
  return Object.hasOwn(CALLBACK_ERRORS, code) ? t(CALLBACK_ERRORS[code]) : t("Google 授权没有完成，请重新尝试。");
}
function readContinued(key: string) {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || '[]');
    return new Set<string>(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length <= 128).slice(-100) : []);
  } catch { return new Set<string>(); }
}
function unavailable(cause: unknown) {
  return cause instanceof ApiRequestError && (cause.status === 503 || cause.code === 'PLATFORM_DISABLED' || cause.code === 'AGENT_PLATFORM_DISABLED');
}
function validRequests(value: unknown, conversationId: string): AuthorizationRequest[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is AuthorizationRequest => Boolean(item && typeof item === 'object'
    && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128 && typeof item.capability === 'string' && Object.hasOwn(LABELS, item.capability)
    && ['pending', 'completed', 'rejected'].includes(item.status) && typeof item.expiresAt === 'string' && Number.isFinite(Date.parse(item.expiresAt))
    && (!item.conversationId || item.conversationId === conversationId)))
    .map(item => ({ ...item, label: typeof item.label === 'string' ? item.label.slice(0, 120) : '', reason: typeof item.reason === 'string' ? item.reason.slice(0, 1000) : '', createdAt: typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt)) ? item.createdAt : undefined }));
}

// Changing either identity remounts the complete state before rendering any account data.
export function GoogleAuthorizationPrompt(props: PromptProps) {
  useLocale();
  return <ScopedGoogleAuthorizationPrompt key={JSON.stringify([props.viewerId, props.agentId, props.conversationId])} {...props} />;
}

function ScopedGoogleAuthorizationPrompt({ conversationId, viewerId, agentId, onContinue }: PromptProps) {
  useLocale();
  const storageKey = `mewa-google-authorization-continued-v1:${JSON.stringify([viewerId, conversationId])}`;
  const [continued, setContinued] = useState(() => readContinued(storageKey));
  const [rejected, setRejected] = useState(() => new Set<string>());
  const [requests, setRequests] = useState<AuthorizationRequest[]>([]);
  const [callbackMessage, setCallbackMessage] = useState(() => callbackError(conversationId));
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<'connect' | 'reject' | 'continue' | ''>('');
  const [disabled, setDisabled] = useState(false);
  const [now, setNow] = useState(Date.now());
  const alive = useRef(false), generation = useRef(0), fetching = useRef<number | null>(null), mutation = useRef(false);
  const controller = useRef<AbortController | null>(null), interval = useRef(15_000);
  interval.current = disabled ? 60_000 : requests.some(item => item.status === 'pending' && Date.parse(item.expiresAt) > Date.now()) ? 4000 : 15_000;
  const path = `${ROOT}?conversationId=${encodeURIComponent(conversationId)}&actorId=${encodeURIComponent(viewerId)}${agentId ? `&agentId=${encodeURIComponent(agentId)}` : ""}`;
  const refresh = useCallback(async () => {
    if (!alive.current || fetching.current === generation.current || mutation.current) return;
    const token = generation.current; fetching.current = token;
    try {
      const result = await request<AuthorizationSnapshot>(path, undefined, 'GET', { signal: controller.current?.signal });
      if (!alive.current || token !== generation.current) return;
      const next = result.enabled === false ? [] : validRequests(result.requests, conversationId);
      interval.current = result.enabled === false ? 60_000 : next.some(item => item.status === 'pending' && Date.parse(item.expiresAt) > Date.now()) ? 4000 : 15_000;
      setDisabled(result.enabled === false);
      setRequests(next);
      setLoadError(''); setNow(Date.now());
    } catch (cause) {
      if (!alive.current || token !== generation.current || isQueryCancelled(cause)) return;
      if (unavailable(cause)) { interval.current = 60_000; setDisabled(true); setRequests([]); setError(''); setLoadError(''); }
      else setLoadError(userFacingError(cause, t("授权状态暂时无法加载，请稍后重试。")));
    } finally { if (fetching.current === token) fetching.current = null; }
  }, [path, conversationId]);
  useEffect(() => {
    alive.current = true; controller.current = new AbortController();
    const url = new URL(location.href);
    if (url.searchParams.get('conversation') === conversationId && url.searchParams.has('google_authorization_error')) {
      url.searchParams.delete('google_authorization_error');
      history.replaceState(history.state, '', url);
    }
    const stop = pollWhenVisible(() => { setNow(Date.now()); return refresh(); }, () => interval.current);
    return () => { alive.current = false; generation.current++; controller.current?.abort(); stop(); };
  }, [conversationId, refresh]);
  const current = requests.filter(item => !rejected.has(item.id) && !continued.has(item.id) && (item.status === 'completed' || Date.parse(item.expiresAt) > now))
    .sort((a, b) => Date.parse(b.createdAt || b.expiresAt) - Date.parse(a.createdAt || a.expiresAt));
  const selected = current.find(item => item.status === 'pending') || current.find(item => item.status === 'completed');
  async function act(kind: 'connect' | 'reject' | 'continue') {
    if (!selected || !alive.current || mutation.current) return;
    const id = selected.id;
    mutation.current = true; generation.current++; setBusy(kind); setError(''); setLoadError(''); setCallbackMessage('');
    try {
      if (kind === 'continue') {
        await onContinue();
        if (!alive.current) return;
        const next = new Set([...continued, id]);
        try { sessionStorage.setItem(storageKey, JSON.stringify([...next].slice(-100))); } catch { /* The current view still remembers completed continuations. */ }
        setContinued(next);
      } else if (kind === 'reject') {
        await request(`${ROOT}/${encodeURIComponent(id)}/reject`, { actorId: viewerId });
        if (alive.current) setRejected(previous => new Set([...previous, id]));
      } else {
        const result = await request<{ authorizationUrl: string }>(`${ROOT}/${encodeURIComponent(id)}/connect`, { actorId: viewerId, all: true });
        if (!alive.current) return;
        const url = new URL(result.authorizationUrl);
        if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') throw new Error('Invalid Google authorization URL');
        location.assign(url.href);
      }
    } catch (cause) {
      if (alive.current) {
        if (unavailable(cause)) { setDisabled(true); setRequests([]); setError(''); setLoadError(''); }
        else setError(userFacingError(cause, kind === 'continue' ? t("暂时没能继续任务，请重新尝试。") : t("Google 授权操作没有完成，请重新尝试。")));
      }
    } finally {
      mutation.current = false;
      if (alive.current) { setBusy(''); void refresh(); }
    }
  }
  if (disabled || (!selected && !callbackMessage && !error)) return null;
  if (!selected) return <div className="google-authorization-prompt"><RequestError as="p" className="google-authorization-error" message={error || callbackMessage} /><button type="button" onClick={() => { setError(''); setCallbackMessage(''); }}>{t("关闭")}</button></div>;
  const completed = selected.status === 'completed', mail = selected.capability.startsWith('mail.');
  return <section className="google-authorization-prompt" aria-label={completed ? t("Google 已授权") : t("Google 授权请求")} aria-busy={!!busy}>
    <div className="google-authorization-heading">{completed ? <CheckCircle size={19} aria-hidden="true" /> : mail ? <EnvelopeSimple size={19} aria-hidden="true" /> : <CalendarBlank size={19} aria-hidden="true" />}<strong>{completed ? t("Google 已授权") : t("连接 Google")}</strong></div>
    {!completed && <p className="google-authorization-reason">{selected.reason || t("伙伴需要{0}来完成刚才的任务。", { 0: t(LABELS[selected.capability].replace('授权', '')) })}</p>}
    {!completed && <div className="google-authorization-disclosure">
      <p>{t("授权后，任务所需的邮件或日历内容主要由 OpenAI 官方 API 处理，也可能交由 DeepSeek 官方 API 处理，并保存在聊天、任务及工具结果中。OpenAI API 默认不将数据用于模型训练；DeepSeek 适用其数据使用规则，可能涉及服务改进或训练。")}</p>
      <p>{t("此次将一起授权读取邮件、发送邮件、读取与修改日历及查询忙闲。发送邮件和修改日程仍需逐项确认。断开连接不会自动删除历史数据。你也可以选择暂不授权。")}</p>
      <a href="/privacy.html#google" target="_blank" rel="noopener noreferrer">{t("查看 Google 数据使用与删除说明")}</a>
    </div>}
    {(error || callbackMessage || loadError) && <RequestError as="p" className="google-authorization-error" message={t(error || callbackMessage || loadError)} />}
    <div className="google-authorization-actions">
      {completed ? <button className="primary" type="button" disabled={!!busy} onClick={() => void act('continue')}>{busy === 'continue' ? t("正在继续…") : t("继续刚才的任务")}</button> : <>
        <button type="button" disabled={!!busy} onClick={() => void act('reject')}>{busy === 'reject' ? t("正在取消…") : t("暂不授权")}</button>
        <button className="primary" type="button" disabled={!!busy} onClick={() => void act('connect')}>{busy === 'connect' ? t("正在前往 Google…") : t("连接 Google")}</button>
      </>}
    </div>
  </section>;
}
