import { t, getLocale } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react";
import type { Message, Principal } from "../types";
import { formatConversationTime } from "../lib/message-presentation";
import { nameInitial } from "../lib/principal-presentation";
import "./read-receipt.css";
import { Avatar } from "./Avatar";

const RECEIPT_OPEN_EVENT = "mewa:read-receipt-open";

interface ReadReceiptProps {
  message: Message;
  principals: Principal[];
  kind: "direct" | "group";
}

interface PanelPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

export function ReadReceipt({ message, principals, kind }: ReadReceiptProps) {
  useLocale();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const people = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const peopleById = new Map(principals.map((person) => [person.id, person]));
  const recipients = [...new Set(message.recipientIds ?? [])]
    .filter((recipientId) => recipientId !== message.senderId)
    .map((recipientId) => {
      const person = peopleById.get(recipientId);
      const timestamp = message.readBy?.[recipientId];
      const readAt = timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : undefined;
      return { id: recipientId, name: person?.name ?? t("成员资料不可用"), person, readAt };
    });
  const readRecipients = recipients.filter((recipient) => recipient.readAt);
  const unreadRecipients = recipients.filter((recipient) => !recipient.readAt);
  const readCount = readRecipients.length;
  const groups = [
    { status: "read", label: t("已读"), recipients: readRecipients },
    { status: "unread", label: t("未读"), recipients: unreadRecipients },
  ].filter((group) => group.recipients.length > 0);
  const allRead = recipients.length > 0 && readCount === recipients.length;
  const expanded = open && kind === "group" && !message.deletedAt;
  const label = allRead ? t("已读") : kind === "group" && readCount > 0 ? t("{0} 人已读", { 0: readCount }) : t("已送达");

  function close(restore = false) {
    setOpen(false);
    if (restore && trigger.current?.isConnected) {
      trigger.current.focus({ preventScroll: true });
    }
  }

  function show() {
    // Opening a receipt replaces the other popup without moving its focus.
    document.dispatchEvent(new CustomEvent(RECEIPT_OPEN_EVENT, { detail: id }));
    setOpen(true);
  }

  function toggle() {
    if (expanded) close();
    else show();
  }

  function focusDetails() {
    show();
    requestAnimationFrame(() => closeButton.current?.focus({ preventScroll: true }));
  }

  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent | FocusEvent) {
      const target = event.target;
      if (target instanceof Node && !trigger.current?.contains(target) && !panel.current?.contains(target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
    function anotherOpened(event: Event) {
      if ((event as CustomEvent<string>).detail !== id) close();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    document.addEventListener(RECEIPT_OPEN_EVENT, anotherOpened);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
      document.removeEventListener(RECEIPT_OPEN_EVENT, anotherOpened);
    };
  }, [expanded, id]);

  useLayoutEffect(() => {
    if (!expanded) return;
    let frame = 0;
    function place() {
      const button = trigger.current;
      const content = panel.current;
      if (!button || !content) return;
      const viewport = window.visualViewport;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? window.innerWidth;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      if (viewportWidth <= 0 || viewportHeight <= 0) { close(); return; }
      const margin = Math.min(12, viewportWidth / 4, viewportHeight / 4);
      const minLeft = viewportLeft + margin;
      const minTop = viewportTop + margin;
      const maxBottom = viewportTop + viewportHeight - margin;
      const width = Math.min(296, viewportWidth - margin * 2);
      const bounds = button.getBoundingClientRect();
      if (bounds.bottom < viewportTop || bounds.top > viewportTop + viewportHeight) { close(); return; }
      // Measure the full list even while only its body scrolls, keeping the
      // heading visible and placement stable as live receipts change groups.
      const body = people.current;
      const naturalHeight = content.offsetHeight + (body ? body.scrollHeight - body.clientHeight : 0);
      const fullHeight = Math.min(naturalHeight, 360, viewportHeight - margin * 2);
      const above = Math.max(0, bounds.top - minTop - 8);
      const below = Math.max(0, maxBottom - bounds.bottom - 8);
      const placeAbove = above >= fullHeight || above >= below;
      // Very short keyboard viewports need the full scrollable panel area.
      const room = Math.max(above, below) < Math.min(fullHeight, 120)
        ? viewportHeight - margin * 2
        : placeAbove ? above : below;
      const maxHeight = Math.min(360, room);
      const height = Math.min(fullHeight, maxHeight);
      const next = {
        left: Math.max(minLeft, Math.min(bounds.right - width, viewportLeft + viewportWidth - margin - width)),
        top: Math.max(minTop, Math.min(placeAbove ? bounds.top - height - 8 : bounds.bottom + 8, maxBottom - height)),
        width,
        maxHeight,
      };
      setPosition((previous) => previous && Object.entries(next).every(([key, value]) => previous[key as keyof PanelPosition] === value) ? previous : next);
    }
    function schedule() { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); }
    place();
    const observer = new ResizeObserver(schedule);
    if (panel.current) observer.observe(panel.current);
    if (people.current) observer.observe(people.current);
    if (trigger.current) observer.observe(trigger.current);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
    };
  }, [expanded, recipients.length, readCount]);

  if (message.deletedAt) return null;

  return (
    <div className={`message-delivered read-receipt ${allRead ? "is-read" : ""}`}>
      {kind === "direct" ? <span className="read-receipt-label">{label}</span> : (
        <span
          ref={trigger}
          role="button"
          tabIndex={0}
          className="read-receipt-trigger"
          aria-label={t("{0}，查看已读详情", { 0: label })}
          aria-haspopup="dialog"
          aria-expanded={expanded}
          aria-controls={expanded ? id : undefined}
          onClick={toggle}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) toggle();
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              focusDetails();
            }
          }}
        >
          {label}
        </span>
      )}
      {expanded && createPortal(
        <div
          ref={panel}
          id={id}
          role="dialog"
          aria-label={t("消息已读详情")}
          className="read-receipt-panel"
          style={{ ...position, visibility: position ? "visible" : "hidden" }}
        >
          <div className="read-receipt-heading">
            <strong>{t("{0} 人已读", { 0: readCount })}</strong>
            <button ref={closeButton} type="button" aria-label={t("关闭已读详情")} onClick={() => close(true)}><X size={16} /></button>
          </div>
          <div ref={people} className="read-receipt-body" tabIndex={0} role="region" aria-label={t("成员")}>
            {recipients.length ? groups.map((group) => <section key={group.status} className={`read-receipt-group is-${group.status}`} aria-label={group.label}>
              <div className="read-receipt-group-heading" aria-hidden="true"><span>{group.label}</span><span>{group.recipients.length}</span></div>
              <ul className="read-receipt-people">
                {group.recipients.map((recipient) => <li key={recipient.id}>
                  <span className="read-receipt-portrait">
                    {recipient.person ? <Avatar principal={recipient.person} size={30} conversationId={message.conversationId} /> : <span className="read-receipt-avatar" aria-hidden="true">{nameInitial(recipient.name)}</span>}
                  </span>
                  <span className="read-receipt-person">
                    <span className="read-receipt-name" title={recipient.name}>{recipient.name}</span>
                    {recipient.readAt ? <time dateTime={recipient.readAt} title={new Date(recipient.readAt).toLocaleString(getLocale())}>{formatConversationTime(recipient.readAt)}</time> : <span className="read-receipt-time">{t("尚未阅读")}</span>}
                  </span>
                  {recipient.readAt && <span className="read-receipt-status is-read">{t("已读")}</span>}
                </li>)}
              </ul>
            </section>) : <p className="read-receipt-empty">{t("发送这条消息时，聊天中没有其他成员。")}</p>}
          </div>
        </div>, document.body,
      )}
    </div>
  );
}
