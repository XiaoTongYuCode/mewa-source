/** Production-build browser regression. Synthetic accounts/API only; no external services.
 * node --import tsx scripts/qa-route-bundles.ts [--dist DIR] [--report FILE] [--expect-deferred]
 * Without --dist, builds into a disposable directory and records the emitted module graph.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { skeletonBilling, skeletonWorkspace } from '../src/components/loading-placeholders';
import type { Bootstrap } from '../src/types';

const args = process.argv.slice(2), option = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const suppliedDist = option('--dist'), expectDeferred = args.includes('--expect-deferred');
const directory = suppliedDist ? resolve(suppliedDist) : await mkdtemp(join(tmpdir(), 'mewa-route-bundles-'));
if (!suppliedDist) await build({ build: { outDir: directory, emptyOutDir: true }, plugins: [{ name: 'bundle-evidence', generateBundle(_options, bundle) {
  const chunks = Object.values(bundle).filter(item => item.type === 'chunk').map(item => ({ file: item.fileName, entry: item.isEntry,
    imports: item.imports, dynamicImports: item.dynamicImports, bytes: Buffer.byteLength(item.code), gzipBytes: gzipSync(item.code).length,
    modules: Object.entries(item.modules).map(([id, module]) => ({ id: id.replace(resolve('.') + '/', ''), bytes: module.renderedLength })).sort((a, b) => b.bytes - a.bytes) }));
  this.emitFile({ type: 'asset', fileName: 'bundle-report.json', source: JSON.stringify({ chunks }, null, 2) });
} }] });
const graph = JSON.parse(await readFile(join(directory, 'bundle-report.json'), 'utf8')) as { chunks: { file: string; entry: boolean; bytes: number; gzipBytes: number; modules: { id: string; bytes: number }[] }[] };
// Vite may finalize preload imports after generateBundle. Measure the final
// files served to Chromium, not the plugin hook's intermediate source string.
await Promise.all(graph.chunks.map(async chunk => {
  const bytes = await readFile(join(directory, chunk.file)); chunk.bytes = bytes.length; chunk.gzipBytes = gzipSync(bytes).length;
}));
let actor = 'alice';
const apiRequests: string[] = [];
const createGate = () => { let open!: () => void; return { promise: new Promise<void>(resolve => { open = resolve; }), open: () => open() }; };
let heldSession: { entered: ReturnType<typeof createGate>; release: ReturnType<typeof createGate>; completed: ReturnType<typeof createGate> } | undefined;
const snapshot = (id: string): Bootstrap => ({ version: 1, revision: 1, provider: 'demo', friendIds: [],
  principals: [{ id, kind: 'human', name: id, avatar: '', bio: '', online: true },
    { id: `${id}-agent`, ownerId: id, kind: 'agent', name: `${id} Companion`, avatar: '', bio: '', online: true }],
  conversations: [{ id: `${id}-room`, name: 'Room', kind: 'direct', memberIds: [id, `${id}-agent`], createdAt: '2026-10-28T00:00:00Z' },
    { id: `${id}-thread`, name: 'Side chat', kind: 'direct', ownerId: id, memberIds: [id, `${id}-agent`], createdAt: '2026-10-28T00:00:00Z',
      thread: { parentId: `${id}-room`, purpose: 'task', requestId: 'fixture', requestSignature: 'fixture' } }],
  messages: [{ id: `${id}-notice`, conversationId: `${id}-room`, senderId: `${id}-agent`, text: '本次回复暂未完成。',
    createdAt: '2026-10-28T00:00:00Z', reactions: {}, billingNotice: { type: 'credit_insufficient', resetAt: '2026-11-01T04:15:00Z' } }],
});
const sockets = new WebSocketServer({ noServer: true });
let holdConnections = false;
const pendingConnections: (() => void)[] = [];
const resumeConnections = () => { holdConnections = false; for (const connect of pendingConnections.splice(0)) connect(); };
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    apiRequests.push(url.pathname + url.search); res.setHeader('Content-Type', 'application/json');
    let data: unknown = {};
    if (url.pathname === '/api/auth/session') {
      // Capture the response identity before the wait, just like a request
      // already authenticated with the browser's previous cookie.
      data = { user: { id: actor, name: actor, email: `${actor}@example.test`, onboarded: true, avatar: '' }, demo: false };
      const pending = heldSession; heldSession = undefined;
      if (pending) { pending.entered.open(); await pending.release.promise; res.end(JSON.stringify(data)); pending.completed.open(); return; }
    }
    else if (url.pathname === '/api/bootstrap') data = snapshot(actor);
    else if (url.pathname === '/api/billing') data = { ...skeletonBilling, mode: 'metering', events: [], actorMarker: actor };
    else if (url.pathname === '/api/agent-platform/status') data = { enabled: false };
    else if (url.pathname.endsWith('/status')) data = { activities: [] };
    else if (url.pathname.endsWith('/authorization-requests')) data = { enabled: false, requests: [] };
    else if (url.pathname.endsWith('/ideas')) data = { items: [], attention: { status: 'ready' } };
    else if (url.pathname.endsWith('/work')) data = { items: [] };
    else if (url.pathname.endsWith('/workspace')) data = { ...skeletonWorkspace, agentId: `${actor}-agent`, activities: [] };
    res.end(JSON.stringify(data)); return;
  }
  const path = url.pathname.startsWith('/assets/') ? url.pathname : extname(url.pathname) ? url.pathname : '/index.html';
  try {
    const bytes = await readFile(join(directory, path));
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
    const compressed = gzipSync(bytes); res.writeHead(200, { 'Content-Type': type, 'Content-Encoding': 'gzip', 'Content-Length': compressed.length, 'Cache-Control': 'no-store' }); res.end(compressed);
  } catch { res.writeHead(404).end(); }
});
server.on('upgrade', (req, socket, head) => {
  const connect = () => { if (!socket.destroyed) sockets.handleUpgrade(req, socket, head, client => {
    client.send(JSON.stringify({ type: 'snapshot', data: snapshot(actor) }));
  }); };
  if (holdConnections) pendingConnections.push(connect); else connect();
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch({ headless: true });
const errors: string[] = [];
try {
  const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/chat/alice-room');
  await page.getByRole('textbox', { name: '消息输入框' }).waitFor();
  await page.getByRole('link', { name: '升级套餐', exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('.composer textarea:disabled'));
  await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode().catch(() => {}))); });
  const staticResources = await page.evaluate(() => performance.getEntriesByType('resource').filter(entry => !new URL(entry.name).pathname.startsWith('/api/')).map(entry => {
    const resource = entry as PerformanceResourceTiming;
    return { file: new URL(resource.name).pathname.slice(1), bytes: resource.decodedBodySize, gzipBytes: resource.encodedBodySize, transferBytes: resource.transferSize };
  }));
  const initial = staticResources.filter(file => /^assets\/.*\.(js|css)$/.test(file.file));
  assert(initial.length > 1); assert(initial.every(file => file.bytes > 0 && file.gzipBytes > 0));
  if (expectDeferred) {
    const initialChunks = graph.chunks.filter(chunk => initial.some(file => file.file === chunk.file));
    const modules = initialChunks.flatMap(chunk => chunk.modules.map(module => module.id));
    assert(!modules.some(id => /\/(?:BillingPage|InitiativePage|AgentDetailsPanel|SocialViews|AccountSettings|FilledSelect)\.tsx$/.test(id)), 'non-chat pages and selectors must not load during initial chat');
    assert(!modules.some(id => /node_modules\/antd\/es\/(?:dropdown|select)\//.test(id)), 'closed side-chat menus must not load dropdown/select dependencies');
  }
  assert(!apiRequests.some(path => /\/billing|\/ideas|\/work(?:\?|$)/.test(path)), 'initial chat must not request hidden-page data');
  const initialApiRequests = [...apiRequests];

  // Hold the actual production chunk, then change account before releasing it.
  // Modules may be shared, but neither identity nor a page DTO can be captured at load time.
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(done => { release = done; }), started = new Promise<void>(done => { entered = done; });
  if (expectDeferred) await page.route('**/assets/BillingPage-*.js', async route => { entered(); await gate; await route.continue(); });
  try {
    await page.getByRole('link', { name: '升级套餐', exact: true }).click();
    if (expectDeferred) {
      await started;
      await page.getByRole('status', { name: '加载中…', exact: true }).waitFor();
      assert(await page.getByRole('navigation', { name: '主导航' }).isVisible());
      actor = 'bob';
      await Promise.all([
        page.waitForResponse(response => response.url().includes('/api/bootstrap') && response.url().includes('actorId=bob')),
        page.evaluate(() => { const channel = new BroadcastChannel('mewa-auth-session'); channel.postMessage({ kind: 'login' }); channel.close(); }),
      ]);
    }
  } finally { release(); }
  await page.getByRole('heading', { name: '套餐与用量', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.billing-page .skeleton-ready') !== null);
  assert(new URL(page.url()).pathname === '/billing/plans');
  assert(apiRequests.some(path => path.startsWith(`/api/billing?actorId=${actor}`)));
  if (expectDeferred) assert(!apiRequests.some(path => path.startsWith('/api/billing?actorId=alice')), 'a delayed module must mount with the new account only');
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await Promise.all([page.waitForResponse(response => response.url().includes('/ideas?')), page.getByRole('button', { name: '点子', exact: true }).click()]);
  await Promise.all([page.waitForResponse(response => response.url().includes('/work?')), page.getByRole('button', { name: '目标', exact: true }).click()]);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '朋友', exact: true }).click();
  await page.getByRole('heading', { name: '朋友', exact: true }).waitFor();
  await page.getByRole('button', { name: '伙伴', exact: true }).click();
  await page.getByRole('button', { name: '定制伙伴', exact: true }).click();
  await page.getByRole('tab', { name: '身份', exact: true }).waitFor();
  await page.getByRole('button', { name: '关闭伙伴详情', exact: true }).click();
  await page.getByRole('button', { name: '账号与设置', exact: true }).click();
  await page.getByRole('combobox', { name: '语言', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  // Opening/switching chats is not a network failure. Exercise the real App
  // while the WebSocket handshake is explicitly held, then a genuine close.
  const connectionContext = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' });
  const connectionPage = await connectionContext.newPage();
  connectionPage.on('pageerror', error => errors.push(error.message));
  try {
    holdConnections = true;
    await connectionPage.goto(base + `/chat/${actor}-room`);
    await connectionPage.locator('.chat-header .person-presence').filter({ hasText: '正在连接…' }).waitFor();
    assert.equal(await connectionPage.locator('.offline-banner').count(), 0);
    resumeConnections();
    await connectionPage.waitForFunction(() => !document.querySelector('.composer textarea:disabled'));
    await connectionPage.getByRole('textbox', { name: '消息输入框' }).fill('keep my draft');
    holdConnections = true;
    for (const socket of sockets.clients) socket.close();
    await connectionPage.locator('.offline-banner').waitFor();
    assert.equal(await connectionPage.getByRole('textbox', { name: '消息输入框' }).inputValue(), 'keep my draft');
    await connectionPage.locator('[data-own-companion="true"]').click();
    await connectionPage.getByText('Side chat', { exact: true }).click();
    await connectionPage.locator('.chat-header .person-presence').filter({ hasText: '正在连接…' }).waitFor();
    assert.equal(await connectionPage.locator('.offline-banner').count(), 0, 'previous chat disconnection must not become the new chat loading state');
    resumeConnections();
    await connectionPage.waitForFunction(() => !document.querySelector('.composer textarea:disabled'));
  } finally { resumeConnections(); await connectionContext.close(); }
  await page.getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('[data-own-companion="true"]').click();
  const more = page.getByRole('button', { name: 'Side chat 的更多旁聊操作', exact: true });
  await more.click();
  await page.getByRole('menuitem', { name: '删除', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  if (expectDeferred) {
    const sessionContext = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' });
    const sessionPage = await sessionContext.newPage(); sessionPage.on('pageerror', error => errors.push(error.message));
    actor = 'alice';
    const pending = { entered: createGate(), release: createGate(), completed: createGate() }; heldSession = pending;
    const sessionReadsBefore = apiRequests.filter(path => path === '/api/auth/session').length;
    try {
      await sessionPage.goto(base + '/chat', { waitUntil: 'domcontentloaded' });
      await pending.entered.promise;
      actor = 'bob';
      await Promise.all([
        sessionPage.waitForResponse(response => response.url().endsWith('/api/auth/session'), { timeout: 5000 }),
        sessionPage.evaluate(() => { const channel = new BroadcastChannel('mewa-auth-session'); channel.postMessage({ kind: 'login' }); channel.close(); }),
      ]);
      assert.equal(apiRequests.filter(path => path === '/api/auth/session').length - sessionReadsBefore, 2, 'account change must start a new session request, not join the old-cookie request');
      await sessionPage.getByTestId('message-bob-notice').waitFor();
      pending.release.open(); await pending.completed.promise;
      await sessionPage.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(await sessionPage.getByTestId('message-alice-notice').count(), 0);
      assert(await sessionPage.getByTestId('message-bob-notice').isVisible(), 'the delayed old session must not remount alice');
    } finally { pending.release.open(); await sessionContext.close(); }

    const failedContext = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce' });
    const failedPage = await failedContext.newPage(); failedPage.on('pageerror', error => errors.push(error.message));
    let blocked = true;
    await failedPage.route('**/assets/BillingPage-*.js', async route => {
      if (blocked) await route.abort('failed'); else await route.continue();
    });
    await failedPage.goto(base + '/billing/plans');
    const retry = failedPage.getByRole('button', { name: '再试一次', exact: true });
    await retry.waitFor(); assert(await failedPage.getByRole('navigation', { name: '主导航' }).isVisible());
    blocked = false;
    await retry.click();
    await failedPage.getByRole('heading', { name: '套餐与用量', exact: true }).waitFor();
    await failedContext.close();
  }
  assert.equal(errors.length, 0, errors.join('\n'));
  const sum = (files: typeof initial) => ({ bytes: files.reduce((n, item) => n + item.bytes, 0), gzipBytes: files.reduce((n, item) => n + item.gzipBytes, 0), requests: files.length });
  const main = graph.chunks.find(chunk => chunk.entry && chunk.file.startsWith('assets/app-'))!;
  const report = { measuredAt: new Date().toISOString(), production: true, gzipLevel: 6, main: { file: main.file, bytes: main.bytes, gzipBytes: main.gzipBytes },
    initial: { javascript: sum(initial.filter(file => file.file.endsWith('.js'))), css: sum(initial.filter(file => file.file.endsWith('.css'))), allStatic: sum(staticResources), files: staticResources, apiRequests: initialApiRequests },
    checks: { upgradeRoute: true, currentAccount: actor, deferredAccountSwitch: expectDeferred, hiddenPagesNotRequested: true, ideasAndGoals: true,
      socialAndAgentDetails: true, accountSettings: true, sideChatMenu: true, connectingIsNotOffline: true, realDisconnectPreservesDraft: true, failedChunkRecovery: expectDeferred, overlappingSessionSwitch: expectDeferred },
    chunks: graph.chunks.map(({ modules, ...chunk }) => ({ ...chunk, largestModules: modules.slice(0, 10) })) };
  if (option('--report')) await writeFile(option('--report')!, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ main: report.main && { file: report.main.file, bytes: report.main.bytes, gzipBytes: report.main.gzipBytes }, initial: report.initial, checks: report.checks }, null, 2));
} finally {
  resumeConnections();
  await browser.close(); for (const socket of sockets.clients) socket.terminate(); await new Promise<void>(done => sockets.close(() => done()));
  server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  if (!suppliedDist) await rm(directory, { recursive: true, force: true });
}
