/**
 * The Listening ledger (`/listening`, ledger direction B "Cover shelf", revised):
 * desktop 1280 and 1440, phone 390, the timeline sheet open on each, and an
 * empty window. The story harness runs each one in Light and Dark.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { ListeningLedgerTimelineItem, ListeningLedgerView } from '@tagave/shared';
import { ListeningLedgerPageView } from '../features/listening/ListeningLedgerPage';
import { PlayerBarView } from '../features/player/PlayerBar';
import { PHONE_QUERY, useMediaQuery } from '../lib/hooks/useMediaQuery';
import { COVERS, COVER_KEYS } from './adaptiveCovers';
import { DesktopFrame, OWNER } from './DesktopFrame';

const noop = () => undefined;
const cover = (i: number) => COVERS[COVER_KEYS[i % COVER_KEYS.length]!].src;

const ALBUMS: Array<[title: string, artist: string, plays: number, minutes: number]> = [
  ['Salt Archive', 'Mira Holloway', 38, 162],
  ['Northern Ledger', 'The Quiet Hours', 31, 141],
  ['Paper Satellites', 'Ines Varga', 27, 118],
  ['Low Season', 'Tomas Reik Trio', 24, 104],
  ['Coastline Studies', 'Juno Park', 22, 96],
  ['Small Rooms', 'Otto Lind', 19, 88],
  ['Night Ferry', 'Lena Okafor', 17, 74],
  ['Second Light', 'Pale Orchard', 15, 69],
  ['Harbour Songs', 'Ada Brenner', 13, 58],
  ['Mono Field', 'Kestrel Sound', 11, 48],
  ['Weather Report for One', 'Ines Varga', 10, 41],
  ['Quiet Machines', 'North Pier', 9, 37],
];

const at = (day: number, h: number, m: number) => new Date(2026, 11, day, h, m).toISOString();
const ROWS: Array<[day: number, h: number, m: number, title: string, artist: string, album: number, kind: ListeningLedgerTimelineItem['kind'], format: string | null]> = [
  [3, 21, 42, 'Undertow', 'Mira Holloway', 0, 'album_listen', 'digital'],
  [3, 21, 6, 'Glass Stairs', 'Ines Varga', 2, 'play', null],
  [3, 20, 51, 'Harbour Line', 'Juno Park', 4, 'play', null],
  [3, 18, 30, 'Low Season', 'Tomas Reik Trio', 3, 'manual_listen', 'Vinyl'],
  [3, 8, 12, 'Morning Static', 'The Quiet Hours', 1, 'play', null],
  [2, 23, 15, 'Small Rooms', 'Otto Lind', 5, 'album_listen', 'digital'],
  [2, 22, 2, 'Lantern Room', 'Lena Okafor', 6, 'play', null],
  [2, 19, 47, 'Fold', 'Pale Orchard', 7, 'play', null],
  [1, 12, 40, 'A Long Way Round', 'Ada Brenner', 8, 'manual_listen', 'CD'],
  [1, 9, 5, 'Signal Path', 'Kestrel Sound', 9, 'play', null],
];

const timelineItems: ListeningLedgerTimelineItem[] = ROWS.map(([day, h, m, title, artist, album, kind, format], i) => ({
  id: `e${i}`, kind, occurredAt: at(day, h, m), title, artist, album: ALBUMS[album]![0], localAlbumId: kind === 'manual_listen' ? null : `a${album}`,
  coverUrl: cover(album), durationMs: 240_000, tracksHeard: kind === 'album_listen' ? 9 : null, tracksTotal: kind === 'album_listen' ? 9 : null, format, source: 'web',
}));

const YEARS: number[] = [];
for (let y = 1962; y <= 2025; y++) YEARS.push(y);

const FULL: ListeningLedgerView = {
  window: 'month',
  libraryId: null,
  availableYears: [2026, 2025, 2024, 2023],
  summary: { totalPlays: 412, totalMinutes: 1284, uniqueAlbums: 63, uniqueArtists: 41, firstTimeAlbums: 18, rediscoveredAlbums: 9 },
  topAlbums: ALBUMS.map(([title, artistCredit, plays, minutes], i) => ({ id: `a${i}`, title, artistCredit, year: 2000 + i, coverUrl: cover(i), plays, minutes })),
  topArtists: [
    ['Mira Holloway', 44, 190], ['The Quiet Hours', 31, 141], ['Ines Varga', 29, 128], ['Tomas Reik Trio', 24, 104],
    ['Ada Brenner', 22, 96], ['Juno Park', 19, 82], ['Otto Lind', 14, 61], ['Pale Orchard', 11, 48],
  ].map(([name, plays, minutes], i) => ({ id: `ar${i}`, name: name as string, plays: plays as number, minutes: minutes as number })),
  topLabels: [
    ['Fernhill Records', 58, 240], ['Quiet Tide', 41, 178], ['Lattice', 33, 141], ['North Pier', 27, 117],
    ['Kestrel Sound', 22, 96], ['Harbour Press', 18, 77], ['Low Light', 13, 55], ['Mono Field', 11, 48],
  ].map(([name, plays, minutes], i) => ({ id: `l${i}`, name: name as string, plays: plays as number, minutes: minutes as number })),
  releaseYearHistogram: YEARS.map((year) => ({ year, count: (year * 7919) % 5 === 0 ? 0 : ((year * 31) % 5) })),
  timeline: [{ date: '2026-12-03', items: timelineItems }],
  nextCursor: 'more',
};

/** Today in every story: the day headings read the same next year (no year added to December 2026). */
const STORY_NOW = new Date(2026, 11, 4, 12, 0);

/** Three rows: the failed Show more and its Try again sit inside a phone's screen. */
const SHORT: ListeningLedgerView = { ...FULL, timeline: [{ date: '2026-12-03', items: timelineItems.slice(0, 3) }] };

const ZERO: ListeningLedgerView = {
  window: 'month', libraryId: null, availableYears: [],
  summary: { totalPlays: 0, totalMinutes: 0, uniqueAlbums: 0, uniqueArtists: 0, firstTimeAlbums: 0, rediscoveredAlbums: 0 },
  topAlbums: [], topArtists: [], topLabels: [], releaseYearHistogram: [], timeline: [], nextCursor: null,
};

function LedgerStory({ data, open: initialOpen = false, busy = false, moreError = false }: { data: ListeningLedgerView; open?: boolean; busy?: boolean; moreError?: boolean }) {
  const [window, setWindow] = useState('month');
  const [open, setOpen] = useState(initialOpen);
  const phone = useMediaQuery(PHONE_QUERY);
  const dock = (
    <PlayerBarView
      title="Undertow" artist="Mira Holloway" album="Salt Archive" coverUrl={cover(0)}
      status="paused" position={48} duration={251} volume={0.8} canPrevious canNext empty={false}
      onToggle={noop} onPrevious={noop} onNext={noop} onSeek={noop} onVolume={noop} onRetry={noop} onQueue={noop}
    />
  );
  return (
    <DesktopFrame dock={dock} person={OWNER} pathname="/listening">
      <ListeningLedgerPageView
        data={data}
        window={window}
        onWindowChange={setWindow}
        timelineOpen={open}
        onTimelineOpenChange={setOpen}
        hasMore={!!data.nextCursor}
        loadingMore={false}
        onShowMore={noop}
        sheetSide={phone ? 'bottom' : 'right'}
        busy={busy}
        moreError={moreError}
        now={STORY_NOW}
      />
    </DesktopFrame>
  );
}

const meta = {
  title: 'Pages/Listening ledger',
  component: LedgerStory,
  args: { data: FULL },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Listening (/listening), each person’s own: the window (This month, This year, All time, a year), six headline numbers on hairlines, Top albums as a cover shelf, Top artists and Top labels as ranked tables, Release years as a slim strip. The timeline opens in a sheet from the Timeline pill (?view=timeline). An empty window shows its zeros and None.',
      },
    },
  },
} satisfies Meta<typeof LedgerStory>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop1280: Story = { name: 'Desktop 1280', tags: ['viewport-1280', 'shot-full'] };
export const Desktop1440: Story = { name: 'Desktop 1440', tags: ['viewport-1440', 'shot-full'] };
export const Phone390: Story = { name: 'Phone 390', tags: ['phone', 'shot-full'], globals: { viewport: { value: 'phone' } } };
export const TimelineDesktop: Story = { name: 'Timeline, desktop 1440', tags: ['viewport-1440'], args: { open: true } };
export const TimelinePhone: Story = { name: 'Timeline, phone 390', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { open: true } };
export const EmptyDesktop: Story = { name: 'Empty window, desktop 1280', tags: ['viewport-1280', 'shot-full'], args: { data: ZERO } };
export const EmptyPhone: Story = { name: 'Empty window, phone 390', tags: ['phone', 'shot-full'], globals: { viewport: { value: 'phone' } }, args: { data: ZERO } };
export const SwitchingWindow: Story = { name: 'Switching the window, desktop 1280', tags: ['viewport-1280'], args: { busy: true } };
export const ShowMoreFailed: Story = { name: 'Timeline, Show more failed, phone 390', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { data: SHORT, open: true, moreError: true } };
