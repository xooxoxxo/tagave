/**
 * Living Liner Versions Grouping, Preferred Toggle & Browse Collapse tests (Track 4 §3.6).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import {
  collectionItems, collectionSources, files, libraries, localAlbums, localTracks,
  releaseGroups, releases, scanRoots, users,
} from '@tagave/db';

describe.skipIf(!process.env.TEST_DATABASE_URL)('versions grouping, prefer toggle & browse collapse (db)', () => {
  let app: FastifyInstance;
  let db: any;
  let client: any;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();
  const sourceId = randomUUID();
  const rgId = randomUUID();
  const rel1 = randomUUID();
  const rel2 = randomUUID();
  const cdAlbum = randomUUID();
  const hiResAlbum = randomUUID();
  const soloAlbum = randomUUID();
  const physicalItemId = randomUUID();

  const headers = { 'x-test-user': ownerId };

  beforeAll(async () => {
    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;

    await client`create schema if not exists pgboss`;
    await client`create table if not exists pgboss.job (id uuid, name text, state text, singleton_key text, data jsonb, priority int, output jsonb, created_on timestamptz, started_on timestamptz, completed_on timestamptz)`;

    await db.insert(users).values({ id: ownerId, email: `versions-${ownerId}@test.com`, passwordHash: 'x', role: 'owner' });
    await db.insert(libraries).values({ id: libraryId, name: 'Versions Lib', ownerUserId: ownerId, settings: {} });
    await db.insert(scanRoots).values({ id: rootId, libraryId, path: '/tmp/versions-root', displayName: 'root', validationStatus: 'ok' });
    await db.insert(collectionSources).values({ id: sourceId, libraryId, provider: 'discogs', username: 'collector' });

    await db.insert(releaseGroups).values({ id: rgId, mbid: randomUUID(), title: 'OK Computer' });
    await db.insert(releases).values([
      { id: rel1, releaseGroupId: rgId, mbid: randomUUID(), title: 'OK Computer', country: 'GB', labels: [{ name: 'Parlophone', catalogNumber: 'CD1' }] },
      { id: rel2, releaseGroupId: rgId, mbid: randomUUID(), title: 'OK Computer (Remaster)', country: 'US', labels: [{ name: 'XL Recordings', catalogNumber: 'XL2' }] },
    ]);

    await db.insert(localAlbums).values([
      {
        id: cdAlbum,
        libraryId,
        clusterKey: `c:${cdAlbum}`,
        dirPaths: ['Radiohead/OK Computer (1997 CD)'],
        titleGuess: 'OK Computer',
        artistGuess: 'Radiohead',
        yearGuess: 1997,
        formats: ['flac'],
        trackCount: 1,
        state: 'matched',
        releaseId: rel1,
        releaseGroupId: rgId,
        preferred: true,
      },
      {
        id: hiResAlbum,
        libraryId,
        clusterKey: `c:${hiResAlbum}`,
        dirPaths: ['Radiohead/OK Computer (2017 24-96)'],
        titleGuess: 'OK Computer',
        artistGuess: 'Radiohead',
        yearGuess: 2017,
        formats: ['flac'],
        trackCount: 1,
        state: 'matched',
        releaseId: rel2,
        releaseGroupId: rgId,
        preferred: false,
      },
      {
        id: soloAlbum,
        libraryId,
        clusterKey: `c:${soloAlbum}`,
        dirPaths: ['Other/Solo'],
        titleGuess: 'Solo Album',
        artistGuess: 'Other Artist',
        yearGuess: 2020,
        formats: ['mp3'],
        trackCount: 1,
        state: 'unidentified',
      },
    ]);

    const f1 = randomUUID();
    const f2 = randomUUID();
    const f3 = randomUUID();
    await db.insert(files).values([
      { id: f1, libraryId, scanRootId: rootId, relPath: 'Radiohead/CD/01.flac', container: 'flac', lossless: true, bitDepth: 16, sampleRate: 44100, status: 'present', handler: 'audio' },
      { id: f2, libraryId, scanRootId: rootId, relPath: 'Radiohead/HiRes/01.flac', container: 'flac', lossless: true, bitDepth: 24, sampleRate: 96000, status: 'present', handler: 'audio' },
      { id: f3, libraryId, scanRootId: rootId, relPath: 'Other/Solo/01.mp3', container: 'mp3', lossless: false, status: 'present', handler: 'audio' },
    ]);
    await db.insert(localTracks).values([
      { localAlbumId: cdAlbum, audioFileId: f1, trackNo: 1, titleGuess: 'Airbag' },
      { localAlbumId: hiResAlbum, audioFileId: f2, trackNo: 1, titleGuess: 'Airbag' },
      { localAlbumId: soloAlbum, audioFileId: f3, trackNo: 1, titleGuess: 'Intro' },
    ]);
    // Track 4 §4.1: the CD copy was measured (DR9, one suspect track); the hi-res copy not yet
    await client`insert into file_audio_analysis (file_id, library_id, dr_score, album_dr_score, transcode_verdict)
                  values (${f1}::uuid, ${libraryId}::uuid, 9, 9, 'suspect')`;

    await db.insert(collectionItems).values({
      id: physicalItemId,
      libraryId,
      collectionSourceId: sourceId,
      providerItemId: 'phys-1',
      discogsReleaseId: 555123,
      releaseId: rel1,
      releaseGroupId: rgId,
      folderName: 'Vinyl',
      formats: [{ name: 'Vinyl', qty: '2', descriptions: ['LP', 'Album'] }],
      mediaCondition: 'Near Mint (NM or M-)',
      sleeveCondition: 'Very Good Plus (VG+)',
      mappingState: 'manual',
    });

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createAlbumRoutes } = await import('./albums.js');
    const { createBulkRoutes } = await import('./bulk.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@test.com`, role: 'owner' } as any) : undefined;
    });
    await app.register(createAlbumRoutes, { prefix: '/api/v1' });
    await app.register(createBulkRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await db.delete(collectionItems).where(eq(collectionItems.libraryId, libraryId));
    await db.delete(collectionSources).where(eq(collectionSources.libraryId, libraryId));
    await db.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db.delete(releases).where(inArray(releases.id, [rel1, rel2]));
    await db.delete(releaseGroups).where(eq(releaseGroups.id, rgId));
    await db.delete(libraries).where(eq(libraries.id, libraryId));
    await db.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
  });

  it('returns digital + physical owned versions on /versions and on album detail', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/${cdAlbum}/versions`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.totalCount).toBe(3);
    expect(body.digital).toHaveLength(2);
    expect(body.digital[0]).toMatchObject({ id: cdAlbum, preferred: true, bitDepth: 16, sampleRate: 44100, isCurrent: true });
    expect(body.digital[1]).toMatchObject({ id: hiResAlbum, preferred: false, bitDepth: 24, sampleRate: 96000, isCurrent: false });
    expect(body.digital[0]).toMatchObject({ drScore: 9, suspectTracks: 1, accurateRipStatus: null });
    expect(body.digital[1]).toMatchObject({ drScore: null, suspectTracks: 0 });
    expect(body.physical).toHaveLength(1);
    expect(body.physical[0]).toMatchObject({ id: physicalItemId, folder: 'Vinyl', mediaCondition: 'Near Mint (NM or M-)' });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/${cdAlbum}`,
      headers,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().preferred).toBe(true);
    expect(detail.json().versions.totalCount).toBe(3);
  });

  it('badges count only active files, and a mismatched disc outranks a verified one', async () => {
    const f4 = randomUUID();
    const logA = randomUUID();
    const logB = randomUUID();
    try {
      // a second suspect file on the CD copy, marked for deletion: it no longer counts
      await client`insert into files (id, library_id, scan_root_id, rel_path, container, lossless, status, handler)
                   values (${f4}::uuid, ${libraryId}::uuid, ${rootId}::uuid, 'Radiohead/CD/02.flac', 'flac', true, 'present', 'audio')`;
      await client`insert into local_tracks (local_album_id, audio_file_id, track_no, title_guess) values (${cdAlbum}::uuid, ${f4}::uuid, 2, 'Paranoid Android')`;
      await client`insert into file_audio_analysis (file_id, library_id, dr_score, transcode_verdict) values (${f4}::uuid, ${libraryId}::uuid, 3, 'suspect')`;
      await client`insert into file_deletions (file_id, library_id, scan_root_id, kind, state, rel_path)
                   values (${f4}::uuid, ${libraryId}::uuid, ${rootId}::uuid, 'mark', 'marked', 'Radiohead/CD/02.flac')`;
      // two discs of the hi-res copy: one verified, one a mismatch whose album
      // link was lost (a recluster): found by its folder, as the integrity view does
      for (const [id, status, linked] of [[logA, 'verified', true], [logB, 'mismatch', false]] as const) {
        await client`insert into sidecar_files (id, library_id, scan_root_id, rel_path, kind, size_bytes, mtime)
                     values (${id}::uuid, ${libraryId}::uuid, ${rootId}::uuid, ${`Radiohead/OK Computer (2017 24-96)/${status}.log`}, 'log', 1, 1)`;
        await client`insert into sidecar_rip_logs (sidecar_file_id, library_id, local_album_id, ripper, accuraterip_status, accuraterip_confidence)
                     values (${id}::uuid, ${libraryId}::uuid, ${linked ? hiResAlbum : null}::uuid, 'eac', ${status}, 20)`;
      }
      const res = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/albums/${cdAlbum}/versions`, headers });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body.digital.find((d: any) => d.id === cdAlbum)).toMatchObject({ suspectTracks: 1, drScore: 9 });
      expect(body.digital.find((d: any) => d.id === hiResAlbum)).toMatchObject({ accurateRipStatus: 'mismatch' });
    } finally {
      await client`delete from local_tracks where audio_file_id = ${f4}::uuid`;
      await client`delete from files where id = ${f4}::uuid`;
      await client`delete from sidecar_files where id in (${logA}::uuid, ${logB}::uuid)`;
    }
  });

  it('atomically switches preferred version via PATCH .../prefer and keeps browse versions=all vs preferred accurate', async () => {
    // Default (versions=all) returns all 3 albums
    const browseAll = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums`,
      headers,
    });
    expect(browseAll.statusCode).toBe(200);
    expect(browseAll.json().items).toHaveLength(3);

    // versions=preferred collapses the 2 siblings down to the preferred cdAlbum with versionCount: 2
    const browsePrefBefore = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums?versions=preferred`,
      headers,
    });
    expect(browsePrefBefore.statusCode).toBe(200);
    const prefBeforeItems = browsePrefBefore.json().items;
    expect(prefBeforeItems).toHaveLength(2);
    const okCompBefore = prefBeforeItems.find((a: any) => a.id === cdAlbum);
    expect(okCompBefore).toMatchObject({ id: cdAlbum, preferred: true, versionCount: 2 });

    // Switch preferred to hiResAlbum
    const switched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/libraries/${libraryId}/albums/${hiResAlbum}/prefer`,
      headers,
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().preferred).toBe(true);
    expect(switched.json().versions.digital.find((v: any) => v.id === hiResAlbum).preferred).toBe(true);
    expect(switched.json().versions.digital.find((v: any) => v.id === cdAlbum).preferred).toBe(false);

    // versions=preferred now surfaces hiResAlbum instead of cdAlbum
    const browsePrefAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums?versions=preferred`,
      headers,
    });
    const prefAfterItems = browsePrefAfter.json().items;
    expect(prefAfterItems).toHaveLength(2);
    expect(prefAfterItems.some((a: any) => a.id === hiResAlbum && a.preferred === true && a.versionCount === 2)).toBe(true);
    expect(prefAfterItems.some((a: any) => a.id === cdAlbum)).toBe(false);

    // Bulk prefer selecting both siblings obeys idx_local_albums_one_preferred without 23505
    const bulkRes = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/albums/bulk`,
      headers,
      payload: { action: 'prefer', albumIds: [cdAlbum, hiResAlbum] },
    });
    expect(bulkRes.statusCode).toBe(200);
    const prefCount = await client`
      select count(*)::int as n from local_albums
       where library_id = ${libraryId}::uuid and release_group_id = ${rgId}::uuid and preferred = true
    `;
    expect(prefCount[0].n).toBe(1);
  });
});
