import { faviconProviders, websiteFaviconSources } from './website-icon';

type Icon = { source: string; release?: () => void };
type Loader = (path: string, index: 0 | 1) => Promise<Icon>;
export interface WebsiteFaviconSnapshot {
  source: string | null;
  sourceName: typeof faviconProviders[number] | 'initial';
  sourceIndex: 0 | 1 | 2;
  state: 'loading' | 'fallback' | 'loaded';
}

const missing: WebsiteFaviconSnapshot = { state: 'fallback', sourceName: 'initial', sourceIndex: 2, source: null };

async function loadLocalIcon(path: string): Promise<Icon> {
  const response = await fetch(path, {
    mode: 'same-origin', credentials: 'same-origin', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(30_000),
  });
  const image = await response.blob();
  if (!response.ok || !image.size || !image.type.startsWith('image/')) throw new Error('No icon');
  const source = URL.createObjectURL(image);
  return { source, release: () => URL.revokeObjectURL(source) };
}

class HostIcon {
  readonly subscribers = new Set<() => void>();
  readonly paths: string[];
  current: WebsiteFaviconSnapshot;
  pending = false;
  disposed = false;
  image?: Icon;

  constructor(host: string, readonly load: Loader) {
    this.paths = websiteFaviconSources(host);
    this.current = this.loading(0);
  }

  private loading(index: 0 | 1): WebsiteFaviconSnapshot {
    return { state: 'loading', sourceName: faviconProviders[index], sourceIndex: index, source: this.paths[index] };
  }

  private publish(snapshot: WebsiteFaviconSnapshot) {
    this.current = snapshot;
    for (const callback of this.subscribers) callback();
  }

  async probe(start: 0 | 1) {
    this.pending = true;
    try {
      for (const index of [0, 1] as const) {
        if (index < start || this.disposed) continue;
        const next = this.loading(index);
        this.publish(next);
        let image: Icon;
        try { image = await this.load(this.paths[index], index); }
        catch { continue; }
        if (this.disposed) image.release?.();
        else {
          this.image = image;
          this.publish({ ...next, source: image.source, state: 'loaded' });
        }
        return;
      }
      if (!this.disposed) this.publish(missing);
    } finally {
      this.pending = false;
    }
  }

  failed(source: string) {
    if (this.current.state !== 'loaded' || this.image?.source !== source) return;
    this.image.release?.();
    this.image = undefined;
    if (this.current.sourceIndex === 0) void this.probe(1);
    else this.publish(missing);
  }

  dispose() {
    this.disposed = true;
    this.image?.release?.();
    this.subscribers.clear();
  }
}

export function createWebsiteFaviconStore(load: Loader = loadLocalIcon) {
  const hosts = new Map<string, HostIcon>();
  function lookup(host: string) {
    const existing = hosts.get(host);
    if (existing) return existing;
    for (const [key, item] of hosts) {
      if (hosts.size < 256) break;
      if (!item.subscribers.size && !item.pending) {
        hosts.delete(key);
        item.dispose();
      }
    }
    const icon = new HostIcon(host, load);
    hosts.set(host, icon);
    return icon;
  }
  return {
    getSnapshot: (host: string | null) => host ? lookup(host).current : missing,
    subscribe(host: string | null, notify: () => void) {
      if (!host) return () => {};
      const entry = lookup(host);
      entry.subscribers.add(notify);
      if (!entry.pending && entry.current.state === 'loading') void entry.probe(0);
      return () => { entry.subscribers.delete(notify); };
    },
    reportRenderError(host: string | null, source: string) {
      if (host) hosts.get(host)?.failed(source);
    },
    reset() {
      for (const item of hosts.values()) item.dispose();
      hosts.clear();
    },
  };
}

export const websiteFaviconStore = createWebsiteFaviconStore();
