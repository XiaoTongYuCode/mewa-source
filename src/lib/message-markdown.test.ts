import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerHooks } from 'node:module';
import { messageParagraphs } from './message-paragraphs';
const styles = registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
const { MessageMarkdown } = await import('../components/MessageMarkdown');
styles.deregister();
const render = (text: string) => renderToStaticMarkup(createElement(MessageMarkdown, { text, onImage: () => {} }));

test('a bubble renders GFM headings, tables, nested lists, quotes, inline and fenced code', () => {
  const text = '### 本轮实测\n\n| 工具 | 结果 |\n|---|---|\n| `calculate` | **5050** |\n\n- 第一项\n  - 子项\n\n> 引用\n\n```python\nprint(5050)\n\nassert True\n```';
  const html = messageParagraphs(text).map(render).join('');
  for (const pattern of [/<h3>本轮实测<\/h3>/, /<table>/, /<thead>/, /<td><code>calculate<\/code><\/td>/, /<strong>5050<\/strong>/, /<ul>/, /<blockquote>/, /<pre><code class="language-python">print\(5050\)\n\nassert True/]) assert.match(html, pattern);
  assert.match(html, /class="markdown-scroll message-table-scroll" role="region"[^>]+tabindex="0"/);
});

test('Markdown renders image messages while keeping HTML and unsafe URLs inert', () => {
  const download = '/api/agents/corn/files/12345678-1234-1234-1234-123456789abc/download';
  const html = render(`@Mewa \\*\\*literal\\*\\*\n\n<script>alert(1)</script>\n\n[x](javascript:alert%281%29) [private](file:///etc/passwd) [bad](https://user:secret@example.com) [download](${download})\n\n![image](https://example.com/tracker.png)\n\n\`@code **literal**\``);
  assert.match(html, /class="mention-text">@Mewa/);
  assert.match(html, /\*\*literal\*\*/);
  assert.match(html, new RegExp(`href="${download}"`));
  assert.doesNotMatch(html, /<script|href="(?:javascript:|file:|https:\/\/user:)|<strong>literal/);
  assert.match(html, /<img[^>]+src="https:\/\/example.com\/tracker.png"/);
  assert.match(html, /referrerPolicy="no-referrer"/i);
  assert.match(html, /<code>@code \*\*literal\*\*<\/code>/);
});


test('private screenshot links and Markdown images share the native image surface without nested links', () => {
  const url = '/api/agent-platform/browser/12345678-1234-1234-1234-123456789abc/screenshot';
  for (const source of [`![页面截图](${url})`, `[查看截图](${url})`, `[![页面截图](${url})](https://example.com)`]) {
    const html = render(source);
    assert.match(html, /class="markdown-image-row"/);
    assert.match(html, /class="shared-image"/);
    assert.match(html, /aria-label="[^"]*(?:截图|screenshot)[^"]*"/i);
    assert.match(html, /<img/);
    assert(!html.includes('<a'), 'image viewer must be the only interactive target');
  }
  assert.match(render('![上传图片](/api/attachments/0123456789abcdef0123456789abcdef)'), /<img/);
  for (const url of ['javascript:alert%281%29', 'file:///etc/passwd', 'data:image/svg+xml,bad', '/api/auth/session', '//evil.example/a.png', 'https://user:secret@example.com/a.png']) {
    assert.doesNotMatch(render(`![bad](${url})`), /<img/);
  }
  assert.doesNotMatch(render('`![示例](https://example.com/image.png)`'), /<img/);
});
