import type { CSSProperties, HTMLAttributes } from 'react';
import { ArrowBendUpLeft } from '@phosphor-icons/react';
import { useTouchGesture } from '../lib/use-touch-gesture';

export function TouchSurface({ enabled, onMore, onReply, children, className = '', ...props }: HTMLAttributes<HTMLDivElement> & {
  enabled: boolean; onMore(target: HTMLElement): void; onReply(): void;
}) {
  const gesture = useTouchGesture({ enabled, direction: 'left', onLongPress: onMore, onSwipe: onReply });
  return <div {...props} {...gesture.handlers} className={`${className} touch-message ${gesture.dragging ? 'is-dragging' : ''}`}
    style={{ ...props.style, '--touch-offset': `${gesture.offset}px` } as CSSProperties}>
    {enabled && <span className={`swipe-reply-hint ${Math.abs(gesture.offset) >= 64 ? 'is-ready' : ''}`} aria-hidden="true"><ArrowBendUpLeft size={22} /></span>}
    {children}
  </div>;
}
