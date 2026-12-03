/**
 * The physical collection against a real database: "I own this on vinyl/CD"
 * links the new item to the album at once, a double submit adds one item and
 * queues one Discogs push, an older copy answers "already owned" until the
 * owner asks for another copy, duplicates are found and removed from Discogs
 * through collection.remove, and unmapped records get one-click suggestions.
 * Discogs is never called: pg-boss is mocked and the push job is not run.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { collectionItems, collectionSources, libraries, localAlbums, releaseGroups, releases, users } from '@tagave/db';

const boss = vi.hoisted(() => ({
  createQueue: vi.fn(async () => undefined),
  send: vi.fn(async (): Promise<string | null> => 'boss-job-1'),
}));
vi.mock('../../boss.js', () => ({ getBoss: async () => boss }));

describe.skipIf(!process.env.TEST_DATABASE_URL)('physical collection (db)', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof import('../../db.js')['getDb']>;
  let client: { end: () => Promise<void> };
  const userId = randomUUID();
  const libraryId = randomUUID();
  const rgId = randomUUID();
  const relId = randomUUID();
  const albumId = randomUUID();
  const otherAlbumId = randomUUID();
  const unidentifiedAlbumId = randomUUID();
  // unique per run: releases.discogs_release_id is unique across the shared test db
  const discogsId = 900_000_000 + Math.floor(Math.random() * 90_000_000);
  const pushes = () => boss.send.mock.calls.filter((c) => (c as unknown[])[0] === 'collection.push');
  const items = () => db.select().from(collectionItems).where(eq(collectionItems.libraryId, libraryId));

  beforeAll(async () => {
    const dbUrl = process.env.TEST_DATABASE_URL;
    if (!dbUrl) throw new Error('TEST_DATABASE_URL not set — these suites delete rows and must never run against DATABASE_URL');
    const { initDb, getDb } = await import('../../db.js');
    const conn = await initDb(dbUrl);
    client = conn.client;
    db = getDb();
    await db.insert(users).values({ id: userId, email: `physical-${userId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'Physical test', ownerUserId: userId });
    await db.insert(releaseGroups).values({ id: rgId, mbid: randomUUID(), title: 'Yellow & Green', primaryType: 'Album' });
    await db.insert(releases).values({ id: relId, mbid: randomUUID(), releaseGroupId: rgId, title: 'Yellow & Green', discogsReleaseId: discogsId, trackCount: 18 });
    await db.insert(localAlbums).values([
      { id: albumId, libraryId, clusterKey: `p-${albumId}`, dirPaths: ['Baroness/Yellow & Green'], titleGuess: 'Yellow & Green', artistGuess: 'Baroness',
        yearGuess: 2012, trackCount: 18, state: 'matched', releaseId: relId, releaseGroupId: rgId },
      { id: otherAlbumId, libraryId, clusterKey: `p-${otherAlbumId}`, dirPaths: ['Baroness/Purple'], titleGuess: 'Purple', artistGuess: 'Baroness',
        yearGuess: 2015, trackCount: 10, state: 'matched' },
      { id: unidentifiedAlbumId, libraryId, clusterKey: `p-${unidentifiedAlbumId}`, dirPaths: ['Unknown/Tape'], titleGuess: 'Tape', artistGuess: 'Someone', state: 'pending' },
    ]);

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createCollectionRoutes } = await import('./collection.js');
    app = Fastify();
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      request.user = { id: userId, email: 'owner@test.com', displayName: 'Owner', role: 'owner', createdAt: new Date().toISOString() };
    });
    await app.register(createCollectionRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (!db) return;
    await db.delete(libraries).where(eq(libraries.id, libraryId)); // cascades items, sources, albums
    await db.delete(releaseGroups).where(eq(releaseGroups.id, rgId)); // cascades the release
    await db.delete(users).where(eq(users.id, userId));
    await client.end();
  });

  beforeEach(async () => {
    boss.send.mockClear();
    await db.delete(collectionItems).where(eq(collectionItems.libraryId, libraryId));
  });

  const addFromAlbum = (payload: Record<string, unknown> = {}, id = albumId) =>
    app.inject({ method: 'POST', url: `/api/v1/libraries/${libraryId}/albums/${id}/collection`, payload: { discogsReleaseId: discogsId, ...payload } });

  it('links a copy added from an album to that album, its release and release group', async () => {
    const res = await addFromAlbum();
    expect(res.statusCode).toBe(202);
    const { itemId, created } = res.json() as { itemId: string; created: boolean };
    expect(created).toBe(true);
    const [row] = await items();
    expect(row).toMatchObject({
      id: itemId, discogsReleaseId: discogsId, releaseId: relId, releaseGroupId: rgId, localAlbumId: albumId,
      mappingState: 'manual', mappingSource: 'owner', pushState: 'pending',
    });
    expect(pushes()).toHaveLength(1);
    // the album now reads as physical + digital: "Both", not "Unmapped"
    const both = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=both` });
    expect((both.json() as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([itemId]);
    const unmapped = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=unmapped` });
    expect((unmapped.json() as { items: unknown[] }).items).toHaveLength(0);
    // facets are marked stale so the grid's "owned" facet recounts
    const [fs] = await db.execute(sql`select dirty_at from filter_rail_state where library_id = ${libraryId}`) as unknown as Array<{ dirty_at: unknown }>;
    expect(fs?.dirty_at).toBeTruthy();
  });

  it('links an album that has no release group by the album alone', async () => {
    const res = await addFromAlbum({ discogsReleaseId: discogsId + 1 }, unidentifiedAlbumId);
    expect(res.statusCode).toBe(202);
    const [row] = await items();
    expect(row).toMatchObject({ localAlbumId: unidentifiedAlbumId, releaseGroupId: null, mappingState: 'manual' });
  });

  it('adds one item and queues one push when the same click arrives twice', async () => {
    const [a, b] = await Promise.all([addFromAlbum(), addFromAlbum()]);
    const ids = [a, b].map((r) => (r.json() as { itemId: string }).itemId);
    expect(ids[0]).toBe(ids[1]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 202]);
    expect(await items()).toHaveLength(1);
    expect(pushes()).toHaveLength(1);
  });

  it('answers "already owned" for an older copy, and adds another copy only when asked', async () => {
    const first = await addFromAlbum();
    const firstId = (first.json() as { itemId: string }).itemId;
    await db.update(collectionItems)
      .set({ createdAt: new Date(Date.now() - 60 * 60_000), formats: [{ name: 'CD', qty: '1' }] })
      .where(eq(collectionItems.id, firstId));
    boss.send.mockClear();

    const again = await addFromAlbum();
    expect(again.statusCode).toBe(409);
    const body = again.json() as { code: string; detail: string; existing: Array<{ id: string; format: string }> };
    expect(body.code).toBe('already_owned');
    expect(body.detail).toBe('You already have this on CD.');
    expect(body.existing.map((e) => e.id)).toEqual([firstId]);
    expect(pushes()).toHaveLength(0);

    const another = await addFromAlbum({ anotherCopy: true });
    expect(another.statusCode).toBe(202);
    expect(await items()).toHaveLength(2);
    expect(pushes()).toHaveLength(1);
    // the yes itself landing twice still adds one copy
    const yesAgain = await addFromAlbum({ anotherCopy: true });
    expect(yesAgain.statusCode).toBe(200);
    expect(await items()).toHaveLength(2);
    // a copy the owner meant is not flagged as a duplicate
    const extra = (await items()).find((r) => r.id !== firstId);
    expect(extra?.extraCopy).toBe(true);
    const sources = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection-sources` });
    expect((sources.json() as { sources: Array<{ counts: Record<string, number> }> }).sources[0]!.counts['duplicates']).toBe(0);
  });

  it('links the unmapped copy already in the collection instead of adding a second one', async () => {
    // a record synced from Discogs that tagave never placed (the Baroness case)
    const [src] = await db.select().from(collectionSources).where(eq(collectionSources.libraryId, libraryId));
    const sourceId = src?.id ?? (await db.insert(collectionSources).values({ libraryId, provider: 'discogs' }).returning())[0]!.id;
    const [synced] = await db.insert(collectionItems).values({
      libraryId, collectionSourceId: sourceId, discogsReleaseId: discogsId, providerItemId: `${discogsId}9`,
      mappingState: 'unmapped', pushState: 'synced', createdAt: new Date(Date.now() - 60 * 60_000),
      basicInfo: { title: 'Yellow & Green', artists: ['Baroness'], year: 2012 },
    }).returning();

    const res = await addFromAlbum();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { itemId: string; created: boolean; linkedExisting: boolean; previous: Record<string, unknown> };
    expect(body).toMatchObject({ itemId: synced!.id, created: false, linkedExisting: true });
    expect(body.previous).toMatchObject({ mappingState: 'unmapped', localAlbumId: null });
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ localAlbumId: albumId, releaseGroupId: rgId, releaseId: relId, mappingState: 'manual', mappingSource: 'owner', pushState: 'synced' });
    expect(pushes()).toHaveLength(0);

    // a second click now finds it linked and asks before adding another copy
    const again = await addFromAlbum();
    expect(again.statusCode).toBe(409);

    // Undo unlinks it; the copy stays in the collection
    const undo = await app.inject({ method: 'POST', url: `/api/v1/collection-items/${synced!.id}/restore-link`, payload: body.previous });
    expect(undo.statusCode).toBe(200);
    const [after] = await items();
    expect(after).toMatchObject({ id: synced!.id, localAlbumId: null, releaseGroupId: null, mappingState: 'unmapped', mappingSource: null });
  });

  it('adds a fresh copy after an Undo that is still leaving Discogs', async () => {
    const { itemId } = (await addFromAlbum()).json() as { itemId: string };
    // the push finished: Discogs holds an instance, so Undo queues a removal
    await db.update(collectionItems).set({ providerItemId: `${discogsId}5`, pushState: 'synced' }).where(eq(collectionItems.id, itemId));
    const undo = await app.inject({ method: 'DELETE', url: `/api/v1/collection-items/${itemId}` });
    expect(undo.statusCode).toBe(202);
    const [leaving] = await items();
    expect(leaving).toMatchObject({ pushState: 'removing', removedAt: null });
    boss.send.mockClear();

    // the copy being removed no longer counts: a new add is a new copy
    const readd = await addFromAlbum();
    expect(readd.statusCode).toBe(202);
    expect((readd.json() as { itemId: string }).itemId).not.toBe(itemId);
    expect(pushes()).toHaveLength(1);
    // and the leaving copy is not reported as a duplicate of it
    const sources = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection-sources` });
    expect((sources.json() as { sources: Array<{ counts: Record<string, number> }> }).sources[0]!.counts['duplicates']).toBe(0);
  });

  it('links a copy added by Discogs URL when tagave knows the release', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/v1/libraries/${libraryId}/collection/items`, payload: { input: `https://www.discogs.com/release/${discogsId}-Baroness-Yellow-Green` } });
    expect(res.statusCode).toBe(202);
    const [row] = await items();
    expect(row).toMatchObject({ releaseId: relId, releaseGroupId: rgId, localAlbumId: albumId, mappingState: 'auto', mappingSource: 'release_id' });
  });

  describe('duplicates', () => {
    const seedTwins = async () => {
      const [src] = await db.select().from(collectionSources).where(eq(collectionSources.libraryId, libraryId));
      const sourceId = src?.id ?? (await db.insert(collectionSources).values({ libraryId, provider: 'discogs' }).returning())[0]!.id;
      const older = randomUUID();
      const newer = randomUUID();
      const base = {
        libraryId, collectionSourceId: sourceId, discogsReleaseId: discogsId + 7, mappingState: 'unmapped', pushState: 'synced',
        basicInfo: { title: 'Yellow & Green', artists: ['Baroness'], year: 2012, formats: [{ name: 'CD', qty: '2' }] },
      };
      await db.insert(collectionItems).values([
        { ...base, id: older, providerItemId: `${discogsId}1`, createdAt: new Date(Date.now() - 10_000) },
        { ...base, id: newer, providerItemId: `${discogsId}2`, createdAt: new Date(Date.now() - 5_000) },
      ]);
      return { older, newer };
    };

    it('finds the extra copy and counts it', async () => {
      const { older, newer } = await seedTwins();
      const res = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=duplicates` });
      const list = (res.json() as { items: Array<{ id: string; copies: number; duplicateOf: string | null; format: string }> }).items;
      expect(list.map((i) => i.id)).toEqual([older, newer]);
      expect(list.find((i) => i.id === newer)).toMatchObject({ copies: 2, duplicateOf: older, format: '2×CD' });
      expect(list.find((i) => i.id === older)?.duplicateOf).toBeNull();
      const sources = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection-sources` });
      const counts = (sources.json() as { sources: Array<{ counts: Record<string, number> }> }).sources[0]!.counts;
      expect(counts).toMatchObject({ duplicates: 1, unmapped: 2 });
    });

    it('stops flagging the pair once the owner says they own both', async () => {
      const { newer } = await seedTwins();
      const res = await app.inject({ method: 'POST', url: `/api/v1/collection-items/${newer}/keep-both` });
      expect(res.statusCode).toBe(200);
      const list = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=duplicates` });
      expect((list.json() as { items: unknown[] }).items).toHaveLength(0);
      const all = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=unmapped` });
      expect((all.json() as { items: Array<{ duplicateOf: string | null }> }).items.every((i) => i.duplicateOf === null)).toBe(true);
      const sources = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection-sources` });
      expect((sources.json() as { sources: Array<{ counts: Record<string, number> }> }).sources[0]!.counts['duplicates']).toBe(0);
    });

    it('removes the duplicate from Discogs through collection.remove', async () => {
      const { newer } = await seedTwins();
      const res = await app.inject({ method: 'DELETE', url: `/api/v1/collection-items/${newer}` });
      expect(res.statusCode).toBe(202);
      expect(boss.send).toHaveBeenCalledWith('collection.remove', { libraryId, itemId: newer }, expect.anything());
      const [row] = await db.select().from(collectionItems).where(eq(collectionItems.id, newer));
      expect(row?.pushState).toBe('removing');
    });

    it('the page’s list (view=active) holds every record still in the collection: not one on its way out, not one gone from Discogs', async () => {
      const { older, newer } = await seedTwins();
      const goneId = randomUUID();
      const [src] = await db.select().from(collectionSources).where(eq(collectionSources.libraryId, libraryId));
      await db.insert(collectionItems).values({
        id: goneId, libraryId, collectionSourceId: src!.id, discogsReleaseId: discogsId + 8, mappingState: 'unmapped', pushState: 'synced', removedAt: new Date(),
        basicInfo: { title: 'Gone', artists: ['Someone'] },
      });
      const list = async () => ((await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=active` })).json() as { items: Array<{ id: string; copies: number }> }).items;
      const before = await list();
      expect(before.map((i) => i.id).sort()).toEqual([older, newer].sort());
      expect(before.every((i) => i.copies === 2)).toBe(true);
      await app.inject({ method: 'DELETE', url: `/api/v1/collection-items/${newer}` });
      const after = await list();
      expect(after.map((i) => i.id)).toEqual([older]);
      expect(after[0]?.copies).toBe(1);
    });
  });

  it('deletes a copy that never reached Discogs outright (Undo before the push)', async () => {
    const { itemId } = (await addFromAlbum()).json() as { itemId: string };
    const res = await app.inject({ method: 'DELETE', url: `/api/v1/collection-items/${itemId}` });
    expect(res.statusCode).toBe(202);
    expect(await items()).toHaveLength(0);
    expect(boss.send.mock.calls.some((c) => (c as unknown[])[0] === 'collection.remove')).toBe(false);
  });

  describe('unmapped records', () => {
    const seedUnmapped = async () => {
      const res = await app.inject({ method: 'POST', url: `/api/v1/libraries/${libraryId}/collection/items`, payload: { input: String(discogsId + 3) } });
      const { itemId } = res.json() as { itemId: string };
      await db.update(collectionItems)
        .set({ basicInfo: { title: 'Yellow & Green', artists: ['Baroness (2)'], year: 2012 } })
        .where(eq(collectionItems.id, itemId));
      return itemId;
    };

    it('suggests the matching album from the library first', async () => {
      const itemId = await seedUnmapped();
      const res = await app.inject({ method: 'GET', url: `/api/v1/collection-items/${itemId}/suggestions` });
      expect(res.statusCode).toBe(200);
      const { suggestions } = res.json() as { suggestions: Array<{ id: string; title: string; artist: string; year: number; trackCount: number }> };
      expect(suggestions[0]).toMatchObject({ id: albumId, title: 'Yellow & Green', artist: 'Baroness', year: 2012, trackCount: 18 });
      expect(suggestions.map((s) => s.id)).not.toContain(otherAlbumId);
    });

    it('puts the album matched to the same Discogs release first', async () => {
      const itemId = await seedUnmapped();
      await db.update(collectionItems).set({ discogsReleaseId: discogsId, basicInfo: { title: 'Y&G', artists: ['Baroness'] } }).where(eq(collectionItems.id, itemId));
      const res = await app.inject({ method: 'GET', url: `/api/v1/collection-items/${itemId}/suggestions` });
      const { suggestions } = res.json() as { suggestions: Array<{ id: string; sameDiscogsRelease: boolean; score: number }> };
      expect(suggestions[0]).toMatchObject({ id: albumId, sameDiscogsRelease: true, score: 1 });
    });

    it('links to the album the owner picked', async () => {
      const itemId = await seedUnmapped();
      const res = await app.inject({ method: 'POST', url: `/api/v1/collection-items/${itemId}/link`, payload: { localAlbumId: albumId } });
      expect(res.statusCode).toBe(200);
      const [row] = await db.select().from(collectionItems).where(eq(collectionItems.id, itemId));
      expect(row).toMatchObject({ localAlbumId: albumId, releaseId: relId, releaseGroupId: rgId, mappingState: 'manual', mappingSource: 'owner' });
    });

    it('keeps a record the owner says is not in the library as physical-only', async () => {
      const itemId = await seedUnmapped();
      await app.inject({ method: 'POST', url: `/api/v1/collection-items/${itemId}/link`, payload: { notInLibrary: true } });
      const res = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=physical_only` });
      expect((res.json() as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([itemId]);
    });

    it('links by a pasted Discogs or MusicBrainz address tagave knows', async () => {
      const itemId = await seedUnmapped();
      const res = await app.inject({ method: 'POST', url: `/api/v1/collection-items/${itemId}/map`, payload: { input: `https://www.discogs.com/release/${discogsId}` } });
      expect(res.statusCode).toBe(200);
      const [row] = await db.select().from(collectionItems).where(eq(collectionItems.id, itemId));
      expect(row).toMatchObject({ releaseId: relId, localAlbumId: albumId, mappingState: 'manual' });
    });

    it('says so when the pasted release is unknown', async () => {
      const itemId = await seedUnmapped();
      const res = await app.inject({ method: 'POST', url: `/api/v1/collection-items/${itemId}/map`, payload: { input: 'https://www.discogs.com/release/1' } });
      expect(res.statusCode).toBe(404);
      expect((res.json() as { detail: string }).detail).toMatch(/does not know that release/);
    });
  });

  // ── a collection relayed by a linked app (Music ID: Discogs via Music ID) ─

  describe('a relayed collection', () => {
    let relayedSource: string;
    let mcWas = false;
    const setMc = async (on: boolean) => {
      await db.execute(sql`update installed_modules set enabled = ${on}, enabled_at = case when ${on} then now() end where id = 'mc'`);
    };
    const ownSource = async () => {
      const [src] = await db.select().from(collectionSources).where(and(eq(collectionSources.libraryId, libraryId), eq(collectionSources.provider, 'discogs')));
      return src?.id ?? (await db.insert(collectionSources).values({ libraryId, provider: 'discogs' }).returning())[0]!.id;
    };
    const list = async (view = 'active') =>
      ((await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=${view}` })).json() as {
        items: Array<{ id: string; source: { label: string; relayed: boolean }; duplicateOf: string | null }>;
      }).items;
    const sources = async () =>
      ((await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection-sources` })).json() as {
        sources: Array<{ provider: string; label: string; counts: Record<string, number> }>;
      }).sources;
    const relayed = async (over: Partial<typeof collectionItems.$inferInsert> = {}) => {
      const [row] = await db.insert(collectionItems).values({
        libraryId, collectionSourceId: relayedSource, providerItemId: `discogs:${randomUUID()}`, discogsReleaseId: discogsId,
        releaseGroupId: rgId, mappingState: 'auto', mappingSource: 'mc', pushState: 'synced',
        formats: [{ name: 'Vinyl', qty: '1' }], basicInfo: { title: 'Yellow & Green', artists: ['Baroness'] }, ...over,
      }).returning({ id: collectionItems.id });
      return row!.id;
    };

    beforeAll(async () => {
      const [m] = await db.execute(sql`select enabled from installed_modules where id = 'mc'`) as unknown as Array<{ enabled: boolean }>;
      mcWas = m?.enabled === true;
      relayedSource = (await db.insert(collectionSources).values({ libraryId, provider: 'music-connections', username: 'music-id' }).returning())[0]!.id;
    });
    beforeEach(async () => setMc(true));
    afterAll(async () => setMc(mcWas));

    it('names its source "Discogs via Music ID", is never a duplicate, and cannot be removed or pushed from here', async () => {
      const a = await relayed();
      const b = await relayed();
      const items = await list();
      expect(items.map((i) => i.id).sort()).toEqual([a, b].sort());
      expect(items.every((i) => i.source.label === 'Discogs via Music ID' && i.source.relayed && i.duplicateOf === null)).toBe(true);
      expect(await list('duplicates')).toEqual([]);
      for (const req of [
        { method: 'DELETE' as const, url: `/api/v1/collection-items/${a}` },
        { method: 'POST' as const, url: `/api/v1/collection-items/${a}/retry-push` },
        { method: 'POST' as const, url: `/api/v1/collection-items/${a}/keep-both` },
      ]) {
        expect((await app.inject(req)).statusCode).toBe(409);
      }
      expect(boss.send).not.toHaveBeenCalled();
      expect((await sources()).find((s) => s.provider === 'music-connections')).toMatchObject({ label: 'Discogs via Music ID', counts: { total: 2 } });
    });

    it('release 123 held by tagave’s own Discogs source and by Music ID is one record, owned once', async () => {
      const mine = await relayed();
      const own = await ownSource();
      const [ownCopy] = await db.insert(collectionItems).values({
        libraryId, collectionSourceId: own, providerItemId: `${discogsId}77`, discogsReleaseId: discogsId, releaseGroupId: rgId,
        localAlbumId: albumId, mappingState: 'manual', pushState: 'synced',
      }).returning({ id: collectionItems.id });
      const items = await list();
      expect(items.map((i) => i.id)).toEqual([ownCopy!.id]);
      expect(items[0]!.source).toEqual({ label: 'Discogs', relayed: false, local: false });
      expect((await list('both')).map((i) => i.id)).toEqual([ownCopy!.id]);
      // the counts agree: the Discogs source has it, the relayed one adds nothing
      const counts = Object.fromEntries((await sources()).map((s) => [s.label, s.counts['total']]));
      expect(counts).toEqual({ Discogs: 1, 'Discogs via Music ID': 0 });
      // the album's own owned check counts it once
      const [owned] = await db.execute(sql`
        select count(*)::int as n from collection_items ci
         where ci.library_id = ${libraryId} and ci.release_group_id = ${rgId} and ci.removed_at is null and collection_item_listed(ci)`) as unknown as Array<{ n: number }>;
      expect(owned!.n).toBe(1);
      // once tagave's own copy goes, the relayed one is listed again
      await db.delete(collectionItems).where(eq(collectionItems.id, ownCopy!.id));
      expect((await list()).map((i) => i.id)).toEqual([mine]);
    });

    it('another Discogs release of the same album is a second record: listed twice, owned once', async () => {
      const cd = await relayed({ discogsReleaseId: discogsId + 50 });
      const own = await ownSource();
      const [vinyl] = await db.insert(collectionItems).values({
        libraryId, collectionSourceId: own, providerItemId: `${discogsId}78`, discogsReleaseId: discogsId, releaseGroupId: rgId, mappingState: 'auto', pushState: 'synced',
      }).returning({ id: collectionItems.id });
      expect((await list()).map((i) => i.id).sort()).toEqual([vinyl!.id, cd].sort());
      // the album's owned check (albums.ts ownedSql, the filter rail): one album, owned
      const [owned] = await db.execute(sql`
        select count(*)::int as n from local_albums la
         where la.id = ${albumId} and exists (select 1 from collection_items ci where ci.library_id = la.library_id and ci.removed_at is null
           and ci.push_state is distinct from 'removing' and (ci.release_group_id = la.release_group_id or ci.local_album_id = la.id)
           and collection_item_shown(ci))`) as unknown as Array<{ n: number }>;
      expect(owned!.n).toBe(1);
    });

    it('an add from the album goes to tagave’s own Discogs collection: a relayed copy is not "already owned"', async () => {
      await relayed();
      const res = await addFromAlbum();
      expect(res.statusCode).toBe(202);
      expect(pushes()).toHaveLength(1);
    });

    it('while Music Connections is off it shows nowhere: not listed, not counted, not found', async () => {
      const a = await relayed({ discogsReleaseId: discogsId + 60, releaseGroupId: null });
      await setMc(false);
      expect(await list()).toEqual([]);
      expect((await sources()).map((s) => s.provider)).not.toContain('music-connections');
      expect((await app.inject({ method: 'GET', url: `/api/v1/collection-items/${a}/suggestions` })).statusCode).toBe(404);
      const [shown] = await db.execute(sql`select collection_item_shown(ci) as shown from collection_items ci where ci.id = ${a}`) as unknown as Array<{ shown: boolean }>;
      expect(shown!.shown).toBe(false);
    });
  });
});
