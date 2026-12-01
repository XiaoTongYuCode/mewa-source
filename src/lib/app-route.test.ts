import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backgroundRoute, billingRoute, chatRoute, createAppRouter, parseRoute, routeHref, type AppRoute } from './app-route';

// The History API does not emit popstate for pushState/replaceState. Keep that
// behavior here to catch navigation that changes the URL without updating React.
function browserFixture(initial = '/chat') {
  let entries = [new URL(initial, 'https://mewa.test').href], index = 0;
  const listeners = new Set<() => void>();
  const browser = {
    get location() { return new URL(entries[index]); },
    history: {
      state: { preserved: true },
      pushState(_data: unknown, _title: string, href: string) {
        entries = [...entries.slice(0, index + 1), new URL(href, entries[index]).href]; index++;
      },
      replaceState(_data: unknown, _title: string, href: string) { entries[index] = new URL(href, entries[index]).href; },
    },
    addEventListener(_type: 'popstate', listener: () => void) { listeners.add(listener); },
    removeEventListener(_type: 'popstate', listener: () => void) { listeners.delete(listener); },
    travel(delta: number) { index += delta; listeners.forEach(listener => listener()); },
    get length() { return entries.length; },
    get listenerCount() { return listeners.size; },
  };
  return browser;
}

test('page and detail links restore their complete routable state', () => {
  const routes: AppRoute[] = [
    chatRoute(), chatRoute('chat / 中文?#'), { view: 'friends' }, { view: 'agents' }, { view: 'goals' }, { view: 'ideas' },
    { view: 'goals', threadId: 'goal / 中文?#' }, { view: 'ideas', threadId: 'side-chat' },
    { view: 'settings', from: '/ideas' },
    billingRoute('/agents'),
    { ...billingRoute(), tab: 'plans', cycle: 'yearly' },
    { ...billingRoute(), tab: 'plans', cycle: 'monthly' },
    { ...billingRoute(), tab: 'usage', filter: 'search' },
    { ...billingRoute(), tab: 'orders', page: 3, orderId: 'order / 中文?#' },
    { ...billingRoute(), tab: 'explanation' },
    { view: 'settings', from: '/chat/direct-corn' },
    { view: 'profile', id: 'corn', tab: 'identity', from: '/agents' },
  ];
  for (const route of routes) assert.deepEqual(parseRoute(routeHref(route)), route);
});

test('legacy conversation and payment links canonicalize without losing auth parameters', () => {
  for (const [legacy, expected] of [
    ['/?conversation=direct-corn&as=xia&invite=token', '/chat/direct-corn?as=xia&invite=token'],
    ['/?conversation=old&paymentOrder=order-1', '/billing/orders?order=order-1'],
    ['/billing', '/billing/plans'],
    ['/agents/', '/agents'],
  ]) assert.equal(routeHref(parseRoute(legacy), legacy), expected);
});

test('invalid paths are explicit, invalid filters and pagination use safe defaults', () => {
  for (const path of ['/missing', '/billing/missing', '/chat/a/b', '/chat/%E0%A4%A']) assert.equal(parseRoute(path).view, 'not-found');
  for (const page of ['0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992']) {
    assert.deepEqual(parseRoute(`/billing/orders?page=${page}`), { ...billingRoute(), tab: 'orders' });
  }
  assert.deepEqual(parseRoute('/billing/plans?cycle=garbage&type=search'), { ...billingRoute(), tab: 'plans' });
  assert.deepEqual(parseRoute('/billing/usage?type=garbage&order=old'), { ...billingRoute(), tab: 'usage' });
});

test('overlay return destinations are local pages, never external or recursive overlays', () => {
  for (const from of ['https://evil.test', '//evil.test', '/\\evil.test', '/settings', '/profiles/corn', '/missing']) {
    assert.deepEqual(backgroundRoute(parseRoute(`/settings?from=${encodeURIComponent(from)}`)), chatRoute());
  }
  const settings = parseRoute('/settings?from=' + encodeURIComponent('/billing/plans?cycle=yearly&from=/agents'));
  assert.deepEqual(backgroundRoute(settings), { ...billingRoute(), tab: 'plans', cycle: 'yearly' });
  assert.deepEqual(parseRoute('/billing/usage?from=/billing/orders'), { ...billingRoute(), tab: 'usage' });
});

test('navigation clears stale page queries while preserving unrelated authentication state', () => {
  const old = '/billing/orders?order=old&page=3&paymentOrder=legacy&as=xia&invite=token';
  assert.equal(routeHref({ view: 'friends' }, old), '/friends?as=xia&invite=token');
  assert.equal(routeHref({ ...billingRoute(), tab: 'plans', cycle: 'yearly' }, old), '/billing/plans?as=xia&invite=token');
  const monthly = routeHref({ ...billingRoute(), tab: 'plans', cycle: 'monthly' }, old);
  assert.equal(monthly, '/billing/plans?as=xia&invite=token&cycle=monthly');
  assert.deepEqual(parseRoute(monthly), { ...billingRoute(), tab: 'plans', cycle: 'monthly' });
  assert.deepEqual(parseRoute('/billing/plans'), { ...billingRoute(), cycle: 'yearly' });
});

test('push, back, forward and replace notify subscribers without duplicate history entries', () => {
  const browser = browserFixture('/?conversation=direct-corn');
  const router = createAppRouter(browser);
  const seen: string[] = [];
  const unsubscribe = router.subscribe(() => seen.push(router.snapshot()));
  router.canonicalize();
  assert.equal(browser.length, 1);
  router.navigate({ view: 'agents' });
  router.navigate({ view: 'agents' });
  router.navigate(billingRoute('/agents'));
  assert.equal(router.snapshot(), '/billing/plans?from=%2Fagents');
  assert.equal(browser.length, 3);
  browser.travel(-1);
  assert.equal(router.snapshot(), '/agents');
  browser.travel(1);
  assert.equal(parseRoute(router.snapshot()).view, 'billing');
  assert.equal(seen.length, 5);
  assert.deepEqual(browser.history.state, { preserved: true });
  unsubscribe();
  assert.equal(browser.listenerCount, 0);
});

test('query cleanup and invitation acceptance replace the current entry and notify mounted consumers', () => {
  const browser = browserFixture('/friends?invite=token&as=xia');
  const router = createAppRouter(browser);
  let notifications = 0;
  const unsubscribe = router.subscribe(() => notifications++);
  router.updateQuery({ invite: null });
  router.navigate(chatRoute('joined-group'), true);
  assert.equal(router.snapshot(), '/chat/joined-group?as=xia');
  assert.equal(browser.length, 1);
  router.updateQuery({ as: null });
  router.navigate(chatRoute(), true);
  assert.equal(router.snapshot(), '/chat');
  assert.equal(notifications, 4);
  unsubscribe();
});
