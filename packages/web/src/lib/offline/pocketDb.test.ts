import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { POCKET_BUCKET_COUNT, bucketOf, type PocketBucket, type PocketManifest } from '@tagave/shared';
import { clearPocket, connectPocket, onPocketTabChange, openPocket, type PocketDb } from './pocketDb';

const LIB = 'lib-1';
const USER = 'user-1';
const ALBUM = 'a1000000-0000-4000-8000-000000000001';
const PHYSICAL = 'b2000000-0000-4000-8000-000000000002';
const WANT = 'b2000000-0000-4000-8000-000000000003';
const OLD_VERSION = 'v-old';

const A = bucketOf(ALBUM);
const B = bucketOf(PHYSICAL);

function manifest(version: string, hashes: Record<number, string>): PocketManifest {
  const buckets = Array.from({ length: POCKET_BUCKET_COUNT }, (_, n) => hashes[n] ?? '');
  // userId (PocketManifest contract field, r1): fixture value only, no behaviour yet
  return { userId: USER, version, generatedAt: '2026-12-03T10:00:00.000Z', counts: { albums: 1, physical: 1, wantlist: 1 }, buckets };
}

const bucketA: PocketBucket = {
  bucket: A,
  hash: 'aaaa000000000001',
  albums: [[ALBUM, 'Homogénic', 'Björk', 1997, 'rg-1', 'FLAC 24/96', '724384960650']],
  physical: [],
  wantlist: [],
};
const bucketB: PocketBucket = {
  bucket: B,
  hash: 'bbbb000000000001',
  albums: [],
  physical: [[PHYSICAL, 'Blue Lines', 'Massive Attack', 1991, 'LP', 'Shelf 3', '5012093001126', 'rg-2', true]],
  wantlist: [[WANT, 'Mezzanine', 'Massive Attack', 'rg-3']],
};
const manifestAB = manifest('v-new', { [A]: bucketA.hash, [B]: bucketB.hash });
const manifestOld = manifest(OLD_VERSION, { [A]: 'aaaa000000000000', [B]: 'bbbb000000000000' });

let factory: IDBFactory;
let db: PocketDb;

// Node has no IndexedDB globals; the module uses IDBKeyRange as a browser global.
vi.stubGlobal('IDBKeyRange', IDBKeyRange);

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

beforeEach(async () => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  factory = new IDBFactory();
  db = await openPocket(factory);
});

afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20)); // let a stray rejection surface
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** Everything stored for LIB, for before/after comparisons. */
async function snapshot() {
  const rows = [...(await db.search(LIB, USER, 'a', 1000)), ...(await db.search(LIB, USER, 'o', 1000))];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return { meta: await db.meta(LIB), rows: [...byKey.values()].sort((x, y) => x.key.localeCompare(y.key)) };
}

describe('pocketDb', () => {
  it('stores two buckets and finds a record by either barcode spelling', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect((await db.findByBarcode(LIB, USER, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
    expect((await db.findByBarcode(LIB, USER, '0724384960650'))[0]).toMatchObject({ kind: 'album', quality: 'FLAC 24/96' });
    expect((await db.findByBarcode(LIB, USER, '5012093001126'))[0]).toMatchObject({
      kind: 'physical', formatLabel: 'LP', shelfLocation: 'Shelf 3', hasLocal: true,
    });
    expect(await db.findByBarcode('other-lib', USER, '724384960650')).toEqual([]);
    expect(await db.findByBarcode(LIB, USER, 'nope')).toEqual([]);
  });

  it('replaces a bucket whole: a row gone from it is gone', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    const emptied: PocketBucket = { ...bucketB, hash: 'bbbb000000000002', physical: [] };
    await db.applyBuckets(LIB, USER, [emptied], manifest('v-3', { [A]: bucketA.hash, [B]: emptied.hash }));
    expect(await db.findByBarcode(LIB, USER, '5012093001126')).toEqual([]);
    expect((await db.search(LIB, USER, 'massive')).map((r) => r.id)).toEqual([WANT]);
    expect((await db.findByBarcode(LIB, USER, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
  });

  it('sends no snapshot version after a partial sync, keeps the bucket hashes, and the new one once every hash matches', async () => {
    const oldA = { ...bucketA, hash: 'aaaa000000000000' };
    const oldB = { ...bucketB, hash: 'bbbb000000000000' };
    await db.applyBuckets(LIB, USER, [oldA, oldB], manifestOld);
    expect((await db.meta(LIB))!).toMatchObject({ version: OLD_VERSION, complete: true });

    await db.applyBuckets(LIB, USER, [bucketA], manifestAB); // bucket B still old
    const partial = (await db.meta(LIB))!;
    // mixed rows match neither manifest: a server back on the old version must not answer 304
    expect(partial.version).toBe('');
    expect(partial.complete).toBe(false);
    expect(partial.hashes[A]).toBe(bucketA.hash);
    expect(partial.hashes[B]).toBe('bbbb000000000000');

    await db.applyBuckets(LIB, USER, [bucketB], manifestAB);
    const done = (await db.meta(LIB))!;
    expect(done.version).toBe(manifestAB.version);
    expect(done.complete).toBe(true);
    expect(done).toMatchObject({ libraryId: LIB, userId: USER, counts: manifestAB.counts });
    expect(done.hashes).toHaveLength(POCKET_BUCKET_COUNT);
  });

  it('marks a first sync cut off after one chunk as incomplete', async () => {
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    expect((await db.meta(LIB))!).toMatchObject({ complete: false, version: '' });
    expect((await db.findByBarcode(LIB, USER, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
  });

  it('finds a copy by every barcode it carries: its own and its pressing\'s', async () => {
    const OWN = '5099749442728';
    const RELEASE = '0724384960650';
    const copy: PocketBucket = {
      ...bucketB,
      physical: [[PHYSICAL, 'OK Computer', 'Radiohead', 1997, 'LP', 'B3', OWN, 'rg-9', false, [OWN, RELEASE]]],
      wantlist: [],
    };
    await db.applyBuckets(LIB, USER, [copy], manifest('v-b', { [B]: copy.hash }));
    expect((await db.findByBarcode(LIB, USER, OWN)).map((r) => r.id)).toEqual([PHYSICAL]);
    expect((await db.findByBarcode(LIB, USER, RELEASE)).map((r) => r.id)).toEqual([PHYSICAL]);
    // the release's UPC-A spelling too
    expect((await db.findByBarcode(LIB, USER, '724384960650')).map((r) => r.id)).toEqual([PHYSICAL]);
    expect(await db.findByBarcode('other-lib', USER, RELEASE)).toEqual([]);
  });

  it('reads a row without barcodes (an older server) by its one barcode', async () => {
    await db.applyBuckets(LIB, USER, [bucketB], manifest('v-b', { [B]: bucketB.hash }));
    expect((await db.findByBarcode(LIB, USER, '5012093001126')).map((r) => r.id)).toEqual([PHYSICAL]);
  });

  it("drops its rows in memory when another tab's PocketDb writes or clears", async () => {
    const other = await connectPocket(factory);
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    expect(await db.search(LIB, USER, 'massive')).toEqual([]); // tab A reads and keeps its rows
    await other.applyBuckets(LIB, USER, [bucketB], manifestAB); // tab B syncs
    await vi.waitFor(async () => expect(await db.search(LIB, USER, 'massive')).toHaveLength(2));
    expect(await db.list(LIB, USER, 'physical')).toHaveLength(1);
    await other.clear(LIB);
    await vi.waitFor(async () => expect(await db.list(LIB, USER, 'physical')).toEqual([]));
    other.close();
  });

  it("reads nothing of a copy that is not the expected owner's", async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect(await db.findByBarcode(LIB, 'user-2', '724384960650')).toEqual([]);
    expect(await db.search(LIB, 'user-2', 'massive')).toEqual([]);
    expect(await db.list(LIB, 'user-2', 'physical')).toEqual([]);
    expect(await db.list(LIB, USER, 'physical')).toHaveLength(1);
  });

  it("checks the owner with the rows: another tab's copy for someone else is never read from memory", async () => {
    const other = await connectPocket(factory);
    await db.applyBuckets(LIB, USER, [bucketB], manifestAB);
    expect(await db.list(LIB, USER, 'physical')).toHaveLength(1); // kept in memory
    await other.applyBuckets(LIB, 'user-2', [bucketB], manifestAB); // another tab, another person
    // at once, before any tab-to-tab note could arrive
    expect(await db.list(LIB, USER, 'physical')).toEqual([]);
    expect(await db.search(LIB, USER, 'massive')).toEqual([]);
    expect(await db.findByBarcode(LIB, USER, '5012093001126')).toEqual([]);
    expect(await db.list(LIB, 'user-2', 'physical')).toHaveLength(1);
    other.close();
  });

  it('tells this tab when another tab wrote or cleared (onPocketTabChange)', async () => {
    const other = await connectPocket(factory);
    const seen: Array<string | undefined> = [];
    const off = onPocketTabChange((libraryId) => seen.push(libraryId));
    await other.applyBuckets(LIB, USER, [bucketA], manifestAB);
    await other.clear();
    await vi.waitFor(() => expect(seen).toEqual([LIB, undefined]));
    off();
    other.close();
  });

  it('a UPC-E entered by hand and its expanded scan find each other; an EAN-8 stays itself', async () => {
    const COMPACT = 'c3000000-0000-4000-8000-000000000004';
    const EXPANDED = 'c3000000-0000-4000-8000-000000000005';
    const EAN8 = 'c3000000-0000-4000-8000-000000000006';
    const C = bucketOf(COMPACT);
    const bucket: PocketBucket = {
      bucket: C, hash: 'cccc000000000001', albums: [], wantlist: [],
      physical: [
        [COMPACT, 'Compact', 'Hand', null, 'LP', null, '04252614', null, false, ['04252614']],
        [EXPANDED, 'Expanded', 'Scan', null, 'LP', null, '0012345000065', null, false, ['0012345000065']],
        [EAN8, 'Short', 'Euro', null, 'LP', null, '96385074', null, false, ['96385074']],
      ],
    };
    await db.applyBuckets(LIB, USER, [bucket], manifest('v-c', { [C]: bucket.hash }));
    const ids = async (code: string) => (await db.findByBarcode(LIB, USER, code)).map((r) => r.id);
    expect(await ids('0042100005264')).toEqual([COMPACT]); // the camera's EAN-13
    expect(await ids('042100005264')).toEqual([COMPACT]);
    expect(await ids('04252614')).toEqual([COMPACT]);
    expect(await ids('01234565')).toEqual([EXPANDED]); // typed compact finds the expanded copy
    expect(await ids('96385074')).toEqual([EAN8]);
    expect(await ids('0096385074')).toEqual([]);
  });

  it('has no meta before the first sync', async () => {
    expect(await db.meta(LIB)).toBeNull();
  });

  it('searches folded words across title and artist', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect((await db.search(LIB, USER, 'bjork homo')).map((r) => r.title)).toEqual(['Homogénic']);
    expect((await db.search(LIB, USER, 'BJÖRK')).map((r) => r.id)).toEqual([ALBUM]);
    expect((await db.search(LIB, USER, 'massive')).map((r) => r.id).sort()).toEqual([PHYSICAL, WANT].sort());
    expect(await db.search(LIB, USER, 'massive', 1)).toHaveLength(1);
    expect(await db.search(LIB, USER, 'bjork nothing')).toEqual([]);
  });

  it('lists every row of one kind (the offline Physical collection)', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect((await db.list(LIB, USER, 'physical')).map((r) => r.id)).toEqual([PHYSICAL]);
    expect((await db.list(LIB, USER, 'album')).map((r) => r.id)).toEqual([ALBUM]);
    expect(await db.list('other-lib', USER, 'physical')).toEqual([]);
  });

  it('drops the search cache when buckets change', async () => {
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    expect(await db.search(LIB, USER, 'massive')).toEqual([]);
    await db.applyBuckets(LIB, USER, [bucketB], manifestAB);
    expect(await db.search(LIB, USER, 'massive')).toHaveLength(2);
    await db.clear(LIB);
    expect(await db.search(LIB, USER, 'massive')).toEqual([]);
  });

  it("forgets another person's index when the user changes", async () => {
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    await db.applyBuckets(LIB, 'user-2', [bucketB], manifestAB);
    expect(await db.findByBarcode(LIB, 'user-2', '724384960650')).toEqual([]); // user-1 rows wiped first
    const meta = (await db.meta(LIB))!;
    expect(meta.userId).toBe('user-2');
    expect(meta.hashes[A]).toBe('');
    expect(meta.version).not.toBe(manifestAB.version);
  });

  it('clears one library or all of them', async () => {
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    await db.applyBuckets('lib-2', USER, [bucketA], manifestAB);
    await db.clear(LIB);
    expect(await db.meta(LIB)).toBeNull();
    expect(await db.findByBarcode(LIB, USER, '724384960650')).toEqual([]);
    expect(await db.findByBarcode('lib-2', USER, '724384960650')).toHaveLength(1);
    await db.clear();
    expect(await db.meta('lib-2')).toBeNull();
    expect(await db.findByBarcode('lib-2', USER, '724384960650')).toEqual([]);
  });

  it('clearPocket deletes everything', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    await clearPocket(factory);
    expect((await factory.databases()).map((d) => d.name)).not.toContain('tagave-pocket-v1');
    const fresh = await openPocket(factory);
    expect(await fresh.meta(LIB)).toBeNull();
    expect(await fresh.findByBarcode(LIB, USER, '724384960650')).toEqual([]);
  });
  it('shares one instance per factory, and a fresh one after clearPocket', async () => {
    expect(await openPocket(factory)).toBe(db);
    await clearPocket(factory);
    const reopened = await openPocket(factory);
    expect(reopened).not.toBe(db);
    expect(await openPocket(factory)).toBe(reopened);
  });

  it('rejects a bucket number outside 0..255 and changes nothing', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    const before = await snapshot();
    for (const bad of [-1, 256, 1.5, Number.NaN]) {
      const changedA = { ...bucketA, hash: 'aaaa000000000009', albums: [] };
      await expect(db.applyBuckets(LIB, USER, [changedA, { ...bucketB, bucket: bad }], manifestAB))
        .rejects.toThrow(RangeError);
    }
    expect(await snapshot()).toEqual(before);
  });

  it('leaves earlier rows and meta alone when a later bucket is malformed', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    const before = await snapshot();
    expect(before.rows.map((r) => r.id).sort()).toEqual([ALBUM, PHYSICAL, WANT].sort());
    const changedA = { ...bucketA, hash: 'aaaa000000000009', albums: [] };
    const malformed = { bucket: B, hash: 'bbbb000000000009' } as unknown as PocketBucket;
    await expect(db.applyBuckets(LIB, USER, [changedA, malformed], manifestAB)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect((await db.findByBarcode(LIB, USER, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
  });

  it('aborts the transaction when something throws after the deletes are queued', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    const before = await snapshot();
    const changedA = { ...bucketA, hash: 'aaaa000000000009', albums: [] };
    const hostile = { ...manifestAB } as PocketManifest;
    Object.defineProperty(hostile, 'counts', { get() { throw new Error('boom'); } });
    await expect(db.applyBuckets(LIB, USER, [changedA], hostile)).rejects.toThrow('boom');
    expect(await snapshot()).toEqual(before);
  });
});
