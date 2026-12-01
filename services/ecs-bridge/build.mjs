import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('.vercel/output/static', { recursive: true });
writeFileSync('.vercel/output/config.json', JSON.stringify({
  version: 3,
  routes: [{ src: '/(.*)', dest: 'https://ecs.mewa.site/$1', headers: { 'Cache-Control': 'no-store' } }],
}, null, 2));
