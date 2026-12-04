import type { Meta, StoryObj } from '@storybook/react-vite';
import { PocketStatusLine } from '../lib/offline/PocketStatusLine';
import type { PocketStatus } from '../lib/offline/pocketSync';

// pinned, so "Synced 2h ago" reads the same on every run
const NOW = new Date('2026-12-03T12:00:00.000Z');
const SYNCED: PocketStatus = {
  enabled: true, online: false, syncedAt: '2026-12-03T10:00:00.000Z',
  counts: { albums: 27412, physical: 1830, wantlist: 212 }, syncing: false, libraryId: 'lib-1', userId: 'u1', complete: true, snapshot: 'u1:s',
};
const EMPTY: PocketStatus = { ...SYNCED, syncedAt: null, counts: null };
const INCOMPLETE: PocketStatus = { ...SYNCED, complete: false };

const meta = {
  title: 'Shell/Offline pocket index line',
  component: PocketStatusLine,
  args: { status: SYNCED, now: NOW },
  // the top of the page content: the phone's 22px gutters
  decorators: [(Story) => <div style={{ padding: '0 22px' }}><Story /></div>],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'The hairline at the top of the page content while the device is offline: how old the pocket index is, that a sync cut it off (incomplete), or that there is none. Nothing while online.',
      },
    },
  },
} satisfies Meta<typeof PocketStatusLine>;
export default meta;
type Story = StoryObj<typeof meta>;

export const OfflineSyncedDesktop: Story = { name: 'Offline, synced · Desktop', tags: ['shot-viewport', 'viewport-1280'] };
export const OfflineSyncedDesktopDark: Story = { name: 'Offline, synced · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' } };
export const OfflineSyncedPhone: Story = { name: 'Offline, synced · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } } };
export const OfflineSyncedPhoneDark: Story = { name: 'Offline, synced · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' } };
export const OfflineEmptyDesktop: Story = { name: 'Offline, no index · Desktop', tags: ['shot-viewport', 'viewport-1280'], args: { status: EMPTY } };
export const OfflineEmptyDesktopDark: Story = { name: 'Offline, no index · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' }, args: { status: EMPTY } };
export const OfflineEmptyPhone: Story = { name: 'Offline, no index · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { status: EMPTY } };
export const OfflineEmptyPhoneDark: Story = { name: 'Offline, no index · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' }, args: { status: EMPTY } };
export const OfflineIncompleteDesktop: Story = { name: 'Offline, incomplete · Desktop', tags: ['shot-viewport', 'viewport-1280'], args: { status: INCOMPLETE } };
export const OfflineIncompleteDesktopDark: Story = { name: 'Offline, incomplete · Desktop, dark', tags: ['shot-viewport', 'viewport-1280'], globals: { theme: 'dark' }, args: { status: INCOMPLETE } };
export const OfflineIncompletePhone: Story = { name: 'Offline, incomplete · Phone', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { status: INCOMPLETE } };
export const OfflineIncompletePhoneDark: Story = { name: 'Offline, incomplete · Phone, dark', tags: ['phone'], globals: { viewport: { value: 'phone' }, theme: 'dark' }, args: { status: INCOMPLETE } };
