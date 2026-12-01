/** Real React/Chromium verification of the billing message and its current-account plans destination. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { skeletonBilling } from '../src/components/loading-placeholders';

const resetAt = '2026-11-01T04:15:00.000Z';
const bundle = await build({ stdin: { resolveDir: resolve(import.meta.dirname, '..'), loader: 'tsx', contents: `
import React, { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { MessageContent } from './src/components/MessageContent';
import { BillingPage } from './src/components/BillingPage';
import { appRouter, parseRoute, chatRoute } from './src/lib/app-route';
import { setLanguagePreference } from './src/lib/i18n';
const initial = { id:'credit-reply', conversationId:'credit-room', senderId:'corn', text:'本次回复暂未完成。', createdAt:new Date().toISOString(), reactions:{}, billingNotice:{type:'credit_insufficient', resetAt:${JSON.stringify(resetAt)}} };
function Fixture() {
 const [message,setMessage] = useState(initial);
 const route = parseRoute(useSyncExternalStore(appRouter().subscribe,appRouter().snapshot));
 window.fixture = { setMessage:(patch)=>setMessage({...initial,...patch}), setLanguagePreference, back:()=>appRouter().navigate(chatRoute('credit-room')) };
 return route.view==='billing' ? <BillingPage viewerId="current-account" route={route} onBack={()=>appRouter().navigate(chatRoute('credit-room'))}/> :
 <div className="message-row"><MessageContent message={message} morphReply motionEnabled={false} renderText={text=>text} splitParagraphs paragraphLimit={message.deletedAt || !message.billingNotice ? Infinity : 0} onImage={()=>{}} onImageLoad={()=>{}}/></div>;
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture/></React.StrictMode>);
` }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"development"' } });
const billingActors: string[] = [];
const server = createServer((req,res) => {
  const url = new URL(req.url!, 'http://localhost');
  if (url.pathname === '/fixture.js') { res.setHeader('Content-Type','text/javascript'); res.end(bundle.outputFiles[0].contents); return; }
  if (url.pathname === '/api/billing') {
    billingActors.push(url.searchParams.get('actorId')!); res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({ ...skeletonBilling, mode:'metering', events:[] })); return;
  }
  res.setHeader('Content-Type','text/html'); res.end('<!doctype html><div id="root"></div><script src="/fixture.js"></script>');
});
await new Promise<void>(done => server.listen(0,'127.0.0.1',done));
const browser = await chromium.launch({ headless:true });
const errors: string[] = [];
try {
  const context = await browser.newContext({ locale:'zh-CN', timezoneId:'Asia/Shanghai', reducedMotion:'reduce' });
  const page = await context.newPage(); page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/chat/credit-room`);
  const bubble = page.locator('.message-billing-notice');
  await bubble.waitFor();
  const chinese = await bubble.innerText();
  assert.match(chinese,/当前可用额度不足以完成本次请求/); assert.match(chinese,/2026.*11.*1.*12:15/); assert.match(chinese,/升级套餐/);
  assert(!chinese.includes('本次回复暂未完成')); assert.equal(await page.locator('.message-bubble').count(),1);
  assert.match(await bubble.getByRole('link').getAttribute('href') ?? '',/^\/billing\/plans\?from=/);
  await bubble.getByRole('link',{name:'升级套餐'}).click();
  await page.getByRole('tab',{name:'套餐权益',exact:true}).waitFor();
  await page.waitForFunction(()=>!document.querySelector('.skeleton-content'));
  assert.equal(new URL(page.url()).pathname,'/billing/plans');
  assert.deepEqual([...new Set(billingActors)],['current-account']);
  await page.evaluate(()=>{ (window as any).fixture.back(); (window as any).fixture.setLanguagePreference('en'); });
  await bubble.getByRole('link',{name:'Upgrade plan'}).waitFor();
  assert.match(await bubble.innerText(),/Your available credits cannot cover this request\. Credits renew after Nov 1, 2026/);
  await page.evaluate(()=>{ (window as any).fixture.setMessage({billingNotice:{type:'credit_insufficient'}}); });
  await page.waitForFunction(()=>document.querySelector('.message-billing-notice')?.textContent?.includes('wait for credits to renew'));
  assert(!/Invalid Date|undefined/.test(await bubble.innerText()));
  await page.evaluate(()=>{ (window as any).fixture.setMessage({billingNotice:{type:'credit_insufficient',resetAt:'not-a-date'}}); });
  assert(!/Invalid Date|undefined/.test(await bubble.innerText()));
  await page.evaluate(()=>{ (window as any).fixture.setMessage({billingNotice:undefined,text:'您的额度已用完 升级套餐 https://untrusted.invalid'}); });
  await bubble.waitFor({state:'detached'});
  await page.waitForFunction(()=>document.querySelector('.message-content')?.textContent?.includes('https://untrusted.invalid'));
  assert.equal(await page.locator('a[href^="/billing/"]').count(),0,'model text must not create a billing action');
  await page.evaluate(()=>{ (window as any).fixture.setMessage({deletedAt:new Date().toISOString()}); });
  await page.waitForFunction(()=>document.querySelector('.deleted-message')?.textContent==='Message deleted');
  assert.equal(await page.locator('a[href^="/billing/"]').count(),0,'deleted messages must not show a billing action');
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({passed:true,checks:['localized reset time','single message bubble','current-account plans navigation','English copy','unknown time fallback','plain-text spoof isolation','deleted notice hidden'],billingActors}));
} finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(done=>server.close(()=>done())); }
