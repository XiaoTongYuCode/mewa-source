import type { ReactNode } from 'react';
import { WifiSlash } from '@phosphor-icons/react';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { isConnectionErrorMessage } from '../lib/connection-error';
import './connection-banner.css';

export function ConnectionBanner({ message, children, className = '', id }: { message: string; children?: ReactNode; className?: string; id?: string }) {
  useLocale();
  const copy = ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.', 'Network request failed'].includes(message)
    ? t('暂时连不上 mewa，请检查网络后重试。') : t(message);
  return <div id={id} className={`connection-banner ${className}`} role="status"><WifiSlash size={16} aria-hidden="true" /><span>{copy}</span>{children}</div>;
}

/** Keep normal form/API errors in place; connection failures share the chat banner. */
export function RequestError({ message, className, id, children, icon, as: Tag = 'div' }: {
  message: string; className?: string; id?: string; children?: ReactNode; icon?: ReactNode; as?: 'div' | 'p';
}) {
  useLocale();
  if (isConnectionErrorMessage(message)) return <ConnectionBanner message={message} id={id} className="request-connection-banner">{children}</ConnectionBanner>;
  return <Tag id={id} className={className} role="alert">{icon}<span>{t(message)}</span>{children}</Tag>;
}
