import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageBackContext, PageShell } from '../../ui/primitives/PageShell';

/*
 * One page shell: every page inside the app frame renders PageShell, so the
 * heading's left edge, the column's width and the top padding never change
 * between pages. Detail pages put the back button inline before the title;
 * Maintenance is switched only where it changes something (the album page).
 */
const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const css = (rel: string) => stripComments(source(rel));
const rule = (text: string, selector: string) =>
  [...text.matchAll(new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g'))]
    .map((m) => m[1] ?? '').join('\n');

const router = source('../router.tsx');
/** Components routed under the app frame (getParentRoute: layoutRoute). */
const framed = [...router.matchAll(/getParentRoute: \(\) => layoutRoute,[^}]*?component: (?:guarded\('[\w.]+', )?(\w+)/g)].map((m) => m[1]!);
/** Resolve component name -> relative path from app/shell/ using router.tsx's own import lines. */
const componentPaths = new Map<string, string>();
for (const m of router.matchAll(/import\s*\{\s*(\w+)\s*\}\s*from\s*'([^']+)'/g)) {
  componentPaths.set(m[1]!, `../${m[2]!}.tsx`);
}
for (const m of router.matchAll(/const\s+(\w+)\s*=\s*lazyRouteComponent\(\(\)\s*=>\s*import\('([^']+)'\)/g)) {
  componentPaths.set(m[1]!, `../${m[2]!}.tsx`);
}
/**
 * Not pages in the standard PageShell rhythm: the narrow, centred first-run
 * wizard steps and full-screen drilldown workspaces (SettingsPage owns its own
 * spacious cardless editorial canvas + dedicated 240px rail; WorkPage, PlansPage
 * and PlanPage share CareWorkspace + the dedicated 236px Care rail).
 */
const EXEMPT = new Set(['OnboardingPage', 'ProtectAccountPage', 'SettingsPage', 'WorkPage', 'PlansPage', 'PlanPage']);
const fileFor = (component: string) => {
  const p = componentPaths.get(component);
  if (!p) throw new Error(`Unknown routed component: ${component}`);
  return p;
};

describe('page shell contract', () => {
  it('finds the framed pages', () => {
    for (const page of ['DashboardPage', 'AlbumsPage', 'AlbumDetailPage', 'ArtistsPage', 'ArtistPage', 'WorkPage', 'PlansPage', 'PlanPage', 'CollectionPage', 'SettingsPage']) {
      expect(framed).toContain(page);
    }
  });

  it.each([...new Set(framed)].filter((c) => !EXEMPT.has(c)))('%s renders inside PageShell', (component) => {
    expect(source(fileFor(component))).toMatch(/<PageShell\b/);
  });

  it.each([...new Set(framed)].filter((c) => !EXEMPT.has(c)))('%s sets no column width or edge of its own', (component) => {
    const file = fileFor(component);
    const tsx = source(file);
    const cssFile = tsx.match(/import styles from '(\.\/[^']+\.module\.css)'/)?.[1];
    if (!cssFile) return;
    // the column (max width, centring) belongs to the shell alone
    const cssUrl = new URL(cssFile, new URL(file, import.meta.url));
    expect(stripComments(readFileSync(cssUrl, 'utf8'))).not.toMatch(/max-width:\s*(calc\()?var\(--content-max\)/);
  });

  it('detail pages lead their title with the back button or drilldown breadcrumb', () => {
    expect(source(fileFor('ArtistPage'))).toMatch(/<PageShell\s+back\b/);
    // PlanPage lives inside the Library Care drilldown with a Tag changes breadcrumb
    expect(source(fileFor('PlanPage'))).toMatch(/<CareWorkspace[\s\S]*breadcrumb=\{\{\s*label:\s*'Tag changes',\s*to:\s*'\/plans'\s*\}\}/);
    // WorkPage and PlansPage share the dedicated Library Care workspace
    for (const page of ['WorkPage', 'PlansPage', 'PlanPage']) {
      expect(source(fileFor(page))).toMatch(/<CareWorkspace\b/);
    }
    // the album draws its own back key (the album page flow's header)
    const album = source('../../features/albums/detail/AlbumDetailPage.tsx');
    expect(album).toMatch(/<AlbumFlowHeader[\s\S]*backLabel=\{backAct\?\.label \?\? null\}[\s\S]*onBack=\{\(\) => backAct\?\.go\(\)\}/);
  });

  it('the shell owns the edge, width and top padding', () => {
    const tokens = css('../../ui/styles/tokens.css');
    expect(tokens).toMatch(/--page-top:\s*var\(--page-pad\)/);
    expect(tokens).toMatch(/--shell-gutter:\s*max\(var\(--page-pad\), calc\(\(100% - var\(--content-max\)\) \/ 2 \+ var\(--page-pad\)\)\)/);
    const shell = css('../../ui/primitives/PageShell.module.css');
    expect(rule(shell, '.header')).toMatch(/padding:\s*var\(--page-top\) var\(--shell-gutter\)/);
    expect(rule(shell, '.content')).toMatch(/padding:\s*[^;]*var\(--shell-gutter\)/);
    expect(rule(shell, '.tabs')).toMatch(/padding-inline:\s*var\(--shell-gutter\)/);
  });
});

describe('PageShell markup', () => {
  const back = () => createElement('button', { 'aria-label': 'Back' });

  it('puts the back button in the title row, before the heading', () => {
    const html = renderToStaticMarkup(createElement(PageBackContext.Provider, { value: back },
      createElement(PageShell, { back: true, title: 'Porcelain Tree', children: null })));
    expect(html).toMatch(/class="[^"]*titleRow[^"]*"><span class="[^"]*back[^"]*"><button aria-label="Back"><\/button><\/span><h1[^>]*>Porcelain Tree<\/h1>/);
  });

  it('a top-level page has no back button, even with a provider', () => {
    const html = renderToStaticMarkup(createElement(PageBackContext.Provider, { value: back },
      createElement(PageShell, { title: 'Artists', children: null })));
    expect(html).not.toContain('aria-label="Back"');
  });

  it('a filling page marks itself for the frame (virtual lists)', () => {
    const html = renderToStaticMarkup(createElement(PageShell, { fill: true, title: 'Albums', children: null }));
    expect(html).toMatch(/data-page-shell="" data-virtual-page=""/);
  });
});

describe('Maintenance lives where it changes something', () => {
  const layout = source('./Layout.tsx');

  it('the app frame has no Maintenance toggle; the album header carries the key', () => {
    expect(layout).not.toMatch(/<MaintenanceToggle/);
    expect(layout).toMatch(/onAlbumPage \? null : <MaintenancePill/);
    // the album flow draws its own header: no app bar over it, no phone bar above it
    const frame = css('./Layout.module.css');
    expect(rule(frame, '.main:has([data-album-flow]) > .appBar')).toMatch(/display:\s*none/);
    expect(frame).toMatch(/@media \(max-width: 720px\) \{\s*\.container:has\(\[data-album-flow\]\) \.nav \{ display: none; \}/);
  });

  it('Shift+M still switches it anywhere', () => {
    expect(layout).toMatch(/isMaintenanceShortcut\(e, e\.target\)/);
  });

  it('the album header carries ⋮, and ⋮ the Maintenance switch (library care only)', () => {
    const album = source('../../features/albums/detail/AlbumDetailPage.tsx');
    expect(album).toMatch(/end=\{moreButton\}/);
    expect(album).toMatch(/const moreButton = <AlbumMoreButton place="header"/);
    expect(album).toMatch(/albumMenu\(\{\s*canCare,\s*maintenance,/);
    expect(album).toMatch(/onToggleMaintenance: \(\) => setMaintenance\(!maintenance\)/);
    expect(album).toMatch(/data-album-flow=""/);
  });
});
