import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InlineRename } from '../../ui/primitives/InlineRename';

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** Every block whose selector is exactly this one, joined. */
const rule = (css: string, selector: string) =>
  [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g'))]
    .map((m) => m[1] ?? '').join('\n');
/** A length property of a block, in px (rem counted as 16px). */
const px = (block: string, prop: string) => {
  const m = block.match(new RegExp(`(?:^|[;\\s{])${prop}:\\s*([\\d.]+)(px|rem)`));
  if (!m) throw new Error(`no ${prop} in: ${block}`);
  return Number(m[1]) * (m[2] === 'rem' ? 16 : 1);
};

describe('data tables keep their columns still', () => {
  it('review: the comparison is a fixed table; label and verdict columns are set, the values share the rest', () => {
    const css = read('../../features/care/review/review.module.css');
    expect(rule(css, '.compare')).toMatch(/table-layout:\s*fixed/);
    expect(rule(css, '.cField')).toMatch(/width:\s*[\d.]+%/);
    expect(rule(css, '.cMark')).toMatch(/width:\s*[\d.]+rem/);
    const tsx = source('../../features/care/QueuePage.tsx');
    expect(tsx).toMatch(/<colgroup>/);
  });

  it('review: an edition row keeps the mark and the meter still and lets the facts take the rest', () => {
    const css = read('../../features/care/review/review.module.css');
    expect(rule(css, '.edition,\n.editionSelected')).toMatch(/grid-template-columns:\s*auto minmax\(0, 1fr\) auto/);
    expect(rule(css, '.meterBar')).toMatch(/width:\s*56px/);
    expect(rule(css, '.meterPct')).toMatch(/min-width:\s*3\.4ch/);
    expect(rule(css, '.meterWord')).toMatch(/min-width:\s*3\.4rem/);
  });

  it('review: the two panels stack on a phone, comparison first', () => {
    const css = read('../../features/care/review/review.module.css');
    expect(css).toMatch(/@media \(max-width: 720px\)\s*\{\s*\.panels\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
    const tsx = source('../../features/care/QueuePage.tsx');
    expect(tsx.indexOf('aria-label="Selected edition beside your files"')).toBeLessThan(tsx.indexOf('id="editions-heading"'));
  });

  it('jobs and album candidates use fixed layout too', () => {
    expect(rule(read('../../features/care/JobsPage.module.css'), '.table')).toMatch(/table-layout:\s*fixed/);
    expect(rule(read('../../features/albums/detail/AlbumMatchTable.module.css'), '.candTable')).toMatch(/table-layout:\s*fixed/);
  });

  it('plan file rows fix every grid track except the path', () => {
    expect(rule(read('../../features/plans/PlanPage.module.css'), '.fileRow')).toMatch(/grid-template-columns:\s*1\.25rem 6\.5rem minmax\(0, 1fr\) 16rem 7rem/);
  });
});

describe('album page: missing tracks', () => {
  it('the number sits in a narrow tabular column right next to the title', () => {
    const css = read('../../features/albums/detail/AlbumAttentionBody.module.css');
    const no = rule(css, '.missingNo');
    expect(no).toMatch(/width:\s*1%/);
    expect(no).toMatch(/min-width:\s*2\.5ch/);
    expect(rule(css, '.missingTitle')).toMatch(/width:\s*auto/);
    expect(rule(css, '.num')).toMatch(/tabular-nums/);
    // number, then title, then length, in that order in the row
    const tsx = source('../../features/albums/detail/AlbumAttentionBody.tsx');
    const row = tsx.slice(tsx.indexOf('styles.missingNo'), tsx.indexOf('styles.missingLen'));
    expect(row).toContain('styles.missingTitle');
  });
});

describe('plan header', () => {
  it('the title block has a real basis, so the actions wrap below instead of overflowing', () => {
    const css = read('../../ui/primitives/PageShell.module.css');
    expect(rule(css, '.titleBlock')).toMatch(/flex:\s*1 1 [\d.]+rem/);
    expect(rule(css, '.actions')).toMatch(/flex-wrap:\s*wrap/);
    expect(rule(css, '.actions')).toMatch(/max-width:\s*100%/);
  });

  it('the name clamps to two lines and keeps the status chip on its row', () => {
    const css = read('../../ui/primitives/InlineRename.module.css');
    expect(rule(css, '.wrap.title')).toMatch(/flex-wrap:\s*nowrap/);
    const text = rule(css, '.wrap.title .text');
    expect(text).toMatch(/-webkit-line-clamp:\s*2/);
    expect(text).toMatch(/overflow:\s*hidden/);
    expect(rule(css, '.tail')).toMatch(/white-space:\s*nowrap/);
    expect(rule(css, '.tail')).toMatch(/flex:\s*none/);

    const long = '02. Stephane Pompougnac - Hotel Costes Vol. 11 tags, a plan name long enough to need a third line';
    const html = renderToStaticMarkup(createElement(InlineRename, {
      value: long,
      label: 'Rename plan',
      onSave: async () => undefined,
      after: createElement('span', { 'data-chip': '' }, 'Draft'),
    }));
    // the whole name is in the markup (the clamp is CSS) and is the hover text
    expect(html).toContain(`title="${long}"`);
    expect(html).toContain(`>${long}</span>`);
    // the chip rides in the same no-wrap unit as the pencil
    expect(html).toMatch(/class="[^"]*tail[^"]*"><button[\s\S]*?<\/button><span data-chip="">Draft<\/span><\/span>/);
  });

  it('keeps the status chip next to the field while the name is being edited', () => {
    const tsx = source('../../ui/primitives/InlineRename.tsx');
    const editing = tsx.slice(tsx.lastIndexOf('return ('));
    expect(editing).toMatch(/styles\.editRow[\s\S]*<Input[\s\S]*\{after\}/);
  });
});

describe('page shells', () => {
  it('library care panels add no side padding of their own', () => {
    expect(rule(read('../../features/care/IdentifyPage.module.css'), '.container')).not.toMatch(/padding|max-width/);
    expect(rule(read('../../features/care/AttentionPage.module.css'), '.container')).not.toMatch(/padding/);
  });

  it('the segmented control hugs its options', () => {
    expect(rule(read('../../ui/primitives/SegmentedControl.module.css'), '.track')).toMatch(/align-self:\s*flex-start/);
  });

  it('the sidebar docks AccountFooter at the foot and floats Search top-center without a top bar', () => {
    const tsx = source('./Layout.tsx');
    expect(tsx).toMatch(/<AccountFooter/);
    expect(tsx).toMatch(/<FloatingSearchTrigger/);
    expect(tsx).not.toMatch(/IdentityRow|SidebarAccount|AccountCompartment|useSidebarPeek|SidebarPin|PeekMark/);
    expect(read('./AccountFooter.module.css')).toMatch(/margin-top:\s*auto/);
  });

  it('Search has its own row on desktop, level with the brand row, and the page starts under it', () => {
    const wrap = rule(read('./FloatingSearchTrigger.module.css'), '.wrap');
    const pill = rule(read('./FloatingSearchTrigger.module.css'), '.pill');
    const nav = rule(read('./Layout.module.css'), '.nav');
    // the brand row: 20px nav padding + the 28px BrandMark; the pill's centre on its centre
    expect(nav).toMatch(/padding:\s*20px /);
    expect(px(wrap, 'top') + px(pill, 'height') / 2).toBe(20 + 28 / 2);
    expect(source('./Layout.tsx')).toMatch(/data-search-row=\{showFloating/);
    // a notice in <main> would sit in the pill's row: they go above it
    const tsx = source('./Layout.tsx');
    expect(tsx.indexOf('<MusicFolderNotice />')).toBeLessThan(tsx.indexOf('<main '));
    expect(tsx.indexOf('<DiskSpaceNotice />')).toBeLessThan(tsx.indexOf('<main '));
    const css = read('./Layout.module.css');
    expect(css).toMatch(/@media \(min-width: 901px\) \{\s*\.main\[data-search-row\] > \.page:is\(:not\(:has\(\[data-album-flow\], \[data-artist-flow\]\)\), :has\(\[data-inspector\]\)\) \{\s*padding-top: max\(0px, calc\(67px - var\(--page-top\)\)\);/);
    expect(px(wrap, 'top') + px(pill, 'height')).toBeLessThan(67);
    // the flows that skip the row clear it with their own top padding
    expect(px(rule(read('../../features/albums/detail/AlbumDetailPage.module.css'), '.hero'), 'padding')).toBeGreaterThanOrEqual(67);
    expect(px(rule(read('../../features/artists/ArtistPage.module.css'), '.band'), 'padding')).toBeGreaterThanOrEqual(67);
  });

  it('the theme switch is not in the sidebar', () => {
    const tsx = source('./Layout.tsx');
    expect(tsx).not.toMatch(/ThemeSwitch/);
    expect(tsx).not.toMatch(/useThemePreference/);
  });

  it('the desktop sidebar is a 236px <-> 60px collapsible rail on --rail toggled by ⌘\\ across >=901px', () => {
    const layout = read('./Layout.module.css');
    const tsx = source('./Layout.tsx');
    expect(tsx.match(/<aside/g)).toHaveLength(1);
    expect(tsx).toMatch(/isSidebarToggleShortcut\(e\)/);
    expect(tsx).toMatch(/DESKTOP_SHELL_QUERY/);
    expect(rule(layout, '.container')).toMatch(/--sidebar-w:\s*236px/);
    expect(rule(layout, ".container[data-sidebar='rail']")).toMatch(/--sidebar-w:\s*60px/);
    expect(rule(layout, '.nav')).toMatch(/background:\s*var\(--rail\)/);
    expect(rule(layout, '.nav')).toMatch(/border-right:\s*1px solid var\(--line\)/);
    expect(rule(layout, '.navScroll')).toMatch(/overflow-y:\s*auto/);
    expect(source('../../features/settings/AppearanceSection.tsx')).toMatch(/label: 'Expanded'[\s\S]*label: 'Icon rail'/);
    expect(source('../../features/settings/AppearanceSection.tsx')).toMatch(/label="Search bar"/);
    expect(layout).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*transition:\s*none;/);
  });

  it('on a phone an album or artist page hides the sidebar wherever it sits in the shell', () => {
    const layout = read('./Layout.module.css');
    expect(layout).toMatch(/\.container:has\(\[data-album-flow\]\) \.nav \{ display: none; \}/);
    expect(layout).toMatch(/\.container:has\(\[data-artist-flow\]\) \.nav \{ display: none; \}/);
    expect(layout).not.toMatch(/> \.nav/);
  });

  it('the album header is plain text: a kicker over the title, a facts line under the artist, no boxed tiles', () => {
    const tsx = source('../../features/albums/detail/AlbumHero.tsx');
    const css = read('../../features/albums/detail/AlbumDetailPage.module.css');
    expect(tsx).toMatch(/data-album-kicker=""/);
    expect(tsx).toMatch(/data-album-facts=""/);
    expect(tsx).not.toMatch(/styles\.widgets?\b/);
    expect(css).not.toMatch(/\.widgets?\b/);
    for (const sel of ['.kicker', '.factsLine']) {
      expect(rule(css, sel)).not.toMatch(/border|background|box-shadow/);
    }
  });

  it('the inspector column sticks at the window height and never swallows the wheel', () => {
    const side = rule(read('../../features/albums/detail/AlbumDetailPage.module.css'), '.inspectorSide');
    expect(side).toMatch(/position: sticky/);
    expect(side).toMatch(/height: var\(--pane-h, 100dvh\)/);
    expect(side).toMatch(/overflow-y: auto/);
    expect(side).not.toMatch(/overscroll-behavior/);
    // a long line wraps; its mark and action stay on the first line
    const inspector = read('../../features/care/MaintenanceInspector.module.css');
    expect(rule(inspector, '.rowHead')).toMatch(/align-items: start/);
    expect(rule(inspector, '.rowToggle')).toMatch(/align-items: flex-start/);
  });

  it('the player bar draws a crisp 1px structural top border on opaque --surface', () => {
    const bar = rule(read('../../features/player/PlayerBar.module.css'), '.bar');
    expect(bar).toMatch(/border-top:\s*1px solid var\(--line\)/);
    expect(bar).toMatch(/background:\s*var\(--surface\)/);
  });

  it('drilldown rail slot replaces main sidebar at 240px for Settings while keeping AccountFooter and PlayerBar intact', () => {
    const layout = read('./Layout.module.css');
    const tsx = source('./Layout.tsx');
    expect(tsx).toMatch(/DrilldownRailContext\.Provider/);
    expect(tsx).toMatch(/data-drilldown=/);
    expect(tsx).toMatch(/className=\{styles\.drilldownSlot\}/);
    expect(tsx).toMatch(/!drilldown && isSidebarToggleShortcut\(e\)/);
    expect(rule(layout, ".container[data-drilldown='settings']")).toMatch(/--sidebar-w:\s*240px/);
    expect(rule(layout, ".container[data-drilldown='care']")).toMatch(/--sidebar-w:\s*236px/);
    expect(layout).toMatch(/\.container\[data-drilldown\] \.drilldownSlot\s*\{[^}]*display:\s*flex/);
    expect(tsx).toMatch(/isCarePath\(pathname\)/);
    expect(layout).toMatch(/\.main:has\(\[data-care-split\]\)/);
  });
});
