import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { Message } from "../types";
import type { HistoryControls } from './client';

export const MESSAGE_HISTORY_PAGE_SIZE = 100;

export function historyStart(messages: Pick<Message, "id">[], firstId: string | null) {
  if (firstId) {
    const index = messages.findIndex((message) => message.id === firstId);
    if (index >= 0) return index;
  }
  return Math.max(0, messages.length - MESSAGE_HISTORY_PAGE_SIZE);
}

/** Bound initial DOM work while retaining already loaded history across arrivals. */
export function useMessageHistory({
  messages,
  scopeKey,
  scrollRef,
  atBottomRef,
  remote,
}: {
  messages: Message[];
  scopeKey: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  atBottomRef: RefObject<boolean>;
  remote?: HistoryControls;
}) {
  const [historyWindow, setWindow] = useState(() => ({
    scopeKey,
    firstId: messages[historyStart(messages, null)]?.id ?? null,
  }));
  const startIndex = historyStart(messages, historyWindow.scopeKey === scopeKey ? historyWindow.firstId : null);
  const pendingAnchor = useRef<{ id: string | null; top: number; scrollTop: number; scrollHeight: number; restoreFocus: boolean } | null>(null);
  const pendingTarget = useRef<string | null>(null);
  const highlighted = useRef<HTMLElement | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingFetch = useRef(false);

  function messageElement(id: string) {
    return [...(scrollRef.current?.querySelectorAll<HTMLElement>("[data-testid]") ?? [])]
      .find((element) => element.dataset.testid === `message-${id}`);
  }

  function scrollToMessage(id: string) {
    const element = messageElement(id);
    if (!element) return;
    atBottomRef.current = false;
    element.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      block: "center",
    });
    clearTimeout(highlightTimer.current);
    highlighted.current?.classList.remove("message-highlight");
    highlighted.current = element;
    element.classList.add("message-highlight");
    highlightTimer.current = setTimeout(() => element.classList.remove("message-highlight"), 1400);
  }

  useLayoutEffect(() => {
    if (pendingFetch.current) return;
    if (historyWindow.scopeKey !== scopeKey || !historyWindow.firstId) {
      pendingAnchor.current = null;
      pendingTarget.current = null;
      const firstId = messages[startIndex]?.id ?? null;
      if (historyWindow.scopeKey !== scopeKey || historyWindow.firstId !== firstId) setWindow({ scopeKey, firstId });
    }
  }, [scopeKey, historyWindow.scopeKey, historyWindow.firstId, messages, startIndex]);

  useLayoutEffect(() => {
    if (pendingFetch.current) return;
    const scroll = scrollRef.current;
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (scroll && anchor) {
      const element = anchor.id ? messageElement(anchor.id) : null;
      scroll.scrollTop = element
        ? scroll.scrollTop + element.getBoundingClientRect().top - anchor.top
        : anchor.scrollTop + scroll.scrollHeight - anchor.scrollHeight;
      if (anchor.restoreFocus) {
        element?.querySelector<HTMLElement>('[tabindex="0"], button, a[href]')?.focus({ preventScroll: true });
      }
    }
    if (pendingTarget.current) {
      const target = pendingTarget.current;
      pendingTarget.current = null;
      scrollToMessage(target);
    }
  }, [startIndex, messages, scopeKey]);

  useEffect(() => () => clearTimeout(highlightTimer.current), []);

  async function loadEarlier() {
    if (startIndex <= 0 && !remote?.hasEarlier || remote?.loading) return;
    const scroll = scrollRef.current;
    if (scroll) {
      const top = scroll.getBoundingClientRect().top;
      const firstVisible = [...scroll.querySelectorAll<HTMLElement>(".message-row[data-testid], .chat-system-message[data-testid]")]
        .find((element) => element.getBoundingClientRect().bottom >= top);
      pendingAnchor.current = {
        id: firstVisible?.dataset.testid?.replace(/^message-/, "") ?? null,
        top: firstVisible?.getBoundingClientRect().top ?? top,
        scrollTop: scroll.scrollTop,
        scrollHeight: scroll.scrollHeight,
        restoreFocus: startIndex <= MESSAGE_HISTORY_PAGE_SIZE && !!scroll.querySelector(".history-loader")?.contains(document.activeElement),
      };
      atBottomRef.current = false;
    }
    if (startIndex > 0) setWindow({ scopeKey, firstId: messages[Math.max(0, startIndex - MESSAGE_HISTORY_PAGE_SIZE)].id });
    else if (remote) {
      pendingFetch.current = true;
      try { const firstId = await remote.loadEarlier(); if (firstId) setWindow({ scopeKey, firstId }); else pendingAnchor.current = null; }
      catch (error) { pendingAnchor.current = null; throw error; }
      finally { pendingFetch.current = false; }
    }
  }

  async function loadLater() { if (remote && !remote.loading) { atBottomRef.current = false; await remote.loadLater(); } }

  function revealMessage(id: string) {
    const index = messages.findIndex((message) => message.id === id);
    if (index < 0) { if (remote) { atBottomRef.current = false; void remote.reveal(id); return true; } return false; }
    atBottomRef.current = false;
    if (index < startIndex) {
      pendingAnchor.current = null;
      pendingTarget.current = id;
      setWindow({ scopeKey, firstId: messages[Math.max(0, index - 20)].id });
    } else scrollToMessage(id);
    return true;
  }

  useLayoutEffect(() => {
    if (remote?.restoredAnchor?.id && messages.some(message => message.id === remote.restoredAnchor?.id)) revealMessage(remote.restoredAnchor.id);
  }, [remote?.restoredAnchor?.serial, remote?.restoredAnchor?.id]);

  return { visibleMessages: messages.slice(startIndex), remainingCount: startIndex, loadEarlier, loadLater, revealMessage };
}
