/** Single-browser accessibility regression; bundles only the actual sidebar/UI provider.
 * node --import tsx scripts/qa-reduced-motion-menu.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..'), directory = await mkdtemp(join(tmpdir(), 'mewa-motion-menu-'));
await build({ stdin: { resolveDir: root, loader: 'tsx', contents: `
import React, {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {UIProvider} from './src/components/UIProvider';
import {CompanionSidebar} from './src/components/CompanionSidebar';
import {FilledSelect} from './src/components/FilledSelect';
import './src/styles.css';
import './src/theme.css';
const main={id:'main',kind:'direct',name:'Main',memberIds:['alice','agent'],createdAt:'2026-10-28T00:00:00Z'};
const thread={...main,id:'thread',name:'Side chat',ownerId:'alice',thread:{parentId:'main',purpose:'task',requestId:'fixture',requestSignature:'fixture'}};
window.fixtureMounts=0;
window.fixtureDeletes=0;
function Fixture(){
 const [open,setOpen]=useState(false),[draft,setDraft]=useState(''),[choice,setChoice]=useState('first');
 useEffect(()=>{window.fixtureMounts++},[]);
 return <><textarea aria-label="Draft" value={draft} onChange={e=>setDraft(e.target.value)}/><button onClick={()=>setOpen(true)}>Open side chats</button>
 <div style={{width:360,height:340,display:'grid',gridTemplateColumns:'360px',gridTemplateRows:'0 1fr'}}><CompanionSidebar open={open} main={main} threads={[thread]} messages={new Map()} unread={new Map()}
 connected creating={false} overview={<p>Chats</p>} onBack={()=>setOpen(false)} onSelect={()=>{}} onCreate={()=>{}} onDelete={async()=>{window.fixtureDeletes++;return false}}/></div>
 <div style={{width:240}}><FilledSelect aria-label="Choice" value={choice} onChange={setChoice} options={[{value:'first',label:'First'},{value:'second',label:'Second'}]}/><output hidden data-testid="choice-value">{choice}</output></div></>;
}
createRoot(document.getElementById('root')).render(<UIProvider><Fixture/></UIProvider>);
` }, bundle: true, splitting: true, format: 'esm', outdir: directory, entryNames: 'fixture', chunkNames: 'chunk-[hash]', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, metafile: true,
}).then(result => {
  const contexts = Object.keys(result.metafile!.inputs).filter(path => /@rc-component\/motion\/(?:es|lib)\/context\.js$/.test(path));
  assert.equal(contexts.length, 1, `AntD and UIProvider must use one motion context: ${contexts}`);
});
const server = createServer(async (req, res) => {
  if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>'); return; }
  try { const bytes = await readFile(join(directory, req.url!.slice(1))); res.setHeader('Content-Type', req.url!.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(bytes); }
  catch { res.writeHead(404).end(); }
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({ headless: true }), errors: string[] = [];
const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1280, height: 720 } });
const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
try {
  const cdp = await context.newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 8 });
  await page.addInitScript(() => {
    (window as any).menuAnimations = [];
    (window as any).motionTrace = [];
    (window as any).elementGeometry = (element?: Element | null) => {
        if (!element) return null;
        const bounds = element.getBoundingClientRect(), computed = getComputedStyle(element);
        return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, right: bounds.right, bottom: bounds.bottom, position: computed.position,
          left: computed.left, top: computed.top, transitionProperty: computed.transitionProperty, transitionDuration: computed.transitionDuration,
          offsetParent: (element as HTMLElement).offsetParent?.tagName };
    };
    (window as any).scrollContainers = (element?: Element | null) => {
      const containers = [];
      for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (/(auto|scroll|hidden|clip)/.test(`${style.overflowX} ${style.overflowY}`)) containers.push({ tag: parent.tagName,
          className: parent.className, overflowX: style.overflowX, overflowY: style.overflowY,
          scrollTop: parent.scrollTop, scrollLeft: parent.scrollLeft, bounds: (window as any).elementGeometry(parent) });
      }
      return containers;
    };
    (window as any).captureMotionState = (stage: string) => {
      const popup = document.querySelector<HTMLElement>('.companion-thread-menu'), style = popup && getComputedStyle(popup);
      const geometry = (window as any).elementGeometry;
      const state = { stage, time: performance.now(), reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
        open: document.querySelector('.companion-thread-row')?.getAttribute('data-menu-open'),
        active: document.activeElement?.getAttribute('role'), className: popup?.className,
        display: style?.display, visibility: style?.visibility, opacity: style?.opacity,
        animation: style?.animation, height: popup?.getBoundingClientRect().height,
        viewport: { width: innerWidth, height: innerHeight },
        select: geometry(document.querySelector('.ant-select')),
        selectPopup: geometry(document.querySelector('.ant-select-dropdown')),
        selectScrollContainers: (window as any).scrollContainers(document.querySelector('.ant-select-dropdown')),
        secondOption: geometry([...document.querySelectorAll('.ant-select-item-option-content')].find(element => element.textContent === 'Second')) };
      (window as any).motionTrace.push(state); return state;
    };
    document.addEventListener('animationstart', event => {
      if (!(event.target as HTMLElement).closest('.companion-thread-menu')) return;
      (window as any).menuAnimations.push(event.animationName);
      if ((window as any).pauseNextMenuAnimation) {
        (window as any).pauseNextMenuAnimation = false;
        const animation = (event.target as HTMLElement).getAnimations()[0];
        animation?.pause(); (window as any).heldMenuAnimation = animation;
      }
      (window as any).captureMotionState('animationstart');
    });
    for (const type of ['animationcancel', 'animationend']) document.addEventListener(type, event => {
      if ((event.target as HTMLElement).closest('.companion-thread-menu')) (window as any).captureMotionState(type);
    });
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => (window as any).captureMotionState('mediachange'));
  });
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  // Popup alignment temporarily repositions elements before synchronous layout
  // reads. Reduced motion must not introduce an implicit transition on left/top.
  const alignment = await page.evaluate(async () => {
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;left:-1000vw;top:-1000vh;width:20px;height:20px';
    document.body.appendChild(box); box.getBoundingClientRect();
    await new Promise(resolve => requestAnimationFrame(resolve));
    box.style.left = '0px'; box.style.top = '0px';
    const measured = box.getBoundingClientRect().toJSON(); box.remove(); return measured;
  });
  assert.equal(alignment.x, 0, 'reduced-motion positioning must be synchronous');
  assert.equal(alignment.y, 0, 'reduced-motion positioning must be synchronous');
  const draft = page.getByRole('textbox', { name: 'Draft', exact: true }); await draft.fill('Keep this draft');
  await page.getByRole('button', { name: 'Open side chats', exact: true }).click();
  const trigger = page.getByRole('button', { name: 'Side chat 的更多旁聊操作', exact: true });
  const menu = page.getByRole('menuitem', { name: '删除', exact: true });
  // Exactly one first click; no re-click or delay to let animations settle.
  await trigger.click(); await menu.waitFor({ state: 'visible', timeout: 3000 });
  assert.equal(await page.locator('.companion-thread-menu').evaluate(element => getComputedStyle(element).opacity), '1');
  assert.deepEqual(await page.evaluate(() => (window as any).menuAnimations), []);
  await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
  assert(await trigger.evaluate(element => element === document.activeElement));
  await page.keyboard.press('Enter'); await menu.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem', undefined, { timeout: 3000 });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => (window as any).fixtureDeletes === 1, undefined, { timeout: 3000 });
  await menu.waitFor({ state: 'hidden' });
  await page.getByRole('combobox', { name: 'Choice', exact: true }).click();
  const option = page.locator('.ant-select-item-option-content').getByText('Second', { exact: true });
  await option.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForFunction(() => {
    const popup = document.querySelector('.ant-select-dropdown'), bounds = popup?.getBoundingClientRect();
    return popup?.className.includes('ant-select-dropdown-placement-') && bounds && bounds.width > 0 && bounds.height > 0
      && bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }, undefined, { timeout: 3000 });
  const selectGeometry = await page.evaluate(() => (window as any).captureMotionState('select-visible'));
  assert(selectGeometry.secondOption.x >= 0 && selectGeometry.secondOption.y >= 0
    && selectGeometry.secondOption.right <= selectGeometry.viewport.width && selectGeometry.secondOption.bottom <= selectGeometry.viewport.height);
  await option.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="choice-value"]')?.textContent === 'second', undefined, { timeout: 3000 });
  const mounts = await page.evaluate(() => (window as any).fixtureMounts);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Hold the real animation at its first active frame, so the preference change
  // always exercises an in-flight lifecycle instead of racing its natural end.
  await page.evaluate(() => { (window as any).pauseNextMenuAnimation = true; });
  await trigger.click(); await menu.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForFunction(() => (window as any).heldMenuAnimation?.playState === 'paused', undefined, { timeout: 3000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => {
    const animation = (window as any).heldMenuAnimation;
    if (animation?.playState === 'paused') animation.play();
    (window as any).captureMotionState('after-mediachange');
  });
  await menu.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForFunction(() => {
    const popup = document.querySelector('.companion-thread-menu');
    return popup && getComputedStyle(popup).opacity === '1' && !popup.className.includes('ant-slide-up');
  }, undefined, { timeout: 3000 });
  const settled = await page.evaluate(() => (window as any).captureMotionState('settled'));
  assert(settled.height > 0, 'open menu must retain visible geometry after the preference changes');
  assert(await page.evaluate(() => (window as any).motionTrace.some((state: any) => state.stage === 'animationend' && state.reduce)), 'active animation must finish after reduced motion is enabled');
  await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
  assert.equal(await draft.inputValue(), 'Keep this draft');
  assert.equal(await page.evaluate(() => (window as any).fixtureMounts), mounts, 'preference changes must not remount the app');
  assert.equal(errors.length, 0, errors.join('\n'));
  console.log(JSON.stringify({ passed: true, cpuThrottling: 8, checks: ['synchronous reduced-motion positioning', 'reduced-motion first click', 'keyboard open/activate/Escape and focus restore', 'select inside viewport and mouse selection commits', 'normal motion preserved', 'active animation finishes on preference change without remount or draft loss', 'one shared motion context'], alignment, selectGeometry, settled }));
} catch (error) {
  console.error(JSON.stringify(await page.evaluate(() => {
    (window as any).captureMotionState?.('failure'); return { motionTrace: (window as any).motionTrace };
  })));
  const screenshot = join(tmpdir(), `mewa-reduced-motion-failure-${process.pid}.png`);
  await page.screenshot({ path: screenshot }); console.error(`Screenshot: ${screenshot}`);
  throw error;
} finally {
  await browser.close(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  await rm(directory, { recursive: true, force: true });
}
