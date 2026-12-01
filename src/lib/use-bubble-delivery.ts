import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Message, Principal } from '../types';
import { BubbleDeliveryQueue } from './bubble-delivery';
import { messageParagraphs } from './message-paragraphs';

/** Pace live completed paragraphs, including a reply's final saved replacement. */
export function useBubbleDelivery(messages: Message[], principals: Map<string, Principal>, enabled: boolean) {
  const [documentVisible, setDocumentVisible] = useState(() => !document.hidden);
  const items = useMemo(() => messages.map(message => {
    const paragraphs = messageParagraphs(message.text);
    return {
      id: message.id, senderId: message.senderId, createdAt: message.createdAt,
      version: `${message.deletedAt ?? ''}\u0000${message.text}`,
      count: Math.max(1, paragraphs.length), paragraphs, generating: message.generating,
      paced: principals.get(message.senderId)?.kind === 'agent' && !message.deletedAt,
    };
  }), [messages, principals]);
  const pacing = enabled && documentVisible;
  const [queue] = useState(() => new BubbleDeliveryQueue(items, pacing));
  const [delivery, setDelivery] = useState(() => queue.snapshot());
  useEffect(() => {
    const visible = () => setDocumentVisible(!document.hidden);
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, []);
  const presented = useRef(0);
  useLayoutEffect(() => {
    if (queue.sync(items, pacing)) setDelivery(queue.snapshot());
  }, [queue, items, pacing]);
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    const schedule = () => {
      const delay = queue.delay(performance.now());
      if (delay !== null) timer = setTimeout(() => {
        if (queue.advance(performance.now())) setDelivery(queue.snapshot());
        else schedule();
      }, delay);
    };
    if (delivery.released > presented.current) {
      // DOM is committed before this frame. Rendering latency must not shorten
      // the visible interval between two bubbles.
      frame = requestAnimationFrame(() => {
        queue.presented(performance.now());
        presented.current = delivery.released;
        schedule();
      });
    } else schedule();
    return () => { clearTimeout(timer); if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [queue, delivery]);
  return useMemo(() => ({ ...delivery, enabled: pacing }), [delivery, pacing]);
}
