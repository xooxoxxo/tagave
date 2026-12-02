/**
 * Unified Settings — Dedicated 240px Settings rail (Personal + role-gated
 * Server groups), cross-scope Search settings (`/` + explicit clear), inline
 * module breadcrumbs (`Modules / Lidarr`), and spacious cardless editorial
 * hairline rows directly on --canvas. Built on pure views only.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ReactNode } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import type { DropPoolView, InviteView, NamingView, OidcSettingsResponse, Role, ScanRoot, StorageOverview, UserView } from '@tagave/shared';
import { LinkButton, SettingsGroup } from '../ui/primitives';
import { AccountFooter } from '../app/shell/AccountFooter';
import { identityDot } from '../app/shell/navModel';
import { SettingsRail } from '../features/settings/SettingsRail';
import { InviteGroup, OpenLinksGroup, PeopleGroup, PendingLinkRow, UserRow } from '../features/settings/users/UsersList';
import { SignInServiceForm, draftFrom } from '../features/settings/users/SignInService';
import { IntegrationsView } from '../features/settings/SettingsProvidersPage';
import { LidarrSettingsForm, draftOf } from '../features/settings/LidarrSettings';
import { RunningNow, UpdateChecksView } from '../features/settings/SettingsUpdatesPage';
import { SystemStatusView } from '../features/settings/SystemStatus';
import { StorageView, TagChangeCleanupView } from '../features/settings/SettingsStoragePage';
import { LIDARR_VIEW } from './lidarrFixtures';
import { APP_BUILD, FEED, WORKER_OLD, WORKER_SAME } from './updatesFixtures';
import { DropPoolSettingsView } from '../features/settings/naming/DropPoolSettings';
import { NamingSettingsView } from '../features/settings/naming/NamingSettings';
import { LibraryTabsView } from '../features/settings/SettingsLibraryPage';
import { MusicFoldersView } from '../features/settings/SettingsScanRootsPage';
import { DeletingView } from '../features/settings/SettingsDeletingPage';
import { TagWritingView } from '../features/settings/SettingsTagWritesPage';
import { FollowRulesView } from '../features/settings/SettingsFollowRulesPage';
import { ModuleSwitchView, ModulesListView, moduleLink, type ModuleRowView } from '../features/settings/SettingsModulesPage';
import type { SettingsBreadcrumb } from '../features/settings/SettingsPage';
import { SettingsShell } from './SettingsShell';
import { searchSettings } from '../features/settings/settingsIndex';
import { settingsNav, personalNav } from '../features/settings/settingsSections';

const ALL_MODS = { player: true, dj: true, listenElsewhere: true, connections: true };

interface Args {
  role: Role;
  /** the section shown; null on the phone's list */
  section: string | null;
  /** what the search field starts with */
  query?: string;
  updateAvailable?: boolean;
  content?: ReactNode;
  /** the frame's heading when it is not the section's (a module page names the module) */
  heading?: string;
  breadcrumb?: SettingsBreadcrumb | null;
}

function UnifiedSettings({ role, section, query = '', updateAvailable = false, content = null, heading, breadcrumb = null }: Args) {
  const [q, setQ] = useState(query);
  const personal = personalNav(ALL_MODS);
  const server = settingsNav(role);
  const hits = searchSettings(q, {
    personal,
    server,
    canCare: role !== 'listener',
    autotaggerOn: true,
    booksOn: false,
  });
  const label = heading ?? [...personal, ...server].find((s) => s.value === section)?.label ?? null;
  const railProps = {
    query: q,
    onQueryChange: setQ,
    hits,
    current: section,
    updateAvailable,
    onBack: noop,
    onNavigate: noop,
  };
  return (
    <SettingsShell
      view={section ? 'section' : 'list'}
      heading={label}
      breadcrumb={breadcrumb}
      rail={<SettingsRail variant="rail" {...railProps} />}
      phoneList={<SettingsRail variant="list" {...railProps} />}
      footer={
        <AccountFooter
          name="Robin"
          email="robin@example.com"
          role={role}
          dot={identityDot({ owner: role === 'owner', updateAvailable })}
          onNavigate={noop}
          onSignOut={noop}
        />
      }
    >
      {content}
    </SettingsShell>
  );
}

const moduleRow = (slug: string, id: string, name: string, on: boolean, hasPage: boolean, summary?: string): ModuleRowView =>
  ({ slug, name, ...(summary ? { summary } : {}), state: on ? 'On' : 'Off', on, control: hasPage ? 'page' : 'switch', link: moduleLink({ id, slug, name, on, hasPage }) });
const MODULE_ROWS: ModuleRowView[] = [
  moduleRow('player', 'player', 'Player', true, true, '512 MB memory · 260 MB disk'),
  moduleRow('autotagger', 'autotagger', 'Autotagger', true, false),
  moduleRow('dj', 'dj', 'DJ', true, false),
  moduleRow('lidarr', 'lidarr', 'Lidarr', false, true, 'Get missing albums'),
  moduleRow('listen-elsewhere', 'listen-links', 'Listen elsewhere', true, false),
  moduleRow('music-connections', 'mc', 'Music Connections', true, false),
  moduleRow('playlists', 'playlists', 'Playlists', true, false),
];
const MODULE_META: Record<string, string> = {
  autotagger: '4 runs · 1,230 decisions',
  dj: '8,200 of 15,380 tracks analysed',
  'listen-elsewhere': '240 albums · 88 artists',
  'music-connections': '2 connections · 410 items',
  playlists: '6 playlists · 3 people',
};

const noop = () => undefined;

const integrations = (
  <IntegrationsView
    settings={{ contactString: 'robin@example.com', discogsTokenSet: true, discogsTokenHint: 'a1b2', acoustidKeySet: false, acoustidKeyHint: null, fingerprintingEnabled: false }}
    contact="robin@example.com"
    onContact={noop}
    onSaveContact={noop}
    onSetSecret={noop}
    onForgetSecret={noop}
    onFingerprinting={noop}
    onLinkDiscogs={noop}
    linking={{ queued: true }}
  />
);

const modules = <>
  <ModulesListView rows={MODULE_ROWS} switchFor={(slug) => { const r = MODULE_ROWS.find((x) => x.slug === slug)!; return <ModuleSwitchView name={r.name} on={r.on} meta={MODULE_META[slug] ?? null} onSwitch={() => undefined} />; }} />
  {integrations}
</>;

/** Settings › Modules › Lidarr: breadcrumb Modules / Lidarr, Module group, Connection and Library. */
const lidarrPage = <>
  <SettingsGroup title="Module"><ModuleSwitchView layout="row" name="Lidarr" on meta="2 getting" onSwitch={noop} /></SettingsGroup>
  <LidarrSettingsForm view={LIDARR_VIEW} draft={draftOf(LIDARR_VIEW)} tested={null} error={null} onChange={noop} onTest={noop} onSave={noop} onDisconnect={noop} rootCheck={{ reach: 'writable', path: '/data/music/_Inbox', mountPath: '/data/music', error: null }} />
</>;
/** Lidarr off: its page holds the Module group alone. */
const lidarrOff = <>
  <SettingsGroup title="Module"><ModuleSwitchView layout="row" name="Lidarr" on={false} onSwitch={noop} /></SettingsGroup>
  <LidarrSettingsForm view={{ ...LIDARR_VIEW, enabled: false }} draft={draftOf(LIDARR_VIEW)} tested={null} error={null} onChange={noop} onTest={noop} onSave={noop} onDisconnect={noop} />
</>;
const lidarrCrumb: SettingsBreadcrumb = { parentLabel: 'Modules', parentTo: '/settings/modules', currentLabel: 'Lidarr' };

const day = (days: number) => new Date(Date.UTC(2026, 10, 16) - days * 86_400_000).toISOString();
const PEOPLE: UserView[] = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Robin', email: 'robin@example.com', role: 'owner', status: 'active', createdAt: day(200), lastSeenAt: day(0), password: true, twoFactor: true, passkeys: 1, oidc: false, isSelf: true },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Kim', email: 'kim@example.com', role: 'editor', status: 'active', createdAt: day(30), lastSeenAt: day(2), password: true, twoFactor: false, passkeys: 0, oidc: true, isSelf: false },
];
const LINKS: InviteView[] = [
  { id: '00000000-0000-4000-8000-000000000010', purpose: 'invite', email: 'sam@example.com', role: 'listener', userId: null, createdAt: day(1), expiresAt: day(-6), expired: false, createdBy: 'Robin' },
];
const OIDC: OidcSettingsResponse = {
  settings: { name: 'Pocket ID', issuer: 'https://auth.example.com', clientId: 'tagave', secretSet: true, enabled: true, joinEnabled: true, joinGroup: 'music', updatedAt: day(10) },
  redirectUri: 'https://music.example.com/api/auth/callback/oidc',
  active: true,
  secretUnreadable: false,
};
const userActions = { onRole: noop, onToggleDisabled: noop, onResetSignIn: noop, onRemove: noop };
const people = <>
  <PeopleGroup>{PEOPLE.map((u) => <UserRow key={u.id} user={u} actions={userActions} service="Pocket ID" />)}</PeopleGroup>
  <InviteGroup email="" role="listener" onEmail={noop} onRole={noop} onInvite={noop} />
  <OpenLinksGroup>{LINKS.map((i) => <PendingLinkRow key={i.id} invite={i} onRevoke={noop} />)}</OpenLinksGroup>
  <SignInServiceForm view={OIDC} draft={draftFrom(OIDC)} onChange={noop} onTest={noop} onSave={noop} />
</>;

const updates = <>
  <SettingsGroup title="Running now" after={<RunningNow app={APP_BUILD} workers={[WORKER_SAME, WORKER_OLD]} updating={false} now={Date.parse('2026-11-04T12:00:00Z')} />} />
  <UpdateChecksView feed={FEED} url="" onUrl={noop} onEnabled={noop} onSaveUrl={noop} onCheck={noop} />
</>;

const GB = 1024 ** 3;
const STORAGE: StorageOverview = {
  checkedAt: '2026-11-04T08:00:00.000Z',
  database: { totalBytes: 2 * GB, categories: [
    { key: 'library', label: 'Library', description: 'Albums, tracks and their files', bytes: 1.2 * GB, tables: [{ name: 'files', bytes: 0.8 * GB }] },
    { key: 'jobs', label: 'Background work', description: 'Queued and finished jobs', bytes: 0.3 * GB, tables: [{ name: 'job', bytes: 0.3 * GB }] },
  ] },
  folders: [
    { key: 'cache', label: 'Cache', path: '/cache', bytes: 3 * GB, files: 48211, exists: true, truncated: false, error: null },
    { key: 'backups', label: 'Backups', path: '/backups', bytes: 5 * GB, files: 12, exists: true, truncated: false, error: null },
  ],
  disk: {
    status: 'pass', warnPct: 85, failPct: 95, checkedAt: '2026-11-04T08:00:00.000Z',
    filesystems: [{ totalBytes: 100 * GB, usedBytes: 40 * GB, freeBytes: 60 * GB, usedPct: 40, status: 'pass', paths: [{ key: 'backups', label: 'Backups', path: '/backups' }, { key: 'cache', label: 'Cache', path: '/cache' }] }],
    unmeasured: [{ key: 'database', label: 'Database', path: null, reason: 'Postgres runs in its own container' }],
  },
};
const status = <>
  <SystemStatusView
    data={{ ok: true, checkedAt: '2026-11-04T08:00:00.000Z', checks: [
      { id: 'database', title: 'Database', status: 'pass', detail: 'Postgres 17' },
      { id: 'contact', title: 'Contact', status: 'warn', detail: 'Not set', remediation: 'Set it in Settings › Modules › Integrations.' },
    ] }}
    onRecheck={noop}
  />
  <StorageView
    data={STORAGE}
    onRefresh={noop}
    cleanup={<TagChangeCleanupView scope="archived" onScope={noop} preview={{ scope: 'archived', plans: 3, bytes: 4 * 1024 * 1024, revertible: { plans: 1, bytes: 1024 * 1024 } }} onRun={noop} />}
  />
</>;
const at = '2026-11-01T10:00:00.000Z';
const root = (over: Partial<ScanRoot>): ScanRoot => ({
  id: '11111111-1111-4111-8111-111111111111', libraryId: '22222222-2222-4222-8222-222222222222', path: '/music', displayName: 'Music',
  writable: true, enabled: true, pollIntervalS: 21600, validationStatus: 'ok', validationMessage: null, probeWritable: true,
  lastScanAt: at, lastStatus: 'done', albumsFound: 1204, tracksFound: 14873, folderLink: 'smb://192.0.2.10/music/', createdAt: at, updatedAt: at, ...over,
});
const ROOTS: ScanRoot[] = [
  root({}),
  root({ id: '33333333-3333-4333-8333-333333333333', path: '/archive', displayName: 'Archive', writable: false, probeWritable: false, folderLink: null, albumsFound: 88, tracksFound: 901 }),
];
const NAMING: NamingView = {
  rules: { folder: '{albumartist}/{year} {album}', file: '{disc}{track:02} {title}', special: [{ when: 'compilation', folder: 'Compilations/{album}' }], leaveAlone: ['_Unsorted'] },
  saved: true,
  detected: null,
  examples: [{ albumId: '44444444-4444-4444-8444-444444444444', from: 'Robin/Songs/01.flac', to: 'Robin/2019 Songs/01 Morning.flac' }],
  problems: {},
};
const POOL: DropPoolView = {
  enabled: true, scanRootId: ROOTS[0]!.id, dirPath: '_Inbox', path: '/music/_Inbox', hostPath: null,
  roots: [{ id: ROOTS[0]!.id, path: '/music' }], counts: { waiting: 1, inbox: 3, imported: 42, skipped: 0 }, problem: null, state: 'ready',
};
const libraryView = (defaultTab: 'folders' | 'naming' | 'drop-pool' = 'folders') => (
  <LibraryTabsView
    defaultTab={defaultTab}
    folders={<MusicFoldersView roots={ROOTS} onUpdate={() => Promise.resolve(null)} onScan={noop} onCheck={noop} onRemove={noop} onAdd={() => true} />}
    naming={<NamingSettingsView view={NAMING} onSave={noop} />}
    dropPool={<><DropPoolSettingsView view={POOL} onPut={noop} /><DeletingView mode="mark" trashAvailable onChange={noop} /></>}
  />
);
const library = libraryView('folders');
const tagWriting = (
  <TagWritingView
    enabled
    writable={['/music']}
    policy={{ preset: 'canonical_ids_and_fill', id3Version: '2.3', multiValueSeparator: '; ' }}
    separator=" / "
    onWrites={noop}
    onPolicy={noop}
    onSeparator={noop}
    onSaveSeparator={noop}
    policyStatus={{ state: 'saved' }}
    canEditFolders
    editFolders={<LinkButton variant="secondary" size="sm" to="/settings/library">Edit</LinkButton>}
  />
);
const followRules = (
  <FollowRulesView
    rules={{ includePrimary: ['Album', 'EP'], excludeSecondary: ['Live', 'Remix'], autoFollowMinAlbums: 2 }}
    autoFollow={3}
    onRules={noop}
    onAutoFollow={noop}
    onSaveAutoFollow={noop}
  />
);

const meta = {
  title: 'Settings/Server',
  component: UnifiedSettings,
  tags: ['!autodocs'],
  args: { role: 'owner', section: 'modules' },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Unified Settings drilldown: dedicated 240px rail (Personal + role-gated Server), cross-scope search with module sub-pages & Autotagger Library care cross-link, inline breadcrumbs, and spacious cardless 2-column hairline groups.',
      },
    },
  },
} satisfies Meta<typeof UnifiedSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

/** tags inline on each story: the indexer reads them statically */
const phone = { globals: { viewport: { value: 'phone' } } } satisfies Story;

/** Every section, Modules open with Integrations under the list. */
export const Owner: Story = { tags: ['viewport-1440'], args: { role: 'owner', section: 'modules', content: modules } };
/** Editor: Personal + Tag writing and Follow rules under Server. */
export const Editor: Story = { tags: ['viewport-1440'], args: { role: 'editor', section: 'tag-writing', content: tagWriting } };
/** Cross-scope search: `drop` finds Library (Drop pool) AND Lidarr sub-page (Use the drop pool). */
export const SearchHit: Story = { name: 'Search hit', tags: ['viewport-1440'], args: { role: 'owner', section: 'library', query: 'drop', content: library } };
/** Cross-scope search: `autotagger` surfaces Modules + quiet `Open in Library care ↗` link. */
export const SearchAutotaggerCrossLink: Story = { name: 'Search, Autotagger cross-link', tags: ['viewport-1440'], args: { role: 'owner', section: 'modules', query: 'autotagger', content: modules } };
export const NoMatch: Story = { name: 'No match', tags: ['viewport-1440'], args: { role: 'owner', section: 'library', query: 'zzz' } };
/** The owner's update dot sits flush right on Updates and on Robin's avatar. */
export const UpdateOnUpdates: Story = { name: 'Update on Updates', tags: ['viewport-1440'], args: { role: 'owner', section: 'updates', updateAvailable: true, content: updates } };

/** Library: sub-tabbed Folders, Naming, and Drop pool & Deleting. */
export const Library: Story = { tags: ['viewport-1440'], args: { role: 'owner', section: 'library', content: library } };
export const LibraryNaming: Story = { name: 'Library, Naming', tags: ['viewport-1440'], args: { role: 'owner', section: 'library', content: libraryView('naming') } };
export const LibraryDropPool: Story = { name: 'Library, Drop pool & Deleting', tags: ['viewport-1440'], args: { role: 'owner', section: 'library', content: libraryView('drop-pool') } };
/** Tag writing: Tag writes Off and On, policy choices, dirty-only separator Save. */
export const TagWriting: Story = { name: 'Tag writing', tags: ['viewport-1440'], args: { role: 'owner', section: 'tag-writing', content: tagWriting } };
/** Follow rules: Include, Exclude, dirty-only Auto-follow Save. */
export const FollowRules: Story = { name: 'Follow rules', tags: ['viewport-1440'], args: { role: 'editor', section: 'follow-rules', content: followRules } };

/** People: People, Invite, Open links, Sign-in service. */
export const People: Story = { tags: ['viewport-1440'], args: { role: 'owner', section: 'people', content: people } };
/** Settings › Modules › Lidarr: inline `Modules / Lidarr` breadcrumb + Module, Connection, Library. */
export const ModulePage: Story = { name: 'Module page', tags: ['viewport-1440'], args: { role: 'owner', section: 'modules', heading: 'Lidarr', breadcrumb: lidarrCrumb, content: lidarrPage } };
/** Lidarr off: Module group alone with breadcrumb. */
export const ModulePageOff: Story = { name: 'Module page, off', tags: ['viewport-1440'], args: { role: 'owner', section: 'modules', heading: 'Lidarr', breadcrumb: lidarrCrumb, content: lidarrOff } };
/** Updates: Running now, Update checks. */
export const Updates: Story = { tags: ['viewport-1440'], args: { role: 'owner', section: 'updates', content: updates } };
/** Status: System status, Storage, Database, Folders, Free space, Tag change cleanup. */
export const Status: Story = { tags: ['viewport-1440'], args: { role: 'owner', section: 'status', content: status } };

export const PhoneOwner: Story = { ...phone, name: 'Phone, owner', tags: ['phone'], args: { role: 'owner', section: null } };
export const PhoneEditor: Story = { ...phone, name: 'Phone, editor', tags: ['phone'], args: { role: 'editor', section: null } };
export const PhoneSearchHit: Story = { ...phone, name: 'Phone, search hit', tags: ['phone'], args: { role: 'owner', section: null, query: 'drop' } };
export const PhoneNoMatch: Story = { ...phone, name: 'Phone, no match', tags: ['phone'], args: { role: 'owner', section: null, query: 'zzz' } };
export const PhoneUpdateOnUpdates: Story = { ...phone, name: 'Phone, update on Updates', tags: ['phone'], args: { role: 'owner', section: null, updateAvailable: true } };
export const PhoneLibrary: Story = { ...phone, name: 'Phone, Library', tags: ['phone'], args: { role: 'owner', section: 'library', content: library } };
export const PhoneTagWriting: Story = { ...phone, name: 'Phone, Tag writing', tags: ['phone'], args: { role: 'owner', section: 'tag-writing', content: tagWriting } };
export const PhoneFollowRules: Story = { ...phone, name: 'Phone, Follow rules', tags: ['phone'], args: { role: 'editor', section: 'follow-rules', content: followRules } };
export const PhoneModules: Story = { ...phone, name: 'Phone, Modules', tags: ['phone'], args: { role: 'owner', section: 'modules', content: modules } };
export const PhonePeople: Story = { ...phone, name: 'Phone, People', tags: ['phone'], args: { role: 'owner', section: 'people', content: people } };
export const PhoneModulePage: Story = { ...phone, name: 'Phone, module page', tags: ['phone'], args: { role: 'owner', section: 'modules', heading: 'Lidarr', breadcrumb: lidarrCrumb, content: lidarrPage } };
export const PhoneUpdates: Story = { ...phone, name: 'Phone, Updates', tags: ['phone'], args: { role: 'owner', section: 'updates', content: updates } };
export const PhoneStatus: Story = { ...phone, name: 'Phone, Status', tags: ['phone'], args: { role: 'owner', section: 'status', content: status } };

const statusMusicShare = (
  <SystemStatusView
    data={{ ok: true, checkedAt: '2026-11-04T08:00:00.000Z', checks: [{ id: 'database', title: 'Database', status: 'pass', detail: 'Postgres 17' }] }}
    onRecheck={noop}
    musicBoot={{ layout: 'direct', codes: ['nofail_missing', 'soft_mount'] }}
  />
);
const openMusicShareHelp: Story['play'] = async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  await userEvent.click(await canvas.findByRole('button', { name: 'Help: Music share at boot' }));
  await userEvent.click(await canvas.findByRole('button', { name: 'Help: Music share mount' }));
  await expect(await canvas.findByText(/x-systemd\.automount/)).toBeVisible();
};
export const StatusMusicShare: Story = { name: 'Status, music share at boot', tags: ['viewport-1440'], args: { role: 'owner', section: 'status', content: statusMusicShare }, play: openMusicShareHelp };
export const PhoneStatusMusicShare: Story = { ...phone, name: 'Phone, Status, music share at boot', tags: ['phone'], args: { role: 'owner', section: 'status', content: statusMusicShare }, play: openMusicShareHelp };
