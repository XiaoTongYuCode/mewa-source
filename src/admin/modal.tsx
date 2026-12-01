import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";

export function Modal({
  title,
  description,
  children,
  dirty = false,
  busy = false,
  onClose,
}: {
  title: string;
  description?: string;
  children: ReactNode | ((requestClose: () => void) => ReactNode);
  dirty?: boolean;
  busy?: boolean;
  onClose(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    titleId = useId(),
    descriptionId = useId();
  const [discard, setDiscard] = useState(false);
  const contentFocus = useRef<HTMLElement | null>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    return () => {
      dialog.close();
      document.body.style.overflow = overflow;
      previous?.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    if (discard) continueRef.current?.focus();
    else if (contentFocus.current) {
      contentFocus.current.focus();
      contentFocus.current = null;
    }
  }, [discard]);
  function close() {
    if (busy) return;
    if (dirty) {
      contentFocus.current = document.activeElement as HTMLElement;
      setDiscard(true);
    } else onClose();
  }
  return (
    <dialog
      ref={ref}
      className="admin-modal"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onKeyDown={(e) => {
        if (e.key !== "Tab") return;
        const focusable = [
          ...e.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter(
          (element) =>
            element.tabIndex >= 0 && element.getClientRects().length > 0,
        );
        const first = focusable[0],
          last = focusable.at(-1);
        if (!first || !last) {
          e.preventDefault();
          return;
        }
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (discard) setDiscard(false);
        else close();
      }}
    >
      <div className="modal-heading">
        <div>
          <h2 id={titleId}>{title}</h2>
          {description && <p id={descriptionId}>{description}</p>}
        </div>
        <button
          className="icon-button"
          aria-label="关闭弹窗"
          disabled={busy}
          onClick={close}
        >
          <X size={20} />
        </button>
      </div>
      <div className="modal-body" hidden={discard}>
        {typeof children === "function" ? children(close) : children}
      </div>
      {discard && (
        <div className="discard-confirm" role="alert">
          <h3>放弃未保存的修改？</h3>
          <p>当前修改尚未保存，关闭后需要重新填写。</p>
          <div>
            <button
              ref={continueRef}
              className="secondary"
              onClick={() => setDiscard(false)}
            >
              继续编辑
            </button>
            <button className="primary" onClick={onClose}>
              放弃修改
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
