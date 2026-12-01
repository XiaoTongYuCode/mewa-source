import type { BillingCycle } from '../commerce-types';

export type BillingTab = 'usage' | 'plans' | 'orders' | 'explanation';
export type UsageFilter = 'all' | 'model' | 'search' | 'browser' | 'code';
export type AgentTab = 'activity' | 'approvals' | 'upcoming' | 'identity' | 'tools';
export type BillingRoute = {
  view: 'billing'; tab: BillingTab; cycle: BillingCycle; filter: UsageFilter;
  page: number; orderId: string | null; from: string;
};
export type PageRoute =
  | { view: 'chat'; conversationId: string | null }
  | { view: 'friends' | 'agents' }
  | { view: 'goals' | 'ideas'; threadId?: string }
  | BillingRoute
  | { view: 'not-found'; path: string };
export type AppRoute = PageRoute
  | { view: 'settings'; from: string }
  | { view: 'profile'; id: string; tab: AgentTab; from: string };

const BASE = 'https://mewa.invalid';
const routeParams = ['conversation', 'paymentOrder', 'cycle', 'type', 'page', 'order', 'tab', 'from', 'thread'];
const oneOf = <T extends string>(value: string | null, choices: readonly T[], fallback: T): T =>
  choices.includes(value as T) ? value as T : fallback;
export const chatRoute = (conversationId: string | null = null): PageRoute => ({ view: 'chat', conversationId });
export const billingRoute = (from = '/chat'): BillingRoute => ({
  view: 'billing', tab: 'plans', cycle: 'yearly', filter: 'all', page: 1, orderId: null, from,
});

// Only in-app page paths can be a return destination. Nested overlays and redirects
// are deliberately excluded so a copied settings link is safe and self-contained.
function returnPath(value: string | null, billing = false): string {
  if (!value?.startsWith('/') || value.startsWith('//')) return '/chat';
  const url = new URL(value, BASE);
  if (url.origin !== BASE) return '/chat';
  url.searchParams.delete('from');
  const route = parseRoute(url.pathname + url.search, true);
  if (route.view === 'settings' || route.view === 'profile' || route.view === 'not-found' || (billing && route.view === 'billing')) return '/chat';
  return routeHref(route);
}

export function parseRoute(href: string, nested = false): AppRoute {
  const url = new URL(href, BASE);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const params = url.searchParams;
  const from = nested ? '/chat' : returnPath(params.get('from'), path.startsWith('/billing'));
  if (params.get('paymentOrder')) {
    return { ...billingRoute(), tab: 'orders', orderId: params.get('paymentOrder') };
  }
  if (path === '/' || path === '/chat') return chatRoute(params.get('conversation') || null);
  if (['/friends', '/agents'].includes(path)) return { view: path.slice(1) as 'friends' | 'agents' };
  if (path === '/goals' || path === '/ideas') return { view: path.slice(1) as 'goals' | 'ideas', ...(params.get('thread') ? { threadId: params.get('thread')! } : {}) };
  if (path === '/settings') return { view: 'settings', from };
  let segments: string[];
  try { segments = path.slice(1).split('/').map(decodeURIComponent); }
  catch { return { view: 'not-found', path: url.pathname }; }
  if (segments[0] === 'chat' && segments.length === 2 && segments[1]) return chatRoute(segments[1]);
  if (segments[0] === 'profiles' && segments.length === 2 && segments[1]) return {
    view: 'profile', id: segments[1], from,
    tab: oneOf(params.get('tab'), ['activity', 'approvals', 'upcoming', 'identity', 'tools'], 'activity'),
  };
  if (segments[0] === 'billing' && segments.length <= 2 && (!segments[1] || ['usage', 'plans', 'orders', 'explanation'].includes(segments[1]))) {
    const tab = (segments[1] || billingRoute().tab) as BillingTab;
    const page = Number(params.get('page') || 1);
    return {
      ...billingRoute(from), tab,
      cycle: tab === 'plans' ? oneOf(params.get('cycle'), ['monthly', 'yearly'], 'yearly') : 'yearly',
      filter: tab === 'usage' ? oneOf(params.get('type'), ['all', 'model', 'search', 'browser', 'code'], 'all') : 'all',
      page: tab === 'orders' && Number.isSafeInteger(page) && page > 0 ? page : 1,
      orderId: tab === 'orders' ? params.get('order') || null : null,
    };
  }
  return { view: 'not-found', path: url.pathname };
}

export function routeHref(route: AppRoute, current = '/'): string {
  const url = new URL(current, BASE);
  if (route.view === 'not-found') return route.path + url.search;
  for (const key of routeParams) url.searchParams.delete(key);
  url.hash = '';
  switch (route.view) {
    case 'chat': url.pathname = route.conversationId ? `/chat/${encodeURIComponent(route.conversationId)}` : '/chat'; break;
    case 'friends': case 'agents': case 'settings': url.pathname = `/${route.view}`; break;
    case 'goals': case 'ideas':
      url.pathname = `/${route.view}`;
      if (route.threadId) url.searchParams.set('thread', route.threadId);
      break;
    case 'profile':
      url.pathname = `/profiles/${encodeURIComponent(route.id)}`;
      if (route.tab !== 'activity') url.searchParams.set('tab', route.tab);
      break;
    case 'billing':
      url.pathname = `/billing/${route.tab}`;
      if (route.tab === 'plans' && route.cycle !== 'yearly') url.searchParams.set('cycle', route.cycle);
      if (route.tab === 'usage' && route.filter !== 'all') url.searchParams.set('type', route.filter);
      if (route.tab === 'orders') {
        if (route.page > 1) url.searchParams.set('page', String(route.page));
        if (route.orderId) url.searchParams.set('order', route.orderId);
      }
  }
  if ('from' in route && route.from !== '/chat') url.searchParams.set('from', returnPath(route.from, route.view === 'billing'));
  return url.pathname + url.search;
}

export function backgroundRoute(route: AppRoute): PageRoute {
  return route.view === 'settings' || route.view === 'profile' ? parseRoute(route.from, true) as PageRoute : route;
}

type BrowserHistory = {
  location: { href: string; pathname: string; search: string };
  history: { state: unknown; pushState(data: unknown, unused: string, url: string): void; replaceState(data: unknown, unused: string, url: string): void };
  addEventListener(type: 'popstate', listener: () => void): void;
  removeEventListener(type: 'popstate', listener: () => void): void;
};
export function createAppRouter(browser: BrowserHistory) {
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach(listener => listener());
  const snapshot = () => browser.location.pathname + browser.location.search;
  function write(href: string, replace: boolean) {
    if (href === snapshot()) return;
    browser.history[replace ? 'replaceState' : 'pushState'](browser.history.state, '', href);
    emit();
  }
  return {
    snapshot,
    subscribe(listener: () => void) {
      if (!listeners.size) browser.addEventListener('popstate', emit);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) browser.removeEventListener('popstate', emit);
      };
    },
    navigate(route: AppRoute, replace = false) { write(routeHref(route, browser.location.href), replace); },
    canonicalize() { write(routeHref(parseRoute(browser.location.href), browser.location.href), true); },
    updateQuery(values: Record<string, string | null>) {
      const url = new URL(browser.location.href);
      for (const [key, value] of Object.entries(values)) {
        if (value === null) url.searchParams.delete(key); else url.searchParams.set(key, value);
      }
      write(url.pathname + url.search, true);
    },
  };
}
let router: ReturnType<typeof createAppRouter> | undefined;
export const appRouter = () => router ??= createAppRouter(window);
