import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { highlightSettingElement } from './highlightSetting';

describe('Settings search highlight lifecycle (B-22 regression)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps data-setting-highlight active for 1500ms unless explicitly cleaned up', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const el = {
      dataset: {} as Record<string, string>,
      offsetWidth: 100,
      scrollIntoView: vi.fn(),
    } as unknown as HTMLElement;

    const cleanup = highlightSettingElement(el);
    expect(el.dataset['settingHighlight']).toBe('true');

    vi.advanceTimersByTime(1000);
    expect(el.dataset['settingHighlight']).toBe('true');

    vi.advanceTimersByTime(500);
    expect(el.dataset['settingHighlight']).toBeUndefined();

    // Calling cleanup again is safe
    cleanup();
    expect(el.dataset['settingHighlight']).toBeUndefined();
  });

  it('SettingsPage stores highlight cleanup in a ref and clears retry timers on effect cleanup', () => {
    const tsx = readFileSync(new URL('../../pages/SettingsPage.tsx', import.meta.url), 'utf8');
    expect(tsx).toMatch(/highlightCleanupRef = useRef/);
    expect(tsx).toMatch(/highlightCleanupRef\.current = highlightSettingElement\(el\)/);
    expect(tsx).toMatch(/retryTimer = window\.setTimeout\(tryHighlight, 60\)/);
    expect(tsx).toMatch(/window\.clearTimeout\(retryTimer\)/);
    // Must not call cleanupHighlight inside the pendingHighlight effect cleanup
    expect(tsx).not.toMatch(/let cleanupHighlight:/);
  });
});
