/** Real-component interaction regression, offline synthetic data only.
 * node --import tsx scripts/qa-ui-motion.ts [--serve]
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium, webkit, type Page } from 'playwright';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'docs/qa/ui-motion-20261028');
const cache = await mkdtemp(resolve(tmpdir(), 'mewa-motion-qa-'));
await mkdir(output, { recursive: true });
const entry = '/scripts/qa-ui-motion/index.html';
const offline: Plugin = {
  name: 'offline-motion-fixture', enforce: 'pre',
  resolveId(source, importer) {
    if (importer && source.startsWith('.') && resolve(dirname(importer.split('?')[0]), source).replace(/\.tsx?$/, '') === resolve(root, 'src/lib/client')) return resolve(root, 'scripts/qa-ui-motion/client.ts');
  },
  transformIndexHtml: { order: 'post', handler: html => html.replace(/<script type="module" src="\/@vite\/client"><\/script>/, '') },
  configureServer(server) { server.middlewares.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'");
    const path = (req.url ?? '').split('?')[0];
    if (path.startsWith('/api/') || path === '/ws') { res.writeHead(403); res.end(); return; }
    if (path === '/' || /^\/(ideas|goals|chat|friends|agents)/.test(path)) req.url = entry;
    next();
  }); },
};
const server = await createServer({ root, configFile: false, envDir: false, cacheDir: cache, plugins: [offline, react()], server: { host: '127.0.0.1', port: 4198, strictPort: true, hmr: false } });
await server.listen();
const url = 'http://127.0.0.1:4198';
if (process.argv.includes('--serve')) { console.log(`Offline preview: ${url}/ideas`); await new Promise(() => {}); }
const results: unknown[] = [];
const errors: string[] = [];
async function settle(page: Page) { await page.waitForTimeout(450); }
async function noOverflow(page: Page) { assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'horizontal page overflow'); }
try {
  for (const [engine, browserType] of Object.entries({ chromium, webkit })) {
    const browser = await browserType.launch();
    try {
      for (const [width, reduced, dark] of [[1280, false, false], [390, false, true], [1280, true, true], [320, true, false]] as const) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: reduced ? 'reduce' : 'no-preference', colorScheme: dark ? 'dark' : 'light', locale: 'zh-CN', hasTouch: width < 700 });
        const page = await context.newPage(); page.setDefaultTimeout(10000);
        page.on('pageerror', e => errors.push(`${engine}/${width}: ${e.message}`));
        const label = `${engine}-${width}-${reduced ? 'reduced' : 'motion'}`;
        await page.goto(`${url}/ideas`);
        await page.locator('.initiative-row-open').first().waitFor(); await settle(page);
        await page.evaluate(() => {
          const row = document.querySelector<HTMLElement>('.initiative-idea-row')!;
          row.dataset.identity = 'retained';
          const qa = window as any; qa.arrivals = [];
          document.addEventListener('transitionrun', event => { const node = event.target as HTMLElement; if (node.matches('.initiative-idea-row')) qa.arrivals.push(node.textContent); });
          qa.motionFixture.ideas.push({ ...qa.motionFixture.ideas[0], id: 'idea-2', title: '留一点时间，整理最近的灵感' });
          window.dispatchEvent(new Event('focus'));
        });
        await page.getByRole('button', { name: /留一点时间/ }).first().waitFor(); await settle(page);
        const arrivals = await page.evaluate(() => ({ original: document.querySelector('.initiative-idea-row')?.getAttribute('data-identity'), runs: (window as any).arrivals }));
        assert.equal(arrivals.original, 'retained');
        if (!reduced) { assert.ok(arrivals.runs.length > 0, 'new ideas animate'); assert.ok(arrivals.runs.every((v: string) => v.includes('留一点时间')), 'existing ideas must not replay'); }
        else assert.equal(arrivals.runs.length, 0);
        const idea = page.locator('.initiative-row-open').first();
        await idea.click(); await settle(page);
        assert.equal(await page.locator('.initiative-start').evaluate(el => el.getBoundingClientRect().height), 32);
        assert.equal(await page.locator('.initiative-modal .modal-heading .icon-button').evaluate(el => el.getBoundingClientRect().height), 32);
        await page.screenshot({ path: `${output}/${label}-idea.png` });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.activeElement?.matches('.initiative-row-open'));
        // Reopen during the close transition, then wait past its old cleanup deadline.
        await idea.evaluate(el => (el as HTMLButtonElement).click()); await settle(page);
        assert.equal(await page.locator('.initiative-modal[data-open="true"]').count(), 1);
        await page.keyboard.press('Escape'); await settle(page);
        assert.equal(await page.locator('.modal-backdrop').count(), 0);
        await noOverflow(page);
        await page.goto(`${url}/chat/motion-chat`);
        const card = page.locator('.artifact-card').first(); await card.waitFor(); await settle(page);
        const widths = await card.evaluate(async el => {
          (el as HTMLButtonElement).focus(); (el as HTMLButtonElement).click();
          const samples: number[] = [];
          for (let i = 0; i < 12; i++) { await new Promise(requestAnimationFrame); samples.push(document.querySelector('.app-shell')!.getBoundingClientRect().width); }
          return samples;
        });
        await settle(page);
        const frame = page.locator('.artifact-panel-frame');
        assert.equal(await frame.count(), 1);
        assert.equal(await frame.evaluate(el => Math.round(el.getBoundingClientRect().width)), width <= 900 ? width : width / 2);
        if (width > 900 && !reduced) assert.ok(widths.some(w => w < width - 1 && w > width / 2 + 1), 'chat width should interpolate');
        assert.equal(await page.locator('.artifact-toolbar button').first().evaluate(el => el.getBoundingClientRect().height), 32);
        await noOverflow(page); await page.screenshot({ path: `${output}/${label}-file.png` });
        if (width > 900) {
          const resize = page.getByRole('separator', { name: '调整面板大小' });
          await resize.focus(); await page.keyboard.press('Home'); await settle(page);
          assert.equal(await resize.getAttribute('aria-valuenow'), '32');
          await page.keyboard.press('End'); await settle(page);
          assert.equal(await resize.getAttribute('aria-valuenow'), '75');
          await page.getByRole('button', { name: '全屏', exact: true }).click(); await settle(page);
          assert.equal(await page.locator('.app-shell').evaluate(el => (el as HTMLElement).inert), true);
          await page.getByRole('button', { name: '退出全屏', exact: true }).click(); await settle(page);
        } else {
          assert.equal(await page.locator('.artifact-panel').getAttribute('aria-modal'), 'true');
          await page.getByRole('button', { name: '关闭文件', exact: true }).focus(); await page.keyboard.press('Tab');
          assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '查看源码');
        }
        await page.getByRole('button', { name: '关闭文件', exact: true }).click();
        await page.waitForFunction(() => document.activeElement?.matches('.artifact-card'));
        await card.evaluate(el => (el as HTMLButtonElement).click()); await settle(page);
        assert.equal(await frame.getAttribute('data-open'), 'true');
        // Same-file selection must retain its loaded contents, not get stuck in a skeleton.
        if (width > 900) { await card.evaluate(el => (el as HTMLButtonElement).click()); await settle(page); }
        assert.equal(await page.locator('.artifact-panel .skeleton-content').count(), 0);
        await page.keyboard.press('Escape'); await settle(page);
        assert.equal(await frame.count(), 0);
        assert.equal(await page.locator('body').evaluate(el => /artifact-(open|present|resizing)/.test(el.className)), false);
        assert.equal(await page.locator('.app-shell').evaluate(el => Math.round(el.getBoundingClientRect().width)), width);
        await page.evaluate(() => { (window as any).motionFixture.artifactFailure = true; });
        await card.click(); await page.getByRole('button', { name: '重试', exact: true }).waitFor();
        await page.evaluate(() => { (window as any).motionFixture.artifactFailure = false; });
        await page.getByRole('button', { name: '重试', exact: true }).click(); await settle(page);
        assert.equal(await page.locator('.artifact-panel .skeleton-content').count(), 0);
        await page.keyboard.press('Escape'); await settle(page);
        await noOverflow(page);
        results.push({ engine, width, reduced, dark, newIdeaOnly: true, dialogReversal: true, sidebarReversal: true, keyboardAndFocus: true, retry: true, controls32px: true, widths });
        console.log(`PASS ${label}`);
        await context.close();
      }
    } finally { await browser.close(); }
  }
  assert.deepEqual(errors, []);
} finally {
  await writeFile(`${output}/results.json`, JSON.stringify({ results, errors }, null, 2));
  await server.close(); await rm(cache, { recursive: true, force: true });
}
