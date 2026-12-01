import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = new URL('../../public/', import.meta.url);
const output = new URL('./.output/', import.meta.url);
const files = ['about.html', 'privacy.html', 'terms.html', 'site-info.css', 'site-language.css',
  'site-info.js', 'site-info-en.js', 'site-language.js', 'favicon.svg', 'brand/logo-light.svg'];
const types = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml; charset=utf-8' };
const assets = {};
const manifest = {};
for (const file of files) {
  let body = readFileSync(new URL(file, source), 'utf8');
  if (file.endsWith('.html')) body = body
    .replace(/https:\/\/mewa\.site\/(about|privacy|terms)\.html/g, 'https://info.mewa.site/$1.html')
    .replace(/href="\/chat"/g, 'href="https://mewa.site/chat"')
    .replace(/\s*<script defer src="\/analytics\.js"><\/script>/g, '');
  const sha256 = createHash('sha256').update(body).digest('hex');
  assets[`/${file}`] = { body, type: types[file.split('.').at(-1)], etag: `"${sha256}"` };
  manifest[file] = { sha256, bytes: Buffer.byteLength(body) };
}
const handler = readFileSync(new URL('./handler.mjs', import.meta.url), 'utf8');
const worker = `const assets = ${JSON.stringify(assets)};\n${handler}\nexport default { fetch(request) { return servePublicInfo(request, assets); } };\n`;
const metadata = { main_module: 'worker.mjs', compatibility_date: '2026-10-29',
  compatibility_flags: ['nodejs_compat'],
  observability: { enabled: true, head_sampling_rate: 0.05, redact_query_string: true,
    logs: { enabled: true, invocation_logs: false } } };
mkdirSync(output, { recursive: true });
writeFileSync(new URL('worker.mjs', output), worker);
writeFileSync(new URL('metadata.json', output), JSON.stringify(metadata, null, 2));
writeFileSync(new URL('manifest.json', output), JSON.stringify({ files: manifest,
  workerSha256: createHash('sha256').update(worker).digest('hex') }, null, 2));
console.log(JSON.stringify({ directory: fileURLToPath(output), files: files.length, bytes: Buffer.byteLength(worker) }));
