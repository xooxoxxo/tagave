import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { DjMixesWellItem, DjMixesWellView, QueueTrack } from '@tagave/shared';
import { PageShell } from '../ui/primitives';
import { DjHead, DjUnavailable, DjView } from '../features/player/dj/DjView';
import { MixesWellDrawer } from '../features/player/dj/MixesWellDrawer';
import type { PhoneSheetTab } from '../features/player/dj/DjPortraitLayout';
import { FX_DEFAULTS, cloneFx } from '../features/player/deckFx';
import type { DeckView } from '../features/player/djDecks';

const peaks = (seed: number) => Array.from({ length: 900 }, (_, i) => {
  if (i < 15 || i > 870) return 0.02;
  const beat = (i % 15) < 2 ? 0.35 : 0;
  return Math.min(1, 0.45 + 0.25 * Math.sin(i / (40 + seed * 7)) + beat);
});

const deck = (o: Partial<DeckView>): DeckView => ({
  uid: 'q1', trackId: 't1', title: 'Grid One', artist: 'Metro Nome', album: 'Grid Works', coverUrl: null, durationSec: 214, bpm: 120, firstBeatSec: 1.5, bpmConfidence: 0.95, camelotKey: null,
  rate: 1, sync: false, playing: true, loading: false, cue: 1.5, peaks: peaks(1), fx: cloneFx(FX_DEFAULTS), ...o,
});

const handlers = () => ({ onToggle() {}, onCue() {}, onSync() {}, onPitch() {}, onSeek() {}, onFilter() {}, onBand() {}, onKill() {}, onEcho() {} });

const A = deck({ camelotKey: '8A', fx: { ...cloneFx(FX_DEFAULTS), filter: -0.35, eq: { low: 0, mid: 3, high: 0 } } });
const B = deck({
  uid: 'q2', trackId: 't2', title: 'Near Tempo', camelotKey: '9A', artist: 'Clock Ward', album: 'Near Tempo EP', durationSec: 248, bpm: 123, rate: 0.9756, sync: true, peaks: peaks(3),
  fx: { ...cloneFx(FX_DEFAULTS), kills: { low: true, mid: false, high: false }, echo: { timeSec: 0.375, feedback: 0.35, mix: 0.3 } },
});

const track = (id: string, title: string, artist: string): QueueTrack => ({
  localTrackId: id, discNo: 1, trackNo: 1, title, artist, album: title, albumArtist: artist, durationMs: 360_000,
  container: 'flac', codec: 'flac', lossless: true, mime: 'audio/flac', available: true, reason: null,
  albumId: `al-${id}`, coverUrl: null, artists: [], year: null,
});
const item = (id: string, title: string, artist: string, camelotKey: string | null, bpm: number, keyMatch: DjMixesWellItem['keyMatch']): DjMixesWellItem => ({
  track: track(id, title, artist), bpm, camelotKey, keyMatch, tempo: 'same',
});
const MIXES: DjMixesWellView = {
  source: { localTrackId: 't1', bpm: 120, camelotKey: '8A' },
  items: [
    item('m1', 'Harbour Line', 'Juno Park', '8A', 120, 'same'),
    item('m2', 'Glass Stairs', 'Ines Varga', '9A', 121.2, 'adjacent'),
    item('m3', 'Slow Current', 'Otto Lind', '7A', 119.4, 'adjacent'),
    item('m4', 'Lantern Room', 'Lena Okafor', '8B', 120, 'relative'),
    item('m5', 'Overpass', 'Kei Nakamura', '8A', 122.1, 'same'),
    item('m6', 'Fold', 'Pale Orchard', null, 118, null),
  ],
};

function Screen({ x = 0.35, auto = false, a = A, b = B, mixes = false, sheet }: { x?: number; auto?: boolean; a?: DeckView; b?: DeckView; mixes?: boolean; sheet?: PhoneSheetTab }) {
  const [value, setValue] = useState(x);
  const [on, setOn] = useState(auto);
  const heard = value > 0.5 ? 1 : 0;
  return (
    <PageShell hero={<DjHead auto={on} onAuto={setOn} onClose={() => undefined} />}>
      <DjView
        state={{ x: value, heard, decks: [a, b] }} position={(i) => (i === 0 ? 81 : 12.4)} deck={handlers} onCrossfader={setValue}
        mixesWell={mixes ? <MixesWellDrawer view={MIXES} freeDeck={heard === 0 ? 'B' : 'A'} onLoad={() => undefined} onPlayNext={() => undefined} /> : undefined}
        mixesWellInfo={mixes ? { count: MIXES.items.length, camelotKey: MIXES.source.camelotKey, bpm: MIXES.source.bpm } : undefined}
        defaultSheet={sheet}
      />
    </PageShell>
  );
}

const meta = {
  title: 'Components/DJ',
  component: Screen,
  parameters: { layout: 'fullscreen', docs: { description: { component: 'The DJ view (the dj module\'s Advanced mode): two decks (cover, names, the tempo heard, the waveform with downbeats, Play, Cue, Sync, Pitch, Filter, EQ with kills, Echo), the crossfader, the queue. Auto mix Off/On in the header. On a phone: the heard deck on top, the other as a cue strip, the crossfader, and a sheet with EQ and Mixes well.' } } },
} satisfies Meta<typeof Screen>;
export default meta;
type Story = StoryObj<typeof meta>;

export const BothPlaying: Story = {};
export const Phone: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } } };
/** A phone, 390 × 844: the heard deck, the cue strip, the crossfader, the sheet closed. */
export const PhoneSheetClosed: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { mixes: true } };
export const PhoneSheetEq: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { mixes: true, sheet: 'eq' } };
export const PhoneSheetMixesWell: Story = { tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { mixes: true, sheet: 'mixes' } };
export const AutoMixOn: Story = { args: { auto: true, x: 0.62 } };
export const OneDeckEmpty: Story = { args: { x: 0, b: deck({ uid: null, trackId: null, title: '', artist: '', playing: false, peaks: null, bpm: null }) } };
export const BeingMeasured: Story = { args: { b: deck({ uid: 'q3', title: 'Far Tempo', artist: 'Fast Hands', playing: false, peaks: [], bpm: null, firstBeatSec: null }) } };
export const NotOnThisDevice: Story = {
  render: () => <PageShell hero={<DjHead onClose={() => undefined} />}><DjUnavailable value="Not on this device" /></PageShell>,
};
