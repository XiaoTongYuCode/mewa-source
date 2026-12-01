import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../src/types.js';
import { BILLING_NOTICE_FALLBACK, createBillingNotice, publicBillingMessage } from './billing-notice.js';

const resetAt = '2026-11-01T04:15:00.000Z';
const receipt = createBillingNotice({ code: 'CREDIT_INSUFFICIENT', details: { resetAt } }, 'payer')!;
const message: Message = { id: 'notice', conversationId: 'group', senderId: 'agent', text: BILLING_NOTICE_FALLBACK, createdAt: '2026-10-28T00:00:00.000Z', reactions: {}, ...receipt };

test('billing notices require the exact structured code and a payer, never text or unrelated errors', () => {
  for (const error of [undefined, null, 'CREDIT_INSUFFICIENT', new Error('CREDIT_INSUFFICIENT'), { code: 'CREDIT_REFUND_PENDING' }, { code: 'OTHER', details: { type: 'credit_insufficient', resetAt } }]) assert.equal(createBillingNotice(error, 'payer'), undefined);
  assert.equal(createBillingNotice({ code: 'CREDIT_INSUFFICIENT' }, ''), undefined);
  assert.deepEqual(createBillingNotice({ code: 'CREDIT_INSUFFICIENT' }, 'payer'), { billingNotice: { type: 'credit_insufficient' }, billingNoticeOwnerId: 'payer' });
});

test('billing notices retain only validated reset time and never copy error details or URLs', () => {
  const result = createBillingNotice({ code: 'CREDIT_INSUFFICIENT', message: 'private balance', details: { resetAt: '2026-11-01T12:15:00+08:00', url: 'https://untrusted.example', requiredCredits: 900 } }, 'payer');
  assert.deepEqual(result, receipt);
  for (const resetAt of ['tomorrow', '2026-11-01', '2026-11-01T04:15:00', 'https://untrusted.example', 123, {}, null]) assert.deepEqual(createBillingNotice({ code: 'CREDIT_INSUFFICIENT', details: { resetAt } }, 'payer')!.billingNotice, { type: 'credit_insufficient' });
});

test('public messages reveal billing notices only to the payer and always remove the internal owner marker', () => {
  const original = structuredClone(message);
  const owner = publicBillingMessage(message, 'payer');
  assert.deepEqual(owner.billingNotice, { type: 'credit_insufficient', resetAt });
  assert(!('billingNoticeOwnerId' in owner));
  for (const viewer of ['peer', 'agent', '']) {
    const peer = publicBillingMessage(message, viewer);
    assert(!('billingNoticeOwnerId' in peer)); assert(!('billingNotice' in peer));
    assert(!JSON.stringify(peer).includes(resetAt)); assert.equal(peer.text, BILLING_NOTICE_FALLBACK);
  }
  assert.deepEqual(message, original);
});

test('missing owner, deleted messages and unknown notice types fail closed', () => {
  for (const value of [{ ...message, billingNoticeOwnerId: undefined }, { ...message, deletedAt: '2026-10-28T00:01:00Z' }, { ...message, billingNotice: { type: 'other', resetAt } } as unknown as Message]) {
    const result = publicBillingMessage(value, 'payer');
    assert(!('billingNotice' in result)); assert(!('billingNoticeOwnerId' in result));
  }
});
