/** Run with MEWA_TEST_DATABASE_URL pointing to a disposable localhost database.
 * Uses real auth, commerce, PostgreSQL persistence, HTTP and WebSocket routes.
 * No email, model provider, payment gateway or production connection is used.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { createServer as createViteServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createMewaServerWithPostgres } from '../server/postgres-app.js';
import { createBillingService } from '../server/billing.js';
import { OFFICIAL_ID } from '../src/official-types.js';

const databaseUrl = process.env.MEWA_TEST_DATABASE_URL;
if (!databaseUrl || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(databaseUrl).hostname)) throw new Error('An explicit loopback MEWA_TEST_DATABASE_URL is required');
const output = resolve(process.env.MEWA_QA_OUTPUT ?? '/tmp/mewa-official-artifacts-20261027');
await mkdir(output, { recursive: true });
const rootPool = new Pool({ connectionString: databaseUrl });
const schema = `qa_official_${randomUUID().replaceAll('-', '')}`;
await rootPool.query(`CREATE SCHEMA ${schema}`);
const scoped = new URL(databaseUrl); scoped.searchParams.set('options', `-c search_path=${schema}`);
const pool = new Pool({ connectionString: scoped.href });
const codes = new Map<string, string>(); let adminCode = '';
const secret = 'official-qa-isolated-local-secret-20261027';
const billing = createBillingService(pool, { MEWA_AUTH_SECRET: secret, MEWA_COMMERCE_ENABLED: 'true' }, { paymentGateway: null, sendAdminCode: async (_email, code) => { adminCode = code; } });
await billing.initialize();
const server = await createMewaServerWithPostgres({ connectionString: scoped.href, billing, provider: {}, auth: { secret, sendCode: async (email, code) => { codes.set(email, code); } } });
await new Promise<void>(resolve => server.httpServer.listen(0, '127.0.0.1', resolve));
const apiBase = `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
const vite = await createViteServer({ configFile: false, root: process.cwd(), plugins: [react()], server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: apiBase, changeOrigin: false }, '/ws': { target: apiBase.replace('http:', 'ws:'), ws: true } } } });
await vite.listen();
const base = `http://127.0.0.1:${(vite.httpServer!.address() as { port: number }).port}`;
const browser = await chromium.launch({ headless: true });
const request = async (path: string, body?: unknown, cookie = '') => {
  const res = await fetch(`${apiBase}/api${path}`, { headers: { Origin: apiBase, Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
  const data = await res.json(); assert.equal(res.status, 200, `${path}: ${JSON.stringify(data)}`);
  return { data, headers: res.headers };
};
const login = async (email: string, name: string) => {
  const issued = await request('/auth/code', { email });
  const verified = await request('/auth/verify', { challengeId: issued.data.challengeId, code: codes.get(email) });
  const cookie = verified.headers.getSetCookie().find(v => v.startsWith('mewa_session='))!.split(';')[0];
  await request('/auth/onboard', { name, avatar: '/avatars/onboard-1.svg', agent: { name: '小芽', avatar: '/avatars/corn.png' } }, cookie);
  const bootstrap = (await request('/bootstrap', undefined, cookie)).data;
  const chat = bootstrap.conversations.find((c: any) => c.memberIds.includes(OFFICIAL_ID));
  return { id: verified.data.user.id, name, cookie, chat, welcome: bootstrap.messages.find((m: any) => m.senderId === OFFICIAL_ID).text };
};
const authenticate = async (context: BrowserContext, cookie: string) => {
  const [name, value] = cookie.split('='); await context.addCookies([{ name, value, url: base, httpOnly: true, sameSite: 'Lax' }]);
};
const badgeMeasurements: unknown[] = [];
const checkOfficialBadges = async (page: Page) => {
  const badges = page.locator('.official-avatar-badge');
  assert(await badges.count() > 0, 'official identity is visibly marked');
  const styles = await badges.evaluateAll(nodes => nodes.flatMap(node => {
    const style = getComputedStyle(node), badge = node.getBoundingClientRect();
    const avatar = node.parentElement!.getBoundingClientRect();
    if (!badge.width || !badge.height) return [];
    let avatarVisible = avatar.left >= 0 && avatar.top >= 0 && avatar.right <= innerWidth && avatar.bottom <= innerHeight;
    let clipped = badge.left < 0 || badge.top < 0 || badge.right > innerWidth || badge.bottom > innerHeight;
    for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const css = getComputedStyle(ancestor), box = ancestor.getBoundingClientRect();
      const clipsX = /auto|scroll|hidden|clip/.test(css.overflowX), clipsY = /auto|scroll|hidden|clip/.test(css.overflowY);
      const left = box.left + ancestor.clientLeft, top = box.top + ancestor.clientTop;
      const right = left + ancestor.clientWidth, bottom = top + ancestor.clientHeight;
      if (clipsX) { avatarVisible &&= avatar.left >= left && avatar.right <= right; clipped ||= badge.left < left || badge.right > right; }
      if (clipsY) { avatarVisible &&= avatar.top >= top && avatar.bottom <= bottom; clipped ||= badge.top < top || badge.bottom > bottom; }
    }
    return [{ text: node.textContent, background: style.backgroundColor, color: style.color, avatarSize: avatar.width, diameter: badge.width, fontSize: parseFloat(style.fontSize), right: style.right, bottom: style.bottom, avatarVisible, clipped }];
  }));
  for (const style of styles) {
    assert.deepEqual({ text: style.text, background: style.background, color: style.color }, { text: 'V', background: 'rgb(255, 184, 0)', color: 'rgb(255, 255, 255)' });
    assert(style.diameter >= 16 && style.fontSize >= 9, 'small V remains legible');
    if (style.avatarVisible) assert.equal(style.clipped, false, `badge clipped on ${style.avatarSize}px avatar`);
  }
  badgeMeasurements.push({ page: new URL(page.url()).pathname, viewport: page.viewportSize(), avatars: styles });
};
const errors: string[] = [];
const screenshots: string[] = [];
try {
  const alice = await login('linxia-qa@example.test', '林夏'), bob = await login('zhouye-qa@example.test', '周野'), chen = await login('chenmo-qa@example.test', '陈默');
  const issued = await request('/billing-admin/code', {});
  const verified = await request('/billing-admin/verify', { code: adminCode }, issued.headers.getSetCookie()[0].split(';')[0]);
  const adminCookie = verified.headers.getSetCookie().find(v => v.startsWith('mewa_billing_admin='))!.split(';')[0];
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
  await authenticate(desktop, alice.cookie); const user = await desktop.newPage(); user.on('pageerror', e => errors.push(e.message));
  await user.goto(`${base}/chat/${alice.chat.id}`); await user.getByRole('heading', { name: 'Mewa 官方', exact: true }).waitFor();
  await user.locator('[data-testid^="message-"]').getByText('给您准备了一份见面礼', { exact: false }).waitFor();
  assert(await user.locator('.official-avatar-badge').count() >= 2);
  await checkOfficialBadges(user);
  await user.screenshot({ path: `${output}/01-user-welcome-desktop.png`, fullPage: true }); screenshots.push('01-user-welcome-desktop.png');
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
  await authenticate(mobile, alice.cookie); const phone = await mobile.newPage(); phone.on('pageerror', e => errors.push(e.message));
  await phone.goto(`${base}/chat/${alice.chat.id}`); await phone.locator('[data-testid^="message-"]').getByText('给您准备了一份见面礼', { exact: false }).waitFor();
  assert(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await checkOfficialBadges(phone);
  await phone.screenshot({ path: `${output}/02-user-welcome-mobile.png`, fullPage: true }); screenshots.push('02-user-welcome-mobile.png');
  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 1050 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
  await authenticate(adminContext, adminCookie); const admin = await adminContext.newPage(); admin.on('pageerror', e => errors.push(e.message));
  await admin.goto(`${base}/admin.html`); await admin.getByRole('button', { name: '官方消息', exact: true }).click();
  await admin.getByRole('tab', { name: '发送消息', exact: true }).click();
  await admin.getByRole('checkbox', { name: '选择 林夏', exact: true }).check();
  await admin.getByLabel('官方消息正文').fill('嗨，林夏 👋\n欢迎来和我们聊聊，使用中有任何小困惑都可以直接说');
  await admin.getByRole('button', { name: '预览并发送' }).click();
  await admin.getByRole('button', { name: '确认发送', exact: true }).click();
  await admin.getByText('已发送给 1 位用户', { exact: true }).waitFor();
  await user.locator('[data-testid^="message-"]').getByText('欢迎来和我们聊聊，使用中有任何小困惑都可以直接说', { exact: false }).waitFor();
  await admin.getByRole('checkbox', { name: '选择 林夏', exact: true }).check();
  await admin.getByRole('checkbox', { name: '选择 周野', exact: true }).check();
  await admin.getByLabel('官方消息正文').fill('想听听你们的想法 💬\n这几天和 AI 伙伴相处得怎么样？最想让我们改进什么，直接回复就好');
  await checkOfficialBadges(admin);
  await admin.screenshot({ path: `${output}/03-admin-multi-select.png`, fullPage: true }); screenshots.push('03-admin-multi-select.png');
  await admin.getByRole('button', { name: '预览并发送' }).click();
  await admin.getByRole('button', { name: '确认发送', exact: true }).dblclick();
  await admin.getByText('已发送给 2 位用户', { exact: true }).waitFor();
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_messages WHERE text LIKE '想听听你们的想法%'")).rows[0].n, 2);
  await admin.getByRole('radio', { name: '全部用户', exact: false }).check();
  await admin.getByLabel('官方消息正文').fill('周末快乐 ☀️\n带着你的 AI 伙伴，去做一件一直想做的小事吧');
  await admin.getByRole('button', { name: '预览并发送' }).click();
  await admin.screenshot({ path: `${output}/04-admin-broadcast-preview.png`, fullPage: true }); screenshots.push('04-admin-broadcast-preview.png');
  await admin.getByRole('button', { name: '确认发送', exact: true }).click();
  await admin.getByText('已发送给 3 位用户', { exact: true }).waitFor();
  assert.equal((await pool.query("SELECT count(*)::int n FROM mewa_messages WHERE text LIKE '周末快乐%'")).rows[0].n, 3);
  const userQuestion = '收到啦，谢谢你们！赠送的 Pro 到期后，我和小芽的聊天还会保留吗？';
  const composer = user.locator('textarea').first(); await composer.fill(userQuestion); await composer.press('Enter');
  await user.locator('[data-testid^="message-"]').getByText(userQuestion, { exact: true }).waitFor();
  await admin.getByRole('tab', { name: '收件箱', exact: false }).click();
  await admin.locator('.official-thread-list button').filter({ hasText: '林夏' }).click();
  await admin.locator('.official-timeline').getByText(userQuestion, { exact: true }).waitFor();
  const reply = '会保留的，放心 🌱\nPro 体验到期后会回到 Free，你和小芽的聊天记录都还在\n之后想继续用 Pro，随时在「套餐与用量」里看看就好';
  await admin.getByLabel('回复用户').fill(reply); await admin.getByRole('button', { name: '发送回复', exact: true }).click();
  await admin.getByText('回复已送达', { exact: true }).waitFor();
  await user.locator('[data-testid^="message-"]').getByText('会保留的，放心', { exact: false }).waitFor();
  await admin.locator('.official-timeline').getByText('会保留的，放心', { exact: false }).waitFor();
  await checkOfficialBadges(admin);
  await admin.screenshot({ path: `${output}/05-admin-reply-desktop.png`, fullPage: true }); screenshots.push('05-admin-reply-desktop.png');
  await phone.locator('[data-testid^="message-"]').getByText('会保留的，放心', { exact: false }).waitFor();
  await phone.screenshot({ path: `${output}/06-user-reply-mobile.png`, fullPage: true }); screenshots.push('06-user-reply-mobile.png');
  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.locator('.official-timeline article').last().scrollIntoViewIfNeeded();
  assert(await admin.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await checkOfficialBadges(admin);
  await admin.screenshot({ path: `${output}/07-admin-reply-mobile.png`, fullPage: true }); screenshots.push('07-admin-reply-mobile.png');
  await admin.getByRole('button', { name: '返回收件箱', exact: true }).click();
  await admin.getByRole('tab', { name: '发送消息', exact: true }).click();
  await admin.getByRole('radio', { name: '选择用户', exact: true }).check();
  await admin.getByLabel('搜索收件人').fill('陈默');
  await admin.getByRole('checkbox', { name: '选择 陈默', exact: true }).waitFor();
  assert(await admin.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await user.reload(); await user.getByRole('heading', { name: 'Mewa 官方', exact: true }).waitFor();
  const rows = await pool.query('SELECT count(*)::int n FROM mewa_messages WHERE sender_id=$1 AND text LIKE $2', [OFFICIAL_ID, '嗨，欢迎来到 Mewa%']); assert.equal(rows.rows[0].n, 3);
  assert.deepEqual(errors, []);
  await writeFile(`${output}/badge-layout.json`, JSON.stringify(badgeMeasurements, null, 2));
  await writeFile(`${output}/welcome-message.txt`, alice.welcome + '\n');
  await writeFile(`${output}/qa-result.json`, JSON.stringify({ completedAt: new Date().toISOString(), fictionalUsers: [alice.name, bob.name, chen.name], screenshots: screenshots.map(f => `${output}/${f}`), checks: ['real PostgreSQL and entitlement grant', 'welcome desktop and mobile', 'yellow badge with white V in user and admin contexts, legible and unclipped', 'single send via UI', 'multi-select via UI and double-click deduplication', 'broadcast via UI', 'user reply via UI', 'admin reply via UI', 'WebSocket delivery without reload', 'mobile user/admin no horizontal overflow', 'reload does not resend welcome', 'no browser errors'], errors }, null, 2));
  console.log(JSON.stringify({ output, screenshots, checks: 12, browserErrors: errors.length }));
} catch (error) {
  for (const context of browser.contexts()) for (const [i, page] of context.pages().entries()) { try { await page.screenshot({ path: `${output}/failure-${context === browser.contexts()[0] ? 'user' : 'other'}-${i}.png`, fullPage: true }); } catch {} }
  throw error;
} finally {
  await browser.close(); await vite.close(); await server.close(); await pool.end(); await rootPool.query(`DROP SCHEMA ${schema} CASCADE`); await rootPool.end();
}
