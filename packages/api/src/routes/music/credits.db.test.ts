/**
 * Living Liner Credits & People API integration tests (Track 4 §3.3).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { artists, credits, libraries, localAlbums, releaseGroups, releases, users } from '@tagave/db';

describe.skipIf(!process.env.TEST_DATABASE_URL)('credits & people routes (db)', () => {
  let app: FastifyInstance;
  let db: any;
  let client: any;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const otherLibraryId = randomUUID();
  const rg1 = randomUUID();
  const rg2 = randomUUID();
  const rel1 = randomUUID();
  const rel2 = randomUUID();
  const album1 = randomUUID();
  const album2 = randomUUID();
  const unmatchedAlbum = randomUUID();
  const producerId = randomUUID();
  const mixerId = randomUUID();
  const musicianId = randomUUID();

  const headers = { 'x-test-user': ownerId };

  beforeAll(async () => {
    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;

    await db.insert(users).values({ id: ownerId, email: `credits-${ownerId}@test.com`, passwordHash: 'x', role: 'owner' });
    await db.insert(libraries).values([
      { id: libraryId, name: 'Credits Lib', ownerUserId: ownerId, settings: {} },
      { id: otherLibraryId, name: 'Other Lib', ownerUserId: ownerId, settings: {} },
    ]);
    await db.insert(artists).values([
      { id: producerId, mbid: randomUUID(), name: 'Nigel Godrich', country: 'GB', type: 'Person' },
      { id: mixerId, mbid: randomUUID(), name: 'Bob Ludwig', country: 'US', type: 'Person' },
      { id: musicianId, mbid: randomUUID(), name: 'Jonny Greenwood', country: 'GB', type: 'Person' },
    ]);
    await db.insert(releaseGroups).values([
      { id: rg1, mbid: randomUUID(), title: 'OK Computer' },
      { id: rg2, mbid: randomUUID(), title: 'In Rainbows' },
    ]);
    await db.insert(releases).values([
      { id: rel1, releaseGroupId: rg1, mbid: randomUUID(), title: 'OK Computer' },
      { id: rel2, releaseGroupId: rg2, mbid: randomUUID(), title: 'In Rainbows' },
    ]);
    await db.insert(localAlbums).values([
      {
        id: album1,
        libraryId,
        clusterKey: `c:${album1}`,
        dirPaths: ['Radiohead/OK Computer'],
        titleGuess: 'OK Computer',
        artistGuess: 'Radiohead',
        yearGuess: 1997,
        trackCount: 12,
        state: 'matched',
        releaseId: rel1,
        releaseGroupId: rg1,
      },
      {
        id: album2,
        libraryId,
        clusterKey: `c:${album2}`,
        dirPaths: ['Radiohead/In Rainbows'],
        titleGuess: 'In Rainbows',
        artistGuess: 'Radiohead',
        yearGuess: 2007,
        trackCount: 10,
        state: 'matched',
        releaseId: rel2,
        releaseGroupId: rg2,
      },
      {
        id: unmatchedAlbum,
        libraryId,
        clusterKey: `c:${unmatchedAlbum}`,
        dirPaths: ['Demo/Tape'],
        titleGuess: 'Demo Tape',
        artistGuess: 'Unknown',
        state: 'unidentified',
      },
    ]);

    await db.insert(credits).values([
      {
        entityType: 'release',
        entityId: rel1,
        artistId: producerId,
        creditedName: 'Nigel Godrich',
        role: 'producer',
        roleGroup: 'producer',
        source: 'musicbrainz',
      },
      {
        entityType: 'release',
        entityId: rel1,
        artistId: mixerId,
        creditedName: 'Bob Ludwig',
        role: 'mastering',
        roleGroup: 'mastering',
        source: 'musicbrainz',
      },
      {
        entityType: 'release',
        entityId: rel1,
        artistId: null,
        placeName: "St Catherine's Court",
        placeMbid: randomUUID(),
        role: 'recorded at',
        roleGroup: 'studio',
        source: 'musicbrainz',
      },
      {
        entityType: 'release',
        entityId: rel1,
        artistId: musicianId,
        creditedName: 'Jonny Greenwood',
        role: 'instrument',
        roleGroup: 'musician',
        attributes: ['guitar'],
        trackPosition: 1,
        source: 'musicbrainz',
      },
      {
        entityType: 'release',
        entityId: rel1,
        artistId: musicianId,
        creditedName: 'Jonny Greenwood',
        role: 'instrument',
        roleGroup: 'musician',
        attributes: ['mellotron'],
        trackPosition: 4,
        source: 'musicbrainz',
      },
      {
        entityType: 'release',
        entityId: rel2,
        artistId: producerId,
        creditedName: 'Nigel Godrich',
        role: 'producer',
        roleGroup: 'producer',
        source: 'musicbrainz',
      },
      {
        entityType: 'release',
        entityId: rel2,
        artistId: producerId,
        creditedName: 'Nigel Godrich',
        role: 'mix',
        roleGroup: 'mixing',
        source: 'musicbrainz',
      },
    ]);

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createCreditsRoutes } = await import('./credits.js');
    const { createSearchRoutes } = await import('../core/search.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@test.com`, role: 'owner' } as any) : undefined;
    });
    await app.register(createCreditsRoutes, { prefix: '/api/v1' });
    await app.register(createSearchRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await db.delete(credits).where(inArray(credits.entityId, [rel1, rel2]));
    await db.delete(localAlbums).where(inArray(localAlbums.libraryId, [libraryId, otherLibraryId]));
    await db.delete(releases).where(inArray(releases.id, [rel1, rel2]));
    await db.delete(releaseGroups).where(inArray(releaseGroups.id, [rg1, rg2]));
    await db.delete(artists).where(inArray(artists.id, [producerId, mixerId, musicianId]));
    await db.delete(libraries).where(inArray(libraries.id, [libraryId, otherLibraryId]));
    await db.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
  });

  it('returns grouped album credits, collapses recording-level tracks, and computes top-3 highlights', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/${album1}/credits`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.groups.map((g: any) => g.roleGroup)).toEqual(['producer', 'mastering', 'studio', 'musician']);
    expect(body.highlights).toEqual([
      { roleGroup: 'producer', label: 'Produced by', artistId: producerId, name: 'Nigel Godrich' },
      { roleGroup: 'mastering', label: 'Mastered by', artistId: mixerId, name: 'Bob Ludwig' },
      { roleGroup: 'studio', label: 'Recorded at', artistId: null, name: "St Catherine's Court" },
    ]);

    const musicianGroup = body.groups.find((g: any) => g.roleGroup === 'musician');
    expect(musicianGroup.entries).toHaveLength(1);
    expect(musicianGroup.entries[0]).toMatchObject({
      artistId: musicianId,
      name: 'Jonny Greenwood',
      role: 'instrument',
      attributes: ['guitar', 'mellotron'],
      trackPositions: [1, 4],
    });
  });

  it('returns empty credits for an unmatched album and 404 for cross-library album', async () => {
    const empty = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/${unmatchedAlbum}/credits`,
      headers,
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ groups: [], highlights: [] });

    const cross = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${otherLibraryId}/albums/${album1}/credits`,
      headers,
    });
    expect(cross.statusCode).toBe(404);
  });

  it('lists credited albums for a person sorted chronologically with roleGroup filtering', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/people/${producerId}/credits`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.artist).toMatchObject({ id: producerId, name: 'Nigel Godrich', country: 'GB', type: 'Person' });
    expect(body.countsByRoleGroup).toEqual({ producer: 2, mixing: 1 });
    expect(body.total).toBe(2);
    expect(body.items.map((i: any) => i.title)).toEqual(['In Rainbows', 'OK Computer']);

    const filtered = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/people/${producerId}/credits?roleGroup=mixing`,
      headers,
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().total).toBe(1);
    expect(filtered.json().items.map((i: any) => i.title)).toEqual(['In Rainbows']);

    const bad = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/people/${producerId}/credits?roleGroup=invalid`,
      headers,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('browses and searches credited people and studios via /credits and /search', async () => {
    const all = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/credits`,
      headers,
    });
    expect(all.statusCode).toBe(200);
    expect(all.json().items[0]).toMatchObject({
      kind: 'person',
      artistId: producerId,
      name: 'Nigel Godrich',
      albumCount: 2,
    });

    const studioSearch = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/credits?q=catherine&roleGroup=studio`,
      headers,
    });
    expect(studioSearch.statusCode).toBe(200);
    expect(studioSearch.json().items).toHaveLength(1);
    expect(studioSearch.json().items[0]).toMatchObject({
      kind: 'studio',
      artistId: null,
      name: "St Catherine's Court",
      albumCount: 1,
    });

    const globalSearch = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/search?q=godrich&kind=credits`,
      headers,
    });
    expect(globalSearch.statusCode).toBe(200);
    expect(globalSearch.json().credits).toEqual([
      expect.objectContaining({ kind: 'person', artistId: producerId, name: 'Nigel Godrich', albumCount: 2 }),
    ]);
  });
});
