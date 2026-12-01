import { useMemo, useSyncExternalStore } from 'react';
import { normalizeWebsiteHostname } from '../lib/website-icon';
import { websiteFaviconStore } from '../lib/website-favicon-store';
import { SkeletonValue } from './Skeleton';
import './website-icon.css';

type Props = { website: string; label: string; className?: string };

export function WebsiteIcon({ website, label, className = '' }: Props) {
  const host = normalizeWebsiteHostname(website);
  const binding = useMemo(() => ({
    subscribe: (notify: () => void) => websiteFaviconStore.subscribe(host, notify),
    read: () => websiteFaviconStore.getSnapshot(host),
  }), [host]);
  const { state, source, sourceName } = useSyncExternalStore(binding.subscribe, binding.read, binding.read);
  let content;
  if (state === 'loading') {
    content = <SkeletonValue><span className="website-icon-placeholder" /></SkeletonValue>;
  } else if (source && state === 'loaded') {
    content = <img src={source} alt="" className="website-icon-image" loading="lazy" decoding="async"
      referrerPolicy="no-referrer" onError={() => websiteFaviconStore.reportRenderError(host, source)} />;
  } else {
    const [initial = '?'] = label.trim();
    content = <span className="website-icon-initial">{initial.toLocaleUpperCase()}</span>;
  }
  return <span aria-hidden="true" className={`website-icon is-${state} ${className}`}
    data-website-icon-state={state} data-website-icon-source={sourceName}>{content}</span>;
}
