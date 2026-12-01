import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verificationMailContent } from './mail.js';

test('verification email includes the code and expiry in the selected language', () => {
  const english = verificationMailContent('012345', 'en');
  assert.equal(english.subject, 'Your Mewa sign-in code');
  assert.match(english.text, /012345/);
  assert.match(english.text, /10 minutes/);
  assert.doesNotMatch(english.text + english.html, /\p{Script=Han}/u);
  assert.match(english.html, /lang="en"/);
  const chinese = verificationMailContent('012345');
  assert.equal(chinese.subject, 'Mewa 登录验证码');
  assert.match(chinese.text, /验证码/);
  assert.match(chinese.html, /lang="zh-CN"/);
});
