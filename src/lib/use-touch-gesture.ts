import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, MouseEvent } from 'react';
import { LONG_PRESS_MS, TOUCH_SLOP, swipeCommitted, touchIntent, type SwipeDirection } from './touch-gesture';

type Options = {
  enabled: boolean;
  direction?: SwipeDirection;
  threshold?: number;
  maxOffset?: number;
  ignoreControls?: boolean;
  onSwipe?: (distance: number) => void;
  onLongPress?: (target: HTMLElement) => void;
};
export function useTouchGesture(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const tracking = useRef<{ id: number; x: number; y: number; time: number; distance: number; intent: 'pending' | 'swipe' | 'scroll'; target: HTMLElement } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const suppressUntil = useRef(0);
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const clearTimer = () => { clearTimeout(timer.current); timer.current = undefined; };
  function cancel() {
    clearTimer(); tracking.current = null; setOffset(0); setDragging(false);
  }
  useEffect(() => { if (!options.enabled) cancel(); }, [options.enabled]);
  useEffect(() => () => clearTimeout(timer.current), []);
  function ignored(target: EventTarget | null, root: HTMLElement) {
    if (latest.current.ignoreControls === false || !(target instanceof Element)) return false;
    return !!target.closest('a, button, input, textarea, select, summary, [contenteditable="true"], pre, [data-no-gesture]') && target !== root;
  }
  return {
    offset, dragging,
    handlers: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (!event.isPrimary) { cancel(); return; }
        if (!latest.current.enabled || !['touch', 'pen'].includes(event.pointerType) || ignored(event.target, event.currentTarget)) return;
        // Leave the screen edge to Safari / Android browser navigation.
        if (event.clientX < 16 || event.clientX > window.innerWidth - 16) return;
        clearTimer();
        tracking.current = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp, distance: 0, intent: 'pending', target: event.currentTarget };
        if (latest.current.onLongPress) timer.current = setTimeout(() => {
          const current = tracking.current;
          if (!current || current.intent !== 'pending') return;
          suppressUntil.current = Date.now() + 900;
          tracking.current = null;
          current.target.focus({ preventScroll: true });
          latest.current.onLongPress?.(current.target);
        }, LONG_PRESS_MS);
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const current = tracking.current;
        if (!current || current.id !== event.pointerId) return;
        const dx = event.clientX - current.x, dy = event.clientY - current.y;
        if (Math.max(Math.abs(dx), Math.abs(dy)) >= TOUCH_SLOP) clearTimer();
        if (current.intent === 'pending') current.intent = touchIntent(dx, dy, latest.current.direction ?? 'left');
        if (current.intent !== 'swipe' || !latest.current.onSwipe) return;
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
        current.distance = latest.current.direction === 'down' ? dy : dx;
        const limit = latest.current.maxOffset ?? 84;
        setOffset(Math.max(-limit, Math.min(limit, current.distance)));
        setDragging(true);
        suppressUntil.current = Date.now() + 900;
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const current = tracking.current;
        if (!current || current.id !== event.pointerId) return;
        const commit = current.intent === 'swipe' && swipeCommitted(current.distance, event.timeStamp - current.time, latest.current.threshold);
        cancel();
        if (commit) latest.current.onSwipe?.(current.distance);
      },
      onPointerCancel: cancel,
      onLostPointerCapture(event: PointerEvent<HTMLElement>) {
        // Touch starts with implicit capture on the child. Transferring capture
        // to this surface must not cancel its own drag.
        if (event.target === event.currentTarget) cancel();
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (Date.now() < suppressUntil.current) { event.preventDefault(); event.stopPropagation(); }
      },
      onContextMenu(event: MouseEvent<HTMLElement>) {
        if (!latest.current.enabled || !latest.current.onLongPress || ignored(event.target, event.currentTarget)) return;
        event.preventDefault();
        clearTimer(); tracking.current = null;
        if (Date.now() < suppressUntil.current) return;
        suppressUntil.current = Date.now() + 900;
        latest.current.onLongPress(event.currentTarget);
      },
    },
  };
}
