/**
 * Living Liner Label Catalogues API integration tests (Track 4 §3.4).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import {
  files, labels, libraries, localAlbums, localTracks, releaseGroups, releaseLabels, releases, scanRoots, users,
} from '@tagave/db';

describe.skipIf(!process.env.TEST_DATABASE_URL)('labels catalogue routes (db)', () => {
  let app: FastifyInstance;
  let db: any;
  let client: any;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();
  const warpId = randomUUID();
  const ecmId = randomUUID();
  const rg1 = randomUUID();
  const rg2 = randomUUID();
  const rg3 = randomUUID();
  const rel1 = randomUUID();
  const rel2 = randomUUID();
  const rel3 = randomUUID();
  const alb1 = randomUUID();
  const alb2 = randomUUID();
  const alb3 = randomUUID();

  const headers = { 'x-test-user': ownerId };

  beforeAll(async () => {
    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;

    await db.insert(users).values({ id: ownerId, email: `labels-${ownerId}@test.com`, passwordHash: 'x', role: 'owner' });
    await db.insert(libraries).values({ id: libraryId, name: 'Labels Lib', ownerUserId: ownerId, settings: {} });
    await db.insert(scanRoots).values({ id: rootId, libraryId, path: '/tmp/labels-root', displayName: 'root', validationStatus: 'ok' });

    await db.insert(labels).values([
      { id: warpId, mbid: randomUUID(), name: `Warp Records ${warpId.slice(0, 6)}`, country: 'GB' },
      { id: ecmId, mbid: randomUUID(), name: `ECM Records ${ecmId.slice(0, 6)}`, country: 'DE' },
    ]);
    await db.insert(releaseGroups).values([
      { id: rg1, mbid: randomUUID(), title: 'Selected Ambient Works' },
      { id: rg2, mbid: randomUUID(), title: 'Geogaddi' },
      { id: rg3, mbid: randomUUID(), title: 'The Köln Concert' },
    ]);
    await db.insert(releases).values([
      { id: rel1, releaseGroupId: rg1, mbid: randomUUID(), title: 'Selected Ambient Works', date: '1994-03-07' },
      { id: rel2, releaseGroupId: rg2, mbid: randomUUID(), title: 'Geogaddi', date: '2002-02-18' },
      { id: rel3, releaseGroupId: rg3, mbid: randomUUID(), title: 'The Köln Concert', date: '1975-11-30' },
    ]);
    await db.insert(releaseLabels).values([
      { releaseId: rel1, labelId: warpId, catalogNumber: 'WARPCD21' },
      { releaseId: rel2, labelId: warpId, catalogNumber: 'WARPCD101' },
      { releaseId: rel3, labelId: ecmId, catalogNumber: 'ECM 1064/65' },
    ]);

    await db.insert(localAlbums).values([
      {
        id: alb1, libraryId, clusterKey: `c:${alb1}`, dirPaths: ['Aphex/SAW'],
        titleGuess: 'Selected Ambient Works', artistGuess: 'Aphex Twin', yearGuess: 1994,
        formats: ['flac'], state: 'matched', releaseId: rel1, releaseGroupId: rg1,
      },
      {
        id: alb2, libraryId, clusterKey: `c:${alb2}`, dirPaths: ['BoC/Geogaddi'],
        titleGuess: 'Geogaddi', artistGuess: 'Boards of Canada', yearGuess: 2002,
        formats: ['mp3'], state: 'matched', releaseId: rel2, releaseGroupId: rg2,
      },
      {
        id: alb3, libraryId, clusterKey: `c:${alb3}`, dirPaths: ['Keith/Koln'],
        titleGuess: 'The Köln Concert', artistGuess: 'Keith Jarrett', yearGuess: 1975,
        formats: ['flac'], state: 'matched', releaseId: rel3, releaseGroupId: rg3,
      },
    ]);

    const f1 = randomUUID();
    const f2 = randomUUID();
    const f3 = randomUUID();
    await db.insert(files).values([
      { id: f1, libraryId, scanRootId: rootId, relPath: 'Aphex/SAW/01.flac', container: 'flac', lossless: true, status: 'present', handler: 'audio' },
      { id: f2, libraryId, scanRootId: rootId, relPath: 'BoC/Geogaddi/01.mp3', container: 'mp3', lossless: false, status: 'present', handler: 'audio' },
      { id: f3, libraryId, scanRootId: rootId, relPath: 'Keith/Koln/01.flac', container: 'flac', lossless: true, status: 'present', handler: 'audio' },
    ]);
    await db.insert(localTracks).values([
      { localAlbumId: alb1, audioFileId: f1, trackNo: 1, titleGuess: 'Track 1' },
      { localAlbumId: alb2, audioFileId: f2, trackNo: 1, titleGuess: 'Track 1' },
      { localAlbumId: alb3, audioFileId: f3, trackNo: 1, titleGuess: 'Part I' },
    ]);

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createLabelsRoutes } = await import('./labels.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@test.com`, role: 'owner' } as any) : undefined;
    });
    await app.register(createLabelsRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await db.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db.delete(releaseLabels).where(inArray(releaseLabels.releaseId, [rel1, rel2, rel3]));
    await db.delete(releases).where(inArray(releases.id, [rel1, rel2, rel3]));
    await db.delete(releaseGroups).where(inArray(releaseGroups.id, [rg1, rg2, rg3]));
    await db.delete(labels).where(inArray(labels.id, [warpId, ecmId]));
    await db.delete(libraries).where(eq(libraries.id, libraryId));
    await db.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
  });

  it('lists labels with album counts, year spans, search, and sort order', async () => {
    const byAlbums = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/labels?sort=albums`,
      headers,
    });
    expect(byAlbums.statusCode).toBe(200);
    const body = byAlbums.json();
    expect(body.total).toBe(2);
    expect(body.items[0]).toMatchObject({
      id: warpId,
      country: 'GB',
      albumCount: 2,
      yearFrom: 1994,
      yearTo: 2002,
    });
    expect(body.items[1]).toMatchObject({
      id: ecmId,
      country: 'DE',
      albumCount: 1,
      yearFrom: 1975,
      yearTo: 1975,
    });

    const byName = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/labels?sort=name`,
      headers,
    });
    expect(byName.json().items.map((l: any) => l.id)).toEqual([ecmId, warpId]);

    const filtered = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/labels?q=ecm`,
      headers,
    });
    expect(filtered.json().total).toBe(1);
    expect(filtered.json().items[0].id).toBe(ecmId);
  });

  it('returns label detail with catalog numbers, format distribution, and sorting', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/labels/${warpId}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.label).toMatchObject({ id: warpId, country: 'GB' });
    expect(body.albumCount).toBe(2);
    expect(body.yearFrom).toBe(1994);
    expect(body.yearTo).toBe(2002);
    expect(body.formats).toEqual([
      { format: 'lossless', count: 1 },
      { format: 'lossy', count: 1 },
    ]);
    expect(body.albums.map((a: any) => ({ title: a.title, catalogNumber: a.catalogNumber, year: a.year }))).toEqual([
      { title: 'Selected Ambient Works', catalogNumber: 'WARPCD21', year: 1994 },
      { title: 'Geogaddi', catalogNumber: 'WARPCD101', year: 2002 },
    ]);

    const byCatalog = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/labels/${warpId}?sort=catalog`,
      headers,
    });
    expect(byCatalog.json().albums.map((a: any) => a.catalogNumber)).toEqual(['WARPCD101', 'WARPCD21']);

    const missing = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/labels/${randomUUID()}`,
      headers,
    });
    expect(missing.statusCode).toBe(404);
  });
});
