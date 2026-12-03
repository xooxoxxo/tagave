/**
 * Artist Page `Credits` tab stories (Living Liner §3.3):
 * Shows the calm hairline `Discography | Credits (N)` tab bar on ArtistNameFirst
 * with role-group filter chips and chronological credited album rows.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CreditRoleGroupView, PersonCreditsResponse } from '@tagave/shared';
import { ArtistNameFirst } from '../features/artists/ArtistNameFirst';
import artistStyles from '../features/artists/ArtistPage.module.css';
import { PersonCreditsView } from '../features/artists/PersonCreditsTab';
import type { ArtistDetail } from '../features/artists/useArtists';
import { shelves as shelvesOf } from '../features/artists/artistPageView';
import { PlayerBarView } from '../features/player/PlayerBar';
import { PageShell } from '../ui/primitives';
import { COVERS } from './adaptiveCovers';
import { DesktopFrame, OWNER } from './DesktopFrame';

const noop = () => undefined;

const ARTIST: ArtistDetail = {
  id: 'art-ng',
  mbid: '40e4471a-39f7-4c93-b7c1-8d2c6a9216d3',
  discogsId: 50535,
  name: 'Nigel Godrich',
  sortName: 'Godrich, Nigel',
  disambiguation: 'English record producer and audio engineer',
  type: 'Person',
  country: 'GB',
  beginDate: '1971',
  endDate: null,
  aliases: [],
  bio: {
    source: 'wikipedia',
    license: 'CC BY-SA 4.0',
    text: 'Nigel Timothy Godrich is an English record producer, recording engineer, and musician best known for his long-standing work with Radiohead, Beck, and Atoms for Peace.',
    url: 'https://en.wikipedia.org/wiki/Nigel_Godrich',
    title: 'Nigel Godrich',
    fetchedAt: '2026-12-01T00:00:00Z',
  },
  enrichedAt: '2026-12-01T00:00:00Z',
  enrichError: null,
  links: { musicbrainz: 'https://musicbrainz.org/artist/40e4471a-39f7-4c93-b7c1-8d2c6a9216d3' },
  canEnrich: true,
  followed: true,
  albums: [
    { key: 'al-1', localAlbumId: 'al-1', releaseGroupId: 'rg-1', title: 'Amok', year: 2013, primaryType: 'Album', ownership: 'digital', trackCount: 9, coverUrl: COVERS.mono.src, matchedBy: 'credit' },
  ],
  owned: { albums: 1, tracks: 9 },
};

const CREDITS: PersonCreditsResponse = {
  artist: { id: 'art-ng', name: 'Nigel Godrich', country: 'GB', type: 'Person' },
  countsByRoleGroup: { producer: 5, mixing: 4, engineer: 3 },
  total: 5,
  items: [
    { albumId: 'alb-1', releaseGroupId: 'rg-1', title: 'A Moon Shaped Pool', artistCredit: 'Radiohead', year: 2016, coverUrl: COVERS.mono.src, roles: ['Producer', 'Mixing'], roleGroups: ['producer', 'mixing'], trackCount: 11 },
    { albumId: 'alb-2', releaseGroupId: 'rg-2', title: 'In Rainbows', artistCredit: 'Radiohead', year: 2007, coverUrl: COVERS.redblack.src, roles: ['Producer', 'Mixing', 'Engineer'], roleGroups: ['producer', 'mixing', 'engineer'], trackCount: 10 },
    { albumId: 'alb-3', releaseGroupId: 'rg-3', title: 'Sea Change', artistCredit: 'Beck', year: 2002, coverUrl: COVERS.pastel.src, roles: ['Producer', 'Mixing'], roleGroups: ['producer', 'mixing'], trackCount: 12 },
    { albumId: 'alb-4', releaseGroupId: 'rg-4', title: 'Kid A', artistCredit: 'Radiohead', year: 2000, coverUrl: COVERS.moody.src, roles: ['Producer', 'Engineer'], roleGroups: ['producer', 'engineer'], trackCount: 10 },
    { albumId: 'alb-5', releaseGroupId: 'rg-5', title: 'OK Computer', artistCredit: 'Radiohead', year: 1997, coverUrl: COVERS.bright.src, roles: ['Producer', 'Engineer', 'Mixing'], roleGroups: ['producer', 'engineer', 'mixing'], trackCount: 12 },
  ],
};

function ArtistCreditsStory() {
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: { enabled: false, staleTime: Infinity, retry: false }, mutations: { retry: false } },
  }));
  const [tab, setTab] = useState<'discography' | 'credits'>('credits');
  const [role, setRole] = useState<CreditRoleGroupView | null>(null);
  const nameRef = useRef<HTMLHeadingElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const filteredData: PersonCreditsResponse = role
    ? { ...CREDITS, items: CREDITS.items.filter((i) => i.roleGroups.includes(role)) }
    : CREDITS;

  const dock = (
    <PlayerBarView
      title="Weird Fishes / Arpeggi"
      artist="Radiohead"
      album="In Rainbows"
      coverUrl={COVERS.redblack.src}
      status="paused"
      position={120}
      duration={318}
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
    <QueryClientProvider client={client}>
      <DesktopFrame dock={dock} person={OWNER} pathname="/artists">
        <PageShell bare>
          <div className={artistStyles.page} data-artist-flow="" data-artist-layout="name">
            <ArtistNameFirst
              artist={ARTIST}
              shelves={shelvesOf(ARTIST.albums)}
              details="done"
              maintenance={false}
              nameRef={nameRef}
              endRef={endRef}
              follow={{ pending: false, toggle: noop }}
              enrich={{ pending: false, run: noop }}
              onReleaseTypes={noop}
              reopening={false}
              canFollow
              sections={[]}
              active={null}
              goTo={noop}
              creditsTab={{
                total: CREDITS.total,
                active: tab,
                onSelectTab: setTab,
                content: (
                  <PersonCreditsView
                    data={filteredData}
                    activeRole={role}
                    onSelectRole={setRole}
                  />
                ),
              }}
            />
          </div>
        </PageShell>
      </DesktopFrame>
    </QueryClientProvider>
  );
}

const meta = {
  title: 'Pages/Artist › Credits Tab',
  component: ArtistCreditsStory,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Artist page hairline Discography and Credits tab bar (shown only when credit rows exist), flat role-group filter chips, and chronological credited album rows.',
      },
    },
  },
} satisfies Meta<typeof ArtistCreditsStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopCreditsTab: Story = {
  name: 'Desktop 1280',
  tags: ['viewport-1280', 'shot-full'],
};

export const PhoneCreditsTab: Story = {
  name: 'Phone 390',
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
};
