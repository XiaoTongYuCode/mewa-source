import test from 'node:test';
import assert from 'node:assert/strict';
import { messageParagraphs } from './message-paragraphs';

test('blank lines create complete chat paragraphs; single line breaks stay together', () => {
  assert.deepEqual(messageParagraphs('\n好的，我来看看。\r\n \r\n第一班比较合适。\r\n价格还要以付款页为准。\n\n\n需要我再比较一下吗？\n'), [
    '好的，我来看看。', '第一班比较合适。\n价格还要以付款页为准。', '需要我再比较一下吗？',
  ]);
  assert.deepEqual(messageParagraphs(' \n\t\n'), []);
});

test('fenced code keeps blank lines, mismatched inner fences and an unclosed tail', () => {
  const code = '````js\nconst answer = 42;\n\n```\nconsole.log(answer);\n````';
  assert.deepEqual(messageParagraphs(`可以这样写：\n\n${code}\n\n这样就好了。`), ['可以这样写：', code, '这样就好了。']);
  assert.deepEqual(messageParagraphs('说明\n\n~~~\nline 1\n\nline 2'), ['说明', '~~~\nline 1\n\nline 2']);
});

test('loose lists, quoted blocks and indented code are not fragmented', () => {
  const list='1. 第一班\n\n   这里是补充。\n\n2. 第二班';
  assert.deepEqual(messageParagraphs(`有两个选择：\n\n${list}\n\n我会选第一班。`), ['有两个选择：', list, '我会选第一班。']);
  assert.deepEqual(messageParagraphs('> 第一行\n\n> 第二行\n\n回复'), ['> 第一行\n\n> 第二行', '回复']);
  assert.deepEqual(messageParagraphs('    code one\n\n    code two\n\n正文'), ['    code one\n\n    code two', '正文']);
});

test('links, inline code, emoji and one uninterrupted paragraph survive unchanged', () => {
  const text='看这个 [来源](https://example.com)，输入 `a + b` 就行。🙂';
  assert.deepEqual(messageParagraphs(text), [text]);
  assert.deepEqual(messageParagraphs(`${text}\n\n不错吧。`), [text, '不错吧。']);
});
