import { afterEach, describe, expect, it, vi } from 'vitest';
import { barcodeOwnedLine } from '@tagave/shared';
import type { PocketRow } from './pocketDb';
import {
  filterPocketRows, pocketBarcodeView, pocketLibraryFor, pocketSearchRows, rankPocketRows, withPocketFallback,
} from './pocketAnswer';

const LIB = 'lib-1';

function pocketRow(fields: Partial<PocketRow> & Pick<PocketRow, 'id' | 'kind'>): PocketRow {
  const title = fields.title ?? null;
  const artist = fields.artist ?? null;
  return {
    key: `${LIB}:${fields.id}`, libraryId: LIB, bucket: 0, year: null, releaseGroupId: null, quality: null,
    formatLabel: null, shelfLocation: null, barcode: null, hasLocal: false,
    search: [title, artist].filter(Boolean).join(' ').toLowerCase(),
    ...fields, title, artist,
  };
}

const copyB3 = pocketRow({ id: 'p1', kind: 'physical', title: 'OK Computer', artist: 'Radiohead', formatLabel: 'Vinyl', shelfLocation: 'B3', barcode: '0724384960650' });
const albumFlac = pocketRow({ id: 'a1', kind: 'album', title: 'OK Computer', artist: 'Radiohead', quality: 'FLAC 24/96', barcode: '0724384960650' });
const want = pocketRow({ id: 'w1', kind: 'want', title: 'Kid A', artist: 'Radiohead' });

describe('withPocketFallback', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('answers from the pocket at once when offline', async () => {
    const online = vi.fn(async () => 'network');
    const result = await withPocketFallback(online, async () => 'pocket', { isOnline: () => false });
    expect(result).toEqual({ value: 'pocket', from: 'pocket' });
    expect(online).not.toHaveBeenCalled();
  });

  it('waits 2 s for the network, then answers from the pocket', async () => {
    vi.useFakeTimers();
    let settled: unknown = null;
    const pending = withPocketFallback(() => new Promise<string>(() => {}), async () => 'pocket', { isOnline: () => true })
      .then((r) => { settled = r; });
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toEqual({ value: 'pocket', from: 'pocket' });
  });

  it('uses the network when it answers in time', async () => {
    vi.useFakeTimers();
    const offline = vi.fn(async () => 'pocket');
    const pending = withPocketFallback(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('network'), 500)),
      offline,
      { isOnline: () => true },
    );
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toEqual({ value: 'network', from: 'network' });
    expect(offline).not.toHaveBeenCalled();
  });

  it('answers from the pocket when the network fails before the timeout', async () => {
    const result = await withPocketFallback(
      () => Promise.reject(new TypeError('Failed to fetch')), async () => 'pocket', { isOnline: () => true },
    );
    expect(result).toEqual({ value: 'pocket', from: 'pocket' });
  });

  it('rethrows the network error when the pocket has nothing', async () => {
    const err = new TypeError('Failed to fetch');
    await expect(withPocketFallback(() => Promise.reject(err), async () => null, { isOnline: () => true })).rejects.toBe(err);
  });

  it('rethrows a server error without asking the pocket', async () => {
    const offline = vi.fn(async () => 'pocket');
    const err = { status: 404 };
    await expect(withPocketFallback(() => Promise.reject(err), offline, { isOnline: () => true })).rejects.toBe(err);
    expect(offline).not.toHaveBeenCalled();
  });

  it('waits for the network past the timeout when the pocket has nothing', async () => {
    vi.useFakeTimers();
    const pending = withPocketFallback(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 5000)),
      async () => null,
      { isOnline: () => true },
    );
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toEqual({ value: 'late', from: 'network' });
  });
});

describe('pocket answers', () => {
  it('says "Already owned on Vinyl (Shelf B3) · FLAC 24/96" for an offline scan', () => {
    expect(barcodeOwnedLine(pocketBarcodeView('0724384960650', [copyB3, albumFlac]))).toBe('Already owned on Vinyl (Shelf B3) · FLAC 24/96');
  });

  it('an offline scan asks no remote source and offers no candidates', () => {
    const view = pocketBarcodeView('0724384960650', [copyB3, want]);
    expect(view.candidates).toEqual([]);
    expect(view.remote).toEqual({ musicbrainz: 'skipped', discogs: 'skipped' });
    expect(view.physical.map((p) => p.itemId)).toEqual(['p1']);
    expect(view.digital).toEqual([]);
  });

  it('labels pocket search rows', () => {
    expect(pocketSearchRows([want]).map((r) => r.secondary)).toEqual(['On your wantlist']);
    expect(pocketSearchRows([albumFlac, copyB3]).map((r) => r.secondary)).toEqual(['On disk · FLAC 24/96', 'Vinyl · Shelf B3']);
    expect(pocketSearchRows([pocketRow({ id: 'a2', kind: 'album', title: 'X' })])[0]!.secondary).toBe('On disk');
    expect(pocketSearchRows([pocketRow({ id: 'p2', kind: 'physical', title: 'X', shelfLocation: 'C1' })])[0]!.secondary).toBe('Shelf C1');
    expect(pocketSearchRows([want])[0]).toMatchObject({ type: 'pocket', primary: 'Radiohead – Kid A' });
  });

  it('ranks exact titles, then titles starting with the words, then the rest, ties by title', () => {
    const rows = ['Blue Train', 'Kind of Blue', 'Blue', 'Blues for Alice', 'A Blue Note'].map((title, n) => pocketRow({ id: `r${n}`, kind: 'album', title }));
    expect(rankPocketRows(rows, 'blue').map((r) => r.title)).toEqual(['Blue', 'Blue Train', 'Blues for Alice', 'A Blue Note', 'Kind of Blue']);
  });

  it('filters by every word typed', () => {
    expect(filterPocketRows([copyB3, want], 'radio ok').map((r) => r.id)).toEqual(['p1']);
    expect(filterPocketRows([copyB3, want], '  ').map((r) => r.id)).toEqual(['p1', 'w1']);
  });

  it('reads only the current library\'s pocket index', () => {
    const status = { enabled: true, libraryId: LIB };
    expect(pocketLibraryFor(status, LIB)).toBe(LIB);
    // offline, the session may be unknown: the last synced library answers
    expect(pocketLibraryFor(status, undefined)).toBe(LIB);
    expect(pocketLibraryFor(status, 'other')).toBeNull();
    expect(pocketLibraryFor({ enabled: false, libraryId: LIB }, LIB)).toBeNull();
    expect(pocketLibraryFor({ enabled: true, libraryId: null }, LIB)).toBeNull();
  });
});
