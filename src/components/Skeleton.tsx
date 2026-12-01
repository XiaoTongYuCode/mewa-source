import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import './skeleton.css';

/** Keep the real component tree in flow; only its paint changes while loading.
 * Placeholder data belongs to the view, never to request state or mutations. */
export function Skeleton({ active = true, children }: { active?: boolean; children: ReactNode }) {
  return <div className="skeleton-region" aria-busy={active}>
    {active && <span className="skeleton-announcement" role="status">{t('加载中…')}</span>}
    <div className={active ? 'skeleton-content' : 'skeleton-ready'} inert={active} aria-hidden={active || undefined}>{children}</div>
  </div>;
}

/** For a single inline value whose surrounding layout is already available. */
export function SkeletonValue({ children, active = true }: { children: ReactNode; active?: boolean }) {
  return <span className={`skeleton-value-slot${active ? ' skeleton-value' : ''}`} aria-hidden={active || undefined}>{children}</span>;
}
