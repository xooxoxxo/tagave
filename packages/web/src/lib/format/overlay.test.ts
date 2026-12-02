import { describe, expect, it, vi } from 'vitest';
import { isOverlayOpen, OVERLAY_SELECTOR } from './overlay';

describe('isOverlayOpen (B-23)', () => {
  it('returns false when no document/root is provided (SSR / Node)', () => {
    expect(isOverlayOpen(null)).toBe(false);
  });

  it('queries for dialog[open], aria-modal dialog, menu, and data-sheet overlays', () => {
    expect(OVERLAY_SELECTOR).toContain('dialog[open]');
    expect(OVERLAY_SELECTOR).toContain('[role="dialog"][aria-modal="true"]');
    expect(OVERLAY_SELECTOR).toContain('[role="menu"]');
    expect(OVERLAY_SELECTOR).toContain('[data-sheet]');

    const matchRoot = { querySelector: vi.fn(() => ({})) } as unknown as ParentNode;
    const emptyRoot = { querySelector: vi.fn(() => null) } as unknown as ParentNode;
    expect(isOverlayOpen(matchRoot)).toBe(true);
    expect(matchRoot.querySelector).toHaveBeenCalledWith(OVERLAY_SELECTOR);
    expect(isOverlayOpen(emptyRoot)).toBe(false);
  });
});
