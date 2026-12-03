/**
 * Living Liner Sidecars & Safe Content Streaming API tests (Track 4 §3.5):
 * - Listing booklets, scans (excluding front cover), logs, cues
 * - ETag / 304, strict Content-Type, CSP sandbox, X-Content-Type-Options: nosniff, inline/attachment
 * - Magic-byte rejection (415) for non-%PDF- or unsupported sidecar kinds
 * - Cross-library isolation (404) & invalid UUID rejection (404)
 * - Cache miss enqueues sidecar.stage and returns 202 + Retry-After: 2 (or 503 when offline)
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { files, images, libraries, localAlbums, localTracks, scanRoots, sidecarFiles, users } from '@tagave/db';

describe.skipIf(!process.env.TEST_DATABASE_URL)('sidecars & content routes (db)', () => {
  let app: FastifyInstance;
  let db: any;
  let client: any;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const otherLibraryId = randomUUID();
  const rootId = randomUUID();
  const offlineRootId = randomUUID();
  const albumId = randomUUID();
  const fileId = randomUUID();

  const pdfSidecarId = randomUUID();
  const uncachedPdfId = randomUUID();
  const badPdfId = randomUUID();
  const offlinePdfId = randomUUID();
  const frontScanId = randomUUID();
  const backScanId = randomUUID();
  const logSidecarId = randomUUID();
  const cueSidecarId = randomUUID();

  const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'ascii');
  const pdfEtag = `"${createHash('sha256').update(pdfBytes).digest('hex')}"`;
  const fakeHtmlBytes = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');
  const requestStage = vi.fn(async (_id: string) => undefined);
  const headers = { 'x-test-user': ownerId };

  beforeAll(async () => {
    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;

    await db.insert(users).values({ id: ownerId, email: `sidecars-${ownerId}@test.com`, passwordHash: 'x', role: 'owner' });
    await db.insert(libraries).values([
      { id: libraryId, name: 'Sidecars Lib', ownerUserId: ownerId, settings: {} },
      { id: otherLibraryId, name: 'Other Lib', ownerUserId: ownerId, settings: {} },
    ]);
    await db.insert(scanRoots).values([
      { id: rootId, libraryId, path: '/tmp/sidecars-root', displayName: 'online', validationStatus: 'ok', reach: 'online' },
      { id: offlineRootId, libraryId, path: '/tmp/sidecars-offline', displayName: 'offline', validationStatus: 'ok', reach: 'offline' },
    ]);
    await db.insert(localAlbums).values({
      id: albumId,
      libraryId,
      clusterKey: `c:${albumId}`,
      dirPaths: ['Artist/Album'],
      titleGuess: 'Album',
      artistGuess: 'Artist',
      state: 'matched',
    });
    await db.insert(files).values({
      id: fileId,
      libraryId,
      scanRootId: rootId,
      relPath: 'Artist/Album/01 Track.flac',
      status: 'present',
      handler: 'audio',
    });
    await db.insert(localTracks).values({
      localAlbumId: albumId,
      audioFileId: fileId,
      trackNo: 1,
      titleGuess: 'Track',
    });

    await db.insert(sidecarFiles).values([
      { id: pdfSidecarId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/Digital Booklet.pdf', kind: 'pdf', sizeBytes: pdfBytes.byteLength, mtime: 1000 },
      { id: uncachedPdfId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/Pending Booklet.pdf', kind: 'pdf', sizeBytes: 4096, mtime: 1000 },
      { id: badPdfId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/Evil.pdf', kind: 'pdf', sizeBytes: fakeHtmlBytes.byteLength, mtime: 1000 },
      { id: offlinePdfId, libraryId, scanRootId: offlineRootId, relPath: 'Offline/Booklet.pdf', kind: 'pdf', sizeBytes: 4096, mtime: 1000 },
      { id: frontScanId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/cover.jpg', kind: 'image', sizeBytes: 2048, mtime: 1000 },
      { id: backScanId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/Back Cover.jpg', kind: 'image', sizeBytes: 2048, mtime: 1000 },
      { id: logSidecarId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/rip.log', kind: 'log', sizeBytes: 512, mtime: 1000 },
      { id: cueSidecarId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/album.cue', kind: 'cue', sizeBytes: 256, mtime: 1000 },
    ]);

    await db.insert(images).values({
      libraryId,
      entityType: 'local_album',
      entityId: albumId,
      localAlbumId: albumId,
      kind: 'front',
      origin: 'sidecar',
      sidecarFileId: frontScanId,
      licenseNote: 'sidecar test',
    });

    await client`
      insert into sidecar_cache (sidecar_file_id, content_type, size_bytes, mtime, sha256, bytes)
      values
        (${pdfSidecarId}::uuid, 'application/pdf', ${pdfBytes.byteLength}, 1000, sha256(${pdfBytes}::bytea), ${pdfBytes}),
        (${badPdfId}::uuid, 'application/pdf', ${fakeHtmlBytes.byteLength}, 1000, sha256(${fakeHtmlBytes}::bytea), ${fakeHtmlBytes})
    `;

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createSidecarRoutes } = await import('./sidecars.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@test.com`, role: 'owner' } as any) : undefined;
    });
    await app.register(createSidecarRoutes, { prefix: '/api/v1', requestStage, stageWaitMs: 60 });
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

  it('lists booklets, secondary sleeve scans (excluding front cover), logs, and cues', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/albums/${albumId}/sidecars`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.booklets.map((b: any) => ({ id: b.id, filename: b.filename, ready: b.ready }))).toEqual([
      { id: pdfSidecarId, filename: 'Digital Booklet.pdf', ready: true },
      { id: badPdfId, filename: 'Evil.pdf', ready: true },
      { id: uncachedPdfId, filename: 'Pending Booklet.pdf', ready: false },
    ]);
    // Front cover sidecar is excluded; only Back Cover.jpg remains
    expect(body.scans).toEqual([
      expect.objectContaining({ id: backScanId, filename: 'Back Cover.jpg', scanKind: 'back', ready: false }),
    ]);
    expect(body.logs).toEqual([{ id: logSidecarId, filename: 'rip.log', sizeBytes: 512 }]);
    expect(body.cues).toEqual([{ id: cueSidecarId, filename: 'album.cue', sizeBytes: 256 }]);
  });

  it('streams cached PDF with ETag, 304 support, CSP sandbox, nosniff, and inline/attachment disposition', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${pdfSidecarId}/content`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['etag']).toBe(pdfEtag);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
    expect(res.headers['content-disposition']).toBe('inline; filename="Digital Booklet.pdf"');
    expect(res.rawPayload.equals(pdfBytes)).toBe(true);

    const notMod = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${pdfSidecarId}/content`,
      headers: { ...headers, 'if-none-match': pdfEtag },
    });
    expect(notMod.statusCode).toBe(304);
    expect(notMod.headers['x-content-type-options']).toBe('nosniff');

    const dl = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${pdfSidecarId}/content?download=1`,
      headers,
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toBe('attachment; filename="Digital Booklet.pdf"');
  });

  it('rejects non-%PDF- magic bytes and unsupported kinds with 415, and cross-library access with 404', async () => {
    const badMagic = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${badPdfId}/content`,
      headers,
    });
    expect(badMagic.statusCode).toBe(415);

    const logStream = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${logSidecarId}/content`,
      headers,
    });
    expect(logStream.statusCode).toBe(415);

    const crossLib = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${otherLibraryId}/sidecars/${pdfSidecarId}/content`,
      headers,
    });
    expect(crossLib.statusCode).toBe(404);

    const traversal = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/..%2F..%2Fetc%2Fpasswd/content`,
      headers,
    });
    expect(traversal.statusCode).toBe(404);
  });

  it('enqueues sidecar.stage and returns 202 + Retry-After: 2 on cache miss, or 503 when offline', async () => {
    requestStage.mockClear();
    const miss = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${uncachedPdfId}/content`,
      headers,
    });
    expect(miss.statusCode).toBe(202);
    expect(miss.headers['retry-after']).toBe('2');
    expect(requestStage).toHaveBeenCalledWith(uncachedPdfId);

    const offline = await app.inject({
      method: 'GET',
      url: `/api/v1/libraries/${libraryId}/sidecars/${offlinePdfId}/content`,
      headers,
    });
    expect(offline.statusCode).toBe(503);
  });
});
