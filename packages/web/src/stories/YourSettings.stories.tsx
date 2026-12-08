/**
 * Unified Settings — Personal sections (Account & security, Appearance,
 * Listening) rendered inside the dedicated 240px Settings rail + spacious
 * cardless editorial canvas. Built on pure views only: nothing asks the server.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ListeningHistoryView, ListeningView, Role, ThemeChoice } from '@tagave/shared';
import { AccountFooter } from '../app/shell/AccountFooter';
import { SettingsRail } from '../features/settings/SettingsRail';
import { ThemeGallery } from '../ui/themes/ThemePicker';
import { ThemeGroup } from '../ui/themes/ThemeSetting';
import { AccountView } from '../features/settings/SettingsAccountPage';
import { SecurityView } from '../features/settings/SettingsSecurityPage';
import { OidcLinkRow } from '../features/settings/users/OidcLinkSection';
import type { SecurityStatus } from '../features/settings/securityModel';
import { TERMINALS_KEY } from '../features/settings/useSecurity';
import { ListeningSettingsView } from '../features/settings/SettingsListeningPage';
import { PlayerServerRow } from '../features/settings/SettingsPage';
import { SettingsShell } from './SettingsShell';
import { AppearanceSectionView } from '../features/settings/AppearanceSection';
import { searchSettings } from '../features/settings/settingsIndex';
import { settingsNav, personalNav, type PersonalModules } from '../features/settings/settingsSections';

const noop = () => undefined;
const at = (min: number) => new Date(Date.UTC(2026, 9, 16, 19, 30) - min * 60_000).toISOString();
/** "Last sent 3 min ago" is counted from the real clock: a fixed date would read a day older each day. */
const recent = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const NONE: PersonalModules = { player: false, dj: false, listenElsewhere: false, connections: false };
const ALL: PersonalModules = { player: true, dj: true, listenElsewhere: true, connections: true };

const listening: ListeningView = {
  playerInstalled: true,
  account: { kind: 'bundled', username: 'robin', phonePassword: true, serverScrobbles: false, state: 'active', lastError: null, serverAddress: 'https://music.example.com' },
  lastfmAvailable: true,
  services: [
    { service: 'lastfm', connected: true, accountName: 'robin-fm', connectedAt: at(9000), lastOkAt: recent(3), lastError: null, lastErrorAt: null, pending: 0, loves: true },
    { service: 'listenbrainz', connected: false, accountName: null, connectedAt: null, lastOkAt: null, lastError: null, lastErrorAt: null, pending: 0, loves: false },
  ],
  lastPollAt: at(1),
  pollError: null,
};

const history: ListeningHistoryView = {
  plays: [
    { id: 'p1', title: 'Flamenco Sketches', artist: 'Miles Davis', album: 'Kind of Blue', localAlbumId: 'a', startedAt: at(3), source: 'web', scrobbles: true, scrobbled: [{ service: 'lastfm', status: 'sent', error: null }] },
    { id: 'p2', title: 'Teen Town', artist: 'Weather Report', album: 'Heavy Weather', localAlbumId: 'b', startedAt: at(600), source: 'server', scrobbles: true, scrobbled: [{ service: 'lastfm', status: 'sent', error: null }] },
  ],
  listens: [],
};

/** The toolbar's mode (data-theme on <html>). */
function useStoryDark(): boolean {
  return useSyncExternalStore((cb) => {
    const mo = new MutationObserver(cb);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, () => document.documentElement.getAttribute('data-theme') === 'dark');
}

/** Appearance with the theme gallery on local state (no saving). */
function Appearance() {
  const dark = useStoryDark();
  const [choice, setChoice] = useState<ThemeChoice>({ theme: 'classic', custom: null });
  return <AppearanceSectionView theme={<ThemeGroup><ThemeGallery choice={choice} dark={dark} onPick={(theme) => setChoice((c) => ({ ...c, theme }))} /></ThemeGroup>} />;
}

const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';
const security = (over: Partial<SecurityStatus> = {}): SecurityStatus => ({
  config: { publicUrl: 'http://localhost:6006', passkeysAvailable: true },
  password: { set: true, changedAt: at(40000) },
  twoFactor: { enabled: false, backupCodesLeft: null },
  passkeys: [],
  trustedDevices: [],
  ...over,
});
const protectedAccount = security({
  twoFactor: { enabled: true, backupCodesLeft: 7 },
  passkeys: [
    { id: 'pk1', name: '1Password', aaguid: 'bada5566-a7aa-401f-bd96-45619a55120d', deviceType: 'multiDevice', backedUp: true, transports: ['internal'], createdAt: at(10000) },
    { id: 'pk2', name: 'YubiKey 5C', aaguid: 'cb69481e-8ff7-4039-93ec-0a2729a154a8', deviceType: 'singleDevice', backedUp: false, transports: ['usb'], createdAt: at(30000) },
  ],
  trustedDevices: [
    { id: 'd1', userAgent: SAFARI, ipAddress: '192.0.2.4', createdAt: at(20000), lastUsedAt: at(5), expiresAt: new Date(Date.UTC(2026, 11, 16)).toISOString(), current: true },
    { id: 'd2', userAgent: FIREFOX, ipAddress: null, createdAt: at(30000), lastUsedAt: at(2000), expiresAt: new Date(Date.UTC(2026, 11, 2)).toISOString(), current: false },
  ],
});

/** Account & security: merged Profile (+ Authentik) and Sign-in protection groups. */
function Account({ draft = 'Robin', status = protectedAccount, securityOnly = false }: { draft?: string; status?: SecurityStatus; securityOnly?: boolean }) {
  const [client] = useState(() => {
    // no terminals signed in: the Trusted devices group as before; nothing fetched
    const c = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    c.setQueryData(TERMINALS_KEY, []);
    return c;
  });
  const [name, setName] = useState(draft);
  return <QueryClientProvider client={client}>
    {!securityOnly && (
      <AccountView
        name="Robin"
        email="robin@example.com"
        role="owner"
        draft={name}
        onDraft={setName}
        onSave={noop}
        onReset={() => setName('Robin')}
        pending={false}
        state={null}
        detail={null}
        oidc={<OidcLinkRow view={{ name: 'Authentik', linked: true, linkedAt: at(9000), canUnlink: true }} onLink={noop} onUnlink={noop} />}
      />
    )}
    <SecurityView data={status} email="robin@example.com" />
  </QueryClientProvider>;
}

interface Args {
  role?: Role;
  modules: PersonalModules;
  /** the section shown; null on the phone's list */
  section: string | null;
  heading?: string;
  content?: ReactNode;
}

function PersonalSettings({ role = 'listener', modules, section, heading, content = null }: Args) {
  const [query, setQuery] = useState('');
  const current = section === 'custom-theme' ? 'appearance' : section;
  const personal = personalNav(modules);
  const server = settingsNav(role);
  const hits = searchSettings(query, { personal, server, canCare: role !== 'listener', autotaggerOn: true });
  const label = heading ?? personal.find((s) => s.value === section)?.label ?? null;
  const railProps = {
    query,
    onQueryChange: setQuery,
    hits,
    current,
    onBack: noop,
    onNavigate: noop,
  };
  return (
    <SettingsShell
      view={section ? 'section' : 'list'}
      heading={label}
      rail={<SettingsRail variant="rail" {...railProps} />}
      phoneList={<SettingsRail variant="list" {...railProps} />}
      footer={<AccountFooter name="Robin" email="robin@example.com" role={role} dot={null} onNavigate={noop} onSignOut={noop} />}
    >
      {content}
    </SettingsShell>
  );
}

const meta = {
  title: 'Settings/Your settings',
  component: PersonalSettings,
  tags: ['!autodocs'],
  args: { role: 'listener', modules: NONE, section: 'appearance' },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Unified Settings: Personal sections inside the dedicated 240px Settings rail and spacious cardless editorial canvas. Listeners see Personal sections only (no Server heading).',
      },
    },
  },
} satisfies Meta<typeof PersonalSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

/** tags inline on each story: the indexer reads them statically */
const phone = { globals: { viewport: { value: 'phone' } } } satisfies Story;

/** Listener: Account & security and Appearance only (no Server heading). */
export const Listener: Story = { tags: ['viewport-1440'], args: { role: 'listener', modules: NONE, section: 'appearance', content: <Appearance /> } };
/** The owner's Listening, with every personal module on and the link to Player server. */
export const EveryModuleOn: Story = {
  name: 'Every module on',
  tags: ['viewport-1440'],
  args: {
    role: 'owner',
    modules: ALL,
    section: 'listening',
    content: <><ListeningSettingsView data={listening} history={history} lastfmReturn={null} onConnectLastfm={noop} onConnectListenbrainz={noop} onDisconnect={noop} onSetPhonePassword={noop} onClearPhonePassword={noop} onSaveOwnAccount={noop} onRemoveOwnAccount={noop} /><PlayerServerRow /></>,
  },
};
/** Appearance: Theme, Sidebar, Search bar, Albums, Artists, Player. */
export const AppearanceSection: Story = { name: 'Appearance', tags: ['viewport-1440'], args: { role: 'owner', modules: ALL, section: 'appearance', content: <Appearance /> } };

/** Account & security: Profile, Authentik, and Security with authenticator off. */
export const AccountSection: Story = { name: 'Account', tags: ['viewport-1440'], args: { role: 'owner', modules: ALL, section: 'account', content: <Account status={security()} /> } };
/** A new name typed: dirty-only 32px Save bar appears cleanly under Profile. */
export const AccountNameChanged: Story = { name: 'Account, name changed', tags: ['viewport-1440'], args: { role: 'owner', modules: ALL, section: 'account', content: <Account draft="Robin Doe" status={security()} /> } };
/** Security: authenticator on, 7 backup codes left, two trusted devices. */
export const SecuritySection: Story = { name: 'Security', tags: ['viewport-1440'], args: { role: 'owner', modules: ALL, section: 'account', content: <Account securityOnly /> } };

export const PhoneListener: Story = { ...phone, name: 'Phone, listener', tags: ['phone'], args: { role: 'listener', modules: NONE, section: null } };
export const PhoneEveryModuleOn: Story = { ...phone, name: 'Phone, every module on', tags: ['phone'], args: { role: 'owner', modules: ALL, section: null } };
export const PhoneAppearance: Story = { ...phone, name: 'Phone, Appearance', tags: ['phone'], args: { role: 'owner', modules: ALL, section: 'appearance', content: <Appearance /> } };
export const PhoneAccount: Story = { ...phone, name: 'Phone, Account', tags: ['phone'], args: { role: 'owner', modules: ALL, section: 'account', content: <Account status={security()} /> } };
export const PhoneAccountNameChanged: Story = { ...phone, name: 'Phone, Account, name changed', tags: ['phone'], args: { role: 'owner', modules: ALL, section: 'account', content: <Account draft="Robin Doe" status={security()} /> } };
export const PhoneSecurity: Story = { ...phone, name: 'Phone, Security', tags: ['phone'], args: { role: 'owner', modules: ALL, section: 'account', content: <Account securityOnly /> } };
