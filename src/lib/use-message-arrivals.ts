import { useLayoutEffect, useRef, type RefObject } from "react";
import type { Message } from "../types";
import { messageRenderKey } from './outgoing-feedback';

/** Remember the whole chat, including messages outside the current history window. */
export function useMessageArrivals(messages: Message[], scrollRef: RefObject<HTMLDivElement | null>) {
  const seen = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    const current = new Set(messages.map(messageRenderKey));
    const previous = seen.current;
    seen.current = current;
    if (!previous || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const arrivals = new Set(messages.filter(message => !previous.has(messageRenderKey(message))).map(message => `message-${message.id}`));
    if (!arrivals.size) return;
    scrollRef.current?.querySelectorAll<HTMLElement>(".message-row[data-testid]").forEach(row => {
      // A hidden mobile chat must not queue an entrance for when it is reopened.
      if (arrivals.has(row.dataset.testid!) && row.getClientRects().length) row.classList.add("message-arriving");
    });
  }, [messages, scrollRef]);
}
