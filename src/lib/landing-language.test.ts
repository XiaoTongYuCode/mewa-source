import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveLocale, LANGUAGE_STORAGE_KEY } from '../../public/welcome/i18n.js';
import { detectLocale, parseLanguagePreference, LANGUAGE_STORAGE_KEY as appStorageKey } from './i18n';

test('public landing and chat agree on saved choices, browser order, and fallback', () => {
  assert.equal(LANGUAGE_STORAGE_KEY, appStorageKey);
  for (const saved of [null, undefined, 'en', 'zh-CN', 'system', 'en-US', 'fr', '__proto__']) {
    for (const languages of [[], ['zh-CN'], ['zh-TW', 'en-US'], ['en-GB', 'zh'], ['fr', 'zh-HK'], ['de']]) {
      const preference = parseLanguagePreference(saved);
      assert.equal(resolveLocale(saved, languages), preference === 'system' ? detectLocale(languages) : preference);
    }
  }
});

test('every authored landing message has English copy, while static HTML remains usable', async () => {
  const html = readFileSync(new URL('../../public/welcome/index.html', import.meta.url), 'utf8');
  // @ts-expect-error This standalone static catalog is intentionally not part of the application bundle.
  const { en } = await import('../../public/welcome/en.js');
  const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(new Set(keys), new Set(Object.keys(en)));
  for (const [key, value] of Object.entries(en)) {
    assert.equal(typeof value, 'string', key);
    assert.doesNotMatch(String(value), /\p{Script=Han}/u, key);
  }
  assert.match(html, /href="\/chat">试一试/);
  assert.match(html, /<h1[^>]+>.*一起\s*聊想更多/);
  assert.match(html, /color-scheme" content="only light"/);
});

test('public information pages translate every paragraph and preserve policy links and anchors', async () => {
  // @ts-expect-error Static public-page copy stays outside the application bundle.
  const { en } = await import('../../public/site-info-en.js');
  const seen = new Set<string>();
  const links = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]).sort();
  for (const page of ['about', 'privacy', 'terms']) {
    const html = readFileSync(new URL(`../../public/${page}.html`, import.meta.url), 'utf8');
    for (const match of html.matchAll(/<(title|h1|h2|p|li|a)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
      const [, , attributes, content] = match;
      if (!/\p{Script=Han}/u.test(content)) continue;
      const key = /data-i18n="([^"]+)"/.exec(attributes)?.[1];
      assert.ok(key, `${page}: missing translation for ${content}`);
      assert.ok(Object.hasOwn(en, key), `${page}: missing ${key}`);
      assert.doesNotMatch(en[key], /\p{Script=Han}/u, key);
      assert.deepEqual(links(en[key]), links(content), `${page}: translated ${key} must preserve link destinations`);
      seen.add(key);
    }
    assert.match(html, /src="\/site-info.js"/);
    assert.match(html, /data-en-content="[^"]+" name="description"/);
    if (page === 'privacy') assert.match(html, /id="google"/);
    if (page !== 'about') {
      const updatedDay = page === 'privacy' ? 29 : 13;
      assert.ok(html.includes(`2026 年 10 月 ${updatedDay} 日`));
      assert.equal(en[`${page}.updated`], `Last updated: October ${updatedDay}, 2026`);
    }
  }
  assert.deepEqual(seen, new Set(Object.keys(en)));
});
