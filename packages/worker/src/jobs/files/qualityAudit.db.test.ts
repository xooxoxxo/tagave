/**
 * Audiophile Integrity & Mastering Lab worker DB tests (Track 4 §4.1):
 * - `quality.audit`: single-pass analysis, fresh skip, re-tag rehash skip, twin copy,
 *   album-level ReplayGain & DR14 aggregation, suspect PNG + gaps.recompute enqueue
 * - `quality.integrity`: `FlacTools.decodes()` for FLAC, ffmpeg verify for non-FLAC,
 *   180-day sweep selection, corrupt/truncated error recording + gaps.recompute enqueue
 * - `riplog.parse`: UTF-16LE EAC `.log` parsing via fileGate + local_album_id linking + symlink rejection
 * - `gaps.recompute`: emits and resolves `suspect_transcode` and `corrupt_audio` quality gaps
 * - `pool.scan`: configurable Drop Pool pre-flight gate halting corrupt/suspect drops in Inbox
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { eq } from 'drizzle-orm';
import { renderSpectrogramPng, type CanonicalRelease } from '@tagave/core';
import {
  fileAudioAnalysis,
  files,
  gaps,
  libraries,
  localAlbums,
  localTracks,
  makeDb,
  scanRoots,
  sidecarFiles,
  sidecarRipLogs,
  users,
} from '@tagave/db';
import { FileGate, setFileGate } from '../../lib/fileGate.js';
import { FlacTools, type BinaryRunner } from '../../lib/flacTools.js';
import { gapsRecomputeJob } from './gapsRecompute.js';
import { poolScanJob, type PoolDeps } from './poolScan.js';
import { qualityAuditJob, type DecodedAudioAudit } from './qualityAudit.js';
import { qualityIntegrityJob } from './qualityIntegrity.js';
import { ripLogParseJob } from './ripLogParse.js';

describe.skipIf(!process.env.TEST_DATABASE_URL)('audio integrity worker pipelines (db)', () => {
  let db: any;
  let client: any;
  let ctx: any;
  let gate: FileGate;
  let rootDir: string;
  let outsideDir: string;

  const ownerId = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();
  const albumId = randomUUID();
  const file1Id = randomUUID();
  const file2Id = randomUUID();
  const fileMp3Id = randomUUID();
  const sent: Array<{ queue: string; data: Record<string, unknown> }> = [];

  beforeAll(async () => {
    gate = new FileGate();
    setFileGate(gate);
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;
    ctx = {
      db,
      sql: client,
      boss: {
        send: async (queue: string, data: Record<string, unknown>) => {
          sent.push({ queue, data });
          return randomUUID();
        },
      },
      logger: pino({ level: 'silent' }),
    };

    rootDir = await mkdtemp(path.join(tmpdir(), 'tagave-integrity-root-'));
    outsideDir = await mkdtemp(path.join(tmpdir(), 'tagave-integrity-outside-'));
    await mkdir(path.join(rootDir, 'Artist/Album'), { recursive: true });
    await writeFile(path.join(rootDir, 'Artist/Album/01.flac'), Buffer.from('fLaC-stub-1'));
    await writeFile(path.join(rootDir, 'Artist/Album/02.flac'), Buffer.from('fLaC-stub-2'));
    await writeFile(path.join(rootDir, 'Artist/Album/03.mp3'), Buffer.from('ID3-stub-3'));

    await db.insert(users).values({ id: ownerId, email: `qa-${ownerId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'QA Lib', ownerUserId: ownerId, settings: {} });
    await db.insert(scanRoots).values({
      id: rootId,
      libraryId,
      path: rootDir,
      displayName: 'main',
      writable: true,
      probeWritable: true,
      validationStatus: 'ok',
      reach: 'online',
    });
    await db.insert(localAlbums).values({
      id: albumId,
      libraryId,
      clusterKey: `ck:${albumId}`,
      dirPaths: ['Artist/Album'],
      titleGuess: 'Mastered Album',
      artistGuess: 'Artist',
      state: 'matched',
    });
    await db.insert(files).values([
      {
        id: file1Id,
        libraryId,
        scanRootId: rootId,
        relPath: 'Artist/Album/01.flac',
        sizeBytes: 11,
        mtime: 1000,
        container: 'FLAC',
        codec: 'flac',
        lossless: true,
        sampleRate: 44_100,
        bitDepth: 16,
        channels: 2,
        durationMs: 200_000,
        status: 'present',
        handler: 'audio',
      },
      {
        id: file2Id,
        libraryId,
        scanRootId: rootId,
        relPath: 'Artist/Album/02.flac',
        sizeBytes: 11,
        mtime: 1000,
        container: 'FLAC',
        codec: 'flac',
        lossless: true,
        sampleRate: 44_100,
        bitDepth: 16,
        channels: 2,
        durationMs: 200_000,
        status: 'present',
        handler: 'audio',
      },
      {
        id: fileMp3Id,
        libraryId,
        scanRootId: rootId,
        relPath: 'Artist/Album/03.mp3',
        sizeBytes: 10,
        mtime: 1000,
        container: 'MP3',
        codec: 'mp3',
        lossless: false,
        sampleRate: 44_100,
        channels: 2,
        durationMs: 180_000,
        status: 'present',
        handler: 'audio',
      },
    ]);
    await db.insert(localTracks).values([
      { localAlbumId: albumId, audioFileId: file1Id, discNo: 1, trackNo: 1, titleGuess: 'One' },
      { localAlbumId: albumId, audioFileId: file2Id, discNo: 1, trackNo: 2, titleGuess: 'Two' },
      { localAlbumId: albumId, audioFileId: fileMp3Id, discNo: 1, trackNo: 3, titleGuess: 'Three' },
    ]);
  });

  afterAll(async () => {
    await gate?.close();
    setFileGate(null);
    await db?.delete(gaps).where(eq(gaps.libraryId, libraryId));
    await db?.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db?.delete(sidecarFiles).where(eq(sidecarFiles.libraryId, libraryId));
    await db?.delete(libraries).where(eq(libraries.id, libraryId));
    await db?.delete(users).where(eq(users.id, ownerId));
    await client?.end({ timeout: 5 });
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
    if (outsideDir) await rm(outsideDir, { recursive: true, force: true });
  });

  it('quality.audit runs single-pass analysis, caches by mtime/audio_hash, aggregates album RG/DR, and flags suspect transcodes', async () => {
    sent.length = 0;
    const suspectPng = renderSpectrogramPng([new Float32Array(120).fill(-45)], 22_050, 16_000);
    const decodeCalls: string[] = [];

    const deps = {
      hash: async (abs: string) => (abs.endsWith('01.flac') ? '1'.repeat(64) : abs.endsWith('02.flac') ? '2'.repeat(64) : '3'.repeat(64)),
      decodeAndAnalyze: async (abs: string): Promise<DecodedAudioAudit> => {
        decodeCalls.push(path.basename(abs));
        if (abs.endsWith('01.flac')) {
          return {
            ebur128: { lufsIntegrated: -14.0, truePeakDbtp: -1.1, truePeakLinear: 0.88, rgTrackGainDb: -4.0, rgTrackPeak: 0.88, gatedBlocks: 50 },
            dr14: { drScore: 12, drFloat: 12.1, channelDrs: [12.1, 12.1], blocksAnalyzed: 20 },
            spectral: { verdict: 'lossless', cutoffHz: 22_050, confidence: 0.9, spectrogramPng: null, activeFrames: 50 },
          };
        }
        if (abs.endsWith('02.flac')) {
          return {
            ebur128: { lufsIntegrated: -10.0, truePeakDbtp: -0.2, truePeakLinear: 0.98, rgTrackGainDb: -8.0, rgTrackPeak: 0.98, gatedBlocks: 50 },
            dr14: { drScore: 8, drFloat: 8.2, channelDrs: [8.2, 8.2], blocksAnalyzed: 20 },
            spectral: { verdict: 'suspect', cutoffHz: 16_000, confidence: 0.89, spectrogramPng: suspectPng, activeFrames: 50 },
          };
        }
        return {
          ebur128: { lufsIntegrated: -12.0, truePeakDbtp: -0.5, truePeakLinear: 0.94, rgTrackGainDb: -6.0, rgTrackPeak: 0.94, gatedBlocks: 40 },
          dr14: { drScore: 10, drFloat: 10.0, channelDrs: [10.0, 10.0], blocksAnalyzed: 18 },
          spectral: { verdict: 'not_applicable', cutoffHz: null, confidence: null, spectrogramPng: null, activeFrames: 0 },
        };
      },
    };

    const r1 = await qualityAuditJob(ctx, { libraryId, albumId }, deps);
    expect(r1).toMatchObject({ analyzed: 3, skipped: 0, rehashed: 0, failed: 0, suspectAlbums: [albumId] });
    expect(decodeCalls.sort()).toEqual(['01.flac', '02.flac', '03.mp3']);
    expect(sent.some((s) => s.queue === 'gaps.recompute' && (s.data['albumIds'] as string[])?.includes(albumId))).toBe(true);

    // Album-level RG & DR14 were populated across all 3 files: mean(12, 8, 10) = 10, peak = 0.98
    const rows = await db.select().from(fileAudioAnalysis).where(eq(fileAudioAnalysis.libraryId, libraryId));
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.albumDrScore).toBe(10);
      expect(Number(r.rgAlbumPeak)).toBeCloseTo(0.98, 2);
      expect(r.rgAlbumGainDb).not.toBeNull();
    }
    const suspectRow = rows.find((r: any) => r.fileId === file2Id);
    expect(suspectRow.transcodeVerdict).toBe('suspect');
    expect(Buffer.from(suspectRow.spectrogramPng).equals(suspectPng)).toBe(true);

    // Re-running with matching size/mtime skips decoding completely
    decodeCalls.length = 0;
    const r2 = await qualityAuditJob(ctx, { libraryId, albumId }, deps);
    expect(r2).toMatchObject({ analyzed: 0, skipped: 3 });
    expect(decodeCalls).toHaveLength(0);

    // Changing size/mtime (simulating tag write) with same audio_hash rehashes without decoding
    await db.update(files).set({ sizeBytes: 15, mtime: 2000 }).where(eq(files.id, file1Id));
    const r3 = await qualityAuditJob(ctx, { libraryId, fileId: file1Id }, deps);
    expect(r3).toMatchObject({ analyzed: 0, rehashed: 1 });
    expect(decodeCalls).toHaveLength(0);
  });

  it('quality.integrity runs flac -t and ffmpeg verification, records corrupt error, and triggers gaps.recompute', async () => {
    sent.length = 0;
    const flacCalls: string[] = [];
    const ffmpegCalls: string[] = [];

    const runner: BinaryRunner = async (_bin, args) => {
      const target = args[args.length - 1]!;
      flacCalls.push(path.basename(target));
      if (target.endsWith('02.flac')) {
        return { code: 1, stdout: Buffer.alloc(0), stderr: 'ERROR while decoding data' };
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
    };

    const res = await qualityIntegrityJob(
      ctx,
      { libraryId, sweep: true, limit: 100 },
      {
        flacTools: new FlacTools(runner, { flac: 'flac', metaflac: 'metaflac' }),
        verifyWithFfmpeg: async (abs) => {
          ffmpegCalls.push(path.basename(abs));
          return { status: 'ok', error: null };
        },
      },
    );

    expect(res).toMatchObject({ checked: 3, ok: 2, corrupt: 1, truncated: 0, errors: 0, flaggedAlbums: [albumId] });
    expect(flacCalls.sort()).toEqual(['01.flac', '02.flac']);
    expect(ffmpegCalls).toEqual(['03.mp3']);
    expect(sent.some((s) => s.queue === 'gaps.recompute' && (s.data['albumIds'] as string[])?.includes(albumId))).toBe(true);

    // Second sweep within 180 days selects 0 files
    const res2 = await qualityIntegrityJob(
      ctx,
      { libraryId, sweep: true, limit: 100 },
      { flacTools: new FlacTools(runner, { flac: 'flac', metaflac: 'metaflac' }) },
    );
    expect(res2.checked).toBe(0);
  });

  it('gaps.recompute emits suspect_transcode and corrupt_audio quality gaps and resolves them once cleared', async () => {
    await gapsRecomputeJob(ctx, { libraryId, albumIds: [albumId] });

    const openFlags = (
      await client`
        select flag, details, state
          from gaps
         where library_id = ${libraryId}::uuid
           and subject_id = ${albumId}::uuid
           and kind = 'quality'
           and flag in ('suspect_transcode', 'corrupt_audio')
         order by flag asc
      `
    ) as unknown as Array<{ flag: string; details: Record<string, unknown>; state: string }>;

    expect(openFlags).toHaveLength(2);
    expect(openFlags[0]).toMatchObject({ flag: 'corrupt_audio', state: 'open', details: { flags: { corrupt_audio: 1 } } });
    expect(openFlags[1]).toMatchObject({ flag: 'suspect_transcode', state: 'open', details: { flags: { suspect_transcode: 1 } } });

    // Once fixed, recomputing resolves both gaps
    await client`
      update file_audio_analysis
         set transcode_verdict = 'lossless', integrity_status = 'ok', integrity_error = null
       where file_id = ${file2Id}::uuid`;
    await gapsRecomputeJob(ctx, { libraryId, albumIds: [albumId] });

    const resolvedFlags = (
      await client`
        select flag, state from gaps
         where library_id = ${libraryId}::uuid
           and subject_id = ${albumId}::uuid
           and flag in ('suspect_transcode', 'corrupt_audio')
         order by flag asc
      `
    ) as unknown as Array<{ flag: string; state: string }>;
    expect(resolvedFlags.map((r) => r.state)).toEqual(['resolved', 'resolved']);
  });

  it('riplog.parse decodes UTF-16LE EAC log via fileGate, links local_album_id, and blocks escaping symlinks', async () => {
    const eacLog = `Exact Audio Copy V1.6 from 23. October 2020
Track  1
     Accurately ripped (confidence 31)  [AABBCCDD]  (AR v2)
     Copy OK
All tracks accurately ripped
No errors occurred
==== Log checksum 11223344556677889900AABBCCDDEEFF ====`;
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(eacLog, 'utf16le')]);
    await writeFile(path.join(rootDir, 'Artist/Album/rip.log'), utf16);
    await writeFile(path.join(outsideDir, 'secret.log'), 'Exact Audio Copy V1.6');
    await symlink(path.join(outsideDir, 'secret.log'), path.join(rootDir, 'Artist/Album/escape.log'));

    const logId = randomUUID();
    const escapeId = randomUUID();
    await db.insert(sidecarFiles).values([
      { id: logId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/rip.log', kind: 'log', sizeBytes: utf16.byteLength, mtime: 100 },
      { id: escapeId, libraryId, scanRootId: rootId, relPath: 'Artist/Album/escape.log', kind: 'log', sizeBytes: 24, mtime: 100 },
    ]);

    const res = await ripLogParseJob(ctx, { sidecarFileId: logId });
    expect(res).toMatchObject({ parsed: 1, failed: 0 });

    const [row] = await db.select().from(sidecarRipLogs).where(eq(sidecarRipLogs.sidecarFileId, logId));
    expect(row).toMatchObject({
      sidecarFileId: logId,
      localAlbumId: albumId,
      ripper: 'eac',
      accurateripStatus: 'verified',
      accurateripConfidence: 31,
      tracksVerified: 1,
      tracksTotal: 1,
      checksumValid: true,
    });

    // Escaping symlink fails safely and writes no row
    const esc = await ripLogParseJob(ctx, { sidecarFileId: escapeId });
    expect(esc).toMatchObject({ parsed: 0, failed: 1 });
    expect(await db.select().from(sidecarRipLogs).where(eq(sidecarRipLogs.sidecarFileId, escapeId))).toHaveLength(0);
  });

  it('pool.scan pre-flight gate halts suspect/corrupt drops in Inbox when enabled (default) and bypasses when poolPreflight=false', async () => {
    const poolDir = '_Inbox';
    const dropDir = path.join(rootDir, poolDir, 'Fake Lossless Album');
    await mkdir(dropDir, { recursive: true });

    // Minimal valid WAV builder with RIFF LIST/INFO tags (pure TS, parsed by music-metadata)
    const makeTaggedWav = (title: string, trackNo: number, seconds: number): Buffer => {
      const infoField = (id: string, val: string): Buffer => {
        const raw = Buffer.from(`${val}\0`, 'utf8');
        const pad = raw.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
        const hdr = Buffer.alloc(8);
        hdr.write(id, 0, 'ascii');
        hdr.writeUInt32LE(raw.length, 4);
        return Buffer.concat([hdr, raw, pad]);
      };
      const listBody = Buffer.concat([
        Buffer.from('INFO', 'ascii'),
        infoField('INAM', title),
        infoField('IART', 'Test Artist'),
        infoField('IPRD', 'Fake Lossless Album'),
        infoField('ITRK', String(trackNo)),
        infoField('ICRD', '2024'),
      ]);
      const listChunk = Buffer.alloc(8 + listBody.length);
      listChunk.write('LIST', 0, 'ascii');
      listChunk.writeUInt32LE(listBody.length, 4);
      listBody.copy(listChunk, 8);

      const dataBytes = 44_100 * 2 * seconds; // 16-bit mono
      const fmtAndData = Buffer.alloc(44 + dataBytes);
      fmtAndData.write('RIFF', 0);
      fmtAndData.writeUInt32LE(36 + dataBytes + listChunk.length, 4);
      fmtAndData.write('WAVE', 8);
      fmtAndData.write('fmt ', 12);
      fmtAndData.writeUInt32LE(16, 16);
      fmtAndData.writeUInt16LE(1, 20);
      fmtAndData.writeUInt16LE(1, 22);
      fmtAndData.writeUInt32LE(44_100, 24);
      fmtAndData.writeUInt32LE(44_100 * 2, 28);
      fmtAndData.writeUInt16LE(2, 32);
      fmtAndData.writeUInt16LE(16, 34);
      fmtAndData.write('data', 36);
      fmtAndData.writeUInt32LE(dataBytes, 40);
      return Buffer.concat([fmtAndData, listChunk]);
    };

    await writeFile(path.join(dropDir, '01 - Fake One.wav'), makeTaggedWav('Fake One', 1, 3));
    await writeFile(path.join(dropDir, '02 - Fake Two.wav'), makeTaggedWav('Fake Two', 2, 4));

    // Enable drop pool (poolPreflight defaults to true)
    await db
      .update(libraries)
      .set({
        settings: {
          contactString: 'test@example.com',
          dropPool: { enabled: true, scanRootId: rootId, dirPath: poolDir },
        },
      })
      .where(eq(libraries.id, libraryId));

    const mbId = randomUUID();
    const rgId = randomUUID();
    const fakeRelease: CanonicalRelease = {
      id: mbId,
      releaseGroupId: rgId,
      title: 'Fake Lossless Album',
      artists: ['Test Artist'],
      year: 2024,
      date: '2024-01-01',
      country: 'XW',
      status: 'Official',
      media: 'Digital Media',
      source: 'musicbrainz',
      primaryType: 'Album',
      artistCredits: [{ name: 'Test Artist', mbid: randomUUID(), joinPhrase: '' }] as unknown as CanonicalRelease['artistCredits'],
      tracks: [
        { title: 'Fake One', artists: ['Test Artist'], duration: 3000, position: 1, mediumNumber: 1, recordingId: randomUUID(), trackId: randomUUID() },
        { title: 'Fake Two', artists: ['Test Artist'], duration: 4000, position: 2, mediumNumber: 1, recordingId: randomUUID(), trackId: randomUUID() },
      ],
    };

    const baseTime = new Date(Date.now() + 60_000);
    const preflightSpy = vi.fn(async () => ({
      ok: false,
      warning: {
        kind: 'suspect_transcode' as const,
        corruptFiles: [],
        suspectFiles: [{ relPath: '_Inbox/Fake Lossless Album/01 - Fake One.wav', cutoffHz: 16_000, confidence: 0.91 }],
      },
      message: 'Pre-flight check halted auto-import: 1 suspect lossy transcode',
    }));

    const deps: PoolDeps = {
      search: async () => [{ release: { id: mbId, tracks: fakeRelease.tracks } }],
      release: async () => fakeRelease,
      preflight: preflightSpy,
      now: () => baseTime,
    };

    // First look discovers the drop (waiting)
    await poolScanJob(ctx, { libraryId, create: true }, deps);
    // Second look 5 minutes later triggers identify + pre-flight gate -> halted in Inbox!
    const later = new Date(baseTime.getTime() + 5 * 60_000);
    const out1 = await poolScanJob(ctx, { libraryId }, { ...deps, now: () => later });
    const [halted] = (await client`
      select id::text as id, state, reason, error, preflight_warning
        from pool_items
       where library_id = ${libraryId}::uuid
       limit 1
    `) as unknown as Array<{ id: string; state: string; reason: string; error: string; preflight_warning: any }>;
    expect(out1[libraryId]).toMatchObject({ imported: 0, inbox: 1 });
    expect(halted!.error).toContain('suspect lossy transcode');
    expect(halted).toMatchObject({
      state: 'inbox',
      reason: 'failed',
      preflight_warning: {
        kind: 'suspect_transcode',
        suspectFiles: [{ relPath: '_Inbox/Fake Lossless Album/01 - Fake One.wav', cutoffHz: 16_000, confidence: 0.91 }],
      },
    });
    expect(preflightSpy).toHaveBeenCalledTimes(1);

    // Disabling poolPreflight via libraries.settings.naming.poolPreflight = false bypasses the gate and auto-imports
    await db
      .update(libraries)
      .set({
        settings: {
          contactString: 'test@example.com',
          dropPool: { enabled: true, scanRootId: rootId, dirPath: poolDir },
          naming: { poolPreflight: false },
        },
      })
      .where(eq(libraries.id, libraryId));

    preflightSpy.mockClear();
    const out2 = await poolScanJob(ctx, { libraryId, itemId: halted!.id }, { ...deps, now: () => later });
    expect(out2[libraryId]).toMatchObject({ imported: 1, inbox: 0 });
    expect(preflightSpy).not.toHaveBeenCalled();
  });

  it('quality.integrity asks gaps.recompute to close the gap when a corrupt file decodes cleanly on a recheck', async () => {
    sent.length = 0;
    // seeded here, not left by an earlier test, so this test runs on its own
    await client`
      insert into file_audio_analysis (file_id, library_id, integrity_status, integrity_error, integrity_checked_at)
      values (${file2Id}::uuid, ${libraryId}::uuid, 'corrupt', 'frame CRC mismatch', now())
      on conflict (file_id) do update set integrity_status = 'corrupt', integrity_error = 'frame CRC mismatch'`;
    const clean: BinaryRunner = async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '' });
    const res = await qualityIntegrityJob(
      ctx,
      { libraryId, albumId, force: true },
      { flacTools: new FlacTools(clean, { flac: 'flac', metaflac: 'metaflac' }), verifyWithFfmpeg: async () => ({ status: 'ok', error: null }) },
    );
    expect(res).toMatchObject({ corrupt: 0, truncated: 0, flaggedAlbums: [] });
    expect(sent.some((s) => s.queue === 'gaps.recompute' && (s.data['albumIds'] as string[])?.includes(albumId))).toBe(true);

    // corrupt, then 'error' (missing on disk) on one check, then ok: the
    // explicit album check still reconciles the gap
    await client`update file_audio_analysis set integrity_status = 'error', integrity_error = 'File missing on disk' where file_id = ${file2Id}::uuid`;
    sent.length = 0;
    await qualityIntegrityJob(
      ctx,
      { libraryId, albumId, force: true },
      { flacTools: new FlacTools(clean, { flac: 'flac', metaflac: 'metaflac' }), verifyWithFfmpeg: async () => ({ status: 'ok', error: null }) },
    );
    expect(sent.some((s) => s.queue === 'gaps.recompute' && (s.data['albumIds'] as string[])?.includes(albumId))).toBe(true);

    // a library sweep with nothing bad before or now asks for nothing
    sent.length = 0;
    await qualityIntegrityJob(
      ctx,
      { libraryId, sweep: true, force: true },
      { flacTools: new FlacTools(clean, { flac: 'flac', metaflac: 'metaflac' }), verifyWithFfmpeg: async () => ({ status: 'ok', error: null }) },
    );
    expect(sent.filter((s) => s.queue === 'gaps.recompute')).toEqual([]);
  });
});
