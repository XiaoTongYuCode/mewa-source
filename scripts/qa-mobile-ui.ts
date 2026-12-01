/** Real App browser regression; fictional data only, no API, account, or .env access.
 * node --import tsx scripts/qa-mobile-ui.ts [output-directory] [--record-baseline]
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium, webkit, type Page } from 'playwright';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(process.argv[2] ?? 'docs/qa/reaction-layout');
const baseline = process.argv.includes('--record-baseline');
const cache = await mkdtemp(resolve(tmpdir(), 'mewa-reaction-qa-'));
await mkdir(output, { recursive: true });
const snapshotDirectory = resolve(root, 'scripts/welcome-snapshot');
const entry = '/scripts/welcome-snapshot/index.html';
const fixtureSource = `
import type { Bootstrap, Message } from '../../src/types';
export const actorId = 'welcome-you';
export const snapshotLocale = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh-CN';
const options = new URLSearchParams(location.search);
const scenario = options.get('scenario') ?? 'short';
const kind = options.get('kind') === 'group' ? 'group' : 'direct';
export const initialConversationId = 'reaction-layout';
const peer = 'welcome-mewa';
const at = '2026-10-25T07:00:00.000Z';
const text = scenario === 'long' || scenario === 'mixed' ? '这是一段较长的消息，用于检查手机窄屏中的自动换行。'.repeat(6)
  : scenario === 'paragraphs' ? '这是较长的第一段，用于检查各段气泡的独立宽度。'.repeat(4) + '\\n\\n完成。'
  : scenario === 'link' ? '参考链接：https://example.com/notes'
  : scenario === 'image' || scenario === 'file' ? ''
  : scenario === 'emoji' ? '👍' : scenario === 'artifact' ? '文件已整理完成。' : 'Hao';
const reactions = scenario === 'multiple'
  ? Object.fromEntries(['👍','❤️','😂','😮','🎉','🔥','💛','👏','🤔','😀','😍','👀'].map((emoji, i) => [emoji, [i % 2 ? actorId : peer]]))
  : scenario === 'none' ? {} : { '👍': [peer] };
export const initialFixture: Bootstrap = {
  version: 1, revision: 1, provider: 'demo',
  principals: [
    { id: actorId, name: '你', kind: 'human', avatar: '', bio: '', online: true },
    { id: peer, name: 'Mewa', kind: 'agent', avatar: '', bio: '', online: true, ownerId: actorId,
      avatarAppearance: { shape: 'cercle', color: 'bleu' } },
  ],
  conversations: [{ id: initialConversationId, name: '布局验证', kind, memberIds: [actorId, peer], ownerId: actorId, createdAt: at }],
  friendIds: [peer, 'welcome-friend'],
  messages: [peer, actorId].map((senderId, i): Message => ({
    id: i ? 'own' : 'incoming', conversationId: initialConversationId, senderId, text,
    createdAt: new Date(Date.parse(at) + i * 1000).toISOString(), reactions,
    recipientIds: [i ? peer : actorId], readBy: { [i ? peer : actorId]: at },
    ...(['artifact', 'mixed'].includes(scenario) ? { artifacts: [{ id: 'example', agentId: peer, name: 'example.py', title: '示例 Python 文件', summary: '', revision: 1, preview: 'print("Hello Mewa")' }] } : {}),
    ...(scenario === 'image' ? { attachment: { type: 'image', name: '示例图片', url: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#DCE9E2"/></svg>') } } : {}),
    ...(scenario === 'file' ? { attachment: { type: 'file', name: 'example.py', url: '/example.py', size: '1 KB' } } : {}),
  })),
  replying: [], agentRequests: [], avatarActivities: [], avatarEvents: [], agentActivities: [],
};
initialFixture.principals.push({ id: 'welcome-friend', name: '小夏', kind: 'human', avatar: '', bio: '一起讨论周末计划', online: true });
if (kind === 'direct') initialFixture.conversations.push({ id: 'sample-sidechat', name: '示例旁聊', kind: 'direct', memberIds: [actorId, peer], ownerId: actorId, createdAt: at, thread: { parentId: initialConversationId, purpose: 'task', category: 'task' } });
`;

const offlineFixture: Plugin = {
  name: 'reaction-layout-offline-fixture', enforce: 'pre',
  resolveId(source, importer) {
    if (!importer || !source.startsWith('.')) return;
    const target = resolve(dirname(importer.split('?', 1)[0]), source).replace(/\.(?:tsx?|jsx?)$/, '');
    if (target === resolve(root, 'src/lib/client')) return resolve(snapshotDirectory, 'client.ts');
  },
  transform(code, id) {
    if (id === resolve(snapshotDirectory, 'fixture.ts')) return fixtureSource;
    if (id === resolve(snapshotDirectory, 'main.tsx')) return `${code}\nimport '../../src/components/auth.css';\nimport '../../src/components/mobile-ui.css';`;
    if (id === resolve(snapshotDirectory, 'client.ts')) return code.replace("  return unavailable(path);\n}", `
  if (pathname === '/invitations' && body && method === 'POST') {
    const qa = window as any;
    (qa.invitationRequests ??= []).push(body);
    return await new Promise((resolve, reject) => { qa.resolveInvitation = resolve; qa.rejectInvitation = () => reject(new ApiRequestError('暂时无法生成链接，请重试。', 500)); }) as T;
  }
  if (pathname === '/people/search') return { people: [initialFixture.principals.at(-1)], hasMore: false } as T;
  return unavailable(path);
}`);
  },
  transformIndexHtml: { order: 'post', handler(html) {
    return html.replace(/<script type="module" src="\/@vite\/client"><\/script>/, '');
  } },
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'");
      const path = (req.url ?? '').split('?', 1)[0];
      if (path.startsWith('/api/') || path === '/ws') { res.writeHead(403); res.end(); return; }
      if (path === '/' || path.startsWith('/chat/')) req.url = entry;
      next();
    });
  },
};
const server = await createServer({
  root, configFile: false, envDir: false, cacheDir: cache,
  plugins: [offlineFixture, react()],
  server: { host: '127.0.0.1', port: 4385, strictPort: true, hmr: false },
});
await server.listen();
const address = server.httpServer!.address();
assert(address && typeof address !== 'string');
const url = `http://127.0.0.1:${address.port}${entry}`;
const results: unknown[] = [];
const failures: string[] = [];
const pageErrors: string[] = [];

async function geometry(page: Page, id: string) {
  return page.getByTestId(`message-${id}`).evaluate(row => {
    const boxes = Object.fromEntries(['.message-content', '.message-piece:last-child > :first-child', '.reactions', '.bubble-actions button'].map(selector => {
      const element = row.querySelector<HTMLElement>(selector);
      if (!element) return [selector, null];
      const r = element.getBoundingClientRect();
      return [selector, { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }];
    }));
    return { content: boxes['.message-content']!, surface: boxes['.message-piece:last-child > :first-child']!, reactions: boxes['.reactions'], action: boxes['.bubble-actions button']!,
      badges: row.querySelectorAll('.reaction-badge').length,
      overflow: document.documentElement.scrollWidth > innerWidth,
      anchorOverflow: !!row.querySelector('.reactions') && row.querySelector('.reactions')!.scrollWidth > row.querySelector('.reactions')!.clientWidth,
    };
  });
}

try {
  for (const [engine, browserType] of Object.entries({ chromium, webkit })) {
    const browser = await browserType.launch();
    try {
      for (const width of process.env.QA_SUITE === 'social' ? [] : [320, 390, 700, 701, 1280]) {
        for (const kind of ['direct', 'group']) {
          const scenarios = process.env.QA_SCENARIOS?.split(',') ?? (baseline || width === 700 || width === 701 ? ['short'] : ['short', 'long', 'emoji', 'artifact', 'mixed', 'paragraphs', 'image', 'file', 'link', 'multiple', 'none']);
          for (const scenario of scenarios) {
            if (process.env.QA_ONLY && `${engine}-${width}-${kind}-${scenario}` !== process.env.QA_ONLY) continue;
            const compact = width <= 700;
            const context = await browser.newContext({ viewport: { width, height: 920 }, hasTouch: compact,
              reducedMotion: 'reduce', colorScheme: width === 320 ? 'dark' : 'light', locale: 'zh-CN' });
            const page = await context.newPage();
            page.on('pageerror', error => pageErrors.push(`${engine}/${width}/${kind}/${scenario}: ${error.message}`));
            const key = `${engine}-${width}-${kind}-${scenario}`;
            try {
              page.setDefaultTimeout(10000);
              await page.goto(`${url}?kind=${kind}&scenario=${scenario}`);
              await page.getByTestId('message-own').locator('.bubble-actions button').first().waitFor({ state: 'attached' });
              await page.evaluate(() => document.fonts.ready);
              if (scenario === 'image') await page.locator('.shared-image img').evaluateAll(images => Promise.all(images.map(image => (image as HTMLImageElement).decode())));
              assert.equal(await page.getByRole('button', { name: '在旁聊中继续', exact: true }).count(), 0);
              if (!compact) {
                const receipt = page.getByTestId('message-own').locator('.read-receipt');
                assert.equal((await receipt.innerText()).trim(), '已读');
                assert.equal(await receipt.locator('svg').count(), 0);
                if (kind === 'group') {
                  await receipt.getByRole('button').click();
                  await page.getByRole('dialog', { name: '消息已读详情', exact: true }).waitFor();
                  await page.keyboard.press('Escape');
                }
              }
              for (const id of ['incoming', 'own']) {
                const row = page.getByTestId(`message-${id}`);
                await row.locator('.bubble-actions button').first().scrollIntoViewIfNeeded();
                const before = await geometry(page, id);
                const check = (condition: boolean, detail: string) => { if (!condition) failures.push(`${key}/${id}: ${detail}`); };
                check(!before.overflow, 'viewport overflow');
                check(before.surface.width > 0 && before.surface.height > 0, 'message surface collapsed');
                check(!before.anchorOverflow, 'reaction overflow');
                if (scenario !== 'none') {
                  check(before.badges === (scenario === 'multiple' ? 12 : 1), 'missing or duplicated reactions');
                  check(Math.abs(before.reactions!.y - (before.surface.bottom - 8)) < 1, 'reaction detached from final surface bottom');
                  check(Math.abs(before.reactions!.right - (before.surface.right - 4)) < 1, 'reaction detached from final surface right edge');
                  if (scenario === 'mixed' && !compact) check(before.content.width > before.surface.width + 40, 'fixture must have text wider than its final card');
                  if (compact) check(before.reactions!.bottom + 3 <= before.action.y, 'reaction is below or overlaps action hit target');
                } else check(before.badges === 0, 'unexpected empty reaction row');
                if (!compact) check(id === 'own' ? before.action.right <= before.content.x : before.action.x >= before.content.right, 'desktop actions moved into content');
                if (!baseline) {
                  await row.hover();
                  if (compact || id === 'own') {
                    await row.getByRole('button', { name: '更多消息操作', exact: true }).click();
                    const menu = page.getByRole(compact ? 'dialog' : 'menu', { name: '消息操作', exact: true });
                    await menu.waitFor();
                    assert.equal(await menu.getByRole('button', { name: '在旁聊中继续', exact: true }).count(), 0);
                    if (engine === 'webkit' && width === 390 && kind === 'direct' && scenario === 'short' && id === 'own')
                      await page.screenshot({ path: resolve(output, `${key}-menu.png`) });
                    if (compact) await menu.getByRole('button', { name: '关闭消息操作', exact: true }).last().click();
                    else await page.keyboard.press('Escape');
                    await menu.waitFor({ state: 'detached' });
                  } else {
                    await row.getByRole('button', { name: '回应 Mewa 的消息', exact: true }).click();
                    const picker = page.getByRole('menu', { name: '选择回应表情', exact: true });
                    await picker.waitFor();
                    await page.keyboard.press('Escape');
                    await picker.waitFor({ state: 'detached' });
                  }
                }
                const after = await geometry(page, id);
                if (compact || before.reactions) check(Math.abs((before.reactions?.y ?? before.action.y) - before.content.bottom - ((after.reactions?.y ?? after.action.y) - after.content.bottom)) < 1, 'menu changed relative layout');
                results.push({ key, id, ...after });
              }
              if ((width === 390 && kind === 'direct' && ['short', 'long', 'emoji', 'artifact', 'mixed', 'multiple'].includes(scenario)) || (width === 1280 && kind === 'group' && scenario === 'short') || (width === 1280 && kind === 'direct' && scenario === 'mixed'))
                await page.screenshot({ path: resolve(output, `${key}.png`) });
            } catch (error) { failures.push(`${key}: ${error instanceof Error ? error.message : error}`); console.error(failures.at(-1)); console.error(pageErrors); await page.screenshot({ path: resolve(output, `${key}-error.png`) }); await writeFile(resolve(output, `${key}-error.html`), await page.content()); }
            finally { await context.close(); }
          }
        }
      }
      if (!baseline && !process.env.QA_ONLY && process.env.QA_SUITE !== 'messages') await verifySocialAndComposer(browser, engine);
    } finally { await browser.close(); }
  }
} finally {
  await server.close();
  await rm(cache, { recursive: true, force: true });
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ baseline, results, failures, pageErrors }, null, 2));
}
console.log(JSON.stringify({ baseline, checks: results.length, failures, pageErrors, output }, null, 2));
if (!baseline) { assert.equal(failures.length, 0); assert.equal(pageErrors.length, 0); }
async function verifySocialAndComposer(browser: import('playwright').Browser, engine: string) {
  for (const width of [320, 390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 920 }, hasTouch: width < 700, reducedMotion: 'reduce', locale: 'zh-CN', colorScheme: width === 320 ? 'dark' : 'light' });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const key = `${engine}-${width}`;
    page.on('pageerror', error => pageErrors.push(`${key}/social: ${error.message}`));
    await page.addInitScript(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { if (window.failCopy) throw new Error('Local clipboard failure'); window.copiedText = text; } } });`);
    async function controlHeights(label: string) {
      const controls = await page.locator('.social-form-dialog .modal').evaluate(modal => [...modal.querySelectorAll<HTMLElement>('.button, .icon-button, input:not([type="checkbox"]):not([type="radio"]):not([hidden])')].map(el => ({ name: el.getAttribute('aria-label') ?? el.textContent, height: el.getBoundingClientRect().height })).filter(item => item.height > 0));
      assert(controls.length > 1);
      assert(controls.every(item => Math.abs(item.height - 32) < 0.5), `${label}: ${JSON.stringify(controls)}`);
      assert(await page.locator('.social-form-dialog .modal').evaluate(el => el.scrollWidth <= el.clientWidth), `${label}: dialog overflow`);
      results.push({ key, view: label, controls });
    }
    async function closeDialog(title: string) {
      await page.getByRole('dialog', { name: title, exact: true }).getByRole('button', { name: `关闭${title}`, exact: true }).last().click();
      await page.getByRole('dialog', { name: title, exact: true }).waitFor({ state: 'detached' });
    }
    try {
      await page.goto(`${url}?kind=group&scenario=short`);
      await page.getByTestId('message-own').waitFor();
      for (const mode of ['invite', 'add']) {
        async function open() {
          if (mode === 'invite') {
            await page.getByRole('button', { name: '更多聊天操作', exact: true }).click();
            await page.getByRole('button', { name: '邀请朋友', exact: true }).click();
          } else {
            await page.locator('.nav-friends').click();
            await page.locator('.social-find-friends').click();
          }
        }
        const title = mode === 'invite' ? '邀请进群' : '添加朋友与伙伴';
        await open();
        const dialog = page.getByRole('dialog', { name: title, exact: true });
        await dialog.waitFor();
        await controlHeights(`${mode}-default`);
        const row = dialog.locator('.invite-link-controls');
        const initialHeight = (await row.boundingBox())!.height;
        assert.equal(await row.getByText('链接邀请', { exact: true }).count(), 1);
        if (width === 390) await page.screenshot({ path: resolve(output, `${key}-${mode}-default.png`) });
        await dialog.getByRole('button', { name: '生成链接', exact: true }).click();
        assert(await dialog.getByRole('button', { name: '生成中…', exact: true }).isDisabled());
        await controlHeights(`${mode}-pending`);
        await page.evaluate(() => (window as any).rejectInvitation());
        await dialog.getByText('暂时无法生成链接，请重试。', { exact: true }).waitFor();
        await dialog.getByRole('button', { name: '生成链接', exact: true }).click();
        await page.evaluate(() => (window as any).resolveInvitation({ path: '/invite/local-fixture-only' }));
        const link = dialog.getByRole('textbox', { name: '邀请链接', exact: true });
        await link.waitFor();
        assert.equal(await row.locator('.invite-link-label').count(), 0);
        assert.equal((await row.boundingBox())!.height, initialHeight);
        await controlHeights(`${mode}-generated`);
        await dialog.getByRole('button', { name: '复制链接', exact: true }).click();
        await dialog.getByRole('button', { name: '已复制', exact: true }).waitFor();
        assert.equal(await page.evaluate(() => (window as any).copiedText), await link.inputValue());
        if (width === 390) await page.screenshot({ path: resolve(output, `${key}-${mode}-copied.png`) });
        await page.evaluate(() => { (window as any).failCopy = true; });
        await dialog.getByRole('button', { name: '已复制', exact: true }).click();
        await dialog.getByText('请复制上方链接。', { exact: true }).waitFor();
        assert(await link.evaluate(el => el === document.activeElement && (el as HTMLInputElement).selectionEnd === (el as HTMLInputElement).value.length));
        await page.evaluate(() => { (window as any).failCopy = false; });
        if (mode === 'add') {
          await dialog.getByRole('searchbox', { name: '搜索昵称或邮箱' }).fill('小夏');
          await dialog.getByRole('button', { name: '查找', exact: true }).click();
          await dialog.locator('.invite-member').waitFor();
          await controlHeights('add-search-result');
        }
        const requests = await page.evaluate(() => (window as any).invitationRequests);
        assert.deepEqual(requests.slice(-2), mode === 'invite' ? [{ conversationId: 'reaction-layout' }, { conversationId: 'reaction-layout' }] : [{}, {}]);
        await closeDialog(title);
        await open();
        assert.equal(await page.getByRole('textbox', { name: '邀请链接', exact: true }).count(), 0);
        assert.equal(await page.getByRole('button', { name: '生成链接', exact: true }).count(), 1);
        await page.getByRole('button', { name: '生成链接', exact: true }).click();
        await closeDialog(title);
        await open();
        await page.evaluate(() => (window as any).resolveInvitation({ path: '/invite/closed-dialog-fixture' }));
        assert.equal(await page.getByRole('textbox', { name: '邀请链接', exact: true }).count(), 0);
        await closeDialog(title);
      }
      await page.getByRole('button', { name: '新建群聊', exact: true }).click();
      await page.getByRole('dialog', { name: '新建群聊', exact: true }).waitFor();
      await controlHeights('group-create');
      await closeDialog('新建群聊');
      await page.goto(`${url}?kind=group&scenario=short`);
      await page.getByRole('button', { name: '更多聊天操作', exact: true }).click();
      await page.getByRole('button', { name: '修改群名称', exact: true }).click();
      await controlHeights('group-rename');
      await closeDialog('修改群名称');

      await page.goto(`${url}?kind=direct&scenario=short`);
      await page.getByTestId('message-own').waitFor();
      if (width < 700) {
        assert.equal(await page.locator('.companion-menu').count(), 0);
        await page.getByRole('button', { name: '打开聊天列表', exact: true }).click();
        await page.locator('.mobile-inbox-drawer').waitFor();
        assert.equal(await page.getByRole('searchbox', { name: '搜索旁聊' }).count(), 0);
        if (width === 390) await page.screenshot({ path: resolve(output, `${key}-chat-list.png`) });
        await page.locator('[data-own-companion="true"]').click();
        await page.locator('.mobile-inbox-drawer').waitFor({ state: 'detached' });
        assert.equal(await page.locator('.companion-menu').count(), 0);
      } else {
        await page.locator('[data-own-companion="true"]').click();
        await page.getByRole('searchbox', { name: '搜索旁聊' }).waitFor();
        await page.getByRole('button', { name: '示例旁聊', exact: true }).waitFor();
        await page.screenshot({ path: resolve(output, `${key}-sidechat-desktop.png`) });
        await page.setViewportSize({ width: 390, height: 920 });
        await page.waitForFunction(() => !document.querySelector('.companion-menu'));
        await page.setViewportSize({ width, height: 920 });
      }
      results.push({ key, view: 'sidechat-breakpoint', passed: true });

      const field = page.getByRole('textbox', { name: '消息输入框', exact: true });
      await field.fill('');
      const emptyHeight = (await page.locator('.composer').boundingBox())!.height;
      assert(Math.abs(emptyHeight - (width < 700 ? 48 : 58)) < 0.5, `empty composer: ${emptyHeight}`);
      await field.fill('一条消息');
      const send = page.getByRole('button', { name: '发送消息', exact: true });
      const sendBounds = (await send.boundingBox())!;
      const addBounds = (await page.getByRole('button', { name: '添加内容', exact: true }).boundingBox())!;
      assert(Math.abs(sendBounds.y + sendBounds.height / 2 - addBounds.y - addBounds.height / 2) < 0.5, 'composer button alignment');
      if (width === 390) await page.screenshot({ path: resolve(output, `${key}-composer-single.png`) });
      await field.fill('第一行\n第二行\n第三行');
      assert((await page.locator('.composer').boundingBox())!.height > emptyHeight);
      await field.fill('长消息\n'.repeat(40));
      assert(await field.evaluate(el => el.clientHeight <= 192 && el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto'));
      if (width === 390) await page.screenshot({ path: resolve(output, `${key}-composer-multiline.png`) });
      if (width < 700) {
        await field.fill('键盘视口中的消息');
        await field.focus();
        await page.evaluate(() => { Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 400 }); window.visualViewport!.dispatchEvent(new Event('resize')); });
        await page.locator('.app-shell.keyboard-open').waitFor();
        const bounds = (await page.locator('.composer').boundingBox())!;
        assert(bounds.y >= 0 && bounds.y + bounds.height <= 400, 'composer outside keyboard viewport');
        assert.equal(await page.locator('.nav-rail').isVisible(), false);
        if (width === 390) await page.screenshot({ path: resolve(output, `${key}-composer-keyboard.png`) });
        await page.evaluate(() => { Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 920 }); window.visualViewport!.dispatchEvent(new Event('resize')); });
        await page.waitForFunction(() => !document.querySelector('.keyboard-open'));
      }
      await field.fill('');
      assert.equal((await page.locator('.composer').boundingBox())!.height, emptyHeight);
      await page.getByRole('button', { name: '添加内容', exact: true }).click();
      await page.getByRole(width < 700 ? 'button' : 'menuitem', { name: '添加附件', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('input[type="file"]').setInputFiles({ name: 'local-example.txt', mimeType: 'text/plain', buffer: Buffer.from('Fictional local attachment') });
      await page.locator('.attachment-preview').waitFor();
      assert(await page.getByRole('button', { name: '发送消息', exact: true }).isEnabled());
      assert((await page.locator('.composer').boundingBox())!.height === emptyHeight);
      if (width === 390) await page.screenshot({ path: resolve(output, `${key}-composer-attachment.png`) });
      results.push({ key, view: 'composer', emptyHeight, multilineAndKeyboard: true, attachment: true });
      await page.goto(`${url}?kind=group&scenario=short&lang=en`);
      await page.locator('.nav-friends').click();
      await page.locator('.social-find-friends').click();
      await page.getByRole('button', { name: 'Create link', exact: true }).waitFor();
      await controlHeights('english-add');
    } catch (error) {
      failures.push(`${key}/social: ${error instanceof Error ? error.message : error}`);
      console.error(failures.at(-1));
      await page.screenshot({ path: resolve(output, `${key}-social-error.png`) });
    } finally { await context.close(); }
  }
}
