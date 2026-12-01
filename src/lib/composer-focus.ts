export function focusComposer(field: HTMLTextAreaElement | null): void {
  if (!field || field.ownerDocument.activeElement === field) return;
  field.focus({ preventScroll: true });
}
