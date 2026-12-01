import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { createMewaServer } from './app.js';

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mewa-indexing-'));
  const distDir = join(directory, 'dist');
  cpSync(resolve('public'), distDir, { recursive: true });
  copyFileSync(resolve('index.html'), join(distDir, 'index.html'));
  copyFileSync(resolve('admin.html'), join(distDir, 'admin.html'));
  let code = "";
  const previous = process.env.NODE_ENV;
  let server: ReturnType<typeof createMewaServer>;
  try {
    process.env.NODE_ENV = 'production';
    server = createMewaServer({
      dataFile: join(directory, 'db.json'), distDir, provider: {},
      auth: { secret: 'indexing-test-only-secret-at-least-32-characters', sendCode: async (_email, value) => { code = value; } },
    });
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
  t.after(async () => { await server.close(); rmSync(directory, { recursive: true, force: true }); });
  await new Promise<void>(done => server.httpServer.listen(0, '127.0.0.1', done));
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  async function login() {
    const request = (path: string, body: object) => fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const issued = await request('/api/auth/code', { email: 'landing-test@example.com' });
    assert.equal(issued.status, 200);
    const { challengeId } = await issued.json();
    const verified = await request('/api/auth/verify', { challengeId, code });
    assert.equal(verified.status, 200);
    await verified.body?.cancel();
    return verified.headers.get('set-cookie')!.split(';', 1)[0];
  }
  return { base, distDir, login };
}

test('public crawl files have the correct MIME types and only anonymous pages in the sitemap', async t => {
  const { base } = await fixture(t);
  for (const userAgent of ['mewa-test', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Twitterbot/1.0']) {
    const robots = await fetch(`${base}/robots.txt`, { headers: { 'User-Agent': userAgent } });
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get('content-type') ?? '', /^text\/plain/);
    assert.equal(robots.headers.get('x-robots-tag'), null);
    const rules = await robots.text();
    assert.match(rules, /^User-agent: \*/m);
    assert.match(rules, /^Sitemap: https:\/\/mewa.site\/sitemap.xml$/m);
    for (const path of ['/api/auth/session', '/api/auth/google/status']) {
      assert(rules.includes(`Allow: ${path}$\n`), 'allow only existing login-status reads for rendering');
      const response = await fetch(base + path, { headers: { 'User-Agent': userAgent } });
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', path);
      const data = await response.json();
      if (path === '/api/auth/session') assert.equal(data.user, null, 'anonymous crawler must see no account');
      else assert.equal(typeof data.enabled, 'boolean');
    }
    for (const path of ['/api/', '/ws', '/chat', '/friends', '/agents', '/profiles', '/settings', '/billing', '/admin.html', '/index.html', '/?']) {
      assert(rules.includes(`Disallow: ${path}\n`), path);
    }
    const sitemap = await fetch(`${base}/sitemap.xml`, { headers: { 'User-Agent': userAgent } });
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.headers.get('content-type') ?? '', /^(application|text)\/xml/);
    const xml = await sitemap.text();
    assert.match(xml, /<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
    const urls = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]);
    assert.deepEqual(urls, ['/', '/about.html', '/privacy.html', '/terms.html'].map(path => `https://mewa.site${path}`));
    for (const url of urls) {
      const path = new URL(url).pathname;
      const page = await fetch(`${base}${path}`, { headers: { 'User-Agent': userAgent, 'X-Forwarded-Host': 'attacker.invalid' } });
      assert.equal(page.status, 200, path);
      assert.match(page.headers.get('content-type') ?? '', /text\/html/);
      assert.equal(page.headers.get('x-robots-tag'), null, path);
      assert.equal(page.headers.get('link'), `<${url}>; rel="canonical"`, path);
      const html = await page.text();
      assert(!/name="robots" content="noindex/.test(html));
      assert(html.includes(`<link rel="canonical" href="${url}">`));
      if (path === '/') {
        assert(html.includes('id="hero-title"'));
        assert(!html.includes('<div id="root"></div>'));
        const socialImage = new URL(/<meta property="og:image" content="([^"]+)"/.exec(html)?.[1] ?? '');
        assert.equal(socialImage.origin, 'https://mewa.site');
        assert.equal(socialImage.pathname, '/welcome/assets/mewa-social.png');
        assert.equal(/<meta name="twitter:image" content="([^"]+)"/.exec(html)?.[1], socialImage.href);
        const preview = await fetch(base + socialImage.pathname + socialImage.search, { headers: { 'User-Agent': userAgent } });
        assert.equal(preview.status, 200, 'the advertised image URL must work with its cache version');
        assert.match(preview.headers.get('content-type') ?? '', /^image\/png/);
        assert.equal(preview.headers.get('x-robots-tag'), null);
        await preview.arrayBuffer();
        assert(html.includes('<meta name="twitter:card" content="summary_large_image"'));
      }
    }
    assert(!rules.includes('Disallow: /*?'), 'versioned public assets must remain crawlable');
    for (const path of ['/favicon.svg?v=blue-wave-1', '/site-info.css', '/brand/logo.svg', '/images/weekend.jpg']) {
      const asset = await fetch(base + path);
      assert.equal(asset.status, 200, path);
      assert.equal(asset.headers.get('x-robots-tag'), null, path);
      await asset.arrayBuffer();
    }
  }
});

test('welcome serves standalone HTML, redirects its alias safely, and exposes a crawlable social image', async t => {
  const { base } = await fixture(t);
  for (const query of ['', '?utm_source=launch&invite=private-token']) {
    const alias = await fetch(`${base}/welcome${query}`, { redirect: 'manual' });
    assert.equal(alias.status, 308);
    assert.equal(alias.headers.get('location'), `/welcome/${query}`, 'redirect preserves the query without changing origin');
    assert.equal(alias.headers.get('x-robots-tag'), query ? 'noindex, nofollow' : null);
    assert.equal(alias.headers.get('link'), query ? null : '<https://mewa.site/>; rel="canonical"');
    const page = await fetch(`${base}/welcome/${query}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-robots-tag'), query ? 'noindex, nofollow' : null);
    assert.equal(page.headers.get('link'), query ? null : '<https://mewa.site/>; rel="canonical"');
    const html = await page.text();
    assert(html.includes('<link rel="canonical" href="https://mewa.site/">'));
    assert(!html.includes('src="/src/main.tsx"'), 'public welcome cannot fall through to the authenticated SPA');
    assert(!html.includes('<div id="root"></div>'), 'landing content must exist without running application JavaScript');
  }
  const social = await fetch(`${base}/welcome/assets/mewa-social.png?v=preview`);
  assert.equal(social.status, 200);
  assert.match(social.headers.get('content-type') ?? '', /^image\/png/);
  assert.equal(social.headers.get('x-robots-tag'), null);
  const bytes = Buffer.from(await social.arrayBuffer());
  assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'social preview must be actual PNG data');
  assert.equal(bytes.readUInt32BE(16), 1200, 'social width matches the Open Graph metadata');
  assert.equal(bytes.readUInt32BE(20), 630, 'social height matches the Open Graph metadata');
});

test('private shells and parameterized URLs stay noindex; API and WebSocket still require authentication', async t => {
  const { base } = await fixture(t);
  for (const path of ['/chat', '/chat/private-id', '/friends', '/agents', '/profiles/private-id', '/settings', '/billing/orders', '/admin.html', '/index.html', '/unknown', '/welcome/index.html', '/welcome/?invite=private-token', '/?invite=private-token', '/?conversation=private-id', '/?google=login', '/?paymentOrder=private-id']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', path);
    assert.equal(response.headers.get('link'), null, path);
  }
  for (const path of ['/api/bootstrap', '/api/principals/private-id', '/api/attachments/private-id', '/api/billing']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow', path);
    assert.equal((await response.json()).code, 'AUTH_REQUIRED');
  }
  const admin = await fetch(`${base}/api/billing-admin/overview`);
  assert([401, 503].includes(admin.status));
  assert.equal(admin.headers.get('x-robots-tag'), 'noindex, nofollow');
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws', { origin: base });
  t.after(() => socket.terminate());
  const status = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => { socket.terminate(); reject(new Error('WebSocket check timed out')); }, 2_000);
    socket.on('error', () => {});
    socket.once('open', () => { clearTimeout(timer); socket.terminate(); reject(new Error('Anonymous WebSocket was accepted')); });
    socket.once('unexpected-response', (_req, res) => { clearTimeout(timer); res.resume(); resolve(res.statusCode!); });
  });
  assert.equal(status, 403);
});

test('only the exact welcome demo can be framed by the same origin', async t => {
  const { base } = await fixture(t);
  for (const path of ['/welcome/demo.html', '/welcome/demo.html?scene=private']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert(!(await response.text()).includes('<div id="root"></div>'), 'framing exception must serve only the illustrative demo');
  }
  for (const path of ['/', '/welcome/', '/chat', '/api/auth/session', '/welcome/demo.html/', '/welcome/demo.html/extra']) {
    const response = await fetch(base + path, { redirect: 'manual' });
    assert.equal(response.headers.get('x-frame-options'), 'DENY', path);
    await response.body?.cancel();
  }
});

test('missing welcome HTML and demo return 404 instead of the authenticated SPA shell', async t => {
  const { base, distDir } = await fixture(t);
  rmSync(join(distDir, 'welcome/index.html'));
  rmSync(join(distDir, 'welcome/demo.html'));
  for (const path of ['/', '/welcome/', '/welcome/demo.html']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(base + path, { method });
      assert.equal(response.status, 404);
      assert(!response.headers.get('content-type')?.includes('text/html'));
    }
  }
});

test('missing crawl files cannot silently become a 200 HTML response', async t => {
  const { base, distDir } = await fixture(t);
  for (const file of ['robots.txt', 'sitemap.xml']) {
    rmSync(join(distDir, file));
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`${base}/${file}`, { method });
      assert.equal(response.status, 404, file);
      assert(!response.headers.get('content-type')?.includes('text/html'));
    }
  }
});


test('homepage chooses public landing or app from verified session and explicit entry intent', async t => {
  const { base, login } = await fixture(t);
  for (const path of ['/', '/?utm_source=launch']) {
    for (const cookie of ['', 'mewa_session=forged']) {
      const response = await fetch(base + path, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert(response.headers.get('vary')?.includes('Cookie'));
      const html = await response.text();
      assert(html.includes('id="hero-title"'));
      assert(html.includes('href="/chat">试一试'));
      assert(!html.includes('聊天内容为示例'));
    }
  }
  for (const path of ['/chat', '/?invite=token', '/?conversation=chat', '/?google=login', '/?google_login_error=failed', '/?paymentOrder=order']) {
    const response = await fetch(base + path);
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await response.text();
    assert(html.includes('<div id="root"></div>'), path);
    assert(!html.includes('id="hero-title"'), path);
    assert(!/<link\s[^>]*rel="canonical"/.test(html), path);
  }
  const cookie = await login();
  const signedIn = await fetch(base + '/', { headers: { Cookie: cookie } });
  assert.equal(signedIn.headers.get('cache-control'), 'private, no-store');
  assert(signedIn.headers.get('vary')?.includes('Cookie'));
  assert.equal(signedIn.headers.get('link'), null);
  assert.equal(signedIn.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert((await signedIn.text()).includes('<div id="root"></div>'));
  const logout = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(logout.status, 200);
  await logout.body?.cancel();
  const revoked = await fetch(base + '/', { headers: { Cookie: cookie } });
  assert((await revoked.text()).includes('id="hero-title"'), 'revoked session returns to landing');
});
