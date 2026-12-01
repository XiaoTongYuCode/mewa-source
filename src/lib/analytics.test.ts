import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../public/analytics.js', import.meta.url), 'utf8');
function load(hostname = 'mewa.site', dnt = '0', embedded = false) {
  const scripts: any[] = [];
  const listeners: Record<string, () => void> = {};
  const window: any = { addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; } };
  window.self = window;
  window.top = embedded ? {} : window;
  const context = {
    URL, window, location: { hostname, origin: `https://${hostname}`, href: `https://${hostname}/chat/private?invite=secret#token` },
    navigator: { doNotTrack: dnt, language: 'en-US' },
    document: {
      getElementById: (id: string) => scripts.find(script => script.id === id),
      createElement: () => ({ attrs: {} as Record<string, string>, setAttribute(name: string, value: string) { this.attrs[name] = value; } }),
      head: { appendChild: (script: unknown) => scripts.push(script) },
    },
  };
  runInNewContext(source, context);
  return { context, window, scripts, listeners };
}

test('analytics loads once, only on production and outside embedded demos', () => {
  for (const hostname of ['localhost', '127.0.0.1', 'preview.mewa.site', 'mewa.site.evil.test']) assert.equal(load(hostname).scripts.length, 0);
  assert.equal(load('mewa.site', '1').scripts.length, 0);
  assert.equal(load('mewa.site', '0', true).scripts.length, 0);
  const { context, scripts } = load();
  runInNewContext(source, context);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, 'https://cloud.umami.is/script.js');
  assert.equal(scripts[0].attrs['data-before-send'], 'mewaAnalyticsBeforeSend');
  assert.equal(load('www.mewa.site').scripts.length, 1);
});

test('pageviews cannot leak identifiers, query strings, titles or custom data', () => {
  const { window } = load();
  for (const [url, expected] of [
    ['/?invite=secret#token', '/'], ['/chat/private?conversation=secret', '/chat/:id'],
    ['/profiles/private?tab=identity', '/profiles/:id'], ['/billing/orders?order=secret', '/billing/orders'],
    ['/goals?thread=secret', '/goals'], ['/unknown/private', '/not-found'], ['/__proto__', '/not-found'],
  ]) {
    const payload = window.mewaAnalyticsBeforeSend('event', {
      url, title: 'private conversation title', referrer: 'https://mewa.site/chat/private?invite=secret#token',
      screen: '1440x900', id: 'private-user', data: { email: 'private@example.com' },
    });
    assert.equal(payload.url, expected);
    assert.equal(payload.referrer, 'https://mewa.site/chat/:id');
    assert.doesNotMatch(JSON.stringify(payload), /private|secret|token|email|conversation title/);
  }
  const clean = window.mewaAnalyticsBeforeSend('event', { url: '/', referrer: 'https://search.example/results?q=private#secret' });
  assert.equal(clean.referrer, 'https://search.example');
  assert.equal(window.mewaAnalyticsBeforeSend('event', { url: '/', referrer: 'javascript:secret' }).referrer, '');
  assert.equal(window.mewaAnalyticsBeforeSend('identify', { id: 'secret' }), false);
  assert.equal(window.mewaAnalyticsBeforeSend('event', { name: 'chat-message', data: 'secret' }), false);
});

test('Back/Forward uses the current route and tolerates a blocked tracker', () => {
  const { window, listeners } = load();
  assert.doesNotThrow(() => listeners.popstate());
  let pageview: any;
  window.umami = { track: (build: (props: any) => any) => { pageview = window.mewaAnalyticsBeforeSend('event', build({ url: '/old-page' })); } };
  listeners.popstate();
  assert.equal(pageview.url, '/chat/:id');
});

test('all public entry points include analytics, while admin and embedded demo do not', () => {
  for (const file of ['index.html', 'public/welcome/index.html', 'public/about.html', 'public/privacy.html', 'public/terms.html']) {
    assert.match(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'), /<script defer src="\/analytics.js"><\/script>/);
  }
  for (const file of ['admin.html', 'public/welcome/demo.html']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'), /analytics.js/);
  }
});
