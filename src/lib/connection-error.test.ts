import assert from 'node:assert/strict';
import test from 'node:test';
import { en } from '../locales/en';
import { isConnectionErrorMessage } from './connection-error';

test('connection banners recognize localized transport failures across a language change', () => {
  for (const text of ['暂时连不上 mewa，请检查网络后重试。', '等待时间有点久，请稍后再试。', '暂时连不上 Google，请稍后重试。']) {
    assert(isConnectionErrorMessage(text));
    assert(isConnectionErrorMessage(en[text]));
  }
  assert(isConnectionErrorMessage('Failed to fetch'));
  for (const text of ['邮箱地址不完整，请检查后再试。', '你没有执行此操作的权限。', '当前周期额度不足', '删除失败，请重试', '']) assert(!isConnectionErrorMessage(text));
});
