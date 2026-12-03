import type { Meta, StoryObj } from '@storybook/react-vite';
import type { AlbumFilterCounts, AlbumsQuery, SavedView } from '@tagave/shared';
import { FilterRail } from '../features/albums/FilterRail';

const FACETS: AlbumFilterCounts = {
  total: 412,
  states: [
    { value: 'matched', count: 380 },
    { value: 'needs_review', count: 22 },
    { value: 'ignored', count: 10 },
  ],
  formats: [
    { value: 'lossless', count: 364 },
    { value: 'lossy', count: 40 },
    { value: 'mixed', count: 8 },
  ],
  containers: [
    { value: 'flac', count: 350 },
    { value: 'dsf', count: 14 },
    { value: 'mp3', count: 40 },
  ],
  decades: [
    { value: '1960', label: '1960s', count: 42 },
    { value: '1970', label: '1970s', count: 118 },
    { value: '1980', label: '1980s', count: 94 },
    { value: '1990', label: '1990s', count: 88 },
  ],
  genres: [
    { value: 'jazz', label: 'Jazz', count: 164 },
    { value: 'electronic', label: 'Electronic', count: 96 },
    { value: 'ambient', label: 'Ambient', count: 52 },
    { value: 'holiday', label: 'Holiday', count: 11 },
  ],
  labels: [
    { value: 'Blue Note', count: 48 },
    { value: 'ECM Records', count: 36 },
    { value: 'Warp', count: 29 },
  ],
  review: [
    { value: 'reviewed', count: 85 },
    { value: 'unreviewed', count: 327 },
    { value: 'rated', count: 140 },
    { value: 'listened', count: 260 },
  ],
  gaps: [
    { value: 'incomplete_album', count: 7 },
    { value: 'duplicate', count: 12 },
    { value: 'none', count: 393 },
  ],
  owned: [
    { value: 'both', count: 112 },
    { value: 'digital', count: 300 },
  ],
  decided: [
    { value: 'auto_strong', count: 290 },
    { value: 'by_me', count: 90 },
  ],
  liked: [{ value: 'yes', count: 64 }],
  resolutions: [
    { value: 'hi_res', count: 108 },
    { value: 'dsd', count: 14 },
    { value: 'cd', count: 256 },
    { value: 'lossy', count: 40 },
  ],
  releaseTypes: [
    { value: 'Album', count: 340 },
    { value: 'EP', count: 38 },
    { value: 'Live', count: 44 },
    { value: 'Compilation', count: 31 },
    { value: 'Bootleg', count: 5 },
  ],
  countries: [
    { value: 'US', count: 142 },
    { value: 'GB', count: 104 },
    { value: 'JP', count: 58 },
    { value: 'DE', count: 44 },
  ],
  played: [
    { value: 'unplayed', count: 152 },
    { value: 'played', count: 260 },
    { value: 'played_90d', count: 74 },
    { value: 'stale_1y', count: 118 },
  ],
  yearBounds: { min: 1958, max: 2026 },
};

const SAVED_VIEWS: SavedView[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Midnight Hi-Res Jazz',
    query: { resolution: ['hi_res'], genre: ['Jazz'], not_release_type: ['Compilation'] },
    nspSync: true,
    nspFilename: 'midnight-hi-res-jazz-00000000.nsp',
    nspSyncedAt: '2026-12-01T12:00:00.000Z',
    nspError: null,
    createdAt: '2026-11-20T10:00:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Unplayed 70s Pressings',
    query: { played: 'unplayed', year_from: 1970, year_to: 1979 },
    nspSync: false,
    nspFilename: null,
    nspSyncedAt: null,
    nspError: null,
    createdAt: '2026-11-22T10:00:00.000Z',
  },
];

const ACTIVE_QUERY: AlbumsQuery = {
  resolution: ['hi_res'],
  not_release_type: ['Compilation'],
  not_genre: ['Holiday'],
  genre: ['Jazz'],
  year_from: 1970,
  year_to: 1979,
  played: 'unplayed',
};

const noop = () => undefined;

const meta = {
  title: 'Albums/Filter rail',
  component: FilterRail,
  args: {
    query: ACTIVE_QUERY,
    facets: FACETS,
    savedViews: SAVED_VIEWS,
    activeCount: 7,
    onTriState: noop,
    onSet: noop,
    onYearRange: noop,
    onClear: noop,
    onApplyView: noop,
    onSaveView: noop,
    onDeleteView: noop,
    canPlay: true,
    onPlayView: noop,
    onPlayViewNext: noop,
    onDownloadViewNsp: noop,
    nspSyncEnabled: true,
    onToggleViewNspSync: noop,
    curation: false,
    variant: 'rail',
  },
  render: (args) => (
    <div style={{ padding: '16px', background: 'var(--canvas)', minHeight: '100vh' }}>
      <FilterRail {...args} />
    </div>
  ),
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Focus 2.0 three-state album filter rail: Include (+), Exclude (Not with 6px danger dot), compact year range inputs, new Resolution, Release type, Played and Country facets, and playable Saved Views with Navidrome .nsp export and sync.',
      },
    },
  },
} satisfies Meta<typeof FilterRail>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FocusActiveDesktop: Story = {};

export const FocusSheetPhone: Story = {
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  args: { variant: 'sheet' },
};
