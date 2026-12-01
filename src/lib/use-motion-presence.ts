import { useLayoutEffect, useState, type RefObject } from 'react';

/** Retain the same DOM while exiting so a quick reopen reverses the transition. */
export function useMotionPresence(open: boolean, element: RefObject<HTMLElement | null>, closeToken: string) {
  const [retained, setRetained] = useState(open);
  const [entered, setEntered] = useState(false);
  useLayoutEffect(() => {
    if (open) {
      setRetained(true);
      // Commit the resting state before changing the CSS destination.
      if (element.current) void element.current.offsetHeight;
      setEntered(true);
      return;
    }
    setEntered(false);
    if (!retained) return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const value = getComputedStyle(element.current ?? document.documentElement).getPropertyValue(closeToken).trim();
    const duration = (parseFloat(value) || 0) * (value.endsWith('ms') ? 1 : 1000);
    const finish = () => setRetained(false);
    if (query.matches || !duration) { finish(); return; }
    const timer = window.setTimeout(finish, duration);
    const onPreference = () => { if (query.matches) finish(); };
    query.addEventListener('change', onPreference);
    return () => { window.clearTimeout(timer); query.removeEventListener('change', onPreference); };
  }, [open, retained, element, closeToken]);
  return { mounted: open || retained, entered: open && entered };
}
