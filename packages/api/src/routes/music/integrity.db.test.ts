/**
 * Audiophile Integrity & Mastering Lab API route tests (Track 4 §4.1):
 * - GET  /api/v1/libraries/:libraryId/albums/:albumId/integrity
 * - GET  /api/v1/libraries/:libraryId/files/:fileId/spectrogram
 * - POST /api/v1/libraries/:libraryId/integrity/audit
 * - POST /api/v1/libraries/:libraryId/integrity/verify
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { renderSpectrogramPng } from '@tagave/core';
import {
  fileAudioAnalysis,
  files,
  libraries,
  localAlbums,
  localTracks,
  scanRoots,
  sidecarFiles,
  sidecarRipLogs,
  users,
} from '@tagave/db';

describe.skipIf(!process.env.TEST_DATABASE_URL)('audio integrity routes (db)', () => {
  let app: FastifyInstance;
  let db: any;
  let client: any;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const otherLibraryId = randomUUID();
  const rootId = randomUUID();
  const albumId = randomUUID();
  const track1Id = randomUUID();
  const track2Id = randomUUID();
  const file1Id = randomUUID();
  const file2Id = randomUUID();
  const logSidecarId = randomUUID();

  const pngBytes = renderSpectrogramPng([new Float32Array(120).fill(-40)], 22_050, 16_000);
  const pngEtag = `"${createHash('sha256').update(pngBytes).digest('hex')}"`;

  const enqueued: Array<{ queue: string; data: Record<string, unknown>; opts: { singletonKey: string } }> = [];
  const enqueue = vi.fn(async (queue: string, data: Record<string, unknown>, opts: { singletonKey: string }) => {
    enqueued.push({ queue, data, opts });
    return `job-${enqueued.length}`;
  });
  const headers = { 'x-test-user': ownerId };

  beforeAll(async () => {
    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;

    await db.insert(users).values({
      id: ownerId,
      email: `integrity-${ownerId}@test.com`,
      passwordHash: 'x',
      role: 'owner',
    });
    await db.insert(libraries).values([
      { id: libraryId, name: 'Integrity Lib', ownerUserId: ownerId, settings: {} },
      { id: otherLibraryId, name: 'Other Lib', ownerUserId: ownerId, settings: {} },
    ]);
    await db.insert(scanRoots).values({
      id: rootId,
      libraryId,
      path: '/tmp/integrity-root',
      displayName: 'main',
      validationStatus: 'ok',
      reach: 'online',
    });
    await db.insert(localAlbums).values({
      id: albumId,
      libraryId,
      clusterKey: `c:${albumId}`,
      dirPaths: ['Artist/Album'],
      titleGuess: 'Test Album',
      artistGuess: 'Test Artist',
      state: 'matched',
    });
    await db.insert(files).values([
      {
        id: file1Id,
        libraryId,
        scanRootId: rootId,
        relPath: 'Artist/Album/01 Clean.flac',
        container: 'FLAC',
        codec: 'flac',
        lossless: true,
        sampleRate: 44_100,
        bitDepth: 16,
        durationMs: 240_000,
        status: 'present',
        handler: 'audio',
      },
      {
        id: file2Id,
        libraryId,
        scanRootId: rootId,
        relPath: 'Artist/Album/02 Suspect.flac',
        container: 'FLAC',
        codec: 'flac',
        lossless: true,
        sampleRate: 44_100,
        bitDepth: 16,
        durationMs: 240_000,
        status: 'present',
        handler: 'audio',
      },
    ]);
    await db.insert(localTracks).values([
      { id: track1Id, localAlbumId: albumId, audioFileId: file1Id, discNo: 1, trackNo: 1, titleGuess: 'Clean' },
      { id: track2Id, localAlbumId: albumId, audioFileId: file2Id, discNo: 1, trackNo: 2, titleGuess: 'Suspect' },
    ]);

    await db.insert(fileAudioAnalysis).values([
      {
        fileId: file1Id,
        libraryId,
        audioHash: 'a'.repeat(64),
        fileSizeBytes: 25_000_000,
        fileMtime: 1000,
        integrityStatus: 'ok',
        integrityCheckedAt: new Date('2026-12-01T00:00:00Z'),
        lufsIntegrated: -14.5,
        truePeakDbtp: -1.2,
        rgTrackGainDb: -3.5,
        rgTrackPeak: 0.87,
        rgAlbumGainDb: -4.2,
        rgAlbumPeak: 0.96,
        drScore: 12,
        albumDrScore: 11,
        spectralCutoffHz: 22_050,
        spectralConfidence: 0.9,
        transcodeVerdict: 'lossless',
        spectrogramPng: null,
      },
      {
        fileId: file2Id,
        libraryId,
        audioHash: 'b'.repeat(64),
        fileSizeBytes: 22_000_000,
        fileMtime: 1000,
        integrityStatus: 'corrupt',
        integrityError: 'FLAC stream verification failed (flac -t)',
        integrityCheckedAt: new Date('2026-12-01T00:00:00Z'),
        lufsIntegrated: -12.1,
        truePeakDbtp: -0.35,
        rgTrackGainDb: -5.9,
        rgTrackPeak: 0.96,
        rgAlbumGainDb: -4.2,
        rgAlbumPeak: 0.96,
        drScore: 10,
        albumDrScore: 11,
        spectralCutoffHz: 16_000,
        spectralConfidence: 0.88,
        transcodeVerdict: 'suspect',
        spectrogramPng: pngBytes,
      },
    ]);

    await db.insert(sidecarFiles).values({
      id: logSidecarId,
      libraryId,
      scanRootId: rootId,
      relPath: 'Artist/Album/rip.log',
      kind: 'log',
      sizeBytes: 2048,
      mtime: 1000,
    });
    await db.insert(sidecarRipLogs).values({
      sidecarFileId: logSidecarId,
      libraryId,
      localAlbumId: albumId,
      ripper: 'eac',
      accurateripStatus: 'verified',
      accurateripConfidence: 42,
      tracksVerified: 2,
      tracksTotal: 2,
      checksumValid: true,
      summary: { ripperVersion: 'EAC V1.6', errorsCount: 0 },
    });

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createIntegrityRoutes } = await import('./integrity.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@test.com`, role: 'owner' } as any) : undefined;
    });
    await app.register(createIntegrityRoutes, { prefix: '/api/v1', enqueue });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await db.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db.delete(sidecarFiles).where(eq(sidecarFiles.libraryId, libraryId));
    await db.delete(libraries).where(inArray(libraries.id, [libraryId, otherLibraryId]));
    await db.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
  });

  it('returns per-track DR14, LUFS, ReplayGain, flac -t, spectral verdict, AccurateRip logs, and album summary', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/${albumId}/integrity`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.albumId).toBe(albumId);
    expect(body.summary).toMatchObject({
      totalTracks: 2,
      analyzedTracks: 2,
      verifiedTracks: 1,
      corruptTracks: 1,
      suspectTranscodeTracks: 1,
      albumDrScore: 11,
      accurateRipStatus: 'verified',
      accurateRipConfidence: 42,
    });
    expect(body.summary.rgAlbumGainDb).toBeCloseTo(-4.2, 1);
    // PR 3B: the album facts the Duplicate Quality Advisor compares
    expect(body.album).toMatchObject({ title: 'Test Album', releaseGroupId: null, expectedTracks: null, hasEmbeddedArt: false, playCount: 0, preferred: false });
    expect(body.tracks).toHaveLength(2);
    expect(body.tracks[0]).toMatchObject({
      fileId: file1Id,
      drScore: 12,
      integrityStatus: 'ok',
      transcodeVerdict: 'lossless',
      hasSpectrogram: false,
      spectrogramUrl: null,
    });
    expect(body.tracks[1]).toMatchObject({
      fileId: file2Id,
      drScore: 10,
      integrityStatus: 'corrupt',
      transcodeVerdict: 'suspect',
      spectralCutoffHz: 16_000,
      hasSpectrogram: true,
      spectrogramUrl: `/api/v1/libraries/${libraryId}/files/${file2Id}/spectrogram`,
    });
    expect(body.ripLogs).toHaveLength(1);
    expect(body.ripLogs[0]).toMatchObject({
      sidecarFileId: logSidecarId,
      filename: 'rip.log',
      ripper: 'eac',
      accurateRipStatus: 'verified',
      accurateRipConfidence: 42,
      checksumValid: true,
    });

    // Cross-library access returns 404
    const cross = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${otherLibraryId}/albums/${albumId}/integrity`,
      headers,
    });
    expect(cross.statusCode).toBe(404);
  });

  it("counts only the signed-in person's plays, never another household member's", async () => {
    const otherUserId = randomUUID();
    await db.insert(users).values({ id: otherUserId, email: `integrity-other-${otherUserId}@test.com`, passwordHash: 'x', role: 'editor' });
    try {
      const play = (userId: string, n: number) => client`
        insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, title, started_at, heard, scrobbles)
        values (${userId}::uuid, ${libraryId}::uuid, ${`k-${userId}-${n}`}, 'web', ${albumId}::uuid, 'Track', now(), true, true)`;
      await play(ownerId, 1);
      for (const n of [1, 2, 3]) await play(otherUserId, n);
      const res = await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/albums/${albumId}/integrity`, headers });
      expect(res.json().album.playCount).toBe(1);
    } finally {
      await client`delete from player_plays where local_album_id = ${albumId}::uuid`;
      await db.delete(users).where(eq(users.id, otherUserId));
    }
  });

  it('flags measurements of an older file version, counts heard plays only, and finds a rip log whose album link was lost', async () => {
    await client`update files set size_bytes = 25000000, mtime = 1000 where id = ${file1Id}::uuid`;
    await client`update files set size_bytes = 22000001, mtime = 1000 where id = ${file2Id}::uuid`;
    await client`
      insert into player_plays (user_id, library_id, dedupe_key, source, local_album_id, title, started_at, heard, scrobbles)
      values (${ownerId}::uuid, ${libraryId}::uuid, ${`skip-${ownerId}`}, 'web', ${albumId}::uuid, 'Track', now(), false, false)`;
    await client`update sidecar_rip_logs set local_album_id = null where sidecar_file_id = ${logSidecarId}::uuid`;
    try {
      const body = (await app.inject({ method: 'GET', url: `/api/v1/libraries/${libraryId}/albums/${albumId}/integrity`, headers })).json();
      const byFile = Object.fromEntries(body.tracks.map((t: any) => [t.fileId, t]));
      expect(byFile[file1Id].stale).toBe(false);
      // file 2 changed size since it was measured
      expect(byFile[file2Id].stale).toBe(true);
      // a skipped play is not a play
      expect(body.album.playCount).toBe(0);
      // the log is still the album's: same folder, same music folder
      expect(body.ripLogs.map((l: any) => l.sidecarFileId)).toEqual([logSidecarId]);
      expect(body.measuring).toBe(false);
    } finally {
      await client`update sidecar_rip_logs set local_album_id = ${albumId}::uuid where sidecar_file_id = ${logSidecarId}::uuid`;
      await client`delete from player_plays where local_album_id = ${albumId}::uuid`;
    }
  });

  it('serves spectrogram PNG with strict headers, ETag/304, and cross-library 404', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/files/${file2Id}/spectrogram`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.headers['etag']).toBe(pngEtag);
    expect(res.rawPayload.equals(pngBytes)).toBe(true);

    const notMod = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/files/${file2Id}/spectrogram`,
      headers: { ...headers, 'if-none-match': pngEtag },
    });
    expect(notMod.statusCode).toBe(304);

    // Non-suspect track without PNG returns 404
    const none = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/files/${file1Id}/spectrogram`,
      headers,
    });
    expect(none.statusCode).toBe(404);

    // Cross-library returns 404
    const cross = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${otherLibraryId}/files/${file2Id}/spectrogram`,
      headers,
    });
    expect(cross.statusCode).toBe(404);
  });

  it('enqueues quality.audit and quality.integrity jobs for album, file, and library scopes', async () => {
    enqueued.length = 0;

    const rAuditAlbum = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/integrity/audit`,
      headers,
      payload: { albumId },
    });
    expect(rAuditAlbum.statusCode).toBe(202);
    expect(rAuditAlbum.json()).toMatchObject({ queued: true, scope: 'album' });
    expect(enqueued.some((e) => e.queue === 'quality.audit' && e.data['albumId'] === albumId)).toBe(true);
    expect(enqueued.some((e) => e.queue === 'riplog.parse' && e.data['albumId'] === albumId)).toBe(true);

    enqueued.length = 0;
    const rAuditSweep = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/integrity/audit`,
      headers,
      payload: {},
    });
    expect(rAuditSweep.statusCode).toBe(202);
    expect(rAuditSweep.json()).toMatchObject({ queued: true, scope: 'library' });
    expect(enqueued[0]).toMatchObject({ queue: 'quality.audit', data: { libraryId, sweep: true } });

    enqueued.length = 0;
    const rVerifyAlbum = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/integrity/verify`,
      headers,
      payload: { albumId },
    });
    expect(rVerifyAlbum.statusCode).toBe(202);
    expect(rVerifyAlbum.json()).toMatchObject({ queued: true, scope: 'album' });
    expect(enqueued[0]).toMatchObject({ queue: 'quality.integrity', data: { libraryId, albumId } });

    enqueued.length = 0;
    const rVerifySweep = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/integrity/verify`,
      headers,
      payload: { limit: 50 },
    });
    expect(rVerifySweep.statusCode).toBe(202);
    expect(rVerifySweep.json()).toMatchObject({ queued: true, scope: 'library' });
    expect(enqueued[0]).toMatchObject({ queue: 'quality.integrity', data: { libraryId, sweep: true, limit: 50 } });

    // Cross-library albumId rejected with 404
    const crossAudit = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${otherLibraryId}/integrity/audit`,
      headers,
      payload: { albumId },
    });
    expect(crossAudit.statusCode).toBe(404);
  });
});
