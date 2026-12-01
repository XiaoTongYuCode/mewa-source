type Provider = 'cravatar' | 'favicon-im';
type Image = { type: string; buffer: ArrayBuffer };
const maxBytes = 256 * 1024;
const lifetime = (image: Image | null) => image ? 86400 : 300;

function responseFor(image: Image | null) {
  const headers = new Headers({
    'Cache-Control': `private, max-age=${lifetime(image)}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
  });
  if (image) headers.set('Content-Type', image.type);
  return new Response(image?.buffer, { status: image ? 200 : 204, headers });
}

async function readIcon(response: Response, provider: Provider): Promise<Image | null> {
  const type = response.headers.get('content-type');
  if (!response.ok || !response.body || !type?.toLowerCase().startsWith('image/')) return null;
  if (provider === 'cravatar' && (response.headers.get('x-favicon-state') !== 'ready' || response.headers.has('x-favicon-fallback'))) return null;
  if (Number(response.headers.get('content-length')) > maxBytes) return null;
  let total = 0;
  const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, stream) {
      total += chunk.byteLength;
      if (total > maxBytes) stream.error(new RangeError('Icon exceeds size limit'));
      else stream.enqueue(chunk);
    },
  }));
  const buffer = await new Response(limited).arrayBuffer();
  return buffer.byteLength ? { type, buffer } : null;
}

export function createWebsiteFaviconHandler(fetchImage: typeof fetch = fetch) {
  type Entry = { expires: number; result: Promise<Image | null> };
  const entries = new Map<string, Entry>();
  const retryAt = new Map<Provider, number>();
  const queue: Array<() => void> = [];
  let slots = 8;

  async function lookup(host: string, provider: Provider): Promise<Image | null> {
    if (slots) slots--;
    else await new Promise<void>(resume => queue.push(resume));
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 6_000);
    try {
      if ((retryAt.get(provider) ?? 0) > Date.now()) return null;
      const target = provider === 'cravatar'
        ? `https://cn.cravatar.com/favicon/api/index.php?url=${host}`
        : `https://a.favicon.im/${host}?larger=true&throw-error-on-404=true`;
      const reply = await fetchImage(target, { redirect: 'error', credentials: 'omit', signal: stop.signal });
      if (reply.status === 429 || reply.status >= 500) {
        const header = reply.headers.get('retry-after') || '';
        const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
        retryAt.set(provider, Date.now() + Math.max(60_000, Math.min(300_000, delay || 0)));
      }
      return await readIcon(reply, provider);
    } catch (error) {
      if (!(error instanceof RangeError)) retryAt.set(provider, Date.now() + 60_000);
      return null;
    } finally {
      clearTimeout(timer);
      stop.abort();
      const resume = queue.shift();
      if (resume) resume();
      else slots++;
    }
  }

  return async (request: Request) => {
    const query = new URL(request.url).searchParams;
    const host = (query.get('hostname') ?? '').toLowerCase();
    const provider = query.get('provider');
    const labels = host.split('.');
    const validHost = host.length <= 253 && /^[a-z]{2,63}$/.test(labels.at(-1)!) && labels.length > 1
      && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    if (request.method !== 'GET' || !validHost || (provider !== 'cravatar' && provider !== 'favicon-im')) {
      return new Response(null, { status: 204 });
    }
    const key = provider + '/' + host;
    const cached = entries.get(key);
    if (cached && cached.expires > Date.now()) return responseFor(await cached.result);
    entries.delete(key);
    if (entries.size >= 256) {
      for (const [old, entry] of entries) {
        if (Number.isFinite(entry.expires)) { entries.delete(old); break; }
      }
      if (entries.size >= 256) return responseFor(null);
    }
    const entry: Entry = { expires: Infinity, result: lookup(host, provider) };
    entries.set(key, entry);
    const icon = await entry.result;
    entry.expires = Date.now() + 1000 * lifetime(icon);
    return responseFor(icon);
  };
}
