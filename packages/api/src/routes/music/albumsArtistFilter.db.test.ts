/**
 * The albums of one artist (`artistId`, the CLI's `albums --artist`): every
 * album whose release group credits that artist (release_group_artists), in
 * any position, so a credit under another album artist is included. It
 * applies to /albums and /albums/queue alike (both read albumQueryParts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { artists, files, libraries, localAlbums, localTracks, releaseGroupArtists, releaseGroups, scanRoots, users, makeDb } from '@tagave/db';
import { albumsQuerySchema, albumsQueueRequestSchema } from '@tagave/shared';
import { albumQueryParts } from './albums.js';

describe('albums query: artistId', () => {
  it('takes an artist id, and only a uuid, on /albums and /albums/queue', () => {
    const id = randomUUID();
    expect(albumsQuerySchema.parse({ artistId: id })).toEqual({ artistId: id });
    expect(albumsQueueRequestSchema.parse({ query: { artistId: id } }).query).toEqual({ artistId: id });
    expect(albumsQuerySchema.safeParse({ artistId: 'not-a-uuid' }).success).toBe(false);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('albums list: artistId filter (db)', () => {
  let db: any;
  let client: any;
  const userId = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();
  const anna = randomUUID();
  const ben = randomUUID();
  const rgIds: string[] = [];
  const ids: Record<string, string> = {};

  /** An album with one live track, its release group crediting `credits` in order (none: no release group). */
  const album = async (name: string, artistGuess: string, credits: string[]) => {
    let releaseGroupId: string | null = null;
    if (credits.length) {
      releaseGroupId = randomUUID();
      rgIds.push(releaseGroupId);
      await db.insert(releaseGroups).values({ id: releaseGroupId, mbid: randomUUID(), title: name });
      await db.insert(releaseGroupArtists).values(credits.map((artistId, position) => ({ releaseGroupId, artistId, position })));
    }
    const id = randomUUID();
    ids[name] = id;
    await db.insert(localAlbums).values({ id, libraryId, clusterKey: `k-${id}`, dirPaths: [name], titleGuess: name, artistGuess, releaseGroupId });
    const fileId = randomUUID();
    await db.insert(files).values({ handler: 'audio', id: fileId, libraryId, scanRootId: rootId, relPath: `${name}/01.flac` });
    await db.insert(localTracks).values({ localAlbumId: id, audioFileId: fileId, trackNo: 1 });
  };

  const names = async (query: Record<string, unknown>) => {
    const { conds } = albumQueryParts(libraryId, userId, query);
    const rows = await db.select({ id: localAlbums.id }).from(localAlbums).where(and(...conds));
    const byId = new Map(Object.entries(ids).map(([n, id]) => [id, n]));
    return rows.map((r: { id: string }) => byId.get(r.id)).sort();
  };

  beforeAll(async () => {
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;
    await db.insert(users).values({ id: userId, email: `af-${userId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'Artist filter', ownerUserId: userId });
    await db.insert(scanRoots).values({ id: rootId, libraryId, path: '/music/af', displayName: 'AF' });
    await db.insert(artists).values([{ id: anna, name: 'Anna Artist' }, { id: ben, name: 'Ben Artist' }]);
    await album('annaOwn', 'Anna Artist', [anna]);
    await album('benWithAnna', 'Ben Artist', [ben, anna]);
    await album('benOnly', 'Ben Artist', [ben]);
    // tagged with her name, never matched: no credit, so not hers by id
    await album('annaTagOnly', 'Anna Artist', []);
  });

  afterAll(async () => {
    await db.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db.delete(files).where(eq(files.libraryId, libraryId));
    await db.delete(scanRoots).where(eq(scanRoots.libraryId, libraryId));
    if (rgIds.length) await db.delete(releaseGroups).where(inArray(releaseGroups.id, rgIds));
    await db.delete(artists).where(inArray(artists.id, [anna, ben]));
    await db.delete(libraries).where(eq(libraries.id, libraryId));
    await db.delete(users).where(eq(users.id, userId));
    await client.end();
  });

  it('includes a credit under another album artist', async () => {
    expect(await names({ artistId: anna })).toEqual(['annaOwn', 'benWithAnna']);
    expect(await names({ artistId: ben })).toEqual(['benOnly', 'benWithAnna']);
  });

  it('combines with the other filters', async () => {
    expect(await names({ artistId: anna, q: 'own' })).toEqual(['annaOwn']);
  });

  it('a malformed or unknown id matches nothing instead of failing the query', async () => {
    expect(await names({ artistId: 'not-a-uuid' })).toEqual([]);
    expect(await names({ artistId: randomUUID() })).toEqual([]);
  });
});
