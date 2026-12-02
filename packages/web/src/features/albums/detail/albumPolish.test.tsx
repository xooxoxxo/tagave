import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Tabs } from '../../../ui/primitives/Tabs';
import { STAR_TARGET, nextRating, starHitGeometry } from '../../reviews/StarRating';
import { tabIdFor } from '../../../ui/primitives/Tabs';
import { folderAlbumsSearch } from './AlbumFolders';
import { artPollMs } from '../albumFormat';
import { parseAlbumsSearch, apiSearchParams } from '../albumsSearch';

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const rule = (css: string, selector: string) =>
  [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g'))]
    .map((m) => m[1] ?? '').join('\n');

describe('tab strips and segmented controls', () => {
  it('no focus ring on click; a ring for keyboard focus', () => {
    const css = read('../../../ui/primitives/Tabs.module.css');
    expect(rule(css, '.tab:focus')).toMatch(/outline: none/);
    expect(rule(css, '.tab:focus-visible')).toMatch(/outline: 2px solid var\(--ring\)/);
  });

  it('the album page has no tab strip: its sections are picked in the Maintenance inspector (2026-11-05)', () => {
    const tsx = readFileSync(new URL('./AlbumDetailPage.tsx', import.meta.url), 'utf8');
    expect(tsx).not.toMatch(/<Tabs\b/);
    expect(tsx).toMatch(/sections: \{ value: tab, onChange: \(next\) => openSection\(next\)/);
    expect(tsx).not.toMatch(/styles\.tabActive/);
  });
});

describe('album header backdrop: full bleed, no hard edges', () => {
  const css = read('./AlbumDetailPage.module.css');

  it('the frame spans the whole pane, from the very top to below the header, and clips the blur', () => {
    const frame = rule(css, '.backdropFrame');
    expect(frame).toMatch(/position: absolute/);
    expect(frame).toMatch(/left: 0/);
    expect(frame).toMatch(/right: 0/);
    // the app bar is an overlay now, so the band starts at the pane's top
    expect(frame).toMatch(/top: 0/);
    expect(frame).toMatch(/overflow: hidden/);
    expect(frame).toMatch(/mask-image: linear-gradient\(to bottom, var\(--canvas\) 0%, var\(--canvas\) 40%, transparent 100%\)/);
  });

  it('the blurred image overhangs the frame by more than its blur, so the sides never fade to white', () => {
    const img = rule(css, '.backdrop');
    const blur = Number(img.match(/blur\((\d+)px\)/)?.[1]);
    const overhang = Number(img.match(/inset: -(\d+)px/)?.[1]);
    expect(overhang).toBeGreaterThanOrEqual(3 * blur);
  });

  it('the band is not held to the content column; the album inside it is', () => {
    // the album flow lays out its own header (PageShell bare): the wash
    // spans the hero edge to edge of the pane, the hero keeps the column
    expect(rule(css, '.backdropFrame')).not.toMatch(/max-width/);
    const tsx = readFileSync(new URL('./AlbumDetailPage.tsx', import.meta.url), 'utf8');
    const hero = readFileSync(new URL('./AlbumHero.tsx', import.meta.url), 'utf8');
    expect(tsx).toMatch(/<PageShell bare>/);
    expect(hero.indexOf('styles.backdropFrame')).toBeGreaterThan(hero.indexOf('className={styles.hero}'));
    expect(rule(css, '.hero')).toMatch(/position: relative/);
    expect(rule(css, '.hero')).toMatch(/isolation: isolate/);
    expect(rule(css, '.flow')).toMatch(/--flow-gutter: var\(--shell-gutter\)/);
  });
});

describe('touch targets', () => {
  it('interactive stars are 44px targets; read-only stars stay compact', () => {
    const g = starHitGeometry(34, true);
    expect(34 + g.gap).toBe(STAR_TARGET);
    expect(34 + 2 * g.reach).toBe(STAR_TARGET);
    expect(starHitGeometry(14, false)).toEqual({ gap: 2, reach: 0 });
  });

  it('attention rows on a phone: the action is a full-width 44px button under the line', () => {
    const css = readFileSync(new URL('./AlbumAttention.module.css', import.meta.url), 'utf8');
    const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
    expect(phone).toMatch(/"action action"/);
    expect(phone).toMatch(/\.actionSlot \.action \{[^}]*width: 100%[^}]*min-height: 44px/);
  });
});

describe('albums filtered by folder', () => {
  it('the folder travels in the URL and on to the API', () => {
    const search = parseAlbumsSearch({ folder: '#/!!!/2013 - Thr!!!Er' });
    expect(search.folder).toBe('#/!!!/2013 - Thr!!!Er');
    expect(apiSearchParams(search).toString()).toBe('folder=%23%2F%21%21%21%2F2013+-+Thr%21%21%21Er');
  });
});

describe('star rating on touch', () => {
  it('fine pointer: a half is picked directly; picking the current value clears', () => {
    expect(nextRating(null, 3.5, false)).toBe(3.5);
    expect(nextRating(3.5, 3.5, false)).toBeNull();
    expect(nextRating(3.5, 4, false)).toBe(4);
  });

  it('coarse pointer: one 44px target per star; tapping it again toggles the half', () => {
    expect(nextRating(null, 4, true)).toBe(4);
    expect(nextRating(4, 4, true)).toBe(3.5);
    expect(nextRating(3.5, 4, true)).toBe(4);
    expect(nextRating(2, 4, true)).toBe(4);
  });

  it('the hover preview is a lighter tint than the saved value and only follows a mouse', () => {
    const css = read('../../reviews/StarRating.module.css');
    expect(rule(css, '.interactive.previewing .starFill')).toMatch(/color-mix\(in srgb, var\(--dew\) 45%/);
    expect(css).not.toMatch(/\.interactive:hover \.starFill/);
    const tsx = readFileSync(new URL('../../reviews/StarRating.tsx', import.meta.url), 'utf8');
    expect(tsx).toMatch(/pointerType === 'mouse'/);
    expect(tsx).not.toMatch(/onMouseEnter/);
  });

  it('reviews: no inline text links; secondary additions start from the one Add… button', () => {
    const tsx = readFileSync(new URL('../../reviews/ReviewsSection.tsx', import.meta.url), 'utf8');
    expect(tsx).not.toMatch(/inlineLink/);
    expect(tsx).not.toMatch(/setAdding\('clipping'\)/);
    expect(tsx).toMatch(/className=\{styles\.addButton\} onClick=\{\(\) => setAdding\('listen'\)\}/);
    expect(rule(read('../../reviews/ReviewsSection.module.css'), '.addButton')).toMatch(/min-height: 44px/);
  });
});

describe('local folder actions', () => {
  it('"Show albums in this folder" carries the scan root and is absent at the top of a root', () => {
    expect(folderAlbumsSearch({ path: '#/!!!/2013 - Thr!!!Er', scanRootId: 'r1' })).toEqual({ folder: '#/!!!/2013 - Thr!!!Er', root: 'r1' });
    expect(folderAlbumsSearch({ path: 'A/B', scanRootId: null })).toEqual({ folder: 'A/B' });
    expect(folderAlbumsSearch({ path: '', scanRootId: 'r1' })).toBeNull();
  });

  it('the root travels with the folder', () => {
    const search = parseAlbumsSearch({ folder: 'A/B', root: '0b6b0a52-1111-4222-8333-444455556666' });
    expect(apiSearchParams(search).get('root')).toBe('0b6b0a52-1111-4222-8333-444455556666');
  });

  it("on a phone every action is a full-width 44px button on the path's left edge", () => {
    const css = readFileSync(new URL('./AlbumFolders.module.css', import.meta.url), 'utf8');
    const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
    expect(phone).toMatch(/\.actions > \.action \{[^}]*width: 100%[^}]*min-height: 44px[^}]*justify-content: flex-start/);
    expect(css).not.toMatch(/margin-left: -0\.5rem/);
  });
});

describe('album page wiring', () => {
  it('cover-art polling is quick only while the owner is watching for it', () => {
    expect(artPollMs(true, false)).toBe(2500);
    expect(artPollMs(false, true)).toBe(2500);
    expect(artPollMs(false, false)).toBe(10000);
  });

  it('the tab strip controls a real tabpanel labelled by the active tab', () => {
    const tabs = renderToStaticMarkup(<Tabs items={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} value="b" panelId="p" />);
    expect(tabs).toContain(`id="${tabIdFor('p', 'b')}"`);
    expect(tabs).toMatch(/aria-controls="p"/);
    // the album's sections are no tab strip any more: the shown section is a labelled region
    const sectionsTsx = readFileSync(new URL('./AlbumSections.tsx', import.meta.url), 'utf8');
    expect(sectionsTsx).toMatch(/id=\{SECTION_PANEL_ID\} role="region" aria-label=\{SECTION_LABEL\[tab\]\}/);
  });

  it('the inspector\'s State: the state and provider links; every tool stays in ⋮ too (2026-11-05)', () => {
    const tsx = readFileSync(new URL('./AlbumDetailPage.tsx', import.meta.url), 'utf8');
    const state = tsx.slice(tsx.indexOf('const inspectorState: InspectorStateModel'), tsx.indexOf('const inspectorTools'));
    expect(state).toMatch(/label: 'MusicBrainz'/);
    expect(state).toMatch(/label: 'Master'/);
    expect(state).not.toMatch(/<Menu\b/);
    expect(tsx).toMatch(/albumMenu\(\{[\s\S]*?\btools,/);
  });

  it('the back button keeps a clear pill over artwork until the bar has its own glass', () => {
    const css = read('../../../app/shell/Layout.module.css');
    expect(css).toMatch(/\.inlineBack,[^{]*\.appBar \.backButton,[^{]*\{[^}]*backdrop-filter: blur/);
    expect(rule(css, '.appBarScrolled .backButton')).toMatch(/background: transparent/);
  });
});
