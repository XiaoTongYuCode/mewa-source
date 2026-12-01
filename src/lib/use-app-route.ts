import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { appRouter, parseRoute } from './app-route';

export function useAppRoute() {
  const router = appRouter();
  const href = useSyncExternalStore(router.subscribe, router.snapshot);
  useEffect(() => router.canonicalize(), [router, href]);
  return useMemo(() => parseRoute(href), [href]);
}
