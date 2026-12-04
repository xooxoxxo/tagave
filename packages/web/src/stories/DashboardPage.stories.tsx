/**
 * Quiet Listener Home (Direction A — Uniform 6-Up Cover Shelves + 2-Column
 * Hairline New from Followed):
 *   - ListenerFullShelves (Desktop 1280 + Phone 390, Light & Dark)
 *   - ListenerEmptyHistory (Desktop 1280, Light & Dark)
 *   - OwnerWithCareAndShelves (Desktop 1280 + Phone 390, Light & Dark)
 *   - VaultShelfOff (Desktop 1280, Light & Dark)
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { HomeView, ListenPlatform } from '@tagave/shared';
import { DashboardView, type HomeCareItem, type HomePlanSummary } from '../features/home/DashboardPage';
import { PlayerBarView } from '../features/player/PlayerBar';
import { COVERS } from './adaptiveCovers';
import { DesktopFrame, OWNER, type FramePerson } from './DesktopFrame';

const noop = () => undefined;

const LISTENER: FramePerson = {
  name: 'Maren Lind',
  email: 'maren@example.com',
  role: 'listener',
  canCare: false,
  hasSettings: true,
  owner: false,
};

const OWNER_PERSON: FramePerson = {
  ...OWNER,
  name: 'Robin',
  taskCount: 12,
};

const FULL_HOME_LISTENER: HomeView = {
  canGetViaLidarr: false,
  jumpBackIn: [
    { id: 'j1', title: 'Promises', artistCredit: 'Floating Points', year: 2021, coverUrl: COVERS.mono.src, lastPlayedAt: '2026-12-02T19:00:00Z' },
    { id: 'j2', title: 'Spaces', artistCredit: 'Nils Frahm', year: 2013, coverUrl: COVERS.pastel.src, lastPlayedAt: '2026-12-01T21:00:00Z' },
    { id: 'j3', title: 'Hejira', artistCredit: 'Joni Mitchell', year: 1976, coverUrl: COVERS.moody.src, lastPlayedAt: '2026-11-30T15:00:00Z' },
    { id: 'j4', title: 'Selected Ambient Works', artistCredit: 'Aphex Twin', year: 1992, coverUrl: COVERS.bright.src, lastPlayedAt: '2026-11-29T11:00:00Z' },
    { id: 'j5', title: 'Laughing Stock', artistCredit: 'Talk Talk', year: 1991, coverUrl: COVERS.redblack.src, lastPlayedAt: '2026-11-27T20:00:00Z' },
    { id: 'j6', title: 'Vespertine', artistCredit: 'Björk', year: 2001, coverUrl: COVERS.mono.src, lastPlayedAt: '2026-11-25T18:00:00Z' },
  ],
  newFromFollowed: [
    {
      releaseGroupId: 'f1', releaseGroupMbid: '11111111-1111-4111-8111-111111111111',
      title: 'Music for Nine Post Cards', artistId: 'ar1', artistName: 'Hiroshi Yoshimura',
      firstReleaseDate: '2026-11-28', primaryType: 'Album', localAlbumId: null, coverUrl: COVERS.mono.src,
      lidarrState: null, lidarrProgress: null, canGetViaLidarr: false,
    },
    {
      releaseGroupId: 'f2', releaseGroupMbid: '22222222-2222-4222-8222-222222222222',
      title: 'Shade', artistId: 'ar2', artistName: 'Grouper',
      firstReleaseDate: '2026-11-18', primaryType: 'Album', localAlbumId: 'al-f2', coverUrl: COVERS.moody.src,
      lidarrState: null, lidarrProgress: null, canGetViaLidarr: false,
    },
    {
      releaseGroupId: 'f3', releaseGroupMbid: '33333333-3333-4333-8333-333333333333',
      title: 'On Ghosts', artistId: 'ar3', artistName: 'Hania Rani',
      firstReleaseDate: '2026-11-25', primaryType: 'Album', localAlbumId: null, coverUrl: COVERS.pastel.src,
      lidarrState: 'downloading', lidarrProgress: 42, canGetViaLidarr: false,
    },
    {
      releaseGroupId: 'f4', releaseGroupMbid: '44444444-4444-4444-8444-444444444444',
      title: 'Antidawn', artistId: 'ar4', artistName: 'Burial',
      firstReleaseDate: '2026-11-14', primaryType: 'Album', localAlbumId: null, coverUrl: COVERS.redblack.src,
      lidarrState: null, lidarrProgress: null, canGetViaLidarr: false,
    },
    {
      releaseGroupId: 'f5', releaseGroupMbid: '55555555-5555-4555-8555-555555555555',
      title: '12', artistId: 'ar5', artistName: 'Ryuichi Sakamoto',
      firstReleaseDate: '2026-11-21', primaryType: 'Album', localAlbumId: null, coverUrl: COVERS.moody.src,
      lidarrState: 'wanted', lidarrProgress: null, canGetViaLidarr: false,
    },
    {
      releaseGroupId: 'f6', releaseGroupMbid: '66666666-6666-4666-8666-666666666666',
      title: 'Nostalghia', artistId: 'ar6', artistName: 'François Couturier',
      firstReleaseDate: '2026-11-10', primaryType: 'Album', localAlbumId: null, coverUrl: COVERS.bright.src,
      lidarrState: null, lidarrProgress: null, canGetViaLidarr: false,
    },
  ],
  recentlyAdded: [
    { id: 'r1', title: 'Music for Airports', artistCredit: 'Brian Eno', year: 1978, coverUrl: COVERS.pastel.src, createdAt: '2026-12-02T10:00:00Z' },
    { id: 'r2', title: 'In a Silent Way', artistCredit: 'Miles Davis', year: 1969, coverUrl: COVERS.moody.src, createdAt: '2026-12-01T10:00:00Z' },
    { id: 'r3', title: 'Clear Language', artistCredit: 'Balmorhea', year: 2017, coverUrl: COVERS.redblack.src, createdAt: '2026-11-30T10:00:00Z' },
    { id: 'r4', title: 'Quiet Harbor', artistCredit: 'Caterina Barbieri', year: 2024, coverUrl: COVERS.mono.src, createdAt: '2026-11-29T10:00:00Z' },
    { id: 'r5', title: 'Blue Hour', artistCredit: 'Ryuichi Sakamoto', year: 2023, coverUrl: COVERS.bright.src, createdAt: '2026-11-28T10:00:00Z' },
    { id: 'r6', title: 'Slow Light', artistCredit: 'Julianna Barwick', year: 2020, coverUrl: COVERS.pastel.src, createdAt: '2026-11-27T10:00:00Z' },
  ],
  fromTheVault: [
    { id: 'v1', title: 'Pink Moon', artistCredit: 'Nick Drake', year: 1972, coverUrl: COVERS.bright.src, reason: 'added_anniversary', caption: 'Added 2 years ago' },
    { id: 'v2', title: 'Astral Weeks', artistCredit: 'Van Morrison', year: 1968, coverUrl: COVERS.pastel.src, reason: 'released_anniversary', caption: 'Released 1968' },
    { id: 'v3', title: 'Spirit of Eden', artistCredit: 'Talk Talk', year: 1988, coverUrl: COVERS.mono.src, reason: 'unplayed', caption: 'Unplayed' },
    { id: 'v4', title: 'Discreet Music', artistCredit: 'Brian Eno', year: 1975, coverUrl: COVERS.moody.src, reason: 'added_anniversary', caption: 'Added 4 years ago' },
    { id: 'v5', title: 'Dummy', artistCredit: 'Portishead', year: 1994, coverUrl: COVERS.redblack.src, reason: 'unplayed', caption: 'Unplayed' },
    { id: 'v6', title: 'Tago Mago', artistCredit: 'Can', year: 1971, coverUrl: COVERS.bright.src, reason: 'released_anniversary', caption: 'Released 1971' },
  ],
};

const FULL_HOME_OWNER: HomeView = {
  ...FULL_HOME_LISTENER,
  canGetViaLidarr: true,
  newFromFollowed: FULL_HOME_LISTENER.newFromFollowed.map((item) => ({
    ...item,
    canGetViaLidarr: item.localAlbumId === null && item.lidarrState === null,
  })),
};

const CARE_ITEMS: HomeCareItem[] = [
  { label: 'Review matches', tab: 'review', count: 4 },
  { label: 'Identify albums', tab: 'identify', count: 2 },
  { label: 'Resolve gaps', tab: 'attention', count: 6 },
];

const PLANS: HomePlanSummary[] = [
  { id: 'p1', name: '1970s Ambient: clean genre tags', status: 'applied' },
  { id: 'p2', name: 'Blue Note reissues: disc numbers', status: 'draft' },
];

interface StoryArgs {
  person: FramePerson;
  home: HomeView;
  showVaultShelf?: boolean;
  canCare?: boolean;
  careItems?: HomeCareItem[];
  plans?: HomePlanSummary[];
  listenPlatforms?: readonly ListenPlatform[];
}

function HomeInFrame({
  person,
  home,
  showVaultShelf = true,
  canCare = false,
  careItems = [],
  plans = [],
  listenPlatforms = ['qobuz', 'bandcamp', 'spotify'],
}: StoryArgs) {
  const dock = (
    <PlayerBarView
      title="Daybreak"
      artist="Nils Frahm"
      album="Spaces"
      coverUrl={COVERS.pastel.src}
      status="paused"
      position={102}
      duration={258}
      volume={0.8}
      canPrevious
      canNext
      empty={false}
      onToggle={noop}
      onPrevious={noop}
      onNext={noop}
      onSeek={noop}
      onVolume={noop}
      onRetry={noop}
      onQueue={noop}
    />
  );
  return (
    <DesktopFrame dock={dock} person={person} pathname="/">
      <DashboardView
        home={home}
        libraryId="lib-1"
        showVaultShelf={showVaultShelf}
        canCare={canCare}
        careItems={careItems}
        plans={plans}
        listenPlatforms={listenPlatforms}
        onGetFollowed={noop}
      />
    </DesktopFrame>
  );
}

const meta = {
  title: 'Pages/Home',
  component: HomeInFrame,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Quiet Listener Home (Direction A: uniform 6-up cover shelves and 2-column hairline New from followed): Jump back in, New from followed artists, Recently added, optional From the vault, and Care below for editors and owners.',
      },
    },
  },
} satisfies Meta<typeof HomeInFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ListenerFullShelves: Story = {
  tags: ['viewport-1280', 'shot-full'],
  args: { person: LISTENER, home: FULL_HOME_LISTENER, showVaultShelf: true, canCare: false },
};

export const ListenerFullShelvesPhone: Story = {
  name: 'Listener Full Shelves (Phone 390)',
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
  args: { person: LISTENER, home: FULL_HOME_LISTENER, showVaultShelf: true, canCare: false },
};

export const ListenerEmptyHistory: Story = {
  tags: ['viewport-1280', 'shot-full'],
  args: {
    person: LISTENER,
    home: { ...FULL_HOME_LISTENER, jumpBackIn: [], newFromFollowed: [] },
    showVaultShelf: true,
    canCare: false,
  },
};

/** Listening history whose albums are no longer local: no Jump back in shelf, a quiet link to the ledger. */
export const ListenerHistoryNoLocalAlbums: Story = {
  tags: ['viewport-1280', 'shot-full'],
  args: {
    person: LISTENER,
    home: { ...FULL_HOME_LISTENER, jumpBackIn: [], newFromFollowed: [], hasListening: true },
    showVaultShelf: true,
    canCare: false,
  },
};

export const ListenerHistoryNoLocalAlbumsPhone: Story = {
  name: 'Listener History No Local Albums (Phone 390)',
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
  args: {
    person: LISTENER,
    home: { ...FULL_HOME_LISTENER, jumpBackIn: [], newFromFollowed: [], hasListening: true },
    showVaultShelf: true,
    canCare: false,
  },
};

export const OwnerWithCareAndShelves: Story = {
  tags: ['viewport-1280', 'shot-full'],
  args: {
    person: OWNER_PERSON,
    home: FULL_HOME_OWNER,
    showVaultShelf: true,
    canCare: true,
    careItems: CARE_ITEMS,
    plans: PLANS,
  },
};

export const OwnerWithCareAndShelvesPhone: Story = {
  name: 'Owner With Care And Shelves (Phone 390)',
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
  args: {
    person: OWNER_PERSON,
    home: FULL_HOME_OWNER,
    showVaultShelf: true,
    canCare: true,
    careItems: CARE_ITEMS,
    plans: PLANS,
  },
};

export const VaultShelfOff: Story = {
  tags: ['viewport-1280', 'shot-full'],
  args: {
    person: LISTENER,
    home: FULL_HOME_LISTENER,
    showVaultShelf: false,
    canCare: false,
  },
};
