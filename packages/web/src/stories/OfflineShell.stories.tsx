import type { Meta, StoryObj } from '@storybook/react-vite';
import { DesktopFrame, OWNER } from './DesktopFrame';
import { PlayerBarView } from '../features/player/PlayerBar';
import { PocketDownLineView } from '../features/settings/update/UpdateDownScreen';
import { PocketCollectionList } from '../features/collection/CollectionPage';
import { PocketStatusLine } from '../lib/offline/PocketStatusLine';
import { pocketSearchRows } from '../lib/offline/pocketAnswer';
import type { PocketRow } from '../lib/offline/pocketDb';
import type { PocketStatus } from '../lib/offline/pocketSync';
import { PageShell } from '../ui/primitives';
import { COVER_SRC } from './fixtures';
import collection from '../features/collection/CollectionPage.module.css';
import search from '../app/shell/SearchModal.module.css';

const noop = () => undefined;
// pinned, so "Synced 2h ago" reads the same on every run
const NOW = new Date('2026-12-03T12:00:00.000Z');
const STATUS: PocketStatus = {
  enabled: true, online: true, syncedAt: '2026-12-03T10:00:00.000Z',
  counts: { albums: 27412, physical: 1830, wantlist: 212 }, syncing: false, libraryId: 'l1', userId: 'u1', complete: true, snapshot: 'u1:s',
};

const row = (id: string, kind: PocketRow['kind'], title: string, artist: string, extra: Partial<PocketRow> = {}): PocketRow => ({
  key: `l1:${id}`, libraryId: 'l1', id, kind, bucket: 0, title, artist, year: null, releaseGroupId: null, quality: null,
  formatLabel: null, shelfLocation: null, barcode: null, lookup: [], hasLocal: false, search: `${title} ${artist}`.toLowerCase(), ...extra,
});
const RECORDS: PocketRow[] = [
  row('p1', 'physical', 'OK Computer', 'Radiohead', { formatLabel: 'Vinyl', shelfLocation: 'B3', hasLocal: true }),
  row('p2', 'physical', 'Kid A', 'Radiohead', { formatLabel: 'CD', shelfLocation: 'B3' }),
  row('p3', 'physical', 'Purple', 'Baroness', { formatLabel: '2×Vinyl' }),
];
const FOUND: PocketRow[] = [
  row('a1', 'album', 'OK Computer', 'Radiohead', { quality: 'FLAC 24/96' }),
  row('p1', 'physical', 'OK Computer', 'Radiohead', { formatLabel: 'Vinyl', shelfLocation: 'B3' }),
  row('w1', 'want', 'OK Computer OKNOTOK', 'Radiohead'),
];

const dock = (
  <PlayerBarView title="Airbag" artist="Radiohead" album="OK Computer" coverUrl={COVER_SRC} status="paused" position={48} duration={284}
    volume={0.8} canPrevious canNext empty={false} onToggle={noop} onPrevious={noop} onNext={noop} onSeek={noop} onVolume={noop} onRetry={noop} onQueue={noop} />
);

/** The app down (the server out of reach) with a pocket index: the line above the page, no down screen. */
function DownWithPocket() {
  return (
    <DesktopFrame dock={dock} person={OWNER} pathname="/collection" aboveMain={<PocketDownLineView status={STATUS} now={NOW} />}>
      <PageShell title="Physical collection">
        <input type="search" className={`${collection.formInput} ${collection.pocketSearch}`} aria-label="Search records" placeholder="Title or artist" />
        <PocketCollectionList rows={RECORDS} />
      </PageShell>
    </DesktopFrame>
  );
}

/** Search answered from the pocket: SearchModal's own classes, static (the modal needs the router and queries). */
function SearchInPocket() {
  const rows = pocketSearchRows(FOUND);
  return (
    <div className={search.overlay}>
      <div className={search.modal} role="dialog" aria-label="Search your library">
        <div className={search.inputContainer}>
          <svg className={search.searchIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.35-4.35" />
          </svg>
          <input className={search.input} aria-label="Search albums, artists, and songs" defaultValue="ok computer" />
          <div className={search.escHint}>esc</div>
        </div>
        <div className={search.pocketLine}><PocketStatusLine status={{ ...STATUS, online: false }} now={NOW} /></div>
        <div className={search.results} role="listbox" aria-label="Search results">
          <div>
            <div className={search.sectionLabel}>In your pocket</div>
            {rows.map((r, i) => (
              <div key={r.id} role="option" aria-selected={i === 0} className={`${i === 0 ? search.rowSelected : search.row} ${search.pocketRow}`}>
                <span className={search.primary}>{r.primary}</span>
                <span className={search.secondary}>{r.secondary}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: 'Shell/Offline pocket index',
  component: DownWithPocket,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'With a pocket index on the device, the pages answer from it when the server cannot: the down screen gives way to the offline line above the page, and Search lists what is in your pocket (shown, never opened).',
      },
    },
  },
} satisfies Meta<typeof DownWithPocket>;
export default meta;
type Story = StoryObj<typeof meta>;

export const DownDesktop: Story = { name: 'Down, pocket index · Desktop', tags: ['shot-viewport', 'viewport-1280'] };
export const DownDesktopDark: Story = { name: 'Down, pocket index · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' } };
export const DownPhone: Story = { name: 'Down, pocket index · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } } };
export const DownPhoneDark: Story = { name: 'Down, pocket index · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' } };

export const SearchDesktop: Story = { name: 'Search, in your pocket · Desktop', tags: ['shot-viewport', 'viewport-1280'], render: () => <SearchInPocket /> };
export const SearchDesktopDark: Story = { name: 'Search, in your pocket · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' }, render: () => <SearchInPocket /> };
export const SearchPhone: Story = { name: 'Search, in your pocket · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, render: () => <SearchInPocket /> };
export const SearchPhoneDark: Story = { name: 'Search, in your pocket · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' }, render: () => <SearchInPocket /> };
