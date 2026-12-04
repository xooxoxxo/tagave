/**
 * The scanner sheet's content in each state: no camera (a field and one
 * line), scanning, owned, not owned with the pressings, offline.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BarcodeLookupView } from '@tagave/shared';
import { ScannerPanel, scannerStatus, scannerTitleLine, type ScannerPanelProps } from './BarcodeScannerSheet';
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
