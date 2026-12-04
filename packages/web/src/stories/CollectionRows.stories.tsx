import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { setCurrentRole } from '../lib/auth/usePermissions';
import { CollectionRow, GetSelectedBar, PocketRecords, ScanButton, canGetViaLidarrNow, type CollectionItem } from '../features/collection/CollectionPage';
import { EmptyState, PageShell } from '../ui/primitives';
import { PocketStatusLine } from '../lib/offline/PocketStatusLine';
import type { PocketRow } from '../lib/offline/pocketDb';
import type { PocketStatus } from '../lib/offline/pocketSync';
import { groupCopies } from '../features/collection/collectionGroups';
import { COVER_SRC } from './fixtures';
import styles from '../features/collection/CollectionPage.module.css';

const base: CollectionItem = {
  id: 'c0000000-0000-4000-8000-000000000001',
  discogsReleaseId: 1001,
  folderName: 'Uncategorized',
  format: 'Vinyl',
  thumbUrl: COVER_SRC,
  mappingState: 'auto',
  basicInfo: { title: 'Yellow & Green', artists: ['Baroness'], year: 2012 },
  localAlbums: [],
  discogsUrl: 'https://www.discogs.com/release/1001',
  pushState: 'synced',
  copies: 1,
  duplicateOf: null,
  source: { label: 'Discogs', relayed: false },
};

const own = base;
const relayed: CollectionItem = {
  ...base,
  id: 'c0000000-0000-4000-8000-000000000002',
  discogsReleaseId: 1002,
  folderName: null,
  format: 'CD',
  basicInfo: { title: 'Field Recordings', artists: ['Robin'], year: 2019 },
  discogsUrl: 'https://www.discogs.com/release/1002',
  source: { label: 'Discogs via Music ID', relayed: true },
};
const relayedOnDisk: CollectionItem = {
  ...relayed,
  id: 'c0000000-0000-4000-8000-000000000003',
  discogsReleaseId: 1003,
  format: 'Vinyl',
  basicInfo: { title: 'Blue Rooms', artists: ['Robin'], year: 2021 },
  localAlbums: [{ id: 'a0000000-0000-4000-8000-000000000003', title: 'Blue Rooms', artist: 'Robin', year: 2021, trackCount: 9, coverUrl: COVER_SRC }],
};

/** Rows of the Physical collection with a query client for their actions; nothing is fetched. */
function Rows({ items, children }: { items: CollectionItem[]; children?: ReactNode }) {
  const [client] = useState(() => {
    setCurrentRole('owner');
    return new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchOnMount: false } } });
  });
  return (
    <QueryClientProvider client={client}>
      <ul className={styles.list}>
        {groupCopies(items).map((g) => <CollectionRow key={g.lead.id} group={g} view="active" libraryId="l0000000-0000-4000-8000-000000000001" />)}
      </ul>
      {children}
    </QueryClientProvider>
  );
}

const meta = {
  title: 'Pages/Collection › Records',
  component: Rows,
  args: { items: [own, relayed, relayedOnDisk] },
  parameters: {
    docs: {
      description: {
        component: 'Rows of the Physical collection. A record from a linked app names where it comes from (Discogs via Music ID) and is changed in that app, so its menu has no removal. A record tagave’s own Discogs collection also holds is listed once, as tagave’s own.',
      },
    },
  },
  decorators: [(Story) => <div style={{ maxWidth: 850, padding: 24 }}><Story /></div>],
} satisfies Meta<typeof Rows>;
export default meta;
type Story = StoryObj<typeof meta>;

export const OwnAndRelayed: Story = { name: 'Discogs and Discogs via Music ID' };
export const Phone: Story = { name: 'Phone width', tags: ['phone'], globals: { viewport: { value: 'phone' } } };

/* ---------- Shelf without files (Record Store Mode) ---------- */

const shelf: CollectionItem[] = [
  { ...base, id: 'c0000000-0000-4000-8000-000000000011', discogsReleaseId: null, releaseGroupId: 'g0000000-0000-4000-8000-000000000011', mappingState: 'manual',
    basicInfo: { title: 'Purple', artists: ['Baroness'], year: 2015 }, format: '2×Vinyl', shelfLocation: 'A2', discogsUrl: null,
    source: { label: 'tagave', relayed: false, local: true }, lidarr: null },
  { ...base, id: 'c0000000-0000-4000-8000-000000000012', discogsReleaseId: 1012, releaseGroupId: 'g0000000-0000-4000-8000-000000000012',
    basicInfo: { title: 'Kid A', artists: ['Radiohead'], year: 2000 }, format: 'CD', shelfLocation: 'B3', mediaCondition: 'Near Mint (NM or M-)',
    lidarr: { state: 'downloading', progress: 45 } },
  { ...base, id: 'c0000000-0000-4000-8000-000000000013', discogsReleaseId: 1013, releaseGroupId: 'g0000000-0000-4000-8000-000000000013',
    basicInfo: { title: 'Tago Mago', artists: ['Can'], year: 1971 }, format: 'Vinyl', lidarr: { state: 'not_found', progress: null } },
  { ...base, id: 'c0000000-0000-4000-8000-000000000014', discogsReleaseId: 1014, releaseGroupId: 'g0000000-0000-4000-8000-000000000014',
    basicInfo: { title: 'Zuckerzeit', artists: ['Cluster'], year: 1974 }, format: 'Vinyl', shelfLocation: 'Crate 7', lidarr: { state: 'wanted', progress: null } },
];

/** Shelf without files as the owner sees it with Lidarr on: select, Get via Lidarr, status dots. */
function ShelfRows({ items }: { items: CollectionItem[] }) {
  const [client] = useState(() => {
    setCurrentRole('owner');
    return new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchOnMount: false } } });
  });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set(['c0000000-0000-4000-8000-000000000011']));
  const groups = groupCopies(items);
  return (
    <QueryClientProvider client={client}>
      <GetSelectedBar
        selected={items.filter((i) => selected.has(i.id))}
        gettable={items.filter(canGetViaLidarrNow)}
        pending={false}
        onSelectAll={(all) => setSelected(new Set(all ? items.filter(canGetViaLidarrNow).map((i) => i.id) : []))}
        onGet={() => undefined}
      />
      <ul className={styles.list}>
        {groups.map((g) => (
          <CollectionRow key={g.lead.id} group={g} view="physical_only" libraryId="l0000000-0000-4000-8000-000000000001"
            onEdit={() => undefined}
            lidarr={{
              canGet: true,
              selected: selected.has(g.lead.id),
              selectable: canGetViaLidarrNow(g.lead),
              onSelect: (on) => setSelected((prev) => { const next = new Set(prev); if (on) next.add(g.lead.id); else next.delete(g.lead.id); return next; }),
              pending: false,
              onGet: () => undefined,
            }} />
        ))}
      </ul>
    </QueryClientProvider>
  );
}

export const ShelfWithoutFiles: Story = {
  name: 'Shelf without files · Desktop, Get via Lidarr',
  tags: ['shot-viewport', 'viewport-1280'],
  render: () => <ShelfRows items={shelf} />,
};
export const ShelfWithoutFilesPhone: Story = {
  name: 'Shelf without files · Phone',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  render: () => <ShelfRows items={shelf} />,
};

/* ---------- Offline: the records in the pocket index ---------- */

const pocketRow = (id: string, title: string, artist: string, formatLabel: string | null, shelfLocation: string | null, hasLocal: boolean): PocketRow => ({
  key: `l1:${id}`, libraryId: 'l1', id, kind: 'physical', bucket: 0, title, artist, year: null, releaseGroupId: null, quality: null,
  formatLabel, shelfLocation, barcode: null, lookup: [], hasLocal, search: `${title} ${artist}`.toLowerCase(),
});
const pocketRows: PocketRow[] = [
  pocketRow('p1', 'OK Computer', 'Radiohead', 'Vinyl', 'B3', true),
  pocketRow('p2', 'Kid A', 'Radiohead', 'CD', 'B3', false),
  pocketRow('p3', 'Purple', 'Baroness', '2×Vinyl', null, false),
  pocketRow('p4', 'Tago Mago', 'Can', null, 'Crate 7', true),
  // a shelf larger than one page: 50 shown, then Show more
  ...Array.from({ length: 60 }, (_, n) => pocketRow(`q${n}`, `Field Recording ${n + 1}`, 'Robin', n % 3 ? 'Vinyl' : 'CD', n % 4 ? `Crate ${n % 9}` : null, n % 5 === 0)),
];
const offlineStatus: PocketStatus = {
  enabled: true, online: false, syncedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  counts: { albums: 812, physical: 4, wantlist: 12 }, syncing: false, libraryId: 'l1', userId: 'u1', complete: true, snapshot: 'u1:s',
};

function OfflineRecords() {
  return (
    <>
      <PocketStatusLine status={offlineStatus} />
      <PocketRecords records={pocketRows} />
    </>
  );
}

export const OfflineDesktop: Story = { name: 'Offline, pocket index · Desktop', tags: ['shot-viewport', 'viewport-1280'], render: () => <OfflineRecords /> };
export const OfflineDesktopDark: Story = { name: 'Offline, pocket index · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' }, render: () => <OfflineRecords /> };
export const OfflinePhone: Story = { name: 'Offline, pocket index · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, render: () => <OfflineRecords /> };
export const OfflinePhoneDark: Story = { name: 'Offline, pocket index · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' }, render: () => <OfflineRecords /> };

/* ---------- A listener: Scan without the care actions ---------- */

function ListenerPage({ narrow, empty }: { narrow: boolean; empty: boolean }) {
  return (
    <PageShell title="Physical collection" alignActionsWithTitle actions={empty ? undefined : <ScanButton narrow={narrow} onClick={() => undefined} />}>
      {empty
        ? <EmptyState title="No records yet" action={<div className={styles.emptyActions}><ScanButton narrow={false} onClick={() => undefined} /></div>} />
        : <PocketRecords records={pocketRows.slice(0, 4)} />}
    </PageShell>
  );
}

export const ListenerDesktop: Story = { name: 'Listener, Scan · Desktop', tags: ['shot-viewport', 'viewport-1280'], render: () => <ListenerPage narrow={false} empty={false} /> };
export const ListenerDesktopDark: Story = { name: 'Listener, Scan · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' }, render: () => <ListenerPage narrow={false} empty={false} /> };
export const ListenerPhone: Story = { name: 'Listener, Scan · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, render: () => <ListenerPage narrow empty={false} /> };
export const ListenerPhoneDark: Story = { name: 'Listener, Scan · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' }, render: () => <ListenerPage narrow empty={false} /> };
export const ListenerEmptyDesktop: Story = { name: 'Listener, no records · Desktop', tags: ['shot-viewport', 'viewport-1280'], render: () => <ListenerPage narrow={false} empty /> };
export const ListenerEmptyDesktopDark: Story = { name: 'Listener, no records · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' }, render: () => <ListenerPage narrow={false} empty /> };
export const ListenerEmptyPhone: Story = { name: 'Listener, no records · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, render: () => <ListenerPage narrow={false} empty /> };
export const ListenerEmptyPhoneDark: Story = { name: 'Listener, no records · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' }, render: () => <ListenerPage narrow={false} empty /> };
