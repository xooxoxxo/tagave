/**
 * Smoothly scrolls a matched Settings row or group into view and applies a
 * 1.5s subtle accent wash (`data-setting-highlight="true"`).
 */
const HIGHLIGHT_MS = 1500;

const fold = (s: string) => s.trim().toLowerCase().replace(/[\u2018\u2019]/g, "'");

/** Finds the first row or group inside `root` whose label/title matches `label`. */
export function findSettingElement(root: HTMLElement | null, label: string): HTMLElement | null {
  if (!root || !label.trim()) return null;
  const target = fold(label);
  const candidates = root.querySelectorAll<HTMLElement>('[data-setting-label], [data-setting-group]');
  for (const el of candidates) {
    const rowLabel = el.dataset['settingLabel'];
    if (rowLabel && fold(rowLabel) === target) return el;
  }
  for (const el of candidates) {
    const groupTitle = el.dataset['settingGroup'];
    if (groupTitle && fold(groupTitle) === target) return el;
  }
  return null;
}

/** Scrolls to and highlights the matched element for 1.5s. Returns a cleanup fn. */
export function highlightSettingElement(el: HTMLElement): () => void {
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  el.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
  delete el.dataset['settingHighlight'];
  // Force reflow so repeated highlights restart cleanly
  void el.offsetWidth;
  el.dataset['settingHighlight'] = 'true';
  const timer = window.setTimeout(() => {
    delete el.dataset['settingHighlight'];
  }, HIGHLIGHT_MS);
  return () => {
    window.clearTimeout(timer);
    delete el.dataset['settingHighlight'];
  };
}
