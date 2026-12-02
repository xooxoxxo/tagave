/**
 * Selector matching any open modal dialog, sheet/drawer, or popover menu that
 * should block page-level keyboard shortcuts underneath.
 */
export const OVERLAY_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"], [data-sheet]';

/**
 * True when an interactive overlay (native `<dialog open>`, modal dialog such
 * as SearchModal, Base UI Sheet/Drawer `[data-sheet]`, or open `[role="menu"]`)
 * is currently mounted in the document. Safe in SSR / Node test environments.
 */
export function isOverlayOpen(
  root: ParentNode | null = typeof document !== 'undefined' ? document : null,
): boolean {
  if (!root || typeof root.querySelector !== 'function') return false;
  return root.querySelector(OVERLAY_SELECTOR) !== null;
}
