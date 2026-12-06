/**
 * Unified cross-scope Settings search index (§4.2):
 * Indexes all Personal, Server, and Module sub-page group titles & row labels,
 * filtered by permissions and active modules, plus the quiet Autotagger
 * Library care cross-link.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SETTINGS_INDEX, searchSettings, type SearchVisibility } from './settingsIndex';
import { SERVER_SECTIONS, PERSONAL_SECTIONS, settingsNav, personalNav } from './settingsSections';
import { MODULE_PAGES } from './moduleSettings';

const ALL_MODS = { player: true, dj: true, listenElsewhere: true, connections: true };
const NO_MODS = { player: false, dj: false, listenElsewhere: false, connections: false };

const ownerVis = (over: Partial<SearchVisibility> = {}): SearchVisibility => ({
  personal: personalNav(ALL_MODS),
  server: settingsNav('owner'),
  canCare: true,
  autotaggerOn: true,
  booksOn: false,
  ...over,
});

const editorVis = (over: Partial<SearchVisibility> = {}): SearchVisibility => ({
  personal: personalNav(ALL_MODS),
  server: settingsNav('editor'),
  canCare: true,
  autotaggerOn: true,
  ...over,
});

const listenerVis = (over: Partial<SearchVisibility> = {}): SearchVisibility => ({
  personal: personalNav(NO_MODS),
  server: settingsNav('listener'),
  canCare: false,
  autotaggerOn: false,
  ...over,
});

describe('SETTINGS_INDEX', () => {
  it('every entry names a real Personal, Server, or Module section', () => {
    const personal = new Set(PERSONAL_SECTIONS.map((s) => s.value));
    const server = new Set(SERVER_SECTIONS.map((s) => s.value));
    for (const entry of SETTINGS_INDEX) {
      if (entry.scope === 'personal') expect(personal.has(entry.section), entry.section).toBe(true);
      else expect(server.has(entry.section), entry.section).toBe(true);
    }
  });
});

describe('cross-scope searchSettings', () => {
  it('blank query lists every visible Personal and Server section with empty matches', () => {
    const vis = ownerVis();
    const found = searchSettings('  ', vis);
    expect(found.filter((f) => f.scope === 'personal').map((f) => f.section)).toEqual(vis.personal.map((s) => s.value));
    expect(found.filter((f) => f.scope === 'server').map((f) => f.section)).toEqual(vis.server.map((s) => s.value));
    for (const f of found) expect(f.matches).toEqual([]);
  });

  it('finds Personal rows (passkey, theme, crossfade, last.fm, connections)', () => {
    expect(searchSettings('passkey', listenerVis())).toMatchObject([
      { section: 'account', scope: 'personal', to: '/settings/account', matches: ['Passkeys and security keys'] },
    ]);
    expect(searchSettings('search bar', listenerVis())).toMatchObject([
      { section: 'appearance', scope: 'personal', to: '/settings/appearance', matches: ['Search bar'] },
    ]);
    expect(searchSettings('crossfade', ownerVis())).toMatchObject([
      { section: 'dj', scope: 'personal', to: '/settings/dj', matches: ['Crossfade'] },
    ]);
    // Off personal modules are never returned
    expect(searchSettings('crossfade', listenerVis())).toEqual([]);
  });

  it('finds Server rows and respects word order & case', () => {
    expect(searchSettings('drop pool', ownerVis())).toEqual(expect.arrayContaining([
      expect.objectContaining({ section: 'library', scope: 'server', label: 'Library', to: '/settings/library', matches: ['Drop pool'] }),
    ]));
    expect(searchSettings('POOL drop', ownerVis())).toEqual(searchSettings('drop pool', ownerVis()));
  });

  it('indexes owner Module sub-pages (Player, Lidarr, Books)', () => {
    const bitrate = searchSettings('bitrate', ownerVis());
    expect(bitrate).toEqual([
      expect.objectContaining({ id: 'modules/player', scope: 'module', label: 'Player', to: '/settings/modules/player', matches: ['Bitrate'], hint: 'Modules / Player' }),
    ]);
    const lidarrRoot = searchSettings('root folder', ownerVis());
    expect(lidarrRoot).toEqual([
      expect.objectContaining({ id: 'modules/lidarr', scope: 'module', label: 'Lidarr', to: '/settings/modules/lidarr', matches: ['Root folder'], hint: 'Modules / Lidarr' }),
    ]);
    // Non-owners never see module sub-pages
    expect(searchSettings('bitrate', editorVis())).toEqual([]);
    expect(searchSettings('root folder', listenerVis())).toEqual([]);
    // Books sub-page appears only while enabled
    expect(searchSettings('books', ownerVis({ booksOn: false })).some((h) => h.id === 'modules/books')).toBe(false);
    expect(searchSettings('books', ownerVis({ booksOn: true })).some((h) => h.id === 'modules/books')).toBe(true);
  });

  it('surfaces quiet Autotagger · Open in Library care ↗ cross-link for editors/owners while on', () => {
    const ownerHits = searchSettings('autotagger', ownerVis());
    expect(ownerHits.some((h) => h.scope === 'care' && h.to === '/work' && h.search?.['tab'] === 'autotagger' && h.hint === 'Open in Library care ↗')).toBe(true);
    const editorHits = searchSettings('autotagger', editorVis());
    expect(editorHits).toEqual([
      expect.objectContaining({ id: 'care/autotagger', scope: 'care', label: 'Autotagger', to: '/work', search: { tab: 'autotagger' }, hint: 'Open in Library care ↗' }),
    ]);
    // Hidden for listeners and when Autotagger is off
    expect(searchSettings('autotagger', listenerVis())).toEqual([]);
    expect(searchSettings('autotagger', editorVis({ autotaggerOn: false }))).toEqual([]);
  });

  it('a section the role lacks is never found', () => {
    expect(searchSettings('backups', editorVis())).toEqual([]);
    expect(searchSettings('drop pool', editorVis())).toEqual([]);
    expect(searchSettings('separator', listenerVis())).toEqual([]);
  });

  it('a section label matches with no row', () => {
    const found = searchSettings('status', ownerVis());
    expect(found[0]).toMatchObject({ section: 'status', to: '/settings/status' });
    expect(found[0]!.matches).not.toContain('Status');
  });

  it('a straight apostrophe finds a curly one', () => {
    expect(searchSettings("what's new", ownerVis())).toEqual([
      expect.objectContaining({ section: 'updates', label: 'Updates', matches: ['What\u2019s new'] }),
    ]);
  });

  it('nothing matches', () => {
    expect(searchSettings('zzz nothing', ownerVis())).toEqual([]);
  });
});

/** The files each section renders (SettingsPage.tsx), read as text. */
const SECTION_FILES: Record<string, string[]> = {
  account: ['./SettingsAccountPage.tsx', './SettingsSecurityPage.tsx', './SecurityPasskeys.tsx', './TerminalsSection.tsx'],
  appearance: ['./AppearanceSection.tsx', '../../ui/themes/ThemeSetting.tsx'],
  listening: ['./SettingsListeningPage.tsx'],
  dj: ['./SettingsDjPage.tsx'],
  'listen-elsewhere': ['./SettingsListenElsewherePage.tsx'],
  connections: ['./SettingsConnectionsPage.tsx'],
  library: ['./SettingsScanRootsPage.tsx', './naming/NamingSettings.tsx', './naming/DropPoolSettings.tsx', './SettingsDeletingPage.tsx'],
  'tag-writing': ['./SettingsTagWritesPage.tsx'],
  'follow-rules': ['./SettingsFollowRulesPage.tsx'],
  people: ['./SettingsUsersPage.tsx', './users/UsersList.tsx', './users/SignInService.tsx'],
  modules: ['./SettingsModulesPage.tsx', './SettingsProvidersPage.tsx'],
  updates: ['./SettingsUpdatesPage.tsx'],
  status: ['./SystemStatus.tsx', './SettingsStoragePage.tsx'],
};
const FROM_DATA: Record<string, readonly string[]> = { modules: MODULE_PAGES.map((m) => m.name) };
const sourceOf = (section: string) => SECTION_FILES[section]!.map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');

describe('the index matches the pages', () => {
  for (const section of Object.keys(SECTION_FILES)) {
    it(`every indexed label is on its page: ${section}`, () => {
      const text = sourceOf(section);
      const labels = SETTINGS_INDEX
        .filter((e) => e.scope !== 'module' && e.section === section && !FROM_DATA[section]?.includes(e.label))
        .map((e) => e.label);
      expect(labels.length).toBeGreaterThan(1);
      const missing = labels.filter((l) => !text.includes(`title="${l}"`) && !text.includes(`label="${l}"`));
      expect(missing, `not on the ${section} page`).toEqual([]);
    });
  }

  it('search finds key rows across Personal and Server', () => {
    expect(searchSettings('separator', ownerVis())).toEqual([expect.objectContaining({ section: 'tag-writing', label: 'Tag writing', matches: ['Separator'] })]);
    expect(searchSettings('auto-follow at', ownerVis())).toEqual([expect.objectContaining({ section: 'follow-rules', label: 'Follow rules', matches: ['Auto-follow at'] })]);
    expect(searchSettings('folder link', ownerVis())).toEqual([expect.objectContaining({ section: 'library', label: 'Library', matches: ['Folder link'] })]);
    expect(searchSettings('tag writes', ownerVis())).toEqual([expect.objectContaining({ section: 'tag-writing', label: 'Tag writing', matches: ['Tag writes'] })]);
    expect(searchSettings('allow writes', ownerVis())).toEqual([expect.objectContaining({ section: 'library', label: 'Library', matches: ['Allow writes'] })]);
    expect(searchSettings('fingerprinting', ownerVis())).toEqual([expect.objectContaining({ section: 'modules', label: 'Modules', matches: ['Fingerprinting'] })]);
    expect(searchSettings('sign-in button', ownerVis())).toEqual([expect.objectContaining({ section: 'people', label: 'People', matches: ['Sign-in button'] })]);
    expect(searchSettings('feed', ownerVis())).toEqual([expect.objectContaining({ section: 'updates', label: 'Updates', matches: ['Feed'] })]);
    expect(searchSettings('which plans', ownerVis())).toEqual([expect.objectContaining({ section: 'status', label: 'Status', matches: ['Which plans'] })]);
  });
});
