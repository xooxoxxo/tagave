import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { setCurrentRole } from '../lib/auth/usePermissions';
import { CollectionRow, type CollectionItem } from '../features/collection/CollectionPage';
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
