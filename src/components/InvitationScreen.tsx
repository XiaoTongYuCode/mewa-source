import { RequestError } from "./ConnectionBanner";
import { Skeleton } from "./Skeleton";
import { useEffect, useRef, useState } from 'react';
import { UserRound } from 'lucide-react';
import { isInvitationToken, type InvitationPreview } from '../../invitation-types';
import { ApiRequestError, request, userFacingError } from '../lib/client';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';

/** Lives outside the app until login and both onboarding steps have completed. */
export function InvitationScreen({ token, ready, email, onBegin, onDone, onCancel, onSwitchAccount }: {
  token: string; ready: boolean; email?: string; onBegin: () => void;
  onDone: (conversationId: string) => void; onCancel: () => void; onSwitchAccount: () => Promise<void>;
}) {
  useLocale();
  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const callbacks = useRef({ onDone });
  callbacks.current = { onDone };
  useEffect(() => {
    let current = true;
    setBusy(true); setError('');
    void (async () => {
      try {
        if (!isInvitationToken(token)) throw new ApiRequestError(t('邀请链接已失效，请向朋友索取新链接。'), 410, 'INVITATION_EXPIRED');
        if (ready) {
          const result = await request<{ conversationId: string }>(`/invitations/${encodeURIComponent(token)}/accept`, {});
          if (current) callbacks.current.onDone(result.conversationId);
        } else {
          const result = await request<InvitationPreview>(`/invitations/${encodeURIComponent(token)}`);
          if (current) setPreview(result);
        }
      } catch (cause) { if (current) setError(userFacingError(cause, t('暂时打不开邀请，请重试。'))); }
      finally { if (current) setBusy(false); }
    })();
    return () => { current = false; };
  }, [token, ready, attempt]);
  return <>
    <Skeleton active={busy}>
    <img className="invitation-icon" src="/images/invitation-wave.webp" alt="" width={64} height={64} />
    <h1>{preview?.group ? t('加入 {0}', { 0: preview.group.name }) : t('朋友的邀请')}</h1>
    {(preview || busy) && <p className="auth-description">{preview?.group ? t('{0} 邀请你加入群聊，并成为朋友。', { 0: preview?.inviter.name ?? "朋友" }) : t('{0} 邀请你成为朋友。', { 0: preview?.inviter.name ?? "朋友" })}</p>}
    </Skeleton>
    {error && <RequestError as="p" className="form-error" message={t(error)} />}
    {!error && !ready && <Skeleton active={busy}><button className="auth-primary" onClick={onBegin}>{email ? t('接受邀请') : t('登录并接受邀请')}</button></Skeleton>}
    {!busy && error && <button className="auth-primary" onClick={() => setAttempt(a => a + 1)}>{t('再试一次')}</button>}
    {!ready && email && <p className="auth-help"><UserRound size={14} aria-hidden="true" /> {email} <button className="auth-text-button" onClick={() => { void onSwitchAccount().catch(cause => setError(userFacingError(cause, t('退出失败，请重试。')))); }}>{t('更换账号')}</button></p>}
    <button className="auth-text-button invitation-cancel" onClick={onCancel} disabled={ready && busy}>{t('暂不接受')}</button>
  </>;
}
