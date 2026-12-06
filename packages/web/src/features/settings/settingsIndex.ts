/**
 * Unified cross-scope Settings search index (§4.2):
 * Indexes every Personal, Server, and Module sub-page group title and row
 * label, filtered strictly by the user's permissions and active modules, plus
 * a quiet `Autotagger · Open in Library care ↗` cross-link for editors/owners
 * while Autotagger is enabled.
 */
import { MODULE_PAGES } from './moduleSettings';
import { libraryTabForLabel } from './SettingsLibraryPage';

export type IndexScope = 'personal' | 'server' | 'module';

export interface IndexEntry {
  section: string;
  scope: IndexScope;
  label: string;
  /** Module sub-page slug for `scope === 'module'` entries (e.g., 'player', 'lidarr', 'books'). */
  moduleSlug?: string;
  /** Display title for module sub-page hits (e.g., 'Player', 'Lidarr'). */
  moduleName?: string;
}

const entries = (scope: IndexScope, section: string, labels: readonly string[], extra?: { moduleSlug: string; moduleName: string }): IndexEntry[] =>
  labels.map((label) => ({ scope, section, label, ...extra }));

export const SETTINGS_INDEX: readonly IndexEntry[] = [
  // ---- Personal sections ----
  // SettingsAccountPage + SettingsSecurityPage + OidcLinkSection + SecurityPasskeys
  ...entries('personal', 'account', [
    'Profile', 'Name', 'Email', 'Role',
    'Sign-in protection',
    'Passkeys and security keys',
    'Authenticator app', 'Backup codes', 'Trusted devices',
    'Password', 'Current password', 'New password', 'New password again', 'Sign out other devices',
  ]),
  // AppearanceSection + ThemeSetting
  ...entries('personal', 'appearance', [
    'Theme', 'Light and dark',
    'Navigation', 'Sidebar', 'Search bar',
    'Home', 'From the vault',
    'Albums', 'Show liner notes on album pages', 'Short albums',
    'Artists', 'Artist page',
    'Player', 'Equalizer glow',
  ]),
  // SettingsListeningPage
  ...entries('personal', 'listening', [
    'Player account', 'User name', 'Server address', 'Subsonic port', 'Server scrobbles',
    'Scrobbling', 'Last.fm', 'ListenBrainz', 'Loves',
    'History', 'Listening ledger', 'Recently played',
  ]),
  // SettingsDjPage
  ...entries('personal', 'dj', [
    'DJ', 'Crossfade', 'Length', 'Beat-aligned', 'Gapless albums',
  ]),
  // SettingsListenElsewherePage
  ...entries('personal', 'listen-elsewhere', [
    'Platforms', 'Missing albums', 'Play on',
  ]),
  // SettingsConnectionsPage
  ...entries('personal', 'connections', [
    'Your connections', 'Add connection', 'Address', 'Link back',
  ]),

  // ---- Server sections ----
  // SettingsScanRootsPage, NamingSettings, DropPoolSettings, SettingsDeletingPage
  ...entries('server', 'library', [
    'Music folders', 'Scanning', 'Allow writes', 'Rescan every', 'Folder link', 'Add music folder', 'Path',
    'Naming', 'File', 'Soundtrack', 'Compilation', 'Leave alone', 'Examples',
    'Drop pool', 'Music folder', 'Deleting',
  ]),
  // SettingsTagWritesPage
  ...entries('server', 'tag-writing', [
    'Tag writes', 'Writable folders', 'Default write policy', 'Preset', 'MP3 tags', 'Separator',
  ]),
  // SettingsFollowRulesPage
  ...entries('server', 'follow-rules', [
    'Include', 'Exclude', 'Auto-follow', 'Auto-follow at',
  ]),
  // SettingsUsersPage (UsersList), SignInService
  ...entries('server', 'people', [
    'People', 'Invite', 'Email', 'Role', 'Open links',
    'Sign-in service', 'Name', 'Issuer', 'Client ID', 'Client secret', 'Redirect URI', 'Join', 'Sign-in button', 'Anyone can join', 'Group',
  ]),
  // Modules list + SettingsProvidersPage
  ...MODULE_PAGES.map((m): IndexEntry => ({ scope: 'server', section: 'modules', label: m.name })),
  ...entries('server', 'modules', [
    'Integrations', 'Contact', 'Discogs token', 'AcoustID key', 'Fingerprinting', 'Discogs IDs',
  ]),
  // SettingsRemoteAccessPage
  ...entries('server', 'remote-access', [
    'Remote access', 'Tunnel', 'Cloudflare', 'Tunnel token', 'Public address',
  ]),
  // SettingsBackupsPage
  ...entries('server', 'backups', [
    'Scheduled backups', 'Before update', 'Manual', 'Before restore',
  ]),
  // SettingsUpdatesPage
  ...entries('server', 'updates', [
    'What’s new', 'Running now', 'Update checks', 'Last check', 'Feed',
  ]),
  // SystemStatus, SettingsStoragePage
  ...entries('server', 'status', [
    'System status', 'Checks', 'Storage', 'Total', 'Database', 'Folders', 'Free space', 'Tag change cleanup', 'Which plans',
  ]),

  // ---- Module sub-pages (owner-only, under Modules) ----
  // SettingsPlaybackPage (/settings/modules/player)
  ...entries(
    'module',
    'modules',
    ['Player server', 'Connection', 'Last scan', 'Your own server', 'Server address', 'User name', 'Quality', 'Format', 'Bitrate', 'Scrobbling', 'Last.fm', 'API key', 'Shared secret'],
    { moduleSlug: 'player', moduleName: 'Player' },
  ),
  // LidarrSettings (/settings/modules/lidarr)
  ...entries(
    'module',
    'modules',
    ['Connection', 'URL', 'API key', 'Library', 'Use the drop pool', 'Root folder', 'Quality profile', 'Metadata profile', 'Lidarr sees the music folder as', 'Access'],
    { moduleSlug: 'lidarr', moduleName: 'Lidarr' },
  ),
  // Books dev app (/settings/modules/books)
  ...entries('module', 'modules', ['Books'], { moduleSlug: 'books', moduleName: 'Books' }),
];

export type SearchHitScope = 'personal' | 'server' | 'module' | 'care';

export interface SearchHit {
  /** Unique key for rendering (section slug, `modules/<slug>`, or `care/autotagger`). */
  id: string;
  section: string;
  scope: SearchHitScope;
  label: string;
  to: string;
  search?: Record<string, string>;
  /** Indexed row/group labels that matched the query (first one is the scroll/highlight target). */
  matches: string[];
  /** Optional quiet context line (e.g. `Modules / Player` or `Open in Library care ↗`). */
  hint?: string;
}

export interface SearchVisibility {
  personal: readonly { value: string; label: string }[];
  server: readonly { value: string; label: string }[];
  /** Editor/owner permission (`library.edit`) for the quiet Library care cross-link. */
  canCare?: boolean;
  /** Autotagger module enabled state (cross-link shown only while enabled). */
  autotaggerOn?: boolean;
  /** Books dev app enabled state (Books module sub-page indexed only while enabled). */
  booksOn?: boolean;
}

/** lower case, curly apostrophes as straight ones */
const fold = (text: string) => text.toLowerCase().replace(/[\u2018\u2019]/g, "'");

/**
 * Searches across all visible Personal sections, Server sections, owner Module
 * sub-pages, and (for editors/owners with Autotagger enabled) the quiet
 * `Autotagger · Open in Library care ↗` cross-link.
 *
 * A blank query returns all visible Personal and Server sections in nav order
 * with empty `matches`.
 */
export function searchSettings(query: string, visibility: SearchVisibility): SearchHit[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [
      ...visibility.personal.map((s): SearchHit => ({
        id: s.value,
        section: s.value,
        scope: 'personal',
        label: s.label,
        to: `/settings/${s.value}`,
        matches: [],
      })),
      ...visibility.server.map((s): SearchHit => ({
        id: s.value,
        section: s.value,
        scope: 'server',
        label: s.label,
        to: `/settings/${s.value}`,
        matches: [],
      })),
    ];
  }

  const hits = (text: string) => {
    const lower = fold(text);
    return words.every((w) => lower.includes(w));
  };

  const found: SearchHit[] = [];

  for (const s of visibility.personal) {
    const matches = SETTINGS_INDEX
      .filter((e) => e.scope === 'personal' && e.section === s.value && hits(e.label))
      .map((e) => e.label);
    if (matches.length > 0 || hits(s.label)) {
      found.push({
        id: s.value,
        section: s.value,
        scope: 'personal',
        label: s.label,
        to: `/settings/${s.value}`,
        matches,
      });
    }
  }

  for (const s of visibility.server) {
    const matches = SETTINGS_INDEX
      .filter((e) => e.scope === 'server' && e.section === s.value && hits(e.label))
      .map((e) => e.label);
    if (matches.length > 0 || hits(s.label)) {
      const libraryTab = s.value === 'library' && matches.length > 0 ? libraryTabForLabel(matches[0]!) : null;
      found.push({
        id: s.value,
        section: s.value,
        scope: 'server',
        label: s.label,
        to: `/settings/${s.value}`,
        ...(libraryTab && libraryTab !== 'folders' ? { search: { tab: libraryTab } } : {}),
        matches,
      });
    }
  }

  // Owner module sub-pages (Player, Lidarr, and Books when enabled)
  const canModules = visibility.server.some((s) => s.value === 'modules');
  if (canModules) {
    const subPages = [
      { slug: 'player', name: 'Player', visible: true },
      { slug: 'lidarr', name: 'Lidarr', visible: true },
      { slug: 'books', name: 'Books', visible: !!visibility.booksOn },
    ];
    for (const sub of subPages) {
      if (!sub.visible) continue;
      const matches = SETTINGS_INDEX
        .filter((e) => e.scope === 'module' && e.moduleSlug === sub.slug && hits(e.label))
        .map((e) => e.label);
      if (matches.length > 0) {
        found.push({
          id: `modules/${sub.slug}`,
          section: 'modules',
          scope: 'module',
          label: sub.name,
          to: `/settings/modules/${sub.slug}`,
          matches,
          hint: `Modules / ${sub.name}`,
        });
      }
    }
  }

  // Quiet Library care cross-link for editors/owners while Autotagger is enabled
  if (visibility.canCare && visibility.autotaggerOn === true) {
    if (hits('Autotagger Library care') && (words.some((w) => 'autotagger'.includes(w) || 'library'.includes(w) || 'care'.includes(w)))) {
      found.push({
        id: 'care/autotagger',
        section: 'autotagger',
        scope: 'care',
        label: 'Autotagger',
        to: '/work',
        search: { tab: 'autotagger' },
        matches: [],
        hint: 'Open in Library care ↗',
      });
    }
  }

  return found;
}
