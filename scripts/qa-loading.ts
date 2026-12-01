/** Browser geometry checks against real components with held, local-only responses.
 * Run dev:web on 4197, then: node --import tsx scripts/qa-loading.ts */
import { chromium } from 'playwright';
import { mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { skeletonAccount, skeletonBilling, skeletonIdeas, skeletonGoals, skeletonOrders, skeletonWorkspace, skeletonDate } from '../src/components/loading-placeholders';
import { skeletonAnalytics, skeletonUsers, skeletonUserDetail, skeletonSiteUsage, skeletonConfig, skeletonCommerce } from '../src/admin/loading-placeholders';
import assert from 'node:assert/strict';
const output = 'docs/qa/loading-20261021';
await mkdir(output, { recursive: true });
const fixtureDirectory = await mkdtemp(join(process.cwd(), '.qa-loading-'));
const fixtureUrl = `http://localhost:4197/${basename(fixtureDirectory)}/index.html`;
await writeFile(join(fixtureDirectory, 'index.html'), '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/scripts/qa-loading-preview.tsx"></script></body></html>');
const browser = await chromium.launch({ headless: true });
const results: unknown[] = [];
const errors: string[] = [];
const cases: Record<string, string[]> = {
  'auth-login': ['.auth-card', '.auth-google-button', '.auth-primary', '.auth-input'],
  invitation: ['.auth-card', '.auth-card h1', '.auth-description', '.auth-primary', '.invitation-cancel'],
  artifact: ['.artifact-panel', '.artifact-panel > header', '.artifact-scroll article', '.artifact-markdown h1', '.artifact-markdown h2'],
  'billing-usage': ['.billing-header', '.billing-tabs', '.commerce-balance-card', '.billing-overview', '.billing-history', '.billing-event summary'],
  'billing-plans': ['.billing-header', '.billing-tabs', '.billing-plans-toolbar', '.billing-plan', '.commerce-plan-button'],
  'billing-orders': ['.billing-header', '.billing-tabs', '.commerce-order-row'],
  ideas: ['.initiative-heading', '.initiative-section-heading', '.initiative-row-main'],
  goals: ['.initiative-heading', '.initiative-tracking', '.initiative-row-main', '.initiative-create'],
  'plan-card': ['.current-plan-card', '.current-plan-label', '.current-plan-name', '.current-plan-credits', '.current-plan-expiry', '.current-plan-manage', '[data-after-card]'],
  details: ['.agent-detail-tabs', '.agent-detail-section-heading', '.agent-activity-row'],
  documents: ['.agent-detail-section-heading', '.agent-document-list button'],
  browser: ['.agent-detail-section-heading', '.agent-browser-address', '.agent-browser-preview', '.agent-browser-actions', '.agent-browser-consent'],
  proactivity: ['.agent-proactivity-heading', '.agent-proactivity-current', '.agent-work-list', '.agent-proactivity-history'],
  platform: ['.agent-detail-section-heading', '.agent-platform-section', '.agent-platform-task-form'],
  approvals: ['.agent-review-card', '.agent-review-actions'],
};
const proposal = { id: 'proposal', agentId: 'agent', kind: 'mail.send', status: 'pending', payload: { subject: '邮件主题', to: ['name@example.com'] }, createdAt: skeletonDate, expiresAt: '2099-01-01T00:00:00.000Z' };
const responses: Record<string, unknown> = {
  '/api/auth/session': { user: null, demo: false }, '/api/auth/google/status': { enabled: true },
  [`/api/invitations/${'a'.repeat(43)}`]: { inviter: { id: 'user', name: '小李' }, expiresAt: '2099-01-01' },
  '/api/agents/agent/artifacts/artifact': { id: 'artifact', agentId: 'agent', name: 'notes.md', content: '# 项目笔记\n\n接下来值得关注的事项。\n\n## 下一步\n\n整理资料并讨论进展。' },
  '/api/billing': { ...skeletonBilling, commerce: { ...skeletonAccount, paymentAvailable: true } },
  '/api/commerce/account': { ...skeletonAccount, paymentAvailable: true }, '/api/commerce/orders': skeletonOrders,
  '/api/agents/agent/ideas': { items: skeletonIdeas.map((v, i) => ({ ...v, id: `idea-${i}`, title: '整理本周值得尝试的方向' })) },
  '/api/agents/agent/work': { items: skeletonGoals.map((v, i) => ({ ...v, id: `goal-${i}`, title: '完成这个阶段的学习计划' })) },
  '/api/agents/agent/workspace': { ...skeletonWorkspace, agentId: 'agent' },
  '/api/agent-platform/status': { enabled: true, modelConfigured: true },
  '/api/agent-platform/google/status': { configured: true, connected: false, scopes: [] },
  '/api/agent-platform/google/proposals': { proposals: [proposal] }, '/api/agents/agent/tasks': { tasks: [] },
  '/api/agents/agent/documents': { documents: Array.from({ length: 3 }, (_, i) => ({ documentId: `doc-${i}`, filename: '项目参考资料.pdf', format: 'pdf', status: 'ready', conversationId: 'chat', pageCount: 1 })) },
  '/api/agent-platform/browser': { enabled: true, sessions: [{ id: 'browser', agentId: 'agent', status: 'active', url: 'https://example.com', paused: false, persist: false, activeHere: true }] },
  '/api/agents/agent/proactivity': { policy: { enabled: true, timezone: 'Asia/Shanghai', quietStart: 23, quietEnd: 8, nextReviewAt: 0, lastCheckedAt: 1 }, tickSeconds: 0, modelConfigured: true, events: [], watches: [], works: [] },
  '/api/billing-admin/session': {}, '/api/billing-admin/activity': skeletonAnalytics, '/api/billing-admin/accounts': skeletonUsers,
  '/api/billing-admin/accounts/skeleton-0': skeletonUserDetail, '/api/billing-admin/usage': skeletonSiteUsage, '/api/billing-admin/plans': skeletonConfig,
  '/api/billing-admin/commerce/summary': skeletonCommerce, '/api/billing-admin/commerce/orders': skeletonOrders,
  '/api/billing-admin/commerce/reconciliation': [], '/api/billing-admin/commerce/usage-unresolved': [],
};
async function geometry(page: import('playwright').Page, selectors: string[]) {
  return page.evaluate(selectors => Object.fromEntries(selectors.map(selector => [selector, Array.from(document.querySelectorAll(selector)).map(el => {
    const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };
  })])), selectors);
}
try {
  for (const width of [1280, 390, 320]) for (const [view, selectors] of Object.entries(cases).filter(([view]) => !process.env.QA_ONLY || process.env.QA_ONLY.split(',').includes(view))) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', colorScheme: width === 320 ? 'dark' : 'light', locale: width === 320 ? 'en-US' : 'zh-CN' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(`${view}/${width}: ${e.message}`));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname !== '/api/auth/session') await held;
      await route.fulfill({ status: pathname.includes('/screenshot') ? 204 : 200, json: responses[pathname] ?? {} }).catch(() => {});
    });
    await page.goto(`${fixtureUrl}?view=${view}`);
    if (view === 'artifact') await page.locator('.artifact-card').click();
    await page.locator('.skeleton-content').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator('.skeleton-content').evaluateAll(nodes => nodes.every(node => (node as HTMLElement).inert && node.getAttribute('aria-hidden') === 'true')), true);
    assert.equal(await page.locator('.skeleton-content').evaluateAll(nodes => nodes.every(node => [...node.querySelectorAll('*')].every(child => getComputedStyle(child).animationName === 'none'))), true);
    const before = await geometry(page, selectors);
    if (['billing-usage', 'billing-plans', 'ideas', 'plan-card'].includes(view)) await page.screenshot({ path: `${output}/${view}-${width}-loading.png` });
    release();
    await page.waitForFunction(() => ![...document.querySelectorAll('.skeleton-content')].some(el => !el.querySelector('.agent-browser-image-skeleton')));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await geometry(page, selectors);
    const differences = Object.entries(before).flatMap(([selector, boxes]) => boxes.flatMap((b, i) => {
      const a = after[selector]?.[i];
      if (!a) return [{ selector, index: i, missing: true }];
      const delta = Object.fromEntries(Object.keys(b).map(key => [key, Math.round((a[key as keyof typeof a] - b[key as keyof typeof b]) * 100) / 100]));
      return Object.values(delta).some(v => Math.abs(v) > 1) ? [{ selector, index: i, delta }] : [];
    }));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    results.push({ view, width, differences, overflow });
    console.log(JSON.stringify(results.at(-1)));
    if (['billing-usage', 'billing-plans', 'ideas', 'plan-card'].includes(view)) await page.screenshot({ path: `${output}/${view}-${width}-ready.png` });
    await context.close();
  }

  for (const width of [1280, 390]) for (const [name, title] of Object.entries({ users: '用户管理', activity: '活跃度分析', usage: '使用量分析', plans: '套餐配置', commerce: '交易与退款' }).filter(([name]) => !process.env.QA_ONLY || process.env.QA_ONLY.split(',').includes(`admin-${name}`))) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', locale: 'zh-CN' });
    const page = await context.newPage(); page.on('pageerror', e => errors.push(`admin-${name}: ${e.message}`));
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.endsWith('/session')) await held;
      await route.fulfill({ json: responses[path] ?? {} }).catch(() => {});
    });
    await page.goto('http://localhost:4197/admin.html');
    await page.locator('.sidebar').waitFor();
    if (name !== 'users') await page.getByRole('navigation', { name: '管理导航' }).getByRole('button', { name: title, exact: true }).click();
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    await page.locator('.skeleton-content').first().waitFor();
    const selectors = ['.page-heading', '.metric', '.panel', '.plan-card', '.users-table tbody tr', '.transaction-table tbody tr'];
    const before = await geometry(page, selectors);
    release();
    await page.waitForFunction(() => !document.querySelector('.skeleton-content'));
    const after = await geometry(page, selectors);
    const differences = Object.entries(before).flatMap(([selector, boxes]) => boxes.flatMap((b, i) => {
      const a = after[selector]?.[i]; if (!a) return [];
      const delta = Object.fromEntries(Object.keys(b).map(key => [key, Math.round((a[key as keyof typeof a] - b[key as keyof typeof b]) * 100) / 100]));
      return Object.values(delta).some(v => Math.abs(v) > 1) ? [{ selector, index: i, delta }] : [];
    }));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    results.push({ view: `admin-${name}`, width, differences, overflow });
    console.log(JSON.stringify(results.at(-1))); await context.close();
  }
  // A failed initial request must stop pulsing and remain recoverable.
  {
    const context = await browser.newContext({ locale: 'zh-CN' }); const page = await context.newPage();
    let fail = true;
    await page.route('**/api/**', async route => { const path = new URL(route.request().url()).pathname; await route.fulfill({ status: fail && path === '/api/billing' ? 503 : 200, json: responses[path] ?? {} }); });
    await page.goto(`${fixtureUrl}?view=billing-usage`);
    await page.getByRole('alert').first().waitFor();
    assert.equal(await page.locator('.billing-page .skeleton-content').count(), 0);
    fail = false; await page.getByRole('alert').getByRole('button', { name: '重试' }).click();
    await page.locator('.billing-event').first().waitFor();
    await page.waitForFunction(() => !document.querySelector('.billing-page .skeleton-content'));
    const before = await geometry(page, ['.billing-overview', '.billing-history']);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/billing?**', async route => { await gate; await route.fulfill({ json: responses['/api/billing'] }); });
    await page.getByRole('button', { name: '刷新用量' }).click();
    assert.equal(await page.locator('.billing-page .skeleton-content').count(), 0);
    assert.deepEqual(await geometry(page, ['.billing-overview', '.billing-history']), before);
    release(); await context.close(); results.push({ view: 'error-retry-refresh', passed: true });
  }
  // Empty collections never leave phantom rows or a permanent skeleton behind.
  for (const view of ['ideas', 'goals', 'documents', 'approvals', 'billing-orders']) {
    const context = await browser.newContext({ viewport: { width: 390, height: 900 } }); const page = await context.newPage();
    await page.route('**/api/**', route => { const path = new URL(route.request().url()).pathname; const result = path.endsWith('/ideas') || path.endsWith('/work') ? { items: [] } : path.endsWith('/documents') ? { documents: [] } : path.endsWith('/proposals') ? { proposals: [] } : path.endsWith('/orders') ? { ...skeletonOrders, orders: [], total: 0 } : responses[path] ?? {}; return route.fulfill({ json: result }); });
    await page.goto(`${fixtureUrl}?view=${view}`);
    await page.waitForFunction(() => !document.querySelector('.skeleton-content'));
    assert.equal(await page.locator('.initiative-row, .agent-document-list li, .agent-review-card, .commerce-order-row').count(), 0);
    results.push({ view: `empty-${view}`, passed: true }); await context.close();
  }
} finally {
  await browser.close();
  await rm(fixtureDirectory, { recursive: true, force: true });
  await writeFile(`${output}/geometry.json`, JSON.stringify({ results, errors }, null, 2));
}
console.log(JSON.stringify({ errors }));

assert.equal(errors.length, 0, errors.join('\n'));
const failed = results.filter((r: any) => r.overflow || r.differences?.length);
assert.deepEqual(failed, [], 'Loading and ready geometry must match');
