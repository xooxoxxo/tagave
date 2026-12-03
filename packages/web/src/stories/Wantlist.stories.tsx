import type { Meta, StoryObj } from '@storybook/react-vite';
import type { WantlistView } from '@tagave/shared';
import { WantlistPanel } from '../features/collection/WantlistSection';

const noop = () => undefined;

const enrichedView: WantlistView = {
  available: true,
  canGetViaLidarr: true,
  suggestions: [
    {
      id: 's1', linkId: 'l1', service: 'review-gatherer', artist: 'Neu!', title: 'Neu! 75',
      releaseGroupId: 'rg-s1', rgMbid: '11111111-1111-4111-8111-111111111111', artistId: 'ar-neu',
      localAlbumId: null, lidarrState: null, lidarrProgress: null,
      reason: 'You rate Neu! and Harmonia highly, and critics rank this one first.',
      score: 8.5, suggestedAt: '2026-10-01T00:00:00.000Z', decision: null, decidedAt: null,
    },
    {
      id: 's2', linkId: 'l1', service: 'review-gatherer', artist: 'Cluster & Eno', title: 'Cluster & Eno',
      releaseGroupId: null, rgMbid: null, artistId: null,
      localAlbumId: null, lidarrState: null, lidarrProgress: null,
      reason: 'Listened to After the Heat eleven times this year.',
      score: null, suggestedAt: '2026-10-01T00:00:00.000Z', decision: null, decidedAt: null,
    },
  ],
  wantlist: [
    {
      id: 'w1', artist: 'Harmonia', title: 'Musik von Harmonia',
      releaseGroupId: 'rg-w1', releaseGroupMbid: '22222222-2222-4222-8222-222222222222',
      discogsReleaseId: 1, dateAdded: '2026-10-03T00:00:00.000Z',
      artistId: 'ar-harmonia', localAlbumId: 'al-harmonia', lidarrState: null, lidarrProgress: null, removable: true,
    },
    {
      id: 'w2', artist: 'Hiroshi Yoshimura', title: 'Music for Nine Post Cards',
      releaseGroupId: null, releaseGroupMbid: '33333333-3333-4333-8333-333333333333',
      discogsReleaseId: null, dateAdded: '2026-11-28T00:00:00.000Z',
      artistId: 'ar-hiroshi', localAlbumId: null, lidarrState: null, lidarrProgress: null, removable: true,
    },
    {
      id: 'w3', artist: 'Hania Rani', title: 'On Ghosts',
      releaseGroupId: 'rg-w3', releaseGroupMbid: '44444444-4444-4444-8444-444444444444',
      discogsReleaseId: null, dateAdded: '2026-11-25T00:00:00.000Z',
      artistId: 'ar-hania', localAlbumId: null, lidarrState: 'downloading', lidarrProgress: 45, removable: true,
    },
    {
      id: 'w4', artist: 'Grouper', title: 'Shade',
      releaseGroupId: 'rg-w4', releaseGroupMbid: '55555555-5555-4555-8555-555555555555',
      discogsReleaseId: null, dateAdded: '2026-11-18T00:00:00.000Z',
      artistId: 'ar-grouper', localAlbumId: null, lidarrState: 'wanted', lidarrProgress: null, removable: true,
    },
    {
      id: 'w5', artist: 'Burial', title: 'Antidawn',
      releaseGroupId: 'rg-w5', releaseGroupMbid: '66666666-6666-4666-8666-666666666666',
      discogsReleaseId: null, dateAdded: '2026-11-14T00:00:00.000Z',
      artistId: 'ar-burial', localAlbumId: null, lidarrState: 'not_found', lidarrProgress: null, removable: true,
    },
  ],
};

const meta = {
  title: 'Pages/Collection › Wantlist',
  component: WantlistPanel,
  args: {
    view: enrichedView,
    listenPlatforms: ['qobuz', 'bandcamp', 'spotify'],
    onDecide: noop,
    onGet: noop,
    onRemove: noop,
  },
  parameters: {
    docs: {
      description: {
        component: 'Wantlist → Lidarr Loop: Porcelain & Dew hairline rows with clickable local album & artist links, quiet 6px status dots (Owned, Downloading X%, Requested, Monitoring, Not found), Listen elsewhere, owner-only Lidarr Get, and ghost Remove for standalone entries.',
      },
    },
  },
  decorators: [(Story) => <div style={{ maxWidth: 960, padding: 24, margin: '0 auto' }}><Story /></div>],
} satisfies Meta<typeof WantlistPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Suggestions: Story = {
  tags: ['viewport-1280', 'shot-full'],
};
export const Phone: Story = {
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
};
export const Deciding: Story = { tags: ['no-shot'], args: { pending: { id: 's1', decision: 'accepted' } } };
export const Refused: Story = {
  tags: ['no-shot'],
  name: 'Refused by the app (403)',
  args: { errors: { s1: 'review-gatherer refused the decision (403): this connection may not send decisions. Re-approve it in Settings › Modules › Music Connections to grant that.' } },
};
export const Gone: Story = {
  tags: ['no-shot'],
  name: 'Gone at the app (404)',
  args: { errors: { s2: 'review-gatherer no longer has this suggestion (404). It will drop off at the next sync.' } },
};
export const Empty: Story = { tags: ['no-shot'], args: { view: { available: true, canGetViaLidarr: false, suggestions: [], wantlist: [] } } };
export const ConnectionsOff: Story = { tags: ['no-shot'], name: 'Music Connections off', args: { view: { ...enrichedView, available: false } } };
