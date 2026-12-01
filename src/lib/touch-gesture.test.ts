import { test } from 'node:test';
import assert from 'node:assert/strict';
import { swipeCommitted, touchIntent } from './touch-gesture';

test('finger jitter stays pending; scrolling and diagonal movement cannot become a reply swipe', () => {
  assert.equal(touchIntent(-5, 7, 'left'), 'pending');
  assert.equal(touchIntent(-12, 32, 'left'), 'scroll');
  assert.equal(touchIntent(-18, 18, 'left'), 'scroll');
  assert.equal(touchIntent(-42, 8, 'left'), 'swipe');
  assert.equal(touchIntent(42, 8, 'left'), 'scroll');
});
test('drawer and bottom sheet directions preserve gestures on the other axis', () => {
  assert.equal(touchIntent(45, 5, 'horizontal'), 'swipe');
  assert.equal(touchIntent(-45, 5, 'horizontal'), 'swipe');
  assert.equal(touchIntent(5, 45, 'horizontal'), 'scroll');
  assert.equal(touchIntent(45, 5, 'right'), 'swipe');
  assert.equal(touchIntent(-45, 5, 'right'), 'scroll');
  assert.equal(touchIntent(5, 45, 'down'), 'swipe');
  assert.equal(touchIntent(5, -45, 'down'), 'scroll');
  assert.equal(touchIntent(45, 5, 'down'), 'scroll');
});
test('short taps never commit; deliberate swipes and sufficiently long flicks do', () => {
  assert.equal(swipeCommitted(-63, 400), false);
  assert.equal(swipeCommitted(-64, 400), true);
  assert.equal(swipeCommitted(-31, 10), false);
  assert.equal(swipeCommitted(-36, 60), true);
  assert.equal(swipeCommitted(-36, 0), false);
  assert.equal(swipeCommitted(79, 400, 80), false);
  assert.equal(swipeCommitted(80, 400, 80), true);
});
