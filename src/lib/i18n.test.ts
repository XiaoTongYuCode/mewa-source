import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { en } from '../locales/en';
import { detectLocale, parseLanguagePreference, formatMessage, setLanguagePreference, t, apiErrorMessage } from './i18n';
import { formatConversationTime } from './message-presentation';

test('browser language negotiation respects supported language order and regional variants', () => {
  assert.equal(detectLocale(['en-GB', 'zh-CN']), 'en');
  assert.equal(detectLocale(['zh-TW', 'en']), 'zh-CN');
  assert.equal(detectLocale(['fr-FR', 'en-US']), 'en');
  assert.equal(detectLocale(['de-DE']), 'en');
  assert.equal(detectLocale([]), 'en');
  assert.equal(parseLanguagePreference('en'), 'en');
  assert.equal(parseLanguagePreference('zh-CN'), 'zh-CN');
  for (const invalid of [null, 'fr', 'en-US', '__proto__', {}, 1]) assert.equal(parseLanguagePreference(invalid), 'system');
});
test('messages preserve user values literally, including placeholders and dollar signs', () => {
  assert.equal(formatMessage('你好，{0}', 'en', { 0: '<朋友>{1}$&' }), 'Hello, <朋友>{1}$&');
  assert.equal(formatMessage('你好，{0}', 'zh-CN', { 0: 'Alex' }), '你好，Alex');
  assert.equal(formatMessage(' · 子任务', 'en'), ' · Subtask');
  assert.equal(formatMessage('{0} 个文件', 'en', { 0: 1 }), '1 file');
  assert.equal(formatMessage('{0} 个文件', 'en', { 0: 2 }), '2 files');
  assert.equal(formatMessage('constructor', 'en'), 'constructor');
});
test('existing notices and known API messages follow language switches without rewriting content', () => {
  try {
    setLanguagePreference('en');
    assert.equal(t('设置'), 'Settings');
    assert.equal(t('验证码不正确，请检查后重试'), 'Incorrect code. Check it and try again.');
    assert.equal(apiErrorMessage('未识别的服务端错误', 429, '请稍候…'), 'Too many attempts. Please try again later.');
    assert.equal(apiErrorMessage('确认删除 中文文件', 400, '请稍候…'), 'Confirm deletion of 中文文件');
    assert.equal(t('尚未配置 Brave API 密钥'), "The Brave API key isn't configured yet.");
    assert.match(formatConversationTime('2026-01-02T12:30:00', new Date('2026-03-01T12:00:00')), /Jan 2/);
    setLanguagePreference('zh-CN');
    assert.equal(t('Settings'), '设置');
    assert.equal(t('Every 2 days'), '每 2 天');
  } finally { setLanguagePreference('system'); }
});
test('English catalog preserves every interpolation token and contains no untranslated Chinese', () => {
  const tokens = (value: string) => [...value.matchAll(/\{\w+\}/g)].map(match => match[0]).sort();
  for (const [source, english] of Object.entries(en)) {
    assert.deepEqual(tokens(english), tokens(source), source);
    assert.doesNotMatch(english, /\p{Script=Han}/u, source);
    assert.ok(english.trim(), source);
  }
});
test('every literal UI translation call has an English catalog entry', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const visitFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? visitFiles(`${directory}/${entry.name}`) : [`${directory}/${entry.name}`]);
  for (const filename of visitFiles(root).filter(file => /\.tsx?$/.test(file) && !file.endsWith('.test.ts') && !file.includes('/locales/'))) {
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
    const walk = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['t', 'tr'].includes(node.expression.text) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        const key = node.arguments[0].text.trim();
        assert.ok(Object.hasOwn(en, key), `${filename}: missing ${key}`);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
});
