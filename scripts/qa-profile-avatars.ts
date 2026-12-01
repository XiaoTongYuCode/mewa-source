// Loopback UI fixtures only; no Google requests or live account changes.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { skeletonAnalytics, skeletonUserDetail } from '../src/admin/loading-placeholders';

const output = process.env.MEWA_QA_OUTPUT ?? '/tmp/mewa-profile-avatar-qa';
mkdirSync(output, { recursive: true });
const server = await createServer({ envDir: false, server: { host: '127.0.0.1', port: 0 } });
await server.listen();
const base = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
const browser = await chromium.launch();
const photo = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#368b75' } }).png().toBuffer();
const googleAvatar = 'https://lh3.googleusercontent.com/a/fixture=s96-c';
const uploadedAvatar = '/api/auth/avatars/' + 'a'.repeat(32);
const errors: string[] = [], results: unknown[] = [];
try {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, locale: 'zh-CN', reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => errors.push(error.message));
    let avatar = googleAvatar;
    let submitted: any;
    await page.route('https://lh3.googleusercontent.com/**', route => route.fulfill({ contentType: 'image/png', body: photo }));
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === uploadedAvatar) return route.fulfill({ contentType: 'image/png', body: photo });
      if (path === '/api/auth/avatar') avatar = uploadedAvatar;
      if (path === '/api/auth/onboard') {
        submitted = route.request().postDataJSON();
        return route.fulfill({ status: 400, json: { error: '测试提交已收到' } });
      }
      const user = { id: 'google-fixture', email: 'fixture@example.test', name: 'Google Alice', avatar, onboarded: false };
      const data = path === '/api/auth/session' ? { user, demo: false }
        : path === '/api/auth/options' ? { avatars: ['/avatars/onboard-1.svg'], avatar, agent: { id: 'agent-fixture', ownerId: user.id, kind: 'agent', name: 'Mewa', avatar: '/avatars/corn.png', bio: '', soul: '', online: true } }
        : path === '/api/auth/avatar' ? { avatar } : {};
      return route.fulfill({ json: data });
    });
    await page.goto(base + '/chat');
    const name = page.locator('.auth-card[aria-busy="false"] #onboard-name');
    await name.waitFor();
    assert.equal(await name.inputValue(), 'Google Alice');
    await page.waitForFunction(() => (document.querySelector('.auth-avatar-upload img') as HTMLImageElement)?.naturalWidth > 0);
    await page.screenshot({ path: `${output}/onboarding-${viewport.width}.png`, fullPage: true });
    // Keep the first profile step editable and preserve the user's draft on reload.
    await name.fill('我的昵称');
    await page.reload();
    await name.waitFor();
    assert.equal(await name.inputValue(), '我的昵称');
    await page.locator('input[type=file]').setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: photo });
    await page.waitForFunction(expected => document.querySelector('.auth-avatar-upload img')?.getAttribute('src') === expected, uploadedAvatar);
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '返回', exact: true }).click();
    assert.equal(await name.inputValue(), '我的昵称');
    assert.equal(await page.locator('.auth-avatar-upload img').getAttribute('src'), uploadedAvatar);
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.getByRole('button', { name: '进入 mewa', exact: true }).click();
    await page.locator('.auth-error').waitFor();
    assert.equal(submitted.name, '我的昵称');
    assert.equal(submitted.avatar, uploadedAvatar);
    results.push({ viewport, googlePrefill: true, editableProfile: true, restoredDraft: true, replacementSubmitted: true });
    await context.close();
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const accounts = [
    { ...skeletonUserDetail.account, id: 'uploaded', name: '真实头像', avatar: uploadedAvatar },
    { ...skeletonUserDetail.account, id: 'google', name: 'Google Alice', avatar: googleAvatar },
    { ...skeletonUserDetail.account, id: 'missing', name: '无头像', avatar: '/avatars/onboard-1.svg' },
    { ...skeletonUserDetail.account, id: 'broken', name: '失效头像', avatar: '/avatars/does-not-exist.png' },
  ];
  const requested: string[] = [];
  await page.route('https://lh3.googleusercontent.com/**', route => route.fulfill({ contentType: 'image/png', body: photo }));
  await page.route('**/avatars/does-not-exist.png', route => route.fulfill({ status: 404, body: '' }));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    requested.push(path);
    if (path === '/api/billing-admin/official/avatars/uploaded') return route.fulfill({ contentType: 'image/png', body: photo });
    const data = path.endsWith('/session') ? { authenticated: true }
      : path.endsWith('/accounts') ? { accounts, total: accounts.length, page: 1, pageSize: 20 }
      : path.endsWith('/accounts/uploaded') ? { ...skeletonUserDetail, account: accounts[0] }
      : path.endsWith('/activity') ? { ...skeletonAnalytics, totalAccounts: accounts.length }
      : path.endsWith('/official/inbox') ? { threads: [], total: 0, unread: 0, page: 1, pageSize: 30, revision: 0 }
      : {};
    return route.fulfill({ json: data });
  });
  await page.goto(base + '/admin.html');
  await page.getByRole('button', { name: '用户管理', exact: true }).click();
  await page.getByRole('button', { name: '查看用户 真实头像', exact: true }).waitFor();
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll<HTMLImageElement>('.user-avatar img')];
    return images.length === 2 && images.every(image => image.naturalWidth > 0);
  });
  assert.equal(await page.getByRole('button', { name: '查看用户 无头像', exact: true }).locator('.user-avatar').textContent(), '无');
  assert.equal(await page.getByRole('button', { name: '查看用户 失效头像', exact: true }).locator('.user-avatar').textContent(), '失');
  assert(requested.includes('/api/billing-admin/official/avatars/uploaded'));
  assert(!requested.some(path => path.startsWith('/api/auth/avatars')));
  await page.screenshot({ path: `${output}/admin-users.png`, fullPage: true });
  await page.getByRole('button', { name: '查看用户 真实头像', exact: true }).click();
  await page.waitForFunction(() => (document.querySelector('.user-detail-heading .user-avatar img') as HTMLImageElement)?.naturalWidth > 0);
  results.push({ adminRealPhotos: true, missingAndBrokenFallbacks: true, adminImageEndpoint: true, detailPhoto: true });
  await context.close();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, results, output }, null, 2));
} finally { await browser.close(); await server.close(); }
