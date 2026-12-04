import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { BarcodeLookupView } from '@tagave/shared';
import { ScannerSheetView, type ScannerPanelProps } from '../features/collection/BarcodeScannerSheet';
import type { PocketStatus } from '../lib/offline/pocketSync';

const noop = () => undefined;
const CODE = '0724384960650';

// pinned, so "Synced 2h ago" reads the same on every run
const NOW = new Date('2026-12-03T12:00:00.000Z');
const OFFLINE: PocketStatus = {
  enabled: true, online: false, syncedAt: '2026-12-03T10:00:00.000Z',
  counts: { albums: 27412, physical: 1830, wantlist: 212 }, syncing: false, libraryId: 'lib-1', userId: 'u1', complete: true, snapshot: 'u1:s',
};

/** A first sync cut off part way: what is stored still answers "owned", nothing else. */
const INCOMPLETE: PocketStatus = { ...OFFLINE, complete: false };
const NOTHING: BarcodeLookupView = { code: CODE, physical: [], digital: [], candidates: [], remote: { musicbrainz: 'skipped', discogs: 'skipped' } };

const OWNED: BarcodeLookupView = {
  code: CODE,
  physical: [{ itemId: 'c1', title: 'Kid A', artist: 'Radiohead', format: 'Vinyl', shelfLocation: 'B3' }],
  digital: [{ albumId: 'a1', title: 'Kid A', artist: 'Radiohead', quality: 'FLAC 24/96' }],
  candidates: [],
  remote: { musicbrainz: 'skipped', discogs: 'skipped' },
};

const NOT_OWNED: BarcodeLookupView = {
  code: CODE, physical: [], digital: [],
  candidates: [
    {
      source: 'musicbrainz', releaseMbid: 'r1', releaseGroupMbid: 'g1', discogsReleaseId: null, title: 'Kid A', artist: 'Radiohead',
      year: 2000, country: 'GB', format: 'CD', label: 'Parlophone', catalogNumber: null, ownedDigital: false, ownedPhysical: false, inWantlist: false,
    },
    {
      source: 'discogs', releaseMbid: null, releaseGroupMbid: null, discogsReleaseId: 7, title: 'Kid A', artist: 'Radiohead',
      year: 2000, country: 'EU', format: '2×Vinyl', label: 'Parlophone', catalogNumber: null, ownedDigital: false, ownedPhysical: false, inWantlist: true,
    },
  ],
  remote: { musicbrainz: 'ok', discogs: 'ok' },
};

/* ---------- a still of a sleeve's barcode, in place of the camera ---------- */

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
const flip = (bits: string) => [...bits].map((b) => (b === '1' ? '0' : '1')).join('');

/** The EAN-13's modules, 1 for a bar. */
function ean13Modules(code: string): string {
  const d = [...code].map(Number);
  const parity = PARITY[d[0]!]!;
  let out = '101';
  for (let i = 1; i <= 6; i += 1) {
    const l = L[d[i]!]!;
    out += parity[i - 1] === 'L' ? l : [...flip(l)].reverse().join('');
  }
  out += '01010';
  for (let i = 7; i <= 12; i += 1) out += flip(L[d[i]!]!);
  return `${out}101`;
}

function StillSleeve() {
  const modules = ean13Modules(CODE);
  const unit = 2;
  const bars = [...modules].map((m, i) => (m === '1' ? <rect key={i} x={20 + i * unit} y={14} width={unit} height={76} fill="#16202a" /> : null));
  return (
    <svg viewBox="0 0 400 225" preserveAspectRatio="xMidYMid slice" style={{ display: 'block', width: '100%', height: '100%' }} role="img" aria-label="A sleeve's barcode">
      <defs>
        <linearGradient id="still-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3a4550" />
          <stop offset="1" stopColor="#1f272e" />
        </linearGradient>
      </defs>
      <rect width="400" height="225" fill="url(#still-bg)" />
      <g transform="translate(92 54) rotate(-3)">
        <rect width={modules.length * unit + 40} height="118" rx="3" fill="#f4f1ea" />
        {bars}
        <text x={(modules.length * unit + 40) / 2} y="108" textAnchor="middle" fontFamily="ui-monospace, monospace" fontSize="13" letterSpacing="2" fill="#16202a">0 724384 960650</text>
      </g>
    </svg>
  );
}

const BASE: ScannerPanelProps = {
  camera: 'live', stage: <StillSleeve />, locked: null, field: '', onFieldChange: noop, onLookUp: noop, torch: false, onTorch: noop,
  answer: { state: 'scanning' }, status: null, now: NOW, onScanAgain: noop, onAdd: noop, onClose: noop,
};

const STATES: Record<string, Partial<ScannerPanelProps>> = {
  scanning: {},
  owned: { torch: null, locked: CODE, field: CODE, answer: { state: 'answer', view: OWNED, wanted: false, remotePending: false } },
  offlineOwned: { torch: null, locked: CODE, field: CODE, status: OFFLINE, answer: { state: 'answer', view: OWNED, wanted: false, remotePending: false } },
  notOwned: { torch: null, locked: CODE, field: CODE, answer: { state: 'answer', view: NOT_OWNED, wanted: true, remotePending: false } },
  incomplete: {
    torch: null, locked: CODE, field: CODE, status: INCOMPLETE,
    answer: { state: 'answer', view: NOTHING, wanted: false, remotePending: false, incomplete: true },
  },
  // a listener: Scan answers, nothing to add
  readOnly: { torch: null, locked: CODE, field: CODE, add: 'none', answer: { state: 'answer', view: NOT_OWNED, wanted: false, remotePending: false } },
  // offline at a cold start: the answer reads, the add waits for the server
  offlineAddWaiting: { torch: null, locked: CODE, field: CODE, status: OFFLINE, add: 'waiting', answer: { state: 'answer', view: OWNED, wanted: true, remotePending: false } },
  insecure: { camera: 'insecure', stage: undefined, torch: null },
  denied: { camera: 'denied', stage: undefined, torch: null },
};

/** The sheet, open, as the Physical collection page shows it. */
function Scanner({ state, side }: { state: keyof typeof STATES; side: 'bottom' | 'right' }) {
  const [open, setOpen] = useState(true);
  return <ScannerSheetView open={open} onOpenChange={setOpen} side={side} panel={{ ...BASE, ...STATES[state] }} />;
}

const meta = {
  title: 'Record Store/Scanner',
  component: Scanner,
  args: { state: 'scanning', side: 'bottom' },
  argTypes: { state: { control: 'select', options: Object.keys(STATES) } },
  parameters: {
    docs: {
      description: {
        component: 'Scan a barcode: a short camera strip with a lock line, the barcode field and the answer below it, always in view. The same code on two frames locks; the library answers, or the pocket index offline. A sheet from the bottom on a phone, from the right on a desktop. The stories show a still in place of the camera.',
      },
    },
  },
} satisfies Meta<typeof Scanner>;
export default meta;
type Story = StoryObj<typeof meta>;

const phone = { viewport: { value: 'phone' } };
const phoneDark = { viewport: { value: 'phone' }, theme: 'dark' };
const desk = ['shot-viewport', 'viewport-1280'];

export const ScanningPhone: Story = { name: 'Scanning · Phone', tags: ['phone'], globals: phone };
export const ScanningPhoneDark: Story = { name: 'Scanning · Phone, dark', tags: ['phone'], globals: phoneDark };
export const OwnedPhone: Story = { name: 'Owned · Phone', tags: ['phone'], globals: phone, args: { state: 'owned' } };
export const OwnedPhoneDark: Story = { name: 'Owned · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'owned' } };
export const OfflineOwnedPhone: Story = { name: 'Offline owned · Phone', tags: ['phone'], globals: phone, args: { state: 'offlineOwned' } };
export const OfflineOwnedPhoneDark: Story = { name: 'Offline owned · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'offlineOwned' } };
export const NotOwnedPhone: Story = { name: 'Not owned, pressings · Phone', tags: ['phone'], globals: phone, args: { state: 'notOwned' } };
export const NotOwnedPhoneDark: Story = { name: 'Not owned, pressings · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'notOwned' } };
export const InsecurePhone: Story = { name: 'Camera needs https · Phone', tags: ['phone'], globals: phone, args: { state: 'insecure' } };
export const InsecurePhoneDark: Story = { name: 'Camera needs https · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'insecure' } };

export const IncompletePhone: Story = { name: 'Pocket index incomplete · Phone', tags: ['phone'], globals: phone, args: { state: 'incomplete' } };
export const IncompletePhoneDark: Story = { name: 'Pocket index incomplete · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'incomplete' } };
export const ReadOnlyPhone: Story = { name: 'Read-only (listener) · Phone', tags: ['phone'], globals: phone, args: { state: 'readOnly' } };
export const ReadOnlyPhoneDark: Story = { name: 'Read-only (listener) · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'readOnly' } };
export const OfflineAddWaitingPhone: Story = { name: 'Offline, add waits · Phone', tags: ['phone'], globals: phone, args: { state: 'offlineAddWaiting' } };
export const OfflineAddWaitingPhoneDark: Story = { name: 'Offline, add waits · Phone, dark', tags: ['phone'], globals: phoneDark, args: { state: 'offlineAddWaiting' } };

export const ScanningDesktop: Story = { name: 'Scanning · Desktop', tags: desk, args: { side: 'right' } };
export const ScanningDesktopDark: Story = { name: 'Scanning · Desktop, dark', tags: desk, globals: { theme: 'dark' }, args: { side: 'right' } };
export const NotOwnedDesktop: Story = { name: 'Not owned, pressings · Desktop', tags: desk, args: { side: 'right', state: 'notOwned' } };
export const NotOwnedDesktopDark: Story = { name: 'Not owned, pressings · Desktop, dark', tags: desk, globals: { theme: 'dark' }, args: { side: 'right', state: 'notOwned' } };
export const OfflineOwnedDesktop: Story = { name: 'Offline owned · Desktop', tags: desk, args: { side: 'right', state: 'offlineOwned' } };
export const OfflineOwnedDesktopDark: Story = { name: 'Offline owned · Desktop, dark', tags: desk, globals: { theme: 'dark' }, args: { side: 'right', state: 'offlineOwned' } };
export const IncompleteDesktop: Story = { name: 'Pocket index incomplete · Desktop', tags: desk, args: { side: 'right', state: 'incomplete' } };
export const IncompleteDesktopDark: Story = { name: 'Pocket index incomplete · Desktop, dark', tags: desk, globals: { theme: 'dark' }, args: { side: 'right', state: 'incomplete' } };
export const ReadOnlyDesktop: Story = { name: 'Read-only (listener) · Desktop', tags: desk, args: { side: 'right', state: 'readOnly' } };
export const ReadOnlyDesktopDark: Story = { name: 'Read-only (listener) · Desktop, dark', tags: desk, globals: { theme: 'dark' }, args: { side: 'right', state: 'readOnly' } };
