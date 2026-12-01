import type { KeyboardEventHandler, ReactNode, Ref } from 'react';
import { Modal } from './Modal';

/** Mobile actions use the same focus, dismissal and drag behavior as detail sheets. */
export function ActionMenu({ compact, title, onClose, children, className, panelRef, onKeyDown, grid = false }: {
  compact: boolean; title: string; onClose(): void; children: ReactNode; className: string;
  panelRef?: Ref<HTMLDivElement>; onKeyDown?: KeyboardEventHandler<HTMLDivElement>; grid?: boolean;
}) {
  if (compact) return <Modal title={title} className="mobile-action-sheet popover-host" onClose={onClose}>
    <div ref={panelRef} className={grid ? 'sheet-reactions is-expanded' : 'sheet-actions'} onClick={event => event.stopPropagation()}>{children}</div>
  </Modal>;
  return <div ref={panelRef} onKeyDown={onKeyDown} className={className} role={grid ? 'group' : 'menu'} aria-label={title}>{children}</div>;
}
