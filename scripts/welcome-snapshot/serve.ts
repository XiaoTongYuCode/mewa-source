import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../..');
const productClient = resolve(root, 'src/lib/client');
const fixtureClient = resolve(directory, 'client.ts');
const entry = '/scripts/welcome-snapshot/index.html';
const csp = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'none'",
  "object-src 'none'", "base-uri 'self'", "form-action 'none'", "frame-src 'none'",
].join('; ');

const fixtureTransport: Plugin = {
  name: 'mewa-welcome-fixture-transport',
  enforce: 'pre',
  resolveId(source, importer) {
    const cleanSource = source.split('?', 1)[0];
    const resolved = cleanSource.startsWith('.') && importer
      ? resolve(dirname(importer.split('?', 1)[0]), cleanSource)
      : cleanSource.startsWith('/src/') ? resolve(root, `.${cleanSource}`) : cleanSource;
    if (resolved.replace(/\.(?:tsx?|jsx?)$/, '') === productClient) return fixtureClient;
  },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const pathname = (req.url ?? '').split('?', 1)[0];
      res.setHeader('Content-Security-Policy', csp);
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/ws') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'This local snapshot server has no API or websocket service.' }));
        return;
      }
      // Allow a refresh after the real App router changes the local URL.
      if (pathname === '/' || pathname === '/chat' || pathname.startsWith('/chat/')) req.url = entry;
      next();
    });
  },
};

export async function startSnapshot(port = 4381) {
  const server = await createServer({
    configFile: false,
    envDir: false,
    root,
    plugins: [fixtureTransport, react()],
    cacheDir: resolve(directory, '.vite-cache'),
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false },
  });
  await server.listen();
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startSnapshot();
  console.log(`Real Mewa UI with fictional data: http://127.0.0.1:4381${entry}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, async () => { await server.close(); });
  }
}
