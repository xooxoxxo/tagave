/**
 * Unified Settings drilldown (SettingsPage.tsx, §4):
 * - Personal + role-gated Server sections in one destination (/settings/*)
 * - Dedicated 240px SettingsRail portaled into Layout (zero double-sidebar)
 * - Single Level-1 section <h1> directly on --canvas (no sticky Settings banner)
 * - Inline breadcrumbs (Modules / Player, Appearance / Custom theme)
 * - Phone <=900px /settings list view does NOT mount section components in hidden DOM
 */
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import { SettingsRail } from '../components/settings/SettingsRail';
import { searchSettings } from './settingsIndex';
import { settingsNav, youNav } from './settingsSections';

const source = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const page = source('./SettingsPage.tsx');
const branch = (value: string) => {
  const at = page.indexOf(`{section === '${value}' &&`);
  if (at < 0) throw new Error(`no ${value} branch`);
  return page.slice(at, page.indexOf('\n', at));
};
const hasBranch = (value: string) => page.includes(`section === '${value}'`) || page.includes(`case '${value}'`);

const ALL_MODS = { player: true, dj: true, listenElsewhere: true, connections: true };

async function withRouter(children: ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => <>{children}</> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

const renderRail = (query: string, role: 'owner' | 'editor' | 'listener' = 'owner', updateAvailable = false) => withRouter(
  <SettingsRail
    query={query}
    onQueryChange={() => undefined}
    hits={searchSettings(query, {
      personal: youNav(ALL_MODS),
      server: settingsNav(role),
      canCare: role !== 'listener',
      autotaggerOn: true,
    })}
    current="account"
    updateAvailable={updateAvailable}
  />,
);

describe('unified Settings IA', () => {
  it('renders both Personal and Server sections in one SettingsPage', () => {
    for (const personal of ['account', 'appearance', 'custom-theme', 'listening', 'dj', 'listen-elsewhere', 'connections']) {
      expect(hasBranch(personal), personal).toBe(true);
    }
    for (const server of ['library', 'tag-writing', 'follow-rules', 'people', 'modules', 'backups', 'updates', 'status']) {
      expect(hasBranch(server), server).toBe(true);
    }
    expect(branch('account')).toContain('<SettingsAccountPage /><SettingsSecurityPage />');
  });

  it('Status holds System status and Storage', () => {
    expect(branch('status')).toContain('<SystemStatus />');
    expect(branch('status')).toContain('<SettingsStorageContent />');
    expect(hasBranch('system')).toBe(false);
    expect(hasBranch('storage')).toBe(false);
  });

  it('Library holds Deleting', () => {
    expect(branch('library')).toContain('<SettingsDeletingContent />');
    expect(hasBranch('deleting')).toBe(false);
  });

  it('Modules holds Integrations', () => {
    expect(branch('modules')).toContain('<SettingsProvidersPage />');
    expect(branch('modules').indexOf('<SettingsModulesContent />')).toBeLessThan(branch('modules').indexOf('<SettingsProvidersPage />'));
    expect(source('./SettingsProvidersPage.tsx')).toContain('id="integrations"');
    expect(hasBranch('providers')).toBe(false);
  });

  it('People, Tag writing and Follow rules use canonical slugs', () => {
    expect(branch('people')).toContain('<SettingsUsersPage />');
    expect(branch('tag-writing')).toContain('<SettingsTagWritesContent />');
    expect(branch('follow-rules')).toContain('<SettingsFollowRulesContent />');
    expect(hasBranch('users')).toBe(false);
    expect(hasBranch('metadata')).toBe(false);
    expect(hasBranch('following')).toBe(false);
  });
});

describe('single heading, drilldown rail, breadcrumbs & phone lazy mount', () => {
  it('renders a single Level-1 section <h1> with no sticky PageShell banner', () => {
    expect(page).not.toMatch(/<PageShell\b/);
    expect(page).toMatch(/<h1 className=\{styles\.title\}>\{heading\}<\/h1>/);
    expect(page).toMatch(/<DrilldownRailPortal kind="settings">/);
    expect(page).toMatch(/<SettingsRail variant="rail"/);
  });

  it('renders inline breadcrumbs on module and custom-theme sub-pages', () => {
    expect(page).toMatch(/parentLabel: 'Modules', parentTo: '\/settings\/modules', currentLabel: moduleName/);
    expect(page).toMatch(/parentLabel: 'Appearance', parentTo: '\/settings\/appearance', currentLabel: 'Custom theme'/);
    expect(page).toMatch(/aria-label="Breadcrumb"/);
  });

  it('does NOT mount section components in hidden DOM on <=900px /settings list view', () => {
    expect(page).toMatch(/const showPhoneList = !isDesktop && view === 'list';/);
    expect(page).toMatch(/showPhoneList \? \(\s*<div className=\{styles\.listWrap\} data-view="list">/);
    const listBranch = page.slice(page.indexOf('{showPhoneList ? ('), page.indexOf(') : (', page.indexOf('{showPhoneList ? (')));
    expect(listBranch).toContain('<SettingsRail variant="list"');
    expect(listBranch).not.toContain('<SettingsAccountPage');
    expect(listBranch).not.toContain('<SettingsScanRootsContent');
  });

  it('the frame names a module page and never an unknown slug', () => {
    expect(page).toMatch(/const moduleName = moduleSlug/);
    const nameBlock = page.slice(page.indexOf('const moduleName ='), page.indexOf(';', page.indexOf('const moduleName =')));
    expect(nameBlock).not.toMatch(/\?\? moduleSlug\b/);
    expect(nameBlock).toMatch(/\?\? null\s*:\s*null$/);
  });

  it('individual pages render SettingsGroups, no h2/h3 headings of their own', () => {
    const pages = [
      './SettingsAccountPage.tsx', './SettingsSecurityPage.tsx', './YouAppearance.tsx',
      './SettingsScanRootsPage.tsx', '../components/naming/NamingSettings.tsx', '../components/naming/DropPoolSettings.tsx',
      './SettingsDeletingPage.tsx', './SettingsTagWritesPage.tsx', './SettingsFollowRulesPage.tsx',
      './SettingsUsersPage.tsx', '../components/users/UsersList.tsx', '../components/users/SignInService.tsx',
      './SettingsProvidersPage.tsx', './SettingsModulesPage.tsx', './SettingsPlaybackPage.tsx',
      '../components/LidarrSettings.tsx', './SettingsUpdatesPage.tsx', './Settings/SystemStatus.tsx', './SettingsStoragePage.tsx',
    ];
    for (const file of pages) {
      const body = source(file);
      expect(body, file).not.toMatch(/<h2|<h3/);
    }
  });
});

describe('Settings rail & cross-scope search', () => {
  it('renders Back to tagave, Search settings with "/" hint, Personal and Server groups', async () => {
    const html = await renderRail('', 'owner', true);
    expect(html).toContain('Back to tagave');
    expect(html).toContain('type="search"');
    expect(html).toContain('aria-label="Search settings"');
    expect(html).toContain('placeholder="Search settings"');
    expect(html).toContain('>Personal</p>');
    expect(html).toContain('>Server</p>');
    expect(html).toContain('Account &amp; security');
    expect(html).toContain('aria-label="Update available"');
  });

  it('hides the Server heading completely for Listeners', async () => {
    const html = await renderRail('', 'listener', false);
    expect(html).toContain('>Personal</p>');
    expect(html).not.toContain('>Server</p>');
    expect(html).not.toContain('/settings/library');
  });

  it('shows only Tag writing and Follow rules under Server for Editors', async () => {
    const html = await renderRail('', 'editor', false);
    expect(html).toContain('>Personal</p>');
    expect(html).toContain('>Server</p>');
    expect(html).toContain('/settings/tag-writing');
    expect(html).toContain('/settings/follow-rules');
    expect(html).not.toContain('/settings/library');
    expect(html).not.toContain('/settings/backups');
  });

  it('search filters across scopes, shows clear button when non-empty, and says No match when empty', async () => {
    const hitHtml = await renderRail('drop', 'owner');
    expect(hitHtml).toContain('aria-label="Clear search"');
    expect(hitHtml).toContain('/settings/library');
    expect(hitHtml).toContain('Drop pool');

    const missHtml = await renderRail('zzz', 'owner');
    expect(missHtml).toContain('No match');
    expect(missHtml).not.toContain('/settings/library');
  });
});

describe("the owner's module pages keep only the owner's parts", () => {
  const modules = source('./SettingsModulesPage.tsx');
  const content = modules.slice(modules.indexOf('export function SettingsModuleContent'));
  const playerCase = content.slice(content.indexOf("case 'player'"), content.indexOf("case 'lidarr'"));

  it("the owner's Player page links to /settings/listening", () => {
    expect(playerCase).not.toContain('SettingsListeningContent');
    expect(playerCase).toContain('/settings/listening');
    expect(playerCase).toContain('Your listening');
  });

  it("no module page holds a person's part", () => {
    expect(content).not.toMatch(/<SettingsDjContent|<DjSettings|<SettingsListenElsewhereContent|<SettingsConnectionsContent/);
  });

  it('the switch-only module pages are gone', () => {
    for (const slug of ['autotagger', 'playlists', 'similar-artists', 'dj', 'listen-links', 'mc']) {
      expect(content).not.toContain(`case '${slug}'`);
    }
  });
});

describe('Library care holds what moved', () => {
  it('Settings renders no Library care tab', () => {
    expect(page).not.toContain("'genre-mapping'");
    expect(page).not.toContain("'activity'");
    expect(page).not.toContain('JobsPage');
    expect(page).not.toContain('SettingsGenresContent');
  });

  it("a module row's address waits for the module's state", () => {
    expect(page).toMatch(/useFacets\(/);
    expect(page).toMatch(/redirectFor\(/);
    expect(page).toMatch(/moduleRowOf\(/);
  });
});
