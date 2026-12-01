// Real auth UI with loopback-only fixtures; no mail, registration or external writes.
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const server = await createServer({ envDir: false, server: { host: '127.0.0.1', port: 0 } });
await server.listen();
const base = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
const browser = await chromium.launch();
const results: unknown[] = [];
try {
  for (const viewport of [{ width: 393, height: 672 }, { width: 375, height: 600 }, { width: 320, height: 480 }, { width: 844, height: 390 }, { width: 1280, height: 900 }]) {
    const mobile = viewport.width <= 700 || viewport.height <= 500;
    const context = await browser.newContext({ viewport, locale: 'zh-CN', reducedMotion: 'reduce', hasTouch: mobile, isMobile: mobile });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    let submissions = 0;
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      const user = { id: 'layout-fixture', email: 'fixture@example.test', name: '测试用户', avatar: '/avatars/onboard-1.svg', onboarded: false };
      if (path === '/api/auth/onboard') {
        submissions++;
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '测试提交已收到' }) });
      }
      const data = path === '/api/auth/session' ? { user, demo: false }
        : path === '/api/auth/options' ? { avatars: [user.avatar], avatar: user.avatar, agent: { id: 'fixture-agent', ownerId: user.id, kind: 'agent', name: 'Mewa', avatar: '/avatars/corn.png', bio: '', soul: '', online: true } }
        : {};
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
    });
    await page.goto(base + '/chat');
    // The skeleton input is inert until options and the saved draft are loaded.
    // Filling it early races with initialization on a cold CI browser.
    await page.locator('.auth-card[aria-busy="false"] #onboard-name').fill('测试用户');
    await page.locator('.auth-primary').click();
    await page.locator('#onboard-agent-form').waitFor();
    await page.locator('.auth-screen').evaluate(element => { element.scrollTop = 0; });
    const layout = await page.locator('.auth-screen').evaluate(element => ({
      height: element.getBoundingClientRect().height, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
      cardTop: element.querySelector('.auth-card')!.getBoundingClientRect().top,
      horizontalOverflow: element.scrollWidth > element.clientWidth,
    }));
    if (mobile) {
      assert.equal(layout.height, viewport.height, JSON.stringify({ viewport, layout }));
      assert(layout.cardTop <= 110, 'short mobile layout must not waste space above the avatar');
      if (layout.scrollHeight > layout.clientHeight) {
        await page.mouse.move(viewport.width / 2, viewport.height / 2);
        await page.mouse.wheel(0, 2000);
        await page.waitForFunction(() => document.querySelector('.auth-screen')!.scrollTop > 0);
      }
    }
    assert.equal(layout.horizontalOverflow, false);
    const submit = page.getByRole('button', { name: '进入 mewa', exact: true });
    await submit.scrollIntoViewIfNeeded();
    const bounds = await submit.boundingBox();
    assert(bounds && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height, JSON.stringify({ viewport, bounds }));
    assert.equal(bounds.height, 40);
    // A real pointer click must reach the submit handler, even in the short viewport.
    const receipt = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/onboard');
    await submit.click();
    assert.equal((await receipt).status(), 400);
    await page.locator('.auth-error').waitFor();
    assert.equal(submissions, 1);
    // A keyboard-sized viewport still lets the user reach the editable name and action.
    if (mobile) {
      await page.setViewportSize({ width: viewport.width, height: 320 });
      await page.getByRole('textbox', { name: '伙伴名字', exact: true }).fill('小伙伴');
      await submit.scrollIntoViewIfNeeded();
      const keyboardBounds = await submit.boundingBox();
      assert(keyboardBounds && keyboardBounds.y >= 0 && keyboardBounds.y + keyboardBounds.height <= 320);
    }
    results.push({ viewport, layout, submitReachable: true, submissions });
    await context.close();
  }
  console.log(JSON.stringify({ passed: true, results }, null, 2));
} finally { await browser.close(); await server.close(); }
