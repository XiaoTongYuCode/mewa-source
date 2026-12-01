import { useEffect, useRef } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { DotsThree, BellSimpleSlash } from '@phosphor-icons/react';
import { t } from '../lib/i18n';
import { useTouchGesture } from '../lib/use-touch-gesture';

export function SwipeConversation({ children, enabled, open, onOpen, onClose, onMore, onMute, muted, name }: {
  children: ReactNode; enabled: boolean; open: boolean; onOpen(): void; onClose(): void;
  onMore(): void; onMute(): void; muted?: boolean; name: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const gesture = useTouchGesture({ enabled, direction: 'horizontal', maxOffset: 144, ignoreControls: false,
    onLongPress: target => { target.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true }); onMore(); }, onSwipe: distance => distance < 0 ? onOpen() : onClose() });
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => { if (!root.current?.contains(event.target as Node)) onClose(); };
    const scroll = () => onClose();
    document.addEventListener('pointerdown', close);
    document.addEventListener('scroll', scroll, true);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('scroll', scroll, true); };
  }, [open, onClose]);
  return <div ref={root} className={`swipe-conversation ${open ? 'is-open' : ''}`}>
    {enabled && <div className="conversation-swipe-actions" aria-hidden={!open} inert={!open}>
      <button type="button" onClick={onMute} aria-label={t(muted ? '关闭免打扰' : '消息免打扰')}><BellSimpleSlash size={20} /><span>{t(muted ? '关闭免打扰' : '消息免打扰')}</span></button>
      <button type="button" onClick={onMore} aria-label={t('更多聊天操作')}><DotsThree size={24} /><span>{t('更多')}</span></button>
    </div>}
    <div {...gesture.handlers} className={`conversation-swipe-content ${gesture.dragging ? 'is-dragging' : ''}`}
      style={{ '--touch-offset': `${enabled ? Math.max(-144, Math.min(0, (open ? -144 : 0) + gesture.offset)) : 0}px` } as CSSProperties}>
      {children}
    </div>
    {enabled && !open && <button type="button" className="conversation-more-mobile" aria-label={t('{0} 的更多聊天操作', { 0: name })} onClick={onMore}><DotsThree size={22} /></button>}
  </div>;
}
