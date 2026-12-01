import { timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const error = (status: number, code: string) => Response.json({ error: { code } }, { status, headers: { 'Cache-Control': 'no-store' } });

/** Fixed OpenAI inference endpoints only. Keys and prompts are never logged or
 * stored, and response bytes stream through without buffering or retrying. */
export async function proxyOpenAI(request: Request, secret: string | undefined, upstream: typeof fetch = fetch): Promise<Response> {
  if (!secret || secret.length < 32) return error(503, 'PROXY_NOT_CONFIGURED');
  const actual = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return error(401, 'UNAUTHORIZED');
  if (request.method !== 'POST') return error(405, 'METHOD_NOT_ALLOWED');
  const endpoint = request.headers.get('x-mewa-openai-endpoint');
  if (!['/v1/responses', '/v1/chat/completions'].includes(endpoint ?? '')) return error(400, 'ENDPOINT_NOT_ALLOWED');
  const key = request.headers.get('x-mewa-openai-key');
  if (!key || key.length > 512 || /\s/.test(key)) return error(400, 'INVALID_CREDENTIAL');
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return error(413, 'REQUEST_TOO_LARGE');
  let body: Record<string, unknown>;
  const reader = request.body?.getReader();
  if (!reader) return error(400, 'INVALID_REQUEST');
  try {
    let length = 0;
    const parts: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_BODY_BYTES) { await reader.cancel().catch(() => {}); return error(413, 'REQUEST_TOO_LARGE'); }
      parts.push(value);
    }
    body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!body || Array.isArray(body) || typeof body !== 'object' || typeof body.model !== 'string' || !body.model || body.stream !== true)
      return error(400, 'INVALID_REQUEST');
  } catch { return error(400, 'INVALID_REQUEST'); }
  finally { reader.releaseLock(); }
  try {
    const response = await upstream(`https://api.openai.com${endpoint}`, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...body, store: false }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(290_000)]),
    });
    const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    for (const name of ['content-type', 'retry-after', 'x-request-id']) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(response.body, { status: response.status, headers });
  } catch {
    return error(502, 'OPENAI_UPSTREAM_UNAVAILABLE');
  }
}
