import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useEffect, useLayoutEffect, useRef } from "react";
import { X } from "@phosphor-icons/react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from 'react-dom';
import { useCompactLayout } from '../lib/use-compact-layout';
import { useTouchGesture } from '../lib/use-touch-gesture';
import { useMotionPresence } from '../lib/use-motion-presence';

// Recompute the active layer instead of restoring stale inert flags when sheets swap.
const modalLayers: HTMLElement[] = [];
const originalInert = new Map<HTMLElement, boolean>();
function syncModalLayers() {
  const top = modalLayers.at(-1);
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (top) {
      if (!originalInert.has(child)) originalInert.set(child, child.inert);
      child.inert = child !== top;
    } else if (originalInert.has(child)) child.inert = originalInert.get(child)!;
  }
  if (!top) originalInert.clear();
}

type ModalProps = {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
  header?: ReactNode;
  style?: CSSProperties;
  placement?: 'bottom' | 'left';
  open?: boolean;
};

export function Modal({ open = true, ...props }: ModalProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const presence = useMotionPresence(open, dialog, '--modal-close-dur');
  if (!presence.mounted) return null;
  return <ModalLayer {...props} open={open} entered={presence.entered} dialog={dialog} />;
}

function ModalLayer({
  title,
  children,
  onClose,
  wide = false,
  className = "",
  header,
  style,
  placement = 'bottom',
  open,
  entered,
  dialog,
}: Omit<ModalProps, 'open'> & {
  open: boolean;
  entered: boolean;
  dialog: React.RefObject<HTMLDivElement | null>;
}) {
  useLocale();
  const compact = useCompactLayout();
  const sheet = compact && !className.includes('image-modal');
  const gesture = useTouchGesture({ enabled: sheet, ignoreControls: false, direction: placement === 'left' ? 'left' : 'down', threshold: 80, maxOffset: 280, onSwipe: onClose });
  const backdrop = useRef<HTMLDivElement>(null);
  const restoreTarget = useRef<HTMLElement | null>(
    typeof document === "undefined" ? null : document.activeElement as HTMLElement,
  );
  const lastDialogFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    if (!dialog.current?.contains(document.activeElement)) restoreTarget.current = document.activeElement as HTMLElement;
    const layer = backdrop.current!;
    modalLayers.push(layer);
    syncModalLayers();
    return () => {
      modalLayers.splice(modalLayers.indexOf(layer), 1);
      syncModalLayers();
    };
  }, [open, dialog]);
  useEffect(() => {
    if (!open) return;
    const element = dialog.current;
    // React applies autoFocus during commit, before this effect runs.
    if (element?.contains(document.activeElement)) {
      lastDialogFocus.current = document.activeElement as HTMLElement;
    } else if (lastDialogFocus.current && element?.contains(lastDialogFocus.current)) {
      lastDialogFocus.current.focus();
    } else {
      element?.focus();
    }
    return () => {
      // Preserve the initial field when StrictMode rehearses the effect.
      if (element?.contains(document.activeElement)) {
        lastDialogFocus.current = document.activeElement as HTMLElement;
      }
      if (restoreTarget.current?.isConnected && !restoreTarget.current.closest('[inert]')) restoreTarget.current.focus({ preventScroll: true });
      else modalLayers.at(-1)?.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
    };
  }, [open, dialog]);
  return createPortal(
    <div
      ref={backdrop}
      className={`modal-backdrop ${className} ${sheet ? `mobile-sheet sheet-${placement}` : ''}`}
      data-open={entered}
      inert={!open}
      aria-hidden={!open || undefined}
      style={style}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={`modal t-modal ${entered ? 'is-open' : 'is-closing'} ${wide ? "modal-wide" : ""}`}
        style={sheet ? { transform: `translate${placement === 'left' ? 'X' : 'Y'}(${gesture.offset}px)`, transition: gesture.dragging ? 'none' : undefined } : undefined}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose();
          }
          if (event.key === "Tab") {
            event.stopPropagation();
            const focusable = Array.from(
              dialog.current?.querySelectorAll<HTMLElement>(
                "button, input, textarea, select, a[href], [tabindex]",
              ) || [],
            ).filter(
              (element) =>
                element.tabIndex >= 0 &&
                !element.matches(":disabled") &&
                !element.closest("[inert]") &&
                element.getClientRects().length > 0 &&
                getComputedStyle(element).visibility !== "hidden",
            );
            if (!focusable.length) {
              event.preventDefault();
              dialog.current?.focus();
              return;
            }
            const first = focusable[0],
              last = focusable[focusable.length - 1];
            if (
              event.shiftKey &&
              (document.activeElement === first ||
                document.activeElement === dialog.current)
            ) {
              event.preventDefault();
              last.focus();
            } else if (
              !event.shiftKey &&
              (document.activeElement === last ||
                document.activeElement === dialog.current)
            ) {
              event.preventDefault();
              first.focus();
            }
          }
        }}
      >
        {sheet && <button type="button" className="modal-grabber" aria-label={t("关闭{0}", { 0: title })} {...gesture.handlers} onClick={onClose}><span /></button>}
        {header ?? <div className="modal-heading">
          <h2>{title}</h2>
          <button
            className="icon-button"
            aria-label={t("关闭{0}", { 0: title })}
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>}
        {children}
      </div>
    </div>, document.body,
  );
}
