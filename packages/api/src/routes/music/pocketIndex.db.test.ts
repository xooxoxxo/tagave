/**
 * The pocket index (Track 4 PR 4B) against a real database: a manifest of 256
 * bucket hashes with an ETag, the rows of the buckets asked for (albums on
 * disk, copies on the shelf, this person's wantlist), one bucket hash moving
 * when one copy changes, and gzip for a browser that takes it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import {
  albumFilterCounts, artists, collectionItems, collectionSources, installedModules, libraries, localAlbums, releaseGroupArtists, releaseGroups, releases, users, wantlistItems,
} from '@tagave/db';
import { bucketOf, type PocketBucketsResponse, type PocketManifest } from '@tagave/shared';

const boss = vi.hoisted(() => ({
  createQueue: vi.fn(async () => undefined),
  send: vi.fn(async (): Promise<string | null> => 'boss-job-1'),
}));
vi.mock('../../boss.js', () => ({ getBoss: async () => boss }));
// the real row reader, counted: a burst of requests within the cache's life reads the library once
vi.mock('../../lib/pocketIndex.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/pocketIndex.js')>();
  return { ...real, readPocketRows: vi.fn(real.readPocketRows) };
});

const hex = (n: number) => n.toString(16).padStart(2, '0');

describe.skipIf(!process.env.TEST_DATABASE_URL)('pocket index (db)', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof import('../../db.js')['getDb']>;
  let client: { end: () => Promise<void> };
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const lib = randomUUID();
  const rgId = randomUUID();
  const rgMbid = randomUUID();
  const relId = randomUUID();
  const artistId = randomUUID();
  const albumId = randomUUID();
  const ignoredId = randomUUID();
  let copyId = '';
  let removedId = '';
  let wantId = '';
  let theirWantId = '';
  let tagaveSourceId = '';

  beforeAll(async () => {
    const dbUrl = process.env.TEST_DATABASE_URL;
    if (!dbUrl) throw new Error('TEST_DATABASE_URL not set — these suites delete rows and must never run against DATABASE_URL');
    const { initDb, getDb } = await import('../../db.js');
    const conn = await initDb(dbUrl);
    client = conn.client;
    db = getDb();
    await db.insert(users).values([
      { id: userId, email: `pocket-${userId}@test.com`, passwordHash: 'x' },
      { id: otherUserId, email: `pocket-${otherUserId}@test.com`, passwordHash: 'x' },
    ]);
    await db.insert(libraries).values({ id: lib, name: 'Pocket test', ownerUserId: userId });
    await db.insert(releaseGroups).values({ id: rgId, mbid: rgMbid, title: 'Kid A', primaryType: 'Album', firstReleaseDate: '2000-10-02' });
    await db.insert(artists).values({ id: artistId, name: 'Radiohead' });
    await db.insert(releaseGroupArtists).values({ releaseGroupId: rgId, artistId, position: 0 });
    await db.insert(releases).values({ id: relId, mbid: randomUUID(), releaseGroupId: rgId, title: 'Kid A', barcode: '724384960650', trackCount: 10 });
    await db.insert(localAlbums).values([
      {
        id: albumId, libraryId: lib, clusterKey: `pocket-${albumId}`, dirPaths: ['Radiohead/Kid A'], titleGuess: 'kid a', artistGuess: 'radiohead',
        yearGuess: 1999, trackCount: 10, state: 'matched', releaseId: relId, releaseGroupId: rgId, formats: ['flac'],
      },
      {
        id: ignoredId, libraryId: lib, clusterKey: `pocket-${ignoredId}`, dirPaths: ['Junk'], titleGuess: 'Junk', artistGuess: 'Nobody',
        trackCount: 1, state: 'ignored', formats: ['mp3'],
      },
    ]);
    await db.insert(albumFilterCounts).values({ albumId, libraryId: lib, releaseGroupId: rgId, state: 'matched', format: 'flac', maxBitDepth: 24, maxSampleRate: 96000 });

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createCollectionRoutes } = await import('./collection.js');
    const { createPocketIndexRoutes } = await import('./pocketIndex.js');
    app = Fastify();
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      request.user = { id: userId, email: 'owner@test.com', displayName: 'Owner', role: 'owner', createdAt: new Date().toISOString() };
    });
    await app.register(createCollectionRoutes, { prefix: '/api/v1' });
    await app.register(createPocketIndexRoutes, { prefix: '/api/v1' });
    await app.ready();

    const add = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: `/api/v1/libraries/${lib}/collection/items`, payload });
      expect(res.statusCode).toBe(202);
      return res.json().itemId as string;
    };
    copyId = await add({ source: 'tagave', releaseGroupMbid: rgMbid, title: 'Kid A', artist: 'Radiohead', year: 2000, format: 'Vinyl', shelfLocation: 'B3', barcode: '5012394144777' });
    removedId = await add({ source: 'tagave', title: 'Gone', artist: 'Robin' });
    await db.update(collectionItems).set({ removedAt: new Date() }).where(eq(collectionItems.id, removedId));
    const [src] = await db.select().from(collectionSources).where(sql`${collectionSources.libraryId} = ${lib} and ${collectionSources.provider} = 'tagave'`);
    tagaveSourceId = src!.id;
    const wants = await db.insert(wantlistItems).values([
      { libraryId: lib, collectionSourceId: src!.id, releaseGroupMbid: randomUUID(), title: 'Wanted', artist: 'Robin' },
      { libraryId: lib, collectionSourceId: src!.id, releaseGroupMbid: randomUUID(), title: 'Theirs', artist: 'Robin', origin: `user:${otherUserId}` },
    ]).returning({ id: wantlistItems.id });
    wantId = wants[0]!.id;
    theirWantId = wants[1]!.id;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (!db) return;
    await db.delete(libraries).where(eq(libraries.id, lib));
    await db.delete(releaseGroups).where(eq(releaseGroups.id, rgId));
    await db.delete(artists).where(eq(artists.id, artistId));
    await db.delete(users).where(sql`${users.id} in (${userId}, ${otherUserId})`);
    await client.end();
  });

  let clearPocketCache: () => void = () => undefined;
  beforeEach(async () => {
    clearPocketCache = (await import('./pocketIndex.js')).clearPocketCache;
    clearPocketCache();
  });

  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
  const manifest = async () => {
    const res = await get(`/api/v1/libraries/${lib}/pocket-index`);
    expect(res.statusCode).toBe(200);
    return res.json() as PocketManifest;
  };
  const allRows = async () => {
    const all = Array.from({ length: 256 }, (_, i) => i);
    const rows: unknown[][] = [];
    for (let i = 0; i < all.length; i += 64) {
      const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${all.slice(i, i + 64).map(hex).join(',')}`);
      expect(res.statusCode).toBe(200);
      for (const b of (res.json() as PocketBucketsResponse).buckets) rows.push(...b.albums, ...b.physical, ...b.wantlist);
    }
    return rows;
  };

  it('answers a manifest of 256 hashes, the counts, and an ETag', async () => {
    const res = await get(`/api/v1/libraries/${lib}/pocket-index`);
    expect(res.statusCode).toBe(200);
    const m = res.json() as PocketManifest;
    expect(m.buckets).toHaveLength(256);
    expect(m.counts).toEqual({ albums: 1, physical: 1, wantlist: 1 });
    expect(m.version).toMatch(/^[0-9a-f]{16}$/);
    expect(res.headers.etag).toBe(`"${m.version}"`);
    expect(res.headers['cache-control']).toBe('private, no-cache');
    // the account whose wantlist the server chose
    expect(m.userId).toBe(userId);
    const filled = new Set([albumId, copyId, wantId].map(bucketOf));
    m.buckets.forEach((h, i) => expect(h === '').toBe(!filled.has(i)));
  });

  it('answers 304 to the same version', async () => {
    const first = await get(`/api/v1/libraries/${lib}/pocket-index`);
    const res = await get(`/api/v1/libraries/${lib}/pocket-index`, { 'if-none-match': first.headers.etag as string });
    expect(res.statusCode).toBe(304);
    expect(res.body).toBe('');
    expect(res.headers.etag).toBe(first.headers.etag);
    // a cache keyed on the encoding sees the same Vary on both answers
    expect(String(first.headers.vary).toLowerCase()).toContain('accept-encoding');
    expect(String(res.headers.vary).toLowerCase()).toContain('accept-encoding');
  });

  it('sends the rows of the buckets asked for, canonical barcodes, quality and shelf', async () => {
    const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${hex(bucketOf(albumId))},${hex(bucketOf(copyId))}`);
    expect(res.statusCode).toBe(200);
    const body = res.json() as PocketBucketsResponse;
    const m = await manifest();
    expect(body.version).toBe(m.version);
    expect(body.userId).toBe(userId);
    // each bucket carries the hash the manifest lists for it, so a client can check one against the other
    for (const b of body.buckets) expect(b.hash).toBe(m.buckets[b.bucket]);
    expect(body.buckets.map((b) => b.bucket)).toEqual([...new Set([bucketOf(albumId), bucketOf(copyId)])].sort((a, b) => a - b));
    const rows = body.buckets.flatMap((b) => [...b.albums, ...b.physical]);
    expect(rows).toContainEqual([albumId, 'Kid A', 'Radiohead', 2000, rgId, 'FLAC 24/96', '0724384960650']);
    expect(rows.find((r) => r[0] === copyId)).toMatchObject({ 1: 'Kid A', 2: 'Radiohead', 3: 2000, 4: 'Vinyl', 5: 'B3', 6: '5012394144777', 7: rgId, 8: true, 9: ['5012394144777'] });
  });

  it('leaves out ignored albums, removed copies and another person\'s wantlist', async () => {
    const ids = (await allRows()).map((r) => r[0]);
    expect(ids).toEqual(expect.arrayContaining([albumId, copyId, wantId]));
    expect(ids).toHaveLength(3);
    expect(ids).not.toContain(ignoredId);
    expect(ids).not.toContain(removedId);
    expect(ids).not.toContain(theirWantId);
    const want = (await allRows()).find((r) => r[0] === wantId);
    expect(want).toEqual([wantId, 'Wanted', 'Robin', null]);
  });

  it('changes one bucket hash and the version when a shelf location changes', async () => {
    const before = await manifest();
    const res = await app.inject({ method: 'PATCH', url: `/api/v1/libraries/${lib}/collection/items/${copyId}`, payload: { shelfLocation: 'C1' } });
    expect(res.statusCode).toBe(200);
    clearPocketCache();
    const after = await manifest();
    expect(after.version).not.toBe(before.version);
    const changed = after.buckets.flatMap((h, i) => (h !== before.buckets[i] ? [i] : []));
    expect(changed).toEqual([bucketOf(copyId)]);
  });

  it('reads the library once for a burst of requests, and shows a change once the cache lapses', async () => {
    const { readPocketRows } = await import('../../lib/pocketIndex.js');
    const reads = vi.mocked(readPocketRows);
    reads.mockClear();
    const shelfOf = async () => {
      const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${hex(bucketOf(copyId))}`);
      return (res.json() as PocketBucketsResponse).buckets[0]!.physical.find((r) => r[0] === copyId)![5];
    };
    const before = await manifest();
    const shelf = await shelfOf();
    expect(reads).toHaveBeenCalledTimes(1);
    const next = shelf === 'D4' ? 'D5' : 'D4';
    // a change from elsewhere (a job, another process): no route clears the cache
    await db.update(collectionItems).set({ shelfLocation: next }).where(eq(collectionItems.id, copyId));
    // within the 30 s: the same answer, no new read
    expect(await shelfOf()).toBe(shelf);
    expect((await manifest()).version).toBe(before.version);
    expect(reads).toHaveBeenCalledTimes(1);
    // after the 30 s: read again, the change is there
    const realNow = Date.now;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000);
    try {
      expect(await shelfOf()).toBe(next);
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
    // and after clearing
    await db.update(collectionItems).set({ shelfLocation: shelf }).where(eq(collectionItems.id, copyId));
    clearPocketCache();
    expect(await shelfOf()).toBe(shelf);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('a copy changed through the collection routes shows at once, cache or not', async () => {
    const shelfOf = async () => {
      const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${hex(bucketOf(copyId))}`);
      return (res.json() as PocketBucketsResponse).buckets[0]!.physical.find((r) => r[0] === copyId)![5];
    };
    const shelf = await shelfOf();
    const next = shelf === 'E1' ? 'E2' : 'E1';
    const res = await app.inject({ method: 'PATCH', url: `/api/v1/libraries/${lib}/collection/items/${copyId}`, payload: { shelfLocation: next } });
    expect(res.statusCode).toBe(200);
    expect(await shelfOf()).toBe(next);
    // a refused write leaves the cache alone
    const { readPocketRows } = await import('../../lib/pocketIndex.js');
    const reads = vi.mocked(readPocketRows);
    reads.mockClear();
    const bad = await app.inject({ method: 'PATCH', url: `/api/v1/libraries/${lib}/collection/items/${randomUUID()}`, payload: { shelfLocation: 'Z9' } });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    await shelfOf();
    expect(reads).toHaveBeenCalledTimes(0);
  });

  it('gzips for a browser that accepts it', async () => {
    const ids = Array.from({ length: 300 }, () => randomUUID());
    await db.insert(localAlbums).values(ids.map((id, i) => ({
      id, libraryId: lib, clusterKey: `pocket-${id}`, dirPaths: [`Bulk/${i}`], titleGuess: `Bulk ${i}`, artistGuess: 'Bulk', trackCount: 1, state: 'matched' as const, formats: ['flac'],
    })));
    try {
      const all = Array.from({ length: 64 }, (_, i) => hex(i)).join(',');
      const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${all}`, { 'accept-encoding': 'gzip, deflate, br' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe('gzip');
      expect(String(res.headers.vary).toLowerCase()).toContain('accept-encoding');
      const body = JSON.parse(gunzipSync(res.rawPayload).toString('utf8')) as PocketBucketsResponse;
      expect(body.buckets.length).toBeGreaterThan(0);
      const plain = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${all}`);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect((plain.json() as PocketBucketsResponse).version).toBe(body.version);
      // an explicit refusal is honoured
      for (const refusal of ['gzip;q=0', 'gzip;q=0, *', '*;q=0']) {
        const refused = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${all}`, { 'accept-encoding': refusal });
        expect(refused.headers['content-encoding']).toBeUndefined();
        expect((refused.json() as PocketBucketsResponse).version).toBe(body.version);
      }
    } finally {
      await db.delete(localAlbums).where(sql`${localAlbums.id} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
    }
  });

  it('refuses a bad bucket list and an unknown library', async () => {
    for (const bad of ['', 'zz', '100', '1,,2', Array.from({ length: 65 }, (_, i) => hex(i)).join(',')]) {
      const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${bad}`);
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain('Bad bucket list');
    }
    // a repeated parameter (Fastify reads it as an array) is a client error, not a 500
    const repeated = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=00&buckets=01`);
    expect(repeated.statusCode).toBe(400);
    expect(JSON.stringify(repeated.json())).toContain('Bad bucket list');
    expect((await get(`/api/v1/libraries/${randomUUID()}/pocket-index`)).statusCode).toBe(404);
    expect((await get('/api/v1/libraries/not-a-library/pocket-index')).statusCode).toBe(404);
  });

  it('does not keep a computation a write invalidated while it ran', async () => {
    const lib_ = await import('../../lib/pocketIndex.js');
    const real = (await vi.importActual<typeof import('../../lib/pocketIndex.js')>('../../lib/pocketIndex.js')).readPocketRows;
    const reads = vi.mocked(lib_.readPocketRows);
    reads.mockClear();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started!: () => void;
    const begun = new Promise<void>((r) => { started = r; });
    reads.mockImplementationOnce(async (...args) => {
      const rows = await real(...args);
      started();
      await gate;
      return rows;
    });
    const shelfOf = (res: { json: () => unknown }) =>
      (res.json() as PocketBucketsResponse).buckets[0]!.physical.find((r) => r[0] === copyId)![5];
    const url = `/api/v1/libraries/${lib}/pocket-index?buckets=${hex(bucketOf(copyId))}`;
    const slow = get(url);
    await begun;
    // a write lands (and clears the cache) after the read, before it is stored
    const before = (await db.select().from(collectionItems).where(eq(collectionItems.id, copyId)))[0]!.shelfLocation;
    const next = before === 'F1' ? 'F2' : 'F1';
    const patch = await app.inject({ method: 'PATCH', url: `/api/v1/libraries/${lib}/collection/items/${copyId}`, payload: { shelfLocation: next } });
    expect(patch.statusCode).toBe(200);
    release();
    expect(shelfOf(await slow)).toBe(before);
    // the stale answer was not kept: the next request reads afresh
    expect(shelfOf(await get(url))).toBe(next);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('indexes both barcodes of a copy: its own and its pressing\'s', async () => {
    const [item] = await db.insert(collectionItems).values({
      libraryId: lib, collectionSourceId: tagaveSourceId, releaseId: relId, releaseGroupId: rgId, barcode: '5099749442728',
      basicInfo: { title: 'Kid A', artists: ['Radiohead'] }, formats: [],
    }).returning({ id: collectionItems.id });
    try {
      const res = await get(`/api/v1/libraries/${lib}/pocket-index?buckets=${hex(bucketOf(item!.id))}`);
      const row = (res.json() as PocketBucketsResponse).buckets[0]!.physical.find((r) => r[0] === item!.id)!;
      expect(row[6]).toBe('5099749442728');
      expect(row[9]).toEqual(['5099749442728', '0724384960650']);
    } finally {
      await db.delete(collectionItems).where(eq(collectionItems.id, item!.id));
      clearPocketCache();
    }
  });

  it('lists a linked app\'s mirror of an own record once, keeping its barcode for lookup', async () => {
    const [mod] = await db.select().from(installedModules).where(eq(installedModules.id, 'mc'));
    await db.insert(installedModules).values({ id: 'mc', enabled: true })
      .onConflictDoUpdate({ target: installedModules.id, set: { enabled: true } });
    const [mcSrc] = await db.insert(collectionSources).values({ libraryId: lib, provider: 'music-connections' }).returning({ id: collectionSources.id });
    const discogs = 900000000 + Math.floor(Math.random() * 1000000);
    const [own] = await db.insert(collectionItems).values({
      libraryId: lib, collectionSourceId: tagaveSourceId, discogsReleaseId: discogs, barcode: '4006381333931',
      basicInfo: { title: 'Mirrored', artists: ['Robin'] }, formats: [],
    }).returning({ id: collectionItems.id });
    const [mirror] = await db.insert(collectionItems).values({
      libraryId: lib, collectionSourceId: mcSrc!.id, discogsReleaseId: discogs, barcode: '9780201379624',
      basicInfo: { title: 'Mirrored', artists: ['Robin'] }, formats: [],
    }).returning({ id: collectionItems.id });
    try {
      const m = await manifest();
      // copyId and the own record: the mirror is not counted
      expect(m.counts.physical).toBe(2);
      const rows = await allRows();
      expect(rows.map((r) => r[0])).not.toContain(mirror!.id);
      const ownRow = rows.find((r) => r[0] === own!.id)!;
      expect(ownRow[6]).toBe('4006381333931');
      expect(ownRow[9]).toEqual(['4006381333931', '9780201379624']);
    } finally {
      await db.delete(collectionItems).where(sql`${collectionItems.id} in (${own!.id}, ${mirror!.id})`);
      await db.delete(collectionSources).where(eq(collectionSources.id, mcSrc!.id));
      if (mod) await db.update(installedModules).set({ enabled: mod.enabled }).where(eq(installedModules.id, 'mc'));
      else await db.delete(installedModules).where(eq(installedModules.id, 'mc'));
      clearPocketCache();
    }
  });

  it('resolves a wanted release group stored by its MusicBrainz id, as /me/wantlist does', async () => {
    const [want] = await db.insert(wantlistItems).values({
      libraryId: lib, collectionSourceId: tagaveSourceId, releaseGroupMbid: rgMbid, title: 'kid a (wanted)', artist: 'radiohead',
    }).returning({ id: wantlistItems.id });
    try {
      const rows = await allRows();
      const row = rows.find((r) => r[0] === want!.id)!;
      expect(row[3]).toBe(rgId);
      expect(row.slice(1, 3)).toEqual(['Kid A', 'Radiohead']);
    } finally {
      await db.delete(wantlistItems).where(eq(wantlistItems.id, want!.id));
      clearPocketCache();
    }
  });
});
