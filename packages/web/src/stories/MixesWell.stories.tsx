import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { DjMixesWellItem, DjMixesWellView, QueueTrack } from '@tagave/shared';
import { PageShell } from '../ui/primitives';
import { DjHead, DjView } from '../features/player/dj/DjView';
import { MixesWellDrawer } from '../features/player/dj/MixesWellDrawer';
import { QueuePanel } from '../features/player/QueuePanel';
import { FX_DEFAULTS, cloneFx } from '../features/player/deckFx';
import type { DeckView } from '../features/player/djDecks';
import type { QueueEntry } from '../features/player/engine';

const track = (id: string, title: string, artist: string): QueueTrack => ({
  localTrackId: id, discNo: 1, trackNo: 1, title, artist, album: title, albumArtist: artist, durationMs: 360_000,
  container: 'flac', codec: 'flac', lossless: true, mime: 'audio/flac', available: true, reason: null,
  albumId: `al-${id}`, coverUrl: null, artists: [], year: null,
});

const item = (id: string, title: string, artist: string, camelotKey: string | null, bpm: number, keyMatch: DjMixesWellItem['keyMatch']): DjMixesWellItem => ({
  track: track(id, title, artist), bpm, camelotKey, keyMatch, tempo: 'same',
});

const VIEW: DjMixesWellView = {
  source: { localTrackId: 'u', bpm: 122, camelotKey: '8A' },
  items: [
    item('m1', 'Harbour Line', 'Juno Park', '8A', 122, 'same'),
    item('m2', 'Glass Stairs', 'Ines Varga', '9A', 121.2, 'adjacent'),
    item('m3', 'Slow Current', 'Otto Lind', '7A', 123.4, 'adjacent'),
    item('m4', 'Lantern Room', 'Lena Okafor', '8B', 122, 'relative'),
    item('m5', 'Overpass', 'Kei Nakamura', '8A', 124.1, 'same'),
    item('m6', 'Fold', 'Pale Orchard', null, 120, null),
  ],
};

const peaks = (seed: number) => Array.from({ length: 900 }, (_, i) => {
  if (i < 15 || i > 870) return 0.02;
  const beat = (i % 15) < 2 ? 0.35 : 0;
  return Math.min(1, 0.45 + 0.25 * Math.sin(i / (40 + seed * 7)) + beat);
});

const deck = (o: Partial<DeckView>): DeckView => ({
  uid: 'q1', trackId: 'u', title: 'Undertow', artist: 'Mira Holloway', album: 'Undertow', coverUrl: null, durationSec: 372, bpm: 122, firstBeatSec: 0.4, bpmConfidence: 0.95, camelotKey: null,
  rate: 1, sync: false, playing: true, loading: false, cue: 0.4, peaks: peaks(1), fx: cloneFx(FX_DEFAULTS), ...o,
});
const A = deck({});
const B = deck({ uid: 'q2', trackId: 'g', title: 'Glass Stairs', artist: 'Ines Varga', album: 'Glass Stairs', bpm: 121, playing: false, peaks: peaks(3) });
const QUEUE: QueueEntry[] = [
  { ...track('u', 'Undertow', 'Mira Holloway'), origin: 'context', uid: 'q1' },
  { ...track('g', 'Glass Stairs', 'Ines Varga'), origin: 'context', uid: 'q2' },
  { ...track('ms', 'Morning Static', 'The Quiet Hours'), origin: 'context', uid: 'q3' },
];
const handlers = () => ({ onToggle() {}, onCue() {}, onSync() {}, onPitch() {}, onSeek() {}, onFilter() {}, onBand() {}, onKill() {}, onEcho() {} });

/** The DJ view with Mixes well's tab open, as DjPage shows it. */
function Screen() {
  const [x, setX] = useState(0.2);
  return (
    <PageShell hero={<DjHead auto={false} onAuto={() => undefined} onClose={() => undefined} />}>
      <DjView
        state={{ x, heard: 0, decks: [A, B] }} position={(i) => (i === 0 ? 81 : 0)} deck={handlers} onCrossfader={setX}
        queue={<QueuePanel tracks={QUEUE} index={0} context={null} tab="next" onTab={() => undefined} onPlay={() => undefined} onMove={() => undefined} onRemove={() => undefined} onClear={() => undefined} history={[]} />}
        mixesWell={<MixesWellDrawer view={VIEW} freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} />}
        defaultPanel="mixes"
      />
    </PageShell>
  );
}

type DrawerArgs = { view?: DjMixesWellView | undefined; loading?: boolean; error?: boolean; freeDeck?: 'A' | 'B' };

/** The list alone, as the phone's sheet shows it. */
function Drawer({ view, loading, error, freeDeck = 'B' }: DrawerArgs) {
  return <MixesWellDrawer view={view} loading={loading} error={error} freeDeck={freeDeck} onLoad={() => undefined} onPlayNext={() => undefined} />;
}

const meta = {
  title: 'Components/DJ Mixes well',
  component: Drawer,
  // Baselines are rendered in the Linux Playwright image (Docker); until they are, these are axe-checked only.
  tags: ['no-shot'],
  parameters: { docs: { description: { component: 'Mixes well: tracks that mix with the heard deck\'s track. Each row: Camelot · BPM, the key relation, title, artist, Load deck <free deck>, Play next. A tab beside Queue on a desktop; the list in the phone\'s sheet.' } } },
} satisfies Meta<typeof Drawer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop1440: Story = { name: 'Desktop 1440', tags: ['viewport-1440'], parameters: { layout: 'fullscreen' }, render: () => <Screen /> };
export const Desktop1280: Story = { name: 'Desktop 1280', tags: ['viewport-1280'], parameters: { layout: 'fullscreen' }, render: () => <Screen /> };
export const Phone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { view: VIEW } };
export const PhoneDeckAFree: Story = { name: 'Phone, deck A free', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { view: VIEW, freeDeck: 'A' } };
export const List: Story = { args: { view: VIEW } };
export const NoneFound: Story = { name: 'None', args: { view: { ...VIEW, items: [] } } };
export const Loading: Story = { args: { view: undefined, loading: true } };
export const NotAvailable: Story = { name: 'Not available', args: { view: undefined, error: true } };
