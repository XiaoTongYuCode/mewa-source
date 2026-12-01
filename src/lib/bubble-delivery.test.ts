import test from 'node:test';
import assert from 'node:assert/strict';
import { BubbleDeliveryQueue, type BubbleDeliveryItem } from './bubble-delivery';
const item = (id: string, count = 3, fields: Partial<BubbleDeliveryItem> = {}): BubbleDeliveryItem => ({ id, count, senderId: 'corn', createdAt: '2026-10-13T10:00:00Z', version: id, paced: true, ...fields });
const generating = (id: string, paragraphs: string[], fields: Partial<BubbleDeliveryItem> = {}) =>
  item(id, paragraphs.length, { generating: true, paragraphs, version: paragraphs.join('\n\n'), ...fields });

const release = (queue: BubbleDeliveryQueue, now: number) => {
  const advanced = queue.advance(now);
  if (advanced) queue.presented(now);
  return advanced;
};

test('initial history is immediate; live paragraphs release once every 500 ms', () => {
  const old = item('history'), live = item('live', 3, { createdAt: '2026-10-13T11:00:00Z' });
  const queue = new BubbleDeliveryQueue([old], true);
  assert.equal(queue.snapshot().counts.get(old.id), 3);
  assert.equal(queue.snapshot().animated.size, 0);
  queue.sync([old, live], true);
  assert.equal(queue.snapshot().counts.get(live.id), 0);
  assert.equal(release(queue, 100), true);
  assert.equal(queue.snapshot().counts.get(live.id), 1);
  assert.equal(release(queue, 599), false);
  assert.equal(release(queue, 600), true);
  assert.equal(release(queue, 1099), false);
  assert.equal(release(queue, 1100), true);
  assert.equal(queue.delay(1100), null);
  assert.equal(queue.snapshot().pendingSenders.size, 0);
});

test('one queue orders openers, final paragraphs and simultaneous companions', () => {
  const opener = item('opener', 1), final = item('final', 2), other = item('other', 1, { senderId: 'milo' });
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([opener], true); release(queue, 0);
  queue.sync([opener, final, other], true);
  assert.equal(release(queue, 100), false);
  assert.deepEqual([...queue.snapshot().pendingSenders], ['corn', 'milo']);
  release(queue, 500); assert.equal(queue.snapshot().counts.get('final'), 1);
  release(queue, 1000); assert.equal(queue.snapshot().counts.get('final'), 2);
  assert.equal(queue.snapshot().counts.get('other'), 0);
  release(queue, 1500); assert.equal(queue.snapshot().counts.get('other'), 1);
});

test('receipts and repeated snapshots never reset the clock or replay paragraphs', () => {
  const message = item('live'); const queue = new BubbleDeliveryQueue([], true);
  queue.sync([message], true); release(queue, 100);
  assert.equal(queue.sync([{ ...message }], true), false);
  assert.equal(queue.delay(300), 300);
  assert.equal(release(queue, 599), false);
  release(queue, 600);
  assert.equal(queue.snapshot().counts.get(message.id), 2);
});

test('late timers release one bubble, not all missed time slots', () => {
  const queue = new BubbleDeliveryQueue([], true); queue.sync([item('live', 5)], true);
  release(queue, 0); release(queue, 10_000);
  assert.equal(queue.snapshot().counts.get('live'), 2);
  assert.equal(release(queue, 10_001), false);
  assert.equal(queue.delay(10_001), 499);
});

test('hidden/disconnected views drain once; reopening and reconnecting do not replay backlog', () => {
  const a = item('a'), b = item('b'), c = item('c');
  const queue = new BubbleDeliveryQueue([], true); queue.sync([a], true); release(queue, 0);
  queue.sync([a, b], false);
  assert.deepEqual([...queue.snapshot().counts.values()], [3, 3]);
  assert.equal(queue.delay(0), null); assert.equal(queue.snapshot().animated.size, 0);
  queue.sync([a, b, c], true);
  assert.equal(queue.snapshot().counts.get('c'), 3);
  assert.equal(queue.snapshot().animated.size, 0);
});

test('deletion, correction and removal cancel queued text without resurrecting it', () => {
  const a = item('a'), b = item('b');
  const queue = new BubbleDeliveryQueue([], true); queue.sync([a, b], true); release(queue, 0);
  queue.sync([{ ...a, count: 1, version: 'deleted', paced: false }, { ...b, version: 'edited', count: 2 }], true);
  assert.deepEqual([...queue.snapshot().counts.values()], [1, 2]);
  assert.equal(queue.delay(100), null); assert.equal(queue.snapshot().animated.size, 0);
  queue.sync([], true); assert.equal(queue.snapshot().counts.size, 0);
});

test('earlier history and human messages stay immediate without disrupting live delivery', () => {
  const old = item('old'), live = item('live', 3, { createdAt: '2026-10-13T11:00:00Z' });
  const queue = new BubbleDeliveryQueue([old], true);
  queue.sync([old, live], true); release(queue, 0);
  const earlier = item('earlier', 4, { createdAt: '2026-10-12T11:00:00Z' });
  const human = item('human', 2, { paced: false, senderId: 'me' });
  queue.sync([earlier, old, live, human], true);
  assert.equal(queue.snapshot().counts.get('earlier'), 4);
  assert.equal(queue.snapshot().counts.get('human'), 2);
  assert.equal(queue.snapshot().counts.get('live'), 1);
  assert.equal(queue.delay(100), 400);
});


test('rendering time never consumes the half-second interval between visible bubbles', () => {
  const queue = new BubbleDeliveryQueue([], true); queue.sync([item('a')], true);
  assert.equal(queue.advance(0), true);
  assert.equal(queue.advance(1000), false, 'wait for the first bubble to actually appear');
  assert.equal(queue.delay(1000), null);
  queue.presented(1100);
  assert.equal(queue.advance(1599), false);
  assert.equal(queue.advance(1600), true);
});

test('a generating reply appends complete paragraphs without replaying its visible prefix or resetting the clock', () => {
  const first = generating('live', ['第一段']);
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([first], true); release(queue, 100);
  const growing = generating('live', ['第一段', '第二段', '第三段']);
  queue.sync([growing], true);
  assert.equal(queue.snapshot().counts.get('live'), 1);
  assert.equal(queue.snapshot().released, 1);
  assert.deepEqual([...queue.snapshot().pendingSenders], ['corn']);
  assert.equal(queue.delay(300), 300);
  assert.equal(release(queue, 599), false);
  assert.equal(release(queue, 600), true);
  assert.equal(queue.snapshot().counts.get('live'), 2);
  assert.equal(queue.sync([{ ...growing }], true), false);
  assert.equal(release(queue, 1099), false);
  assert.equal(release(queue, 1100), true);
  assert.equal(queue.snapshot().counts.get('live'), 3);
});

test('the final saved reply retains its id, delivered prefix and pending tail until each remaining paragraph is presented', () => {
  const partial = generating('reply', ['第一段', '第二段', '第三段']);
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([partial], true); release(queue, 0);
  const final = generating('reply', ['第一段', '第二段', '第三段', '最后一段'], { generating: undefined });
  queue.sync([final], true);
  assert.equal(queue.snapshot().counts.get('reply'), 1);
  assert.equal(queue.snapshot().animated.has('reply'), true);
  assert.equal(release(queue, 499), false);
  release(queue, 500);
  assert.equal(queue.snapshot().counts.get('reply'), 2);
  assert.deepEqual([...queue.snapshot().pendingSenders], ['corn']);
  release(queue, 1000); assert.equal(queue.snapshot().counts.get('reply'), 3);
  release(queue, 1500); assert.equal(queue.snapshot().counts.get('reply'), 4);
  assert.equal(queue.snapshot().pendingSenders.size, 0);
  assert.equal(queue.sync([{ ...final }], true), false);
  assert.equal(queue.delay(2000), null);
});

test('clearing generating on unchanged text does not release a queued tail or replay a drained reply', () => {
  const partial = generating('reply', ['第一段', '第二段']);
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([partial], true); release(queue, 0);
  const final = { ...partial, generating: undefined };
  assert.equal(queue.sync([final], true), true);
  assert.equal(queue.snapshot().counts.get('reply'), 1);
  assert.equal(queue.delay(100), 400);
  release(queue, 500);
  assert.equal(queue.snapshot().counts.get('reply'), 2);
  assert.equal(queue.snapshot().released, 2);
  assert.equal(queue.sync([final], true), false);
  assert.equal(release(queue, 1000), false);
});

test('a fully displayed live prefix can receive a new tail while companion replies keep the shared clock', () => {
  const first = generating('corn-reply', ['Corn 第一段']);
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([first], true); release(queue, 0);
  assert.equal(queue.snapshot().pendingSenders.size, 0);
  const other = item('milo-reply', 1, { senderId: 'milo', createdAt: '2026-10-13T10:01:00Z' });
  queue.sync([first, other], true);
  const growing = generating('corn-reply', ['Corn 第一段', 'Corn 第二段', 'Corn 第三段']);
  queue.sync([growing, other], true);
  assert.equal(queue.snapshot().counts.get('corn-reply'), 1);
  assert.equal(release(queue, 499), false);
  release(queue, 500); assert.equal(queue.snapshot().counts.get('milo-reply'), 1);
  release(queue, 1000); assert.equal(queue.snapshot().counts.get('corn-reply'), 2);
  release(queue, 1500); assert.equal(queue.snapshot().counts.get('corn-reply'), 3);
  assert.equal(queue.snapshot().pendingSenders.size, 0);
});

test('prefix-looking edits after a reply is saved are corrections rather than a new live delivery', () => {
  const final = generating('reply', ['第一段', '第二段'], { generating: undefined });
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([final], true); release(queue, 0);
  queue.sync([generating('reply', ['第一段', '第二段', '改后的第三段'], { generating: undefined })], true);
  assert.equal(queue.snapshot().counts.get('reply'), 3);
  assert.equal(queue.snapshot().animated.size, 0);
  assert.equal(queue.delay(100), null);
});

test('a corrected last paragraph, rollback, deletion or withdrawn preview cancels old generated tails', () => {
  const original = generating('reply', ['第一段', '旧第二段', '旧第三段']);
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([original], true); release(queue, 0);
  queue.sync([generating('reply', ['第一段补了字', '新第二段'])], true);
  assert.equal(queue.snapshot().counts.get('reply'), 2);
  assert.equal(queue.snapshot().animated.size, 0); assert.equal(queue.delay(100), null);
  queue.sync([generating('reply', ['第一段补了字'])], true);
  assert.equal(queue.snapshot().counts.get('reply'), 1); assert.equal(queue.delay(100), null);
  queue.sync([generating('reply', ['第一段补了字', '未显示的尾巴'])], true);
  assert.equal(queue.snapshot().counts.get('reply'), 1);
  queue.sync([item('reply', 1, { version: 'deleted', paced: false })], true);
  assert.equal(queue.snapshot().animated.size, 0); assert.equal(queue.delay(100), null);
  queue.sync([], true);
  assert.equal(queue.snapshot().counts.size, 0); assert.equal(queue.snapshot().pendingSenders.size, 0);
});

test('opening or reconnecting to a live preview shows its current prefix once and only paces later paragraphs', () => {
  const first = generating('reply', ['已经显示的第一段']);
  const queue = new BubbleDeliveryQueue([first], true);
  assert.equal(queue.snapshot().counts.get('reply'), 1);
  queue.sync([generating('reply', ['已经显示的第一段', '新第二段', '新第三段'])], true);
  assert.equal(queue.snapshot().counts.get('reply'), 1);
  assert.equal(queue.snapshot().animated.has('reply'), false, 'existing prefix cannot gain an entrance animation');
  release(queue, 0); assert.equal(queue.snapshot().counts.get('reply'), 2);
  queue.sync([generating('reply', ['已经显示的第一段', '新第二段', '新第三段', '离线期间第四段'])], false);
  assert.equal(queue.snapshot().counts.get('reply'), 4);
  const reconnected = generating('reply', ['已经显示的第一段', '新第二段', '新第三段', '离线期间第四段']);
  queue.sync([reconnected], true);
  assert.equal(queue.snapshot().counts.get('reply'), 4); assert.equal(queue.snapshot().pendingSenders.size, 0);
  queue.sync([generating('reply', [...reconnected.paragraphs!, '在线后的第五段'])], true);
  assert.equal(queue.snapshot().counts.get('reply'), 4);
  release(queue, 1000); assert.equal(queue.snapshot().counts.get('reply'), 5);
});

test('disconnect withdraws unsaved paragraphs without releasing their backlog and a fresh reconnect snapshot catches up once', () => {
  const partial = generating('reply', ['第一段', '第二段', '第三段']);
  const queue = new BubbleDeliveryQueue([], true);
  queue.sync([partial], true); release(queue, 0);
  assert.equal(queue.snapshot().counts.get('reply'), 1);
  queue.sync([], false);
  assert.equal(queue.snapshot().counts.size, 0);
  assert.equal(queue.snapshot().pendingSenders.size, 0);
  assert.equal(release(queue, 1000), false);
  // Socket-open before a fresh snapshot keeps the filtered view disconnected.
  queue.sync([], false); assert.equal(queue.snapshot().released, 1);
  const fresh = generating('reply', ['第一段', '第二段', '第三段', '当前第四段']);
  queue.sync([fresh], true);
  assert.equal(queue.snapshot().counts.get('reply'), 4);
  assert.equal(queue.snapshot().animated.size, 0); assert.equal(queue.snapshot().pendingSenders.size, 0);
  queue.sync([generating('reply', [...fresh.paragraphs!, '之后第五段', '之后第六段'], { generating: undefined })], true);
  assert.equal(queue.snapshot().counts.get('reply'), 4);
  release(queue, 1000); assert.equal(queue.snapshot().counts.get('reply'), 5);
  assert.equal(release(queue, 1499), false);
  release(queue, 1500); assert.equal(queue.snapshot().counts.get('reply'), 6);
});
