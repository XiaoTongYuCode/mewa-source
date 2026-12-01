interface PollingEnvironment {
  document: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
  window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>;
  online: () => boolean;
}

/** One request at a time, no background/offline timers, immediate foreground recovery. */
export function pollWhenVisible(
  refresh: () => Promise<unknown> | void,
  intervalMs: number | (() => number),
  environment: PollingEnvironment = { document, window, online: () => navigator.onLine },
): () => void {
  const { document: page, window: browser, online } = environment;
  let stopped = false, running = false, timer: number | undefined;
  const visible = () => !stopped && !page.hidden && online();
  const clear = () => { browser.clearTimeout(timer); timer = undefined; };
  const update = () => {
    clear();
    if (!visible() || running) return;
    running = true;
    void Promise.resolve().then(() => { if (visible()) return refresh(); }).catch(() => { /* The consumer owns its error presentation. */ }).finally(() => {
      running = false;
      if (visible()) timer = browser.setTimeout(update, typeof intervalMs === 'number' ? intervalMs : intervalMs());
    });
  };
  page.addEventListener('visibilitychange', update);
  browser.addEventListener('focus', update);
  browser.addEventListener('online', update);
  browser.addEventListener('offline', update);
  update();
  return () => {
    stopped = true;
    clear();
    page.removeEventListener('visibilitychange', update);
    browser.removeEventListener('focus', update);
    browser.removeEventListener('online', update);
    browser.removeEventListener('offline', update);
  };
}
