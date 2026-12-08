import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FloatingSearchTrigger, shouldShowFloatingSearch } from './FloatingSearchTrigger';

const css = readFileSync(new URL('./FloatingSearchTrigger.module.css', import.meta.url), 'utf8');

describe('FloatingSearchTrigger', () => {
  it('shows on browse, detail, and care routes when enabled', () => {
    for (const path of ['/', '/albums', '/albums/123', '/artists', '/collection', '/playlists', '/liked', '/books', '/work', '/plans']) {
      expect(shouldShowFloatingSearch(path, true), path).toBe(true);
    }
  });

  it('hides when showSearchBar is false or on settings, your settings and setup routes', () => {
    expect(shouldShowFloatingSearch('/albums', false)).toBe(false);
    expect(shouldShowFloatingSearch('/', false)).toBe(false);
    for (const path of ['/settings', '/settings/library', '/settings/modules/player', '/you', '/you/appearance', '/onboarding', '/onboarding/protect']) {
      expect(shouldShowFloatingSearch(path, true), path).toBe(false);
    }
  });

  it('renders an accessible dialog trigger with open displacement and hover glow states', () => {
    const rest = renderToStaticMarkup(createElement(FloatingSearchTrigger, { onOpen: () => undefined }));
    expect(rest).toContain('aria-haspopup="dialog"');
    expect(rest).toContain('aria-label="Search your library"');
    expect(rest).toContain('>Search<');
    expect(rest).not.toContain('data-open');

    const opened = renderToStaticMarkup(createElement(FloatingSearchTrigger, { onOpen: () => undefined, open: true }));
    expect(opened).toContain('data-open=""');
    expect(opened).toContain('tabindex="-1"');

    const hovered = renderToStaticMarkup(createElement(FloatingSearchTrigger, { onOpen: () => undefined, hovered: true }));
    expect(hovered).toContain('data-hovered=""');
  });

  it('stays hidden at <=900px and respects prefers-reduced-motion', () => {
    expect(css).toMatch(/@media \(max-width: 900px\)\s*\{\s*\.wrap\s*\{\s*display:\s*none;/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });
});
