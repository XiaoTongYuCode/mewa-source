// Read-only release check. Uses no cookies, credentials or production writes.
// A Googlebot User-Agent is a compatibility probe, not a verified Google crawl.
const origin = new URL(process.argv[2] ?? 'https://mewa.site').origin;
const canonicalOrigin = 'https://mewa.site';
const publicPaths = ['/', '/welcome/', '/about.html', '/privacy.html', '/terms.html'];
const agents = ['mewa-indexing-check/1.0', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'];
let failures = 0;

async function check(label, run) {
  try { await run(); console.log(`PASS ${label}`); }
  catch (error) { failures++; console.error(`FAIL ${label}: ${error.message}`); }
}
function expect(condition, message) { if (!condition) throw new Error(message); }
function get(url, agent) {
  return fetch(url, { redirect: 'manual', headers: { 'User-Agent': agent }, signal: AbortSignal.timeout(10000) });
}

for (const agent of agents) {
  const label = agent.startsWith('mewa-') ? 'ordinary' : 'Googlebot UA';
  // Only HTTPS deployments have this transport contract. Local HTTP fixtures
  // can still verify every application response below.
  if (origin.startsWith('https:')) await check(`${label}: HTTP → HTTPS`, async () => {
    const start = origin.replace(/^https:/, 'http:') + '/';
    const response = await get(start, agent);
    await response.body?.cancel();
    const location = response.headers.get('location');
    console.log(JSON.stringify({ url: start, status: response.status, server: response.headers.get('server'), location }));
    expect([301, 308].includes(response.status), `expected permanent redirect, got ${response.status}`);
    expect(location && new URL(location, start).href === `${origin}/`, 'expected one hop to the HTTPS homepage');
  });
  for (const path of publicPaths) await check(`${label}: ${path}`, async () => {
    const response = await get(origin + path, agent);
    const html = await response.text();
    if (path === '/' || path === '/welcome/') {
      expect(html.includes('id="hero-title"'), 'anonymous visitor should receive the public landing');
      expect(html.includes('href="/chat">试一试'), 'trial action must enter the login app');
      expect(!html.includes('聊天内容为示例'), 'remove public test copy');
    }
    expect(response.status === 200, `HTTP ${response.status}`);
    expect(response.headers.get('content-type')?.includes('text/html'), 'expected HTML');
    expect(!response.headers.get('x-robots-tag')?.includes('noindex'), 'public page is noindex');
    expect(response.headers.get('link') === `<${canonicalOrigin}${path === "/welcome/" ? "/" : path}>; rel="canonical"`, 'missing or incorrect canonical header');
  });
  await check(`${label}: robots.txt`, async () => {
    const response = await get(origin + '/robots.txt', agent);
    expect(response.status === 200, `HTTP ${response.status}`);
    expect(response.headers.get('content-type')?.startsWith('text/plain'), 'expected text/plain, not the SPA shell');
    const text = await response.text();
    expect(/^User-agent: \*$/m.test(text), 'missing crawler rules');
    expect(text.includes(`Sitemap: ${canonicalOrigin}/sitemap.xml`), 'missing sitemap declaration');
    for (const path of ['/api/auth/session', '/api/auth/google/status']) {
      expect(text.includes(`Allow: ${path}$\n`), `homepage rendering needs the existing anonymous read ${path}`);
    }
    for (const path of ['/api/', '/ws', '/chat', '/friends', '/agents', '/profiles', '/settings', '/billing', '/admin.html', '/index.html', '/?']) {
      expect(text.includes(`Disallow: ${path}\n`), `missing private-route exclusion: ${path}`);
    }
    expect(!text.includes('Disallow: /*?'), 'versioned public assets must remain crawlable');
  });
  await check(`${label}: sitemap.xml`, async () => {
    const response = await get(origin + '/sitemap.xml', agent);
    expect(response.status === 200, `HTTP ${response.status}`);
    expect(/^(application|text)\/xml/.test(response.headers.get('content-type') ?? ''), 'expected XML, not the SPA shell');
    const xml = await response.text();
    expect(xml.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'), 'invalid sitemap namespace');
    const urls = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]);
    expect(JSON.stringify(urls) === JSON.stringify(publicPaths.filter(path => path !== "/welcome/").map(path => canonicalOrigin + path)), 'sitemap must contain only the public canonical pages');
  });
  await check(`${label}: welcome canonical redirect`, async () => {
    const response = await get(origin + '/welcome', agent);
    await response.body?.cancel();
    expect(response.status === 308, `expected permanent redirect, got HTTP ${response.status}`);
    expect(response.headers.get('location') === '/welcome/', 'welcome alias must redirect to its canonical path');
  });
  await check(`${label}: social preview image`, async () => {
    const response = await get(origin + '/welcome/assets/mewa-social.png', agent);
    await response.body?.cancel();
    expect(response.status === 200, `HTTP ${response.status}`);
    expect(response.headers.get('content-type')?.startsWith('image/png'), 'expected PNG, not the SPA shell');
    expect(!response.headers.get('x-robots-tag')?.includes('noindex'), 'social image must remain crawlable');
  });
  for (const path of ['/chat', '/settings', '/billing/orders', '/admin.html', '/?invite=indexing-check', '/welcome/?utm_source=indexing-check']) await check(`${label}: noindex URL ${path}`, async () => {
    const response = await get(origin + path, agent);
    await response.body?.cancel();
    expect(response.status === 200, `expected HTML shell, got HTTP ${response.status}`);
    expect(response.headers.get('x-robots-tag')?.includes('noindex'), 'private or parameterized URL must be noindex');
  });
  await check(`${label}: anonymous API remains protected`, async () => {
    const response = await get(origin + '/api/bootstrap', agent);
    await response.body?.cancel();
    expect(response.status === 401, `expected HTTP 401, got ${response.status}`);
    expect(response.headers.get('x-robots-tag')?.includes('noindex'), 'API must be noindex');
  });
}
console.log(`${failures} failed checks`);
process.exitCode = failures ? 1 : 0;
