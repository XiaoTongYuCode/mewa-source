import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeWebsiteHostname, websiteFaviconSources } from './website-icon.js';

test('website normalization uses just the hostname for URLs, bare domains and international names', () => {
  for (const [input, expected] of [
    [' https://WWW.Example.COM:8443/path?query=1#section ', 'www.example.com'],
    ['example.com/path?query=1', 'example.com'],
    ['http://example.com./', 'example.com'],
    ['https://例子.测试/资料', 'xn--fsqu00a.xn--0zwm56d'],
  ]) assert.equal(normalizeWebsiteHostname(input), expected, input);
});

test('missing values and nonwebsite schemes never request an icon', () => {
  for (const input of [null, undefined, 123, {}, '', '   ', 'mailto:me@example.com', 'javascript:alert(1)', 'data:image/png,content', 'file:///tmp/image.png', 'https://']) {
    assert.equal(normalizeWebsiteHostname(input), null, String(input));
  }
});

test('favicon sources always use the two fixed same-origin proxy providers with an encoded hostname', () => {
  const sources = websiteFaviconSources('例子.测试');
  assert.deepEqual(sources, [
    '/api/website-favicon?provider=cravatar&hostname=%E4%BE%8B%E5%AD%90.%E6%B5%8B%E8%AF%95',
    '/api/website-favicon?provider=favicon-im&hostname=%E4%BE%8B%E5%AD%90.%E6%B5%8B%E8%AF%95',
  ]);
});
