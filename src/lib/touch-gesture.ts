export type SwipeDirection = 'left' | 'right' | 'down' | 'horizontal';
export const TOUCH_SLOP = 10;
export const LONG_PRESS_MS = 500;

/** Lock to one axis before moving UI; a vertical scroll never becomes a swipe. */
export function touchIntent(dx: number, dy: number, direction: SwipeDirection) {
  const x = Math.abs(dx), y = Math.abs(dy);
  if (Math.max(x, y) < TOUCH_SLOP) return 'pending';
  if (direction === 'down') return y > x * 1.25 && dy > 0 ? 'swipe' : 'scroll';
  if (x <= y * 1.25) return 'scroll';
  return direction === 'horizontal' || (direction === 'left' ? dx < 0 : dx > 0) ? 'swipe' : 'scroll';
}

export function swipeCommitted(distance: number, elapsed: number, threshold = 64) {
  return Math.abs(distance) >= threshold || (Math.abs(distance) >= 32 && elapsed > 0 && Math.abs(distance) / elapsed > .5);
}
