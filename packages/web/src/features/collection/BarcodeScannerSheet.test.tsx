/**
 * The scanner sheet's content in each state: no camera (a field and one
 * line), scanning, owned, not owned with the pressings, offline.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BarcodeLookupView } from '@tagave/shared';
import { ScannerPanel, scannerAddState, scannerAnswerStale, scannerStatus, scannerTitleLine, type ScannerPanelProps } from './BarcodeScannerSheet';
import type { PocketStatus } from '../../lib/offline/pocketSync';

const noop = () => undefined;

const OWNED: BarcodeLookupView = {
  code: '0724384960650',
  physical: [{ itemId: 'c1', title: 'Kid A', artist: 'Radiohead', format: 'Vinyl', shelfLocation: 'B3' }],
  digital: [{ albumId: 'a1', title: 'Kid A', artist: 'Radiohead', quality: 'FLAC 24/96' }],
  candidates: [],
  remote: { musicbrainz: 'skipped', discogs: 'skipped' },
};

const NOT_OWNED: BarcodeLookupView = {
  code: '0724384960650', physical: [], digital: [],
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

const BASE: ScannerPanelProps = {
  camera: 'live', locked: null, field: '', onFieldChange: noop, onLookUp: noop, torch: null, onTorch: noop,
  answer: { state: 'scanning' }, status: null, onScanAgain: noop, onAdd: noop, onClose: noop,
};

const OFFLINE: PocketStatus = {
  enabled: true, online: false, syncedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  counts: { albums: 1, physical: 1, wantlist: 0 }, syncing: false, libraryId: 'lib', userId: 'u1', complete: true, snapshot: 'u1:s',
};

const render = (props: Partial<ScannerPanelProps>) => renderToStaticMarkup(<ScannerPanel {...BASE} {...props} />);

describe('ScannerPanel', () => {
  it('without https: the field and one line, no video', () => {
    const html = render({ camera: 'insecure' });
    expect(html).toContain('Camera needs https. Type the barcode.');
    expect(html).toContain('placeholder="EAN or UPC"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain('Look up');
    expect(html).not.toContain('<video');
    expect(html).not.toContain('Torch');
  });

  it('without a camera: says so', () => {
    expect(render({ camera: 'unsupported' })).toContain('No camera. Type the barcode.');
  });

  it('a refused camera: says so, the field stays', () => {
    const html = render({ camera: 'denied' });
    expect(html).toContain('Camera not allowed. Type the barcode.');
    expect(html).toContain('placeholder="EAN or UPC"');
    expect(html).not.toContain('<video');
  });

  it('scanning: the video, the field, the hint line', () => {
    const html = render({ torch: false });
    expect(html).toContain('<video');
    expect(html).toContain('Scan a barcode');
    expect(html).toContain('Line the barcode up with the line');
    expect(html).toContain('Torch');
    expect(html).toContain('>Off<');
    expect(html).toContain('>On<');
  });

  it('no torch row when the camera has none', () => {
    expect(render({ torch: null })).not.toContain('Torch');
  });

  it('owned: the owned line, the record, Scan again and Add a copy', () => {
    const html = render({ locked: OWNED.code, field: OWNED.code, answer: { state: 'answer', view: OWNED, wanted: false, remotePending: false } });
    expect(html).toContain('Already owned on Vinyl (Shelf B3) · FLAC 24/96');
    expect(html).toContain('Kid A · Radiohead');
    expect(html).toContain('Scan again');
    expect(html).toContain('Add a copy');
    expect(html).toContain('0724384960650');
  });

  it('not owned: the pressings with their marks, Add to shelf and Scan again', () => {
    const html = render({ locked: NOT_OWNED.code, answer: { state: 'answer', view: NOT_OWNED, wanted: true, remotePending: false } });
    expect(html).toContain('Not in your library');
    expect(html).toContain('On your wantlist');
    expect(html).toContain('Radiohead · 2000 · EU · 2×Vinyl · Parlophone');
    expect(html).toContain('Wanted');
    expect(html).toContain('Add to shelf');
    expect(html).toContain('Scan again');
  });

  it('offline: the pocket status line on top', () => {
    const html = render({ status: OFFLINE, answer: { state: 'answer', view: OWNED, wanted: false, remotePending: false } });
    expect(html).toContain('Offline pocket index · Synced 2h ago');
  });

  it('no em dash in any state', () => {
    const states: Partial<ScannerPanelProps>[] = [
      { camera: 'insecure' }, { camera: 'unsupported' }, { camera: 'denied' }, {}, { answer: { state: 'looking', code: OWNED.code } },
      { answer: { state: 'answer', view: OWNED, wanted: false, remotePending: true } },
      { answer: { state: 'answer', view: NOT_OWNED, wanted: true, remotePending: false } },
      { answer: { state: 'error', message: 'The lookup did not answer. Try again.' } }, { status: OFFLINE },
    ];
    for (const s of states) expect(render(s)).not.toMatch(/—/);
  });
});

describe('scannerTitleLine', () => {
  it('the owned record, else the first pressing', () => {
    expect(scannerTitleLine(OWNED)).toBe('Kid A · Radiohead');
    expect(scannerTitleLine(NOT_OWNED)).toBe('Kid A · Radiohead');
    expect(scannerTitleLine({ ...NOT_OWNED, candidates: [] })).toBeNull();
  });

  it('names the pressing that is owned, not the first one, when a barcode is shared', () => {
    const [first, second] = NOT_OWNED.candidates;
    const shared: BarcodeLookupView = {
      ...NOT_OWNED,
      candidates: [{ ...first!, title: 'Kid A (Japan)' }, { ...second!, title: 'Kid A (EU)', ownedPhysical: true }],
    };
    expect(scannerTitleLine(shared)).toBe('Kid A (EU) · Radiohead');
  });
});

describe('the incomplete pocket index', () => {
  const NOTHING: BarcodeLookupView = { code: OWNED.code, physical: [], digital: [], candidates: [], remote: { musicbrainz: 'skipped', discogs: 'skipped' } };

  it('says the index is incomplete, never "Not in your library"', () => {
    const html = render({ status: { ...OFFLINE, complete: false }, answer: { state: 'answer', view: NOTHING, wanted: false, remotePending: false, incomplete: true } });
    expect(html).toContain('Pocket index incomplete');
    expect(html).not.toContain('Not in your library');
    expect(html).toContain('Offline pocket index · Incomplete');
  });

  it('offers the lookup again while online', () => {
    const answer = { state: 'answer' as const, view: NOTHING, wanted: false, remotePending: false, incomplete: true };
    const online = render({ answer, onLookUpAgain: noop });
    expect(online.match(/Look up/g)).toHaveLength(2);
    expect(render({ answer }).match(/Look up/g)).toHaveLength(1);
  });

  it('a found record in an incomplete index is owned as usual', () => {
    const html = render({ answer: { state: 'answer', view: OWNED, wanted: false, remotePending: false, incomplete: false } });
    expect(html).toContain('Already owned on Vinyl');
  });
});

describe('adding from the scanner', () => {
  const owned = { state: 'answer' as const, view: OWNED, wanted: false, remotePending: false };
  const notOwned = { state: 'answer' as const, view: NOT_OWNED, wanted: false, remotePending: false };

  it('a listener scans read-only: no Add a copy, no Add to shelf', () => {
    expect(render({ answer: owned, add: 'none' })).not.toContain('Add a copy');
    expect(render({ answer: notOwned, add: 'none' })).not.toContain('Add to shelf');
    expect(render({ answer: notOwned, add: 'none' })).toContain('Scan again');
  });

  it('offline or before the library is known: the add is there but disabled', () => {
    expect(render({ answer: notOwned, add: 'waiting' })).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Add to shelf/);
    expect(render({ answer: owned, add: 'waiting' })).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Add a copy/);
    expect(render({ answer: notOwned, add: 'ready' })).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Add to shelf/);
  });

  it('scannerAddState: library.edit decides whether it shows; the server and the library whether it works', () => {
    expect(scannerAddState({ canEdit: false, libraryId: 'lib', online: true })).toBe('none');
    expect(scannerAddState({ canEdit: true, libraryId: undefined, online: true })).toBe('waiting');
    expect(scannerAddState({ canEdit: true, libraryId: 'lib', online: false })).toBe('waiting');
    expect(scannerAddState({ canEdit: true, libraryId: 'lib', online: true })).toBe('ready');
  });
});

describe('scannerAnswerStale: a pocket answer follows its copy', () => {
  const fromPocket = { state: 'answer' as const, view: OWNED, wanted: false, remotePending: false, pocket: 'u1' };
  it("an answer read from a copy that is now another person's goes; a resync of the same person's stays", () => {
    expect(scannerAnswerStale(fromPocket, 'u1')).toBe(false);
    expect(scannerAnswerStale(fromPocket, 'u2')).toBe(true);
    expect(scannerAnswerStale(fromPocket, null)).toBe(true);
  });
  it("the server's answer, or no answer, stays", () => {
    expect(scannerAnswerStale({ state: 'answer', view: OWNED, wanted: false, remotePending: false }, 'u2')).toBe(false);
    expect(scannerAnswerStale({ state: 'scanning' }, 'u2')).toBe(false);
  });
});

describe('scannerStatus', () => {
  it('the line only with the pocket index on and the device offline', () => {
    expect(scannerStatus(OFFLINE)).toBe(OFFLINE);
    expect(scannerStatus({ ...OFFLINE, enabled: false })).toBeNull();
    expect(scannerStatus({ ...OFFLINE, online: true })).toBeNull();
    // with the index off nothing renders on top
    const html = render({ status: scannerStatus({ ...OFFLINE, enabled: false }) });
    expect(html).not.toContain('Offline');
  });

  it('looking up shows no line of its own (the button spins)', () => {
    const html = render({ answer: { state: 'looking', code: OWNED.code } });
    expect(html).not.toContain('Looking up');
    expect(html).not.toContain('Line the barcode up');
  });
});
