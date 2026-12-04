import { afterEach, describe, expect, it, vi } from 'vitest';
import { barcodeOwnedLine } from '@tagave/shared';
import type { PocketRow } from './pocketDb';
import {
  answerWithPocket, pocketBarcodeAnswer, pocketCover, pocketSearch, pocketHasRows, filterPocketRows, pocketBarcodeView, pocketLibraryFor, pocketOwnerFor, pocketSearchRows, rankPocketRows, withPocketFallback,
} from './pocketAnswer';

const LIB = 'lib-1';

function pocketRow(fields: Partial<PocketRow> & Pick<PocketRow, 'id' | 'kind'>): PocketRow {
  const title = fields.title ?? null;
  const artist = fields.artist ?? null;
  return {
    key: `${LIB}:${fields.id}`, libraryId: LIB, bucket: 0, year: null, releaseGroupId: null, quality: null,
    formatLabel: null, shelfLocation: null, barcode: null, lookup: [], hasLocal: false,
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

  it.each([502, 503, 504])('answers from the pocket on a gateway %i (the app restarting), as the outage detector does', async (status) => {
    const result = await withPocketFallback(() => Promise.reject({ status }), async () => 'pocket', { isOnline: () => true });
    expect(result).toEqual({ value: 'pocket', from: 'pocket' });
  });

  it.each([401, 403])('keeps a %i authoritative: the pocket is not asked', async (status) => {
    const offline = vi.fn(async () => 'pocket');
    const err = { status };
    await expect(withPocketFallback(() => Promise.reject(err), offline, { isOnline: () => true })).rejects.toBe(err);
    expect(offline).not.toHaveBeenCalled();
  });

  it('rethrows the gateway error when the pocket has nothing', async () => {
    const err = { status: 503 };
    await expect(withPocketFallback(() => Promise.reject(err), async () => null, { isOnline: () => true })).rejects.toBe(err);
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
    // as Search's own album rows: the title, then the artist (Unknown without one) and the rest after ·
    expect(pocketSearchRows([want]).map((r) => r.secondary)).toEqual(['Radiohead · On your wantlist']);
    expect(pocketSearchRows([albumFlac, copyB3]).map((r) => r.secondary)).toEqual(['Radiohead · On disk · FLAC 24/96', 'Radiohead · Vinyl · Shelf B3']);
    expect(pocketSearchRows([pocketRow({ id: 'a2', kind: 'album', title: 'X' })])[0]!.secondary).toBe('Unknown · On disk');
    expect(pocketSearchRows([pocketRow({ id: 'p2', kind: 'physical', title: 'X', shelfLocation: 'C1' })])[0]!.secondary).toBe('Unknown · Shelf C1');
    expect(pocketSearchRows([want])[0]).toMatchObject({ type: 'pocket', primary: 'Kid A' });
    expect(pocketSearchRows([pocketRow({ id: 'a3', kind: 'album' })])[0]!.primary).toBe('Untitled');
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

  it('the owner a read expects: the signed-in person, else the copy\'s', () => {
    expect(pocketOwnerFor({ userId: 'user-a' }, 'user-b')).toBe('user-b');
    expect(pocketOwnerFor({ userId: 'user-a' }, undefined)).toBe('user-a');
    expect(pocketOwnerFor({ userId: null }, undefined)).toBeNull();
  });

  it('reads no pocket index of another person', () => {
    const status = { enabled: true, libraryId: LIB, userId: 'user-a' };
    expect(pocketLibraryFor(status, LIB, 'user-a')).toBe(LIB);
    expect(pocketLibraryFor(status, LIB, 'user-b')).toBeNull();
    expect(pocketLibraryFor(status, undefined, 'user-b')).toBeNull();
    // the person not known yet (offline, before /auth/me): the copy's owner stands
    expect(pocketLibraryFor(status, LIB, undefined)).toBe(LIB);
  });
});

describe('answerWithPocket', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('a hanging request shows the pocket after 2 s, then the late network answer replaces it', async () => {
    vi.useFakeTimers();
    const late = vi.fn();
    const pending = answerWithPocket(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('network'), 5000)),
      async () => 'pocket',
      late,
      { isOnline: () => true },
    );
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toEqual({ value: 'pocket', from: 'pocket' });
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(late).toHaveBeenCalledWith('network');
  });

  it('a late network failure changes nothing', async () => {
    vi.useFakeTimers();
    const late = vi.fn();
    const pending = answerWithPocket(
      () => new Promise<string>((_, reject) => setTimeout(() => reject(new TypeError('x')), 5000)),
      async () => 'pocket',
      late,
      { isOnline: () => true },
    );
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toEqual({ value: 'pocket', from: 'pocket' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(late).not.toHaveBeenCalled();
  });

  it('a network answer that comes while the pocket is still reading wins, and nothing is late', async () => {
    vi.useFakeTimers();
    const late = vi.fn();
    const pending = answerWithPocket(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('network'), 2500)),
      () => new Promise<string>((resolve) => setTimeout(() => resolve('pocket'), 1500)), // starts at 2 s, done at 3.5 s
      late,
      { isOnline: () => true },
    );
    await vi.advanceTimersByTimeAsync(2500);
    await expect(pending).resolves.toEqual({ value: 'network', from: 'network' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(late).not.toHaveBeenCalled();
  });

  it('the pocket answering first keeps the late network answer for onLate', async () => {
    vi.useFakeTimers();
    const late = vi.fn();
    const pending = answerWithPocket(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('network'), 3000)),
      () => new Promise<string>((resolve) => setTimeout(() => resolve('pocket'), 500)),
      late,
      { isOnline: () => true },
    );
    await vi.advanceTimersByTimeAsync(2500);
    await expect(pending).resolves.toEqual({ value: 'pocket', from: 'pocket' });
    await vi.advanceTimersByTimeAsync(500);
    expect(late).toHaveBeenCalledWith('network');
  });

  it('offline at the start asks no network and has nothing late', async () => {
    const online = vi.fn(async () => 'network');
    const late = vi.fn();
    await expect(answerWithPocket(online, async () => 'pocket', late, { isOnline: () => false })).resolves.toEqual({ value: 'pocket', from: 'pocket' });
    expect(online).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
  });
});

describe('pocketCover: the app-down screen or the pocket line', () => {
  const base = { enabled: true, online: true, syncedAt: '2026-12-03T10:00:00.000Z', counts: { albums: 3, physical: 1, wantlist: 0 }, syncing: false, libraryId: LIB };

  it('nothing while the app is up', () => {
    expect(pocketCover(false, base)).toBeNull();
  });

  it('down with a pocket index that has rows: the line, not the screen', () => {
    expect(pocketCover(true, base)).toBe('line');
    expect(pocketHasRows(base)).toBe(true);
  });

  it('down with no pocket index (or an empty one): the down screen as before', () => {
    expect(pocketCover(true, { ...base, enabled: false })).toBe('screen');
    expect(pocketCover(true, { ...base, syncedAt: null })).toBe('screen');
    expect(pocketCover(true, { ...base, counts: { albums: 0, physical: 0, wantlist: 0 } })).toBe('screen');
    expect(pocketCover(true, { ...base, counts: null })).toBe('screen');
  });
});

describe('pocketSearch: ranked before the display cap', () => {
  it('an exact title past the first 30 matches (by key) still leads', async () => {
    const rows = Array.from({ length: 40 }, (_, n) => pocketRow({ id: `r${String(n).padStart(2, '0')}`, kind: 'album', title: `Blue ${n}` }));
    rows.push(pocketRow({ id: 'zz', kind: 'album', title: 'Blue' }));
    // honours its limit like pocketDb.search: rows in key order, cut at `limit`
    const db = { search: vi.fn(async (_lib: string, _owner: string, _words: string, limit = 30) => rows.slice(0, limit)) };
    const shown = await pocketSearch(db, LIB, 'user-a', 'blue');
    expect(db.search).toHaveBeenCalledWith(LIB, 'user-a', 'blue', Number.POSITIVE_INFINITY);
    expect(shown[0]!.id).toBe('zz');
    expect(shown).toHaveLength(30);
  });
});

describe('pocketBarcodeAnswer', () => {
  const copyRg = pocketRow({ id: 'p1', kind: 'physical', title: 'OK Computer', artist: 'Radiohead', releaseGroupId: 'rg-1', barcode: '0724384960650' });
  const wantRg = pocketRow({ id: 'w1', kind: 'want', title: 'OK Computer', artist: 'Radiohead', releaseGroupId: 'rg-1' });
  const wantOther = pocketRow({ id: 'w2', kind: 'want', title: 'Kid A', artist: 'Radiohead', releaseGroupId: 'rg-2' });
  const fakeDb = (hits: PocketRow[], wants: PocketRow[]) => ({
    findByBarcode: vi.fn(async () => hits),
    list: vi.fn(async () => wants),
  });

  it('says "On your wantlist" offline when a copy found has a wanted release group', async () => {
    const db = fakeDb([copyRg], [wantOther, wantRg]);
    const answer = await pocketBarcodeAnswer(db, LIB, '0724384960650', { complete: true, owner: 'user-a' });
    // both reads name the owner they expect (pocketDb answers nothing of another person's copy)
    expect(db.findByBarcode).toHaveBeenCalledWith(LIB, 'user-a', '0724384960650');
    expect(db.list).toHaveBeenCalledWith(LIB, 'user-a', 'want');
    expect(answer.wanted).toBe(true);
    expect(answer.view.physical.map((p) => p.itemId)).toEqual(['p1']);
    expect(answer.incomplete).toBe(false);
  });

  it('is not wanted when no wanted release group matches', async () => {
    const answer = await pocketBarcodeAnswer(fakeDb([copyRg], [wantOther]), LIB, '0724384960650', { complete: true, owner: 'user-a' });
    expect(answer.wanted).toBe(false);
  });

  it('a barcode that finds nothing changes nothing: not wanted, not owned', async () => {
    const answer = await pocketBarcodeAnswer(fakeDb([], [wantRg]), LIB, '0000000000000', { complete: true, owner: 'user-a' });
    expect(answer).toMatchObject({ wanted: false, incomplete: false });
    expect(barcodeOwnedLine(answer.view)).toBeNull();
  });

  it('an incomplete copy that finds nothing does not say "not owned"', async () => {
    expect((await pocketBarcodeAnswer(fakeDb([], []), LIB, '0000000000000', { complete: false, owner: 'user-a' })).incomplete).toBe(true);
    // a positive match stands even in an incomplete copy
    expect((await pocketBarcodeAnswer(fakeDb([copyRg], []), LIB, '0724384960650', { complete: false, owner: 'user-a' })).incomplete).toBe(false);
  });
});
