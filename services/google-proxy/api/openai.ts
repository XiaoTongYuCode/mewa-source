import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { proxyOpenAI } from '../lib/openai.js';

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const header = (name: string) => typeof req.headers[name] === 'string' ? req.headers[name] as string : '';
  const request = new Request('https://mewa.invalid/api/openai', {
    method: 'POST', signal: controller.signal,
    body: typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}),
    headers: { authorization: header('authorization'), 'x-mewa-openai-key': header('x-mewa-openai-key'),
      'x-mewa-openai-endpoint': header('x-mewa-openai-endpoint') },
  });
  const result = await proxyOpenAI(request, process.env.MEWA_OPENAI_PROXY_SECRET);
  res.statusCode = result.status;
  result.headers.forEach((value, name) => res.setHeader(name, value));
  res.flushHeaders();
  if (!result.body) { res.end(); return; }
  try { await pipeline(Readable.fromWeb(result.body as import('node:stream/web').ReadableStream), res); }
  catch {
    // Disconnects terminate upstream work. Never log request headers or bodies.
    controller.abort();
    if (!res.destroyed) res.destroy();
  }
}
