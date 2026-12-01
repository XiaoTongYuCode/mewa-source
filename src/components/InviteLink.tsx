import { RequestError } from "./ConnectionBanner";
import { useEffect, useRef, useState } from 'react';
import { Copy, Link, Check } from 'lucide-react';
import { request, userFacingError } from '../lib/client';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';

export function InviteLink({ conversationId }: { conversationId?: string }) {
  useLocale();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (url) input.current?.focus(); }, [url]);
  async function create() {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try {
      const result = await request<{ path: string }>('/invitations', conversationId ? { conversationId } : {});
      setUrl(new URL(result.path, location.origin).href);
    } catch (cause) { setError(userFacingError(cause, t('暂时无法生成链接，请重试。'))); }
    finally { lock.current = false; setBusy(false); }
  }
  async function copy() {
    setError(''); setCopied(false);
    try { await navigator.clipboard.writeText(url); setCopied(true); }
    catch { input.current?.focus(); input.current?.select(); setError(t('请复制上方链接。')); }
  }
  return <div className="invite-link-section" aria-busy={busy}>
    <div className="invite-link-controls">
      {url ? <>
        <input ref={input} aria-label={t('邀请链接')} title={url} value={url} readOnly onFocus={event => event.currentTarget.select()} />
        <button type="button" className="button secondary" onClick={() => void copy()}>{copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}{copied ? t('已复制') : t('复制链接')}</button>
      </> : <>
        <span className="invite-link-label"><Link size={16} aria-hidden="true" />{t('链接邀请')}</span>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void create()}>{busy ? t('生成中…') : t('生成链接')}</button>
      </>}
    </div>
    {error && <RequestError as="p" className="form-error" message={t(error)} />}
    {copied && <span className="auth-visually-hidden" role="status">{t('邀请链接已复制')}</span>}
  </div>;
}
