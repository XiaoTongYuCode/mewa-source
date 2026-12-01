import { Component, Suspense, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { AppLoading } from './AppLoading';
import { RequestError } from './ConnectionBanner';
import './deferred-content.css';

type Props = { children: ReactNode; onClose?: () => void; inline?: boolean; fallback?: ReactNode };
const container = ({ inline, onClose }: Pick<Props, 'inline' | 'onClose'>) => inline ? 'setting-row' : onClose ? 'agent-details-panel' : 'social-view';

class LoadBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <section className={`${container(this.props)} deferred-content`}>
      {this.props.onClose && <ClosePanel onClose={this.props.onClose} />}
      <RequestError className="deferred-content-error" message={t('暂时打不开 mewa，请稍后再试。')}>
        <button type="button" className="button secondary" onClick={() => window.location.reload()}>{t('再试一次')}</button>
      </RequestError>
    </section>;
  }
}

function ClosePanel({ onClose }: { onClose(): void }) {
  return <div className="agent-detail-topbar"><button type="button" className="agent-detail-icon" aria-label={t('关闭伙伴详情')} onClick={onClose}><X size={20} /></button></div>;
}

/** Keep navigation and account ownership outside the deferred page boundary. */
export function DeferredContent({ children, onClose, inline, fallback: customFallback }: Props) {
  useLocale();
  const fallback = customFallback ?? <section className={`${container({ onClose, inline })} deferred-content`} role="status" aria-label={t('加载中…')}>
    {onClose && <ClosePanel onClose={onClose} />}
    {inline ? t('加载中…') : <AppLoading />}
  </section>;
  return <LoadBoundary onClose={onClose} inline={inline}><Suspense fallback={fallback}>{children}</Suspense></LoadBoundary>;
}
