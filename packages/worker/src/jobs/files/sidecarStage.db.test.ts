/**
 * Living Liner `sidecar.stage` worker job tests (Track 4 §3.5):
 * - PDF magic-byte verification (%PDF- accepted, fake HTML/text rejected with 415)
 * - Image verification via sharp & WebP downscaling <= 2000px / <= 2 MiB
 * - Symlink escaping scan root rejected
 * - LRU eviction cap on `sidecar_cache`
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import { libraries, makeDb, scanRoots, sidecarFiles, users } from '@tagave/db';
import { FileGate, setFileGate } from '../../lib/fileGate.js';
import {
  SidecarUnsupportedMediaError,
  evictSidecarCache,
  sidecarStageJob,
  validateAndTransformSidecar,
} from './sidecarStage.js';

describe('validateAndTransformSidecar (unit)', () => {
  it('accepts valid %PDF- bytes and rejects non-PDF bytes with 415', async () => {
    const pdf = Buffer.from('%PDF-1.7\nhello\n%%EOF', 'ascii');
    const ok = await validateAndTransformSidecar('pdf', pdf);
    expect(ok.contentType).toBe('application/pdf');
    expect(ok.bytes.equals(pdf)).toBe(true);

    await expect(
      validateAndTransformSidecar('pdf', Buffer.from('<html><script>alert(1)</script></html>')),
    ).rejects.toBeInstanceOf(SidecarUnsupportedMediaError);
  });

  it('downscales oversized PNG scans to <= 2000px WebP and rejects SVG/corrupt data with 415', async () => {
    const widePng = await sharp({
      create: { width: 2600, height: 1300, channels: 3, background: { r: 40, g: 120, b: 180 } },
    })
      .png()
      .toBuffer();

    const staged = await validateAndTransformSidecar('image', widePng);
    expect(staged.contentType).toBe('image/webp');
    const meta = await sharp(staged.bytes).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(2000);
    expect(meta.height).toBeLessThanOrEqual(2000);

    await expect(
      validateAndTransformSidecar('image', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')),
    ).rejects.toBeInstanceOf(SidecarUnsupportedMediaError);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('sidecarStageJob (db)', () => {
  let db: any;
  let client: any;
  let ctx: any;
  let gate: FileGate;
  let dir: string;
  let outsideDir: string;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();

  beforeAll(async () => {
    gate = new FileGate();
    setFileGate(gate);
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;
    ctx = {
      db,
      sql: client,
      boss: { send: async () => null },
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    };

    dir = await mkdtemp(path.join(tmpdir(), 'tagave-sidecar-root-'));
    outsideDir = await mkdtemp(path.join(tmpdir(), 'tagave-sidecar-outside-'));
    await mkdir(path.join(dir, 'Album'), { recursive: true });

    await db.insert(users).values({ id: ownerId, email: `stage-${ownerId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'Stage Lib', ownerUserId: ownerId, settings: {} });
    await db.insert(scanRoots).values({ id: rootId, libraryId, path: dir, displayName: 'root', validationStatus: 'ok', reach: 'online' });
  });

  afterAll(async () => {
    await gate?.close();
    setFileGate(null);
    await db?.delete(sidecarFiles).where(eq(sidecarFiles.libraryId, libraryId));
    await db?.delete(libraries).where(eq(libraries.id, libraryId));
    await db?.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
    if (dir) await rm(dir, { recursive: true, force: true });
    if (outsideDir) await rm(outsideDir, { recursive: true, force: true });
  });

  it('stages a real PDF and JPEG scan, rejects bad magic bytes and escaping symlinks, and enforces LRU cap', async () => {
    const pdf1Id = randomUUID();
    const pdf2Id = randomUUID();
    const scanId = randomUUID();
    const badId = randomUUID();
    const escapeId = randomUUID();

    const pdf1Bytes = Buffer.from('%PDF-1.7\n' + 'A'.repeat(2048) + '\n%%EOF', 'ascii');
    const pdf2Bytes = Buffer.from('%PDF-1.7\n' + 'B'.repeat(2048) + '\n%%EOF', 'ascii');
    const jpgBytes = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();

    await writeFile(path.join(dir, 'Album/booklet1.pdf'), pdf1Bytes);
    await writeFile(path.join(dir, 'Album/booklet2.pdf'), pdf2Bytes);
    await writeFile(path.join(dir, 'Album/back.jpg'), jpgBytes);
    await writeFile(path.join(dir, 'Album/fake.pdf'), 'not a pdf at all');
    await writeFile(path.join(outsideDir, 'secret.pdf'), '%PDF-1.7\nsecret');
    await symlink(path.join(outsideDir, 'secret.pdf'), path.join(dir, 'Album/escape.pdf'));

    await db.insert(sidecarFiles).values([
      { id: pdf1Id, libraryId, scanRootId: rootId, relPath: 'Album/booklet1.pdf', kind: 'pdf', sizeBytes: pdf1Bytes.byteLength, mtime: 100 },
      { id: pdf2Id, libraryId, scanRootId: rootId, relPath: 'Album/booklet2.pdf', kind: 'pdf', sizeBytes: pdf2Bytes.byteLength, mtime: 100 },
      { id: scanId, libraryId, scanRootId: rootId, relPath: 'Album/back.jpg', kind: 'image', sizeBytes: jpgBytes.byteLength, mtime: 100 },
      { id: badId, libraryId, scanRootId: rootId, relPath: 'Album/fake.pdf', kind: 'pdf', sizeBytes: 16, mtime: 100 },
      { id: escapeId, libraryId, scanRootId: rootId, relPath: 'Album/escape.pdf', kind: 'pdf', sizeBytes: 16, mtime: 100 },
    ]);

    const r1 = await sidecarStageJob(ctx, { sidecarFileId: pdf1Id });
    expect(r1).toMatchObject({ status: 'staged', contentType: 'application/pdf', sizeBytes: pdf1Bytes.byteLength });

    // Second call with matching mtime returns fresh without rewriting
    const r1Fresh = await sidecarStageJob(ctx, { sidecarFileId: pdf1Id });
    expect(r1Fresh.status).toBe('fresh');

    const rScan = await sidecarStageJob(ctx, { sidecarFileId: scanId });
    expect(rScan.status).toBe('staged');
    expect(rScan.contentType).toBe('image/webp');

    // Fake PDF rejected with 415 and never stored
    await expect(sidecarStageJob(ctx, { sidecarFileId: badId })).rejects.toBeInstanceOf(SidecarUnsupportedMediaError);
    expect(await client`select 1 from sidecar_cache where sidecar_file_id = ${badId}::uuid`).toHaveLength(0);

    // Symlink pointing outside scan root is rejected
    await expect(sidecarStageJob(ctx, { sidecarFileId: escapeId })).rejects.toThrow(/escapes its music folder/i);

    // LRU eviction: age pdf1Id, then stage pdf2Id under a tight cap so pdf1Id gets evicted while pdf2Id stays
    await client`update sidecar_cache set accessed_at = now() - interval '2 days' where sidecar_file_id = ${pdf1Id}::uuid`;
    await client`update sidecar_cache set accessed_at = now() - interval '1 day' where sidecar_file_id = ${scanId}::uuid`;
    const r2 = await sidecarStageJob(ctx, { sidecarFileId: pdf2Id }, { capBytes: pdf2Bytes.byteLength + 500 });
    expect(r2.status).toBe('staged');
    expect(r2.evicted).toBeGreaterThanOrEqual(1);
    expect(await client`select 1 from sidecar_cache where sidecar_file_id = ${pdf1Id}::uuid`).toHaveLength(0);
    expect(await client`select 1 from sidecar_cache where sidecar_file_id = ${pdf2Id}::uuid`).toHaveLength(1);

    // Explicit helper call works cleanly on empty/small cache
    expect(await evictSidecarCache(client, 1024 * 1024)).toBe(0);
  });
});
