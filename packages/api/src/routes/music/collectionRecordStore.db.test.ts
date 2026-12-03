/**
 * Record Store Mode (Track 4 Bet #4, PR 4A) against a real database: a copy
 * kept in tagave alone (no Discogs, never pushed), collector fields on add
 * and on PATCH (a Discogs copy's notes go back to Discogs, its shelf does
 * not), the barcode lookup (library first, providers stubbed), and "Shelf
 * without files" carrying the album's Lidarr request.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { collectionItems, collectionSources, libraries, localAlbums, releaseGroups, releases, users, wantlistItems } from '@tagave/db';
import type { BarcodeLookupView } from '@tagave/shared';

const boss = vi.hoisted(() => ({
  createQueue: vi.fn(async () => undefined),
  send: vi.fn(async (): Promise<string | null> => 'boss-job-1'),
}));
vi.mock('../../boss.js', () => ({ getBoss: async () => boss }));

describe.skipIf(!process.env.TEST_DATABASE_URL)('record store mode (db)', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof import('../../db.js')['getDb']>;
  let client: { end: () => Promise<void> };
  const userId = randomUUID();
  const libraryId = randomUUID();
  const rgId = randomUUID();
  const rgMbid = randomUUID();
  const relId = randomUUID();
  const relMbid = randomUUID();
  const albumId = randomUUID();
  const shelfRgId = randomUUID();
  const shelfRgMbid = randomUUID();
  const newRgMbid = randomUUID();
  const wantRgMbid = randomUUID();
  // unique per run: barcodes and Discogs ids are compared across the shared test db
  const ean = `50${String(Math.floor(Math.random() * 1e10)).padStart(10, '0')}`;
  const ean13 = ean + checkDigit(ean);
  const discogsId = 800_000_000 + Math.floor(Math.random() * 90_000_000);
  const pushes = () => boss.send.mock.calls.filter((c) => (c as unknown[])[0] === 'collection.push');
  const role = { current: 'owner' as 'owner' | 'editor' | 'listener' };

  function checkDigit(body: string): string {
    const sum = [...body].reverse().reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
    return String((10 - (sum % 10)) % 10);
  }

  beforeAll(async () => {
    const dbUrl = process.env.TEST_DATABASE_URL;
    if (!dbUrl) throw new Error('TEST_DATABASE_URL not set — these suites delete rows and must never run against DATABASE_URL');
    const { initDb, getDb } = await import('../../db.js');
    const conn = await initDb(dbUrl);
    client = conn.client;
    db = getDb();
    await db.insert(users).values({ id: userId, email: `rsm-${userId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'Record store test', ownerUserId: userId });
    await db.insert(releaseGroups).values([
      { id: rgId, mbid: rgMbid, title: 'Yellow & Green', primaryType: 'Album' },
      { id: shelfRgId, mbid: shelfRgMbid, title: 'Blue Record', primaryType: 'Album' },
    ]);
    await db.insert(releases).values({ id: relId, mbid: relMbid, releaseGroupId: rgId, title: 'Yellow & Green', barcode: ean13, trackCount: 18 });
    await db.insert(localAlbums).values({
      id: albumId, libraryId, clusterKey: `rsm-${albumId}`, dirPaths: ['Baroness/Yellow & Green'], titleGuess: 'Yellow & Green', artistGuess: 'Baroness',
      yearGuess: 2012, trackCount: 18, state: 'matched', releaseId: relId, releaseGroupId: rgId, formats: ['flac'],
    });

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createCollectionRoutes } = await import('./collection.js');
    app = Fastify();
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      request.user = { id: userId, email: 'owner@test.com', displayName: 'Owner', role: role.current, createdAt: new Date().toISOString() };
    });
    await app.register(createCollectionRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (!db) return;
    await db.execute(sql`delete from lidarr_requests where library_id = ${libraryId}`);
    await db.delete(libraries).where(eq(libraries.id, libraryId));
    await db.delete(releaseGroups).where(sql`${releaseGroups.mbid} in (${rgMbid}, ${shelfRgMbid}, ${newRgMbid})`);
    await db.delete(users).where(eq(users.id, userId));
    await client.end();
  });

  beforeEach(async () => {
    boss.send.mockClear();
    role.current = 'owner';
    await db.delete(collectionItems).where(eq(collectionItems.libraryId, libraryId));
  });

  const add = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/v1/libraries/${libraryId}/collection/items`, payload });
  const patch = (itemId: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `/api/v1/libraries/${libraryId}/collection/items/${itemId}`, payload });
  const row = async (id: string) => (await db.select().from(collectionItems).where(eq(collectionItems.id, id)))[0]!;
  const list = async (view = 'active') => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?view=${view}` });
    expect(res.statusCode).toBe(200);
    return res.json() as { items: Array<Record<string, unknown> & { id: string }>; canGetViaLidarr: boolean };
  };

  describe('a copy kept in tagave alone', () => {
    it('is added without Discogs, never pushed, with its collector fields', async () => {
      const res = await add({
        source: 'tagave', title: 'Field Tape', artist: 'Robin', year: 1997, format: 'Cassette',
        shelfLocation: 'B3', purchaseDate: '2026-11-30', purchasePriceCents: 1200, purchaseCurrency: 'eur',
        purchaseShop: 'Basement Records', matrixRunout: 'A1 / B1', barcode: '5012-3941 44777', mediaCondition: 'Very Good Plus (VG+)',
      });
      expect(res.statusCode).toBe(202);
      const item = await row(res.json().itemId);
      expect(item).toMatchObject({
        shelfLocation: 'B3', purchaseDate: '2026-11-30', purchasePriceCents: 1200, purchaseCurrency: 'EUR', purchaseShop: 'Basement Records',
        matrixRunout: 'A1 / B1', barcode: '5012394144777', mediaCondition: 'Very Good Plus (VG+)',
        pushState: 'synced', providerItemId: null, mappingState: 'unmapped',
      });
      expect(item.basicInfo).toEqual({ title: 'Field Tape', artists: ['Robin'], year: 1997 });
      const [src] = await db.select().from(collectionSources).where(eq(collectionSources.id, item.collectionSourceId));
      expect(src!.provider).toBe('tagave');
      expect(pushes()).toHaveLength(0);
    });

    it('answers a double submit with the same copy', async () => {
      const first = await add({ source: 'tagave', title: 'Twice', artist: 'Robin' });
      const second = await add({ source: 'tagave', title: 'Twice', artist: 'Robin' });
      expect(first.statusCode).toBe(202);
      expect(second.statusCode).toBe(200);
      expect(second.json()).toEqual({ itemId: first.json().itemId, created: false });
      // "Add another copy" is the owner's yes, still guarded by a few seconds
      await db.update(collectionItems).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(collectionItems.id, first.json().itemId));
      const another = await add({ source: 'tagave', title: 'Twice', artist: 'Robin', anotherCopy: true });
      expect(another.statusCode).toBe(202);
    });

    it('is placed on the album when its MusicBrainz release is known', async () => {
      const res = await add({ source: 'tagave', releaseMbid: relMbid, format: 'Vinyl' });
      expect(res.statusCode).toBe(202);
      const item = await row(res.json().itemId);
      expect(item).toMatchObject({ releaseId: relId, releaseGroupId: rgId, localAlbumId: albumId, mappingState: 'manual' });
      expect(item.basicInfo).toMatchObject({ title: 'Yellow & Green' });
      expect((await list('both')).items.map((i) => i.id)).toEqual([item.id]);
    });

    it('makes a release group tagave has never seen, so it can be asked for in Lidarr', async () => {
      const res = await add({ source: 'tagave', releaseGroupMbid: newRgMbid, title: 'Brand New', artist: 'Someone' });
      expect(res.statusCode).toBe(202);
      const item = await row(res.json().itemId);
      const [rg] = await db.select().from(releaseGroups).where(eq(releaseGroups.mbid, newRgMbid));
      expect(item.releaseGroupId).toBe(rg!.id);
      expect(item.localAlbumId).toBeNull();
      expect((await list('physical_only')).items.map((i) => i.id)).toEqual([item.id]);
    });

    it('refuses a copy with nothing to name it by, and a bad barcode', async () => {
      expect((await add({ source: 'tagave' })).statusCode).toBe(400);
      expect((await add({ source: 'tagave', title: 'X', barcode: '!!' })).statusCode).toBe(400);
      expect((await add({ source: 'tagave', title: 'X', purchaseCurrency: 'euro' })).statusCode).toBe(400);
    });

    it('shows its source in the list and the sources', async () => {
      await add({ source: 'tagave', title: 'Listed', artist: 'Robin', shelfLocation: 'C1' });
      const { items } = await list();
      expect(items[0]).toMatchObject({ source: { label: 'tagave', relayed: false, local: true }, shelfLocation: 'C1', lidarr: null });
      const res = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection-sources` });
      const sources = res.json().sources as Array<{ provider: string; label: string; counts: { total: number } }>;
      expect(sources.find((s) => s.provider === 'tagave')).toMatchObject({ label: 'tagave', counts: { total: 1 } });
    });

    it('finds a copy by its shelf and its barcode', async () => {
      await add({ source: 'tagave', title: 'Shelved', artist: 'Robin', shelfLocation: 'Crate 7', barcode: '0724384960650' });
      const byShelf = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?q=crate` });
      expect(byShelf.json().items).toHaveLength(1);
      const byCode = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection?q=0724384960650` });
      expect(byCode.json().items).toHaveLength(1);
    });
  });

  describe('PATCH a copy', () => {
    it('changes a tagave copy’s details, and clears a field with an empty value', async () => {
      const { itemId } = (await add({ source: 'tagave', title: 'Old', artist: 'Robin', format: 'CD', shelfLocation: 'A1' })).json();
      const res = await patch(itemId, { title: 'New', format: 'Vinyl', shelfLocation: '', matrixRunout: 'XYZ-1', notes: 'gatefold' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ pushQueued: false, shelfLocation: null, matrixRunout: 'XYZ-1', notes: 'gatefold' });
      const item = await row(itemId);
      expect(item.basicInfo).toMatchObject({ title: 'New', artists: ['Robin'] });
      expect(item.formats).toEqual([{ name: 'Vinyl', qty: '1' }]);
      expect(pushes()).toHaveLength(0);
    });

    it('keeps collector fields of a Discogs copy in tagave, and sends its notes to Discogs', async () => {
      const res = await add({ input: String(discogsId), shelfLocation: 'D4' });
      expect(res.statusCode).toBe(202);
      const itemId = res.json().itemId as string;
      expect((await row(itemId)).shelfLocation).toBe('D4');
      boss.send.mockClear();
      await db.update(collectionItems).set({ pushState: 'synced', providerItemId: `p-${discogsId}` }).where(eq(collectionItems.id, itemId));

      const shelfOnly = await patch(itemId, { shelfLocation: 'D5', purchasePriceCents: 2500, purchaseCurrency: 'USD' });
      expect(shelfOnly.json()).toMatchObject({ pushQueued: false, shelfLocation: 'D5' });
      expect(pushes()).toHaveLength(0);
      expect((await row(itemId)).pushState).toBe('synced');

      const notes = await patch(itemId, { notes: 'signed sleeve' });
      expect(notes.json()).toMatchObject({ pushQueued: true, notes: 'signed sleeve' });
      expect(pushes()).toHaveLength(1);
      expect((await row(itemId)).pushState).toBe('pending');
    });

    it('refuses a Discogs copy’s title and another library’s copy', async () => {
      const { itemId } = (await add({ input: String(discogsId + 1) })).json();
      expect((await patch(itemId, { title: 'Renamed' })).statusCode).toBe(409);
      const other = await app.inject({ method: 'PATCH', url: `/api/v1/libraries/${randomUUID()}/collection/items/${itemId}`, payload: { shelfLocation: 'X' } });
      expect(other.statusCode).toBe(404);
      expect((await patch('not-a-uuid', { shelfLocation: 'X' })).statusCode).toBe(404);
    });
  });

  describe('barcode lookup', () => {
    const lookup = (code: string, remote = '0') =>
      app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/collection/barcode/${encodeURIComponent(code)}?remote=${remote}` });

    it('answers from the library first: the copy on the shelf and the album on disk', async () => {
      await add({ source: 'tagave', releaseMbid: relMbid, format: 'Vinyl', shelfLocation: 'B3' });
      const res = await lookup(ean13);
      expect(res.statusCode).toBe(200);
      const view = res.json() as BarcodeLookupView;
      expect(view.code).toBe(ean13);
      expect(view.physical).toEqual([expect.objectContaining({ title: 'Yellow & Green', format: 'Vinyl', shelfLocation: 'B3' })]);
      expect(view.digital).toEqual([expect.objectContaining({ albumId, quality: 'FLAC' })]);
      expect(view.remote).toEqual({ musicbrainz: 'skipped', discogs: 'skipped' });
    });

    it('finds a UPC-A under its EAN-13 spelling', async () => {
      await add({ source: 'tagave', title: 'Upc', artist: 'Robin', barcode: '724384960650' });
      const view = (await lookup('0724384960650')).json() as BarcodeLookupView;
      expect(view.physical.map((p) => p.title)).toEqual(['Upc']);
    });

    it('refuses what is not a barcode', async () => {
      expect((await lookup('hello world!')).statusCode).toBe(400);
    });

    it('marks provider candidates owned on disk, on the shelf, or wanted', async () => {
      const { lookupBarcode } = await import('../../lib/barcodeLookup.js');
      await add({ source: 'tagave', releaseGroupMbid: shelfRgMbid, title: 'Blue Record' });
      const src = await db.select().from(collectionSources).where(eq(collectionSources.libraryId, libraryId));
      await db.insert(wantlistItems).values({ libraryId, collectionSourceId: src[0]!.id, releaseGroupMbid: wantRgMbid, title: 'Wanted', artist: 'Robin' });
      const release = (id: string, rg: string, title: string) => ({ release: { id, releaseGroupId: rg, title, artists: ['Robin'], tracks: [], source: 'musicbrainz' as const, year: 2001 }, source: 'mb_search' as const });
      const mb = { searchReleases: vi.fn(async () => [release(relMbid, rgMbid, 'Yellow & Green'), release(randomUUID(), shelfRgMbid, 'Blue Record'), release(randomUUID(), wantRgMbid, 'Wanted')]) };
      const view = await lookupBarcode(db, libraryId, '9999999999994', { remote: true, providers: { mb, discogs: null } });
      expect(mb.searchReleases).toHaveBeenCalledWith(expect.objectContaining({ barcode: '9999999999994' }), expect.anything());
      expect(view.remote).toEqual({ musicbrainz: 'ok', discogs: 'skipped' });
      expect(view.candidates.map((c) => [c.title, c.ownedDigital, c.ownedPhysical, c.inWantlist])).toEqual([
        ['Yellow & Green', true, false, false],
        ['Blue Record', false, true, false],
        ['Wanted', false, false, true],
      ]);
      const failing = { searchReleases: vi.fn(async () => { throw new Error('down'); }) };
      const failed = await lookupBarcode(db, libraryId, '9999999999994', { remote: true, providers: { mb: failing, discogs: null } });
      expect(failed.remote.musicbrainz).toBe('failed');
      expect(failed.candidates).toEqual([]);
    });
  });

  describe('Shelf without files', () => {
    it('carries the album’s Lidarr request; only the owner may Get', async () => {
      const { itemId } = (await add({ source: 'tagave', releaseGroupMbid: shelfRgMbid, title: 'Blue Record' })).json();
      await db.execute(sql`insert into lidarr_requests (library_id, release_group_id, state, progress) values (${libraryId}, ${shelfRgId}, 'downloading', 45)
                           on conflict (library_id, release_group_id) do update set state = 'downloading', progress = 45`);
      const owner = await list('physical_only');
      expect(owner.items.find((i) => i.id === itemId)).toMatchObject({ lidarr: { state: 'downloading', progress: 45 }, releaseGroupId: shelfRgId });
      // Lidarr is not set up in this database: no one may Get
      expect(owner.canGetViaLidarr).toBe(false);
      role.current = 'editor';
      expect((await list('physical_only')).canGetViaLidarr).toBe(false);
    });
  });
});
