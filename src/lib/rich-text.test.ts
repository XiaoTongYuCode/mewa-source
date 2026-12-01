import assert from 'node:assert/strict';
import test from 'node:test';
import { messageLinkPreviews, messageTextParts } from './rich-text';

test('plain and Markdown web links are clickable without trailing sentence punctuation', () => {
  const parts = messageTextParts('看 [文档](https://example.com/docs) 和 https://example.com/path?q=hello。');
  assert.deepEqual(parts.filter((part) => part.kind === 'link'), [
    { kind: 'link', text: '文档', href: 'https://example.com/docs' },
    { kind: 'link', text: 'https://example.com/path?q=hello', href: 'https://example.com/path?q=hello' },
  ]);
  assert.equal(parts.at(-1)?.text, '。');
});

test('unsafe protocols and HTML stay inert text while code does not become a link', () => {
  const text = '<script>alert(1)</script> [click](javascript:alert(1)) [data](data:text/html,test) `https://example.com`';
  const parts = messageTextParts(text);
  assert.equal(parts.some((part) => part.kind === 'link'), false);
  assert.ok(parts.some((part) => part.kind === 'code' && part.text === 'https://example.com'));
  assert.ok(parts.map((part) => part.text).join('').includes('<script>alert(1)</script>'));
});

test('URL parentheses are retained only when balanced', () => {
  const parts = messageTextParts('(https://example.com/wiki/Thing_(test)).');
  const link = parts.find((part) => part.kind === 'link');
  assert.equal(link?.kind === 'link' && link.href, 'https://example.com/wiki/Thing_(test)');
});

test('mention highlighting does not promise routing for embedded or doubled at signs', () => {
  assert.equal(messageTextParts('test@Corn @@Corn 文内@Corn').some((part) => part.kind === 'mention'), false);
  assert.equal(messageTextParts('你好，@Corn').filter((part) => part.kind === 'mention').length, 1);
});

test('link cards share safe-link parsing, deduplicate URLs and prefer a supplied title', () => {
  const previews = messageLinkPreviews('https://www.example.com/docs [文档](https://www.example.com/docs) `https://code.example` [危险](javascript:alert(1)) [文件](data:text/html,test)');
  assert.deepEqual(previews, [{ href: 'https://www.example.com/docs', title: '文档', domain: 'example.com' }]);
});

test('link cards stay bounded without removing links from the message body', () => {
  const text = 'https://one.example https://two.example https://three.example https://four.example';
  assert.equal(messageLinkPreviews(text).length, 3);
  assert.equal(messageTextParts(text).filter(part => part.kind === 'link').length, 4);
});

const fileId = '12345678-1234-4234-8234-123456789abc';
const downloadPath = `/api/agents/corn/files/${fileId}/download`;

test('owner workspace download Markdown links are clickable for seed and UUID agent IDs', () => {
  for (const agentId of ['corn', 'agent-2', '1a234567-1234-4234-8234-123456789abc']) {
    const href = `/api/agents/${agentId}/files/${fileId}/download`;
    assert.deepEqual(messageTextParts(`已保存 [研究报告.md](${href})。`), [
      { kind: 'text', text: '已保存 ' },
      { kind: 'link', text: '研究报告.md', href },
      { kind: 'text', text: '。' },
    ]);
  }
});

test('private file links never enable arbitrary API, cross-origin, traversal or ambiguous paths', () => {
  for (const href of [
    '/api/auth/session', '/api/attachments/anything', '/files/report.md',
    `//evil.example${downloadPath}`, `/\\evil.example${downloadPath}`,
    downloadPath.replace('/agents/corn/', '/agents/../'),
    downloadPath.replace('/agents/corn/', '/agents/corn%2fother/'),
    downloadPath.replace('/agents/corn/', '/agents/corn_other/'),
    downloadPath.replace('/agents/corn/', '/agents//'),
    downloadPath.replace('/agents/corn/', '/agents/corn//'),
    downloadPath.replace(fileId, 'not-a-uuid'),
    `${downloadPath}/../identity`, `${downloadPath}?redirect=https://evil.example`,
    `${downloadPath}#other`, `${downloadPath}/`,
  ]) {
    const parts = messageTextParts(`[下载](${href})`);
    assert.equal(parts.some(part => part.kind === 'link'), false, href);
  }
});

test('relative downloads skip website previews without preventing normal web cards', () => {
  const text = `[报告](${downloadPath}) [来源](https://example.com/source)`;
  assert.equal(messageTextParts(text).filter(part => part.kind === 'link').length, 2);
  assert.deepEqual(messageLinkPreviews(text), [
    { href: 'https://example.com/source', title: '来源', domain: 'example.com' },
  ]);
  assert.deepEqual(messageLinkPreviews(`[报告](${downloadPath})`), []);
});

test('workspace download paths inside code or plain text remain inert', () => {
  assert.deepEqual(messageTextParts(`\`${downloadPath}\``), [{ kind: 'code', text: downloadPath }]);
  assert.deepEqual(messageTextParts(downloadPath), [{ kind: 'text', text: downloadPath }]);
});

test("platform downloads and screenshots are clickable only at exact read-only private endpoints", () => {
  const id = 'abcdabcd-1234-1234-1234-abcdefabcdef';
  for (const url of [`/api/agent-platform/browser/downloads/${id}`, `/api/agent-platform/browser/${id}/screenshot`, '/api/agent-platform/google/messages/abc123/attachments/ATTACHMENT_-123']) {
    assert.equal(messageTextParts(`[结果](${url})`)[0].kind, 'link');
    assert.deepEqual(messageLinkPreviews(`[结果](${url})`), []);
  }
  for (const url of [`/api/agent-platform/browser/${id}/actions`, `/api/agent-platform/browser/${id}/screenshot?owner=x`, '/api/agent-platform/google/messages/../attachments/a', '/api/agent-platform/google/proposals/id/approve']) {
    assert.equal(messageTextParts(`[结果](${url})`)[0].kind, 'text');
  }
});


test('Markdown images do not create duplicate website cards, including reference syntax', () => {
  const image = 'https://example.com/image.png';
  assert.deepEqual(messageLinkPreviews(`![图片](${image}) [来源](https://example.com/page)`), [{ href: 'https://example.com/page', title: '来源', domain: 'example.com' }]);
  assert.deepEqual(messageLinkPreviews(`![图片][photo]\n\n[photo]: ${image}`), []);
});
