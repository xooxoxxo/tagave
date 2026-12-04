import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { POCKET_BUCKET_COUNT, bucketOf, type PocketBucket, type PocketManifest } from '@tagave/shared';
import { clearPocket, connectPocket, openPocket, type PocketDb } from './pocketDb';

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
  const rows = [...(await db.search(LIB, 'a', 1000)), ...(await db.search(LIB, 'o', 1000))];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return { meta: await db.meta(LIB), rows: [...byKey.values()].sort((x, y) => x.key.localeCompare(y.key)) };
}

describe('pocketDb', () => {
  it('stores two buckets and finds a record by either barcode spelling', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect((await db.findByBarcode(LIB, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
    expect((await db.findByBarcode(LIB, '0724384960650'))[0]).toMatchObject({ kind: 'album', quality: 'FLAC 24/96' });
    expect((await db.findByBarcode(LIB, '5012093001126'))[0]).toMatchObject({
      kind: 'physical', formatLabel: 'LP', shelfLocation: 'Shelf 3', hasLocal: true,
    });
    expect(await db.findByBarcode('other-lib', '724384960650')).toEqual([]);
    expect(await db.findByBarcode(LIB, 'nope')).toEqual([]);
  });

  it('replaces a bucket whole: a row gone from it is gone', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    const emptied: PocketBucket = { ...bucketB, hash: 'bbbb000000000002', physical: [] };
    await db.applyBuckets(LIB, USER, [emptied], manifest('v-3', { [A]: bucketA.hash, [B]: emptied.hash }));
    expect(await db.findByBarcode(LIB, '5012093001126')).toEqual([]);
    expect((await db.search(LIB, 'massive')).map((r) => r.id)).toEqual([WANT]);
    expect((await db.findByBarcode(LIB, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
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
    expect((await db.findByBarcode(LIB, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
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
    expect((await db.findByBarcode(LIB, OWN)).map((r) => r.id)).toEqual([PHYSICAL]);
    expect((await db.findByBarcode(LIB, RELEASE)).map((r) => r.id)).toEqual([PHYSICAL]);
    // the release's UPC-A spelling too
    expect((await db.findByBarcode(LIB, '724384960650')).map((r) => r.id)).toEqual([PHYSICAL]);
    expect(await db.findByBarcode('other-lib', RELEASE)).toEqual([]);
  });

  it('reads a row without barcodes (an older server) by its one barcode', async () => {
    await db.applyBuckets(LIB, USER, [bucketB], manifest('v-b', { [B]: bucketB.hash }));
    expect((await db.findByBarcode(LIB, '5012093001126')).map((r) => r.id)).toEqual([PHYSICAL]);
  });

  it("drops its rows in memory when another tab's PocketDb writes or clears", async () => {
    const other = await connectPocket(factory);
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    expect(await db.search(LIB, 'massive')).toEqual([]); // tab A reads and keeps its rows
    await other.applyBuckets(LIB, USER, [bucketB], manifestAB); // tab B syncs
    await vi.waitFor(async () => expect(await db.search(LIB, 'massive')).toHaveLength(2));
    expect(await db.list(LIB, 'physical')).toHaveLength(1);
    await other.clear(LIB);
    await vi.waitFor(async () => expect(await db.list(LIB, 'physical')).toEqual([]));
    other.close();
  });

  it('has no meta before the first sync', async () => {
    expect(await db.meta(LIB)).toBeNull();
  });

  it('searches folded words across title and artist', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect((await db.search(LIB, 'bjork homo')).map((r) => r.title)).toEqual(['Homogénic']);
    expect((await db.search(LIB, 'BJÖRK')).map((r) => r.id)).toEqual([ALBUM]);
    expect((await db.search(LIB, 'massive')).map((r) => r.id).sort()).toEqual([PHYSICAL, WANT].sort());
    expect(await db.search(LIB, 'massive', 1)).toHaveLength(1);
    expect(await db.search(LIB, 'bjork nothing')).toEqual([]);
  });

  it('lists every row of one kind (the offline Physical collection)', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    expect((await db.list(LIB, 'physical')).map((r) => r.id)).toEqual([PHYSICAL]);
    expect((await db.list(LIB, 'album')).map((r) => r.id)).toEqual([ALBUM]);
    expect(await db.list('other-lib', 'physical')).toEqual([]);
  });

  it('drops the search cache when buckets change', async () => {
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    expect(await db.search(LIB, 'massive')).toEqual([]);
    await db.applyBuckets(LIB, USER, [bucketB], manifestAB);
    expect(await db.search(LIB, 'massive')).toHaveLength(2);
    await db.clear(LIB);
    expect(await db.search(LIB, 'massive')).toEqual([]);
  });

  it("forgets another person's index when the user changes", async () => {
    await db.applyBuckets(LIB, USER, [bucketA], manifestAB);
    await db.applyBuckets(LIB, 'user-2', [bucketB], manifestAB);
    expect(await db.findByBarcode(LIB, '724384960650')).toEqual([]); // user-1 rows wiped first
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
    expect(await db.findByBarcode(LIB, '724384960650')).toEqual([]);
    expect(await db.findByBarcode('lib-2', '724384960650')).toHaveLength(1);
    await db.clear();
    expect(await db.meta('lib-2')).toBeNull();
    expect(await db.findByBarcode('lib-2', '724384960650')).toEqual([]);
  });

  it('clearPocket deletes everything', async () => {
    await db.applyBuckets(LIB, USER, [bucketA, bucketB], manifestAB);
    await clearPocket(factory);
    expect((await factory.databases()).map((d) => d.name)).not.toContain('tagave-pocket-v1');
    const fresh = await openPocket(factory);
    expect(await fresh.meta(LIB)).toBeNull();
    expect(await fresh.findByBarcode(LIB, '724384960650')).toEqual([]);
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
    expect((await db.findByBarcode(LIB, '724384960650')).map((r) => r.id)).toEqual([ALBUM]);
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
