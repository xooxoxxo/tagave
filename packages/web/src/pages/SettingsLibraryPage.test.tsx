/**
 * Settings › Library sub-tabs (`Folders` · `Naming` · `Drop pool & Deleting`)
 * and PR 4 cardless/compact-control invariants across Settings pages.
 */
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LIBRARY_TABS, LibraryTabsView, libraryTabForLabel, parseLibraryTab } from './SettingsLibraryPage';

describe('Settings › Library sub-tabs', () => {
  it('renders Folders, Naming, and Drop pool & Deleting tabs and mounts only the active tab panel', () => {
    expect(LIBRARY_TABS.map((t) => t.label)).toEqual(['Folders', 'Naming', 'Drop pool & Deleting']);

    const foldersHtml = renderToStaticMarkup(
      <LibraryTabsView
        tab="folders"
        folders={<div data-panel="folders">Music folders content</div>}
        naming={<div data-panel="naming">Naming content</div>}
        dropPool={<div data-panel="drop-pool">Drop pool content</div>}
      />,
    );
    expect(foldersHtml).toContain('role="tablist"');
    expect(foldersHtml).toContain('aria-label="Library sections"');
    expect(foldersHtml).toContain('data-panel="folders"');
    expect(foldersHtml).not.toContain('data-panel="naming"');
    expect(foldersHtml).not.toContain('data-panel="drop-pool"');

    const namingHtml = renderToStaticMarkup(
      <LibraryTabsView
        tab="naming"
        folders={<div data-panel="folders">Music folders content</div>}
        naming={<div data-panel="naming">Naming content</div>}
        dropPool={<div data-panel="drop-pool">Drop pool content</div>}
      />,
    );
    expect(namingHtml).toContain('data-panel="naming"');
    expect(namingHtml).not.toContain('data-panel="folders"');
    expect(namingHtml).not.toContain('data-panel="drop-pool"');

    const dropPoolHtml = renderToStaticMarkup(
      <LibraryTabsView
        tab="drop-pool"
        folders={<div data-panel="folders">Music folders content</div>}
        naming={<div data-panel="naming">Naming content</div>}
        dropPool={<div data-panel="drop-pool">Drop pool content</div>}
      />,
    );
    expect(dropPoolHtml).toContain('data-panel="drop-pool"');
    expect(dropPoolHtml).not.toContain('data-panel="folders"');
    expect(dropPoolHtml).not.toContain('data-panel="naming"');
  });

  it('parses ?tab= safely and maps Settings search labels to the right sub-tab', () => {
    expect(parseLibraryTab('folders')).toBe('folders');
    expect(parseLibraryTab('naming')).toBe('naming');
    expect(parseLibraryTab('drop-pool')).toBe('drop-pool');
    expect(parseLibraryTab('invalid')).toBe('folders');
    expect(parseLibraryTab(undefined)).toBe('folders');

    expect(libraryTabForLabel('Allow writes')).toBe('folders');
    expect(libraryTabForLabel('Folder link')).toBe('folders');
    expect(libraryTabForLabel('Naming')).toBe('naming');
    expect(libraryTabForLabel('Soundtrack')).toBe('naming');
    expect(libraryTabForLabel('Leave alone')).toBe('naming');
    expect(libraryTabForLabel('Drop pool')).toBe('drop-pool');
    expect(libraryTabForLabel('Deleting')).toBe('drop-pool');
  });
});

describe('Settings cardless & compact control guardrails', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('every SegmentedControl across all Settings pages passes size="sm"', () => {
    const files = [
      './YouAppearance.tsx',
      './SettingsScanRootsPage.tsx',
      '../components/naming/DropPoolSettings.tsx',
      './SettingsDeletingPage.tsx',
      './SettingsTagWritesPage.tsx',
      './SettingsModulesPage.tsx',
      './SettingsProvidersPage.tsx',
      './SettingsUpdatesPage.tsx',
      './SettingsStoragePage.tsx',
      './SettingsUsersPage.tsx',
      '../components/users/SignInService.tsx',
      './SettingsListeningPage.tsx',
      './SettingsDjPage.tsx',
      './SettingsPlaybackPage.tsx',
      '../components/LidarrSettings.tsx',
    ];
    for (const file of files) {
      const src = read(file);
      const matches = [...src.matchAll(/<SegmentedControl(?:<[^>]+>)?\s([\s\S]*?)\/>/g)];
      expect(matches.length, file).toBeGreaterThan(0);
      for (const m of matches) {
        expect(m[1], `${file}: ${m[0]}`).toMatch(/size="sm"/);
      }
    }
  });

  it('removes nested <Surface> card wrappers and boxed check/release cards in Backups, Status, and Updates', () => {
    expect(read('./SettingsBackupsPage.tsx')).not.toContain('<Surface');
    const checksCss = read('../components/SystemCheckList.module.css');
    expect(checksCss).not.toContain('border-radius: var(--radius-md)');
    expect(checksCss).not.toContain('background: var(--bg-secondary)');
    const updatesCss = read('./SettingsUpdatesPage.module.css');
    const releaseRule = updatesCss.slice(updatesCss.indexOf('.release {'), updatesCss.indexOf('}', updatesCss.indexOf('.release {')));
    expect(releaseRule).not.toContain('background: var(--surface)');
    expect(releaseRule).not.toContain('border-radius:');
  });
});
