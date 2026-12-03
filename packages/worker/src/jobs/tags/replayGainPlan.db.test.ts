/**
 * The opt-in ReplayGain 2.0 plan (Track 4 §4.1, PR 3B), end to end against a
 * real database and the mutagen sidecar: quality.audit's measurements in
 * file_audio_analysis → preview (only the four ReplayGain fields, on an album
 * that is not identified) → apply (audio hash verified) → revert, which
 * removes the tags again. A file with no measurement, or one measured before
 * it last changed, is skipped, never blanked. An Opus file gets R128 gains
 * and no peaks. Album gains are recomputed from the album's current members
 * and written only when every one of them is freshly measured; a file
 * marked for deletion is out of the album and of the plan.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { parseFile } from 'music-metadata';
import { files, libraries, localAlbums, localTracks, scanRoots, tagPlanItems, tagPlans, users, makeDb } from '@tagave/db';
import type { WorkerContext } from '../../lib/context.js';
import { MutagenTagWriter, resolvePythonInterpreter } from '../../lib/tagWriter.js';
import { tagSnapshotOf } from '@tagave/core/files';
import { tagsPreviewJob } from './tagsPreview.js';
import { tagsApplyJob } from './tagsApply.js';
import { tagsRevertJob } from './tagsRevert.js';

function toolsAvailable(): boolean {
  try {
    execSync(`"${resolvePythonInterpreter()}" -c "import mutagen"`, { stdio: 'pipe' });
    execSync('which ffmpeg', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!process.env.TEST_DATABASE_URL || !toolsAvailable())('replaygain plan: preview, apply, revert (db + sidecar)', () => {
  let ctx: WorkerContext;
  let db: any;
  let client: any;
  let tempDir: string;
  let writer: MutagenTagWriter;
  const userId = randomUUID();
  const libraryId = randomUUID();
  const rootId = randomUUID();
  const albumId = randomUUID();
  const measuredId = randomUUID();
  const unmeasuredId = randomUUID();
  const opusId = randomUUID();
  const staleId = randomUUID();
  const dir = 'Burial/2007 - Untrue';
  const measuredPath = `${dir}/01 - Archangel.flac`;
  const unmeasuredPath = `${dir}/02 - Near Dark.flac`;
  const opusPath = `${dir}/03 - Ghost Hardware.opus`;
  const stalePath = `${dir}/04 - Endorphin.flac`;
  const stats = new Map<string, { size: number; mtime: number }>();

  const planOf = async (planId: string) => (await db.select().from(tagPlans).where(eq(tagPlans.id, planId)))[0];

  beforeAll(async () => {
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    db = made.db;
    client = made.client;
    ctx = { db, sql: client, boss: { send: async () => randomUUID() } as any, logger: pino({ level: 'silent' }) };
    writer = new MutagenTagWriter();

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tagave-replaygain-'));
    await db.insert(users).values({ id: userId, email: `replaygain-${userId}@test.com`, passwordHash: 'x' });
    await db.insert(libraries).values({ id: libraryId, name: 'ReplayGain', ownerUserId: userId, settings: { tagWritesEnabled: true } });
    await db.insert(scanRoots).values({ id: rootId, libraryId, path: tempDir, displayName: 'tmp', writable: true, probeWritable: true, enabled: true, validationStatus: 'ok', pollIntervalS: 3600 });
    await db.insert(localAlbums).values({
      id: albumId, libraryId, clusterKey: `test:${albumId}`, dirPaths: [dir], titleGuess: 'Untrue', artistGuess: 'Burial', trackCount: 2, state: 'unidentified',
    });
    for (const [id, rel, n] of [[measuredId, measuredPath, 1], [unmeasuredId, unmeasuredPath, 2], [opusId, opusPath, 3], [staleId, stalePath, 4]] as const) {
      const full = path.join(tempDir, rel);
      const opus = rel.endsWith('.opus');
      await fs.mkdir(path.dirname(full), { recursive: true });
      execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', ...(opus ? ['-c:a', 'libopus'] : []), '-y', full], { stdio: 'pipe' });
      await writer.write(full, { title: `Track ${n}`, album: 'Untrue', artist: 'Burial', tracknumber: String(n) }, { id3Version: '2.4' });
      const stat = await fs.stat(full);
      const mtime = Math.floor(stat.mtimeMs / 1000);
      stats.set(id, { size: stat.size, mtime });
      await db.insert(files).values({ handler: 'audio',
        id, libraryId, scanRootId: rootId, relPath: rel, sizeBytes: stat.size, mtime,
        container: opus ? 'Ogg' : 'FLAC', codec: opus ? 'Opus' : 'FLAC',
        lossless: !opus, durationMs: 1000, status: 'present', tagsRaw: tagSnapshotOf(await parseFile(full)),
      });
      await db.insert(localTracks).values({ localAlbumId: albumId, audioFileId: id, trackNo: n, state: 'unmatched' });
    }
    for (const [id, size] of [[measuredId, stats.get(measuredId)!.size], [opusId, stats.get(opusId)!.size], [staleId, stats.get(staleId)!.size - 1]] as const) {
      await client`
        insert into file_audio_analysis (file_id, library_id, file_size_bytes, file_mtime, lufs_integrated, true_peak_dbtp, rg_track_gain_db, rg_track_peak, rg_album_gain_db, rg_album_peak, dr_score)
        values (${id}::uuid, ${libraryId}::uuid, ${size}, ${stats.get(id)!.mtime}, -11.46, -0.05, -6.54, 0.988547, -7.1, 1, 8)`;
    }
  }, 60_000);

  afterAll(async () => {
    await writer?.close();
    await db.delete(tagPlans).where(eq(tagPlans.libraryId, libraryId));
    await db.delete(localAlbums).where(eq(localAlbums.libraryId, libraryId));
    await db.delete(files).where(eq(files.libraryId, libraryId));
    await db.delete(scanRoots).where(eq(scanRoots.id, rootId));
    await db.delete(libraries).where(eq(libraries.id, libraryId));
    await db.delete(users).where(eq(users.id, userId));
    await client.end({ timeout: 5 });
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('writes only ReplayGain tags, skips the unmeasured file, holds album gains back while the album is not all measured, and reverts to no tags', async () => {
    const full = path.join(tempDir, measuredPath);
    const original = await writer.read(full);
    expect(original['replaygain_track_gain']).toBeUndefined();

    const planId = randomUUID();
    await db.insert(tagPlans).values({
      id: planId, libraryId, name: 'ReplayGain · Untrue', createdBy: userId, status: 'draft',
      scope: { type: 'albumIds', albumIds: [albumId] },
      policy: { preset: 'replaygain', id3Version: '2.4', multiValueSeparator: '; ', organize: false, split: false },
    });

    await tagsPreviewJob(ctx, planId);
    const previewed = await planOf(planId);
    expect(previewed.status).toBe('previewed');
    // track gain + peak, and the Opus track gain; no album gains (two members are not freshly measured)
    expect(previewed.stats).toMatchObject({ filesTouched: 2, fieldsModified: 3 });
    expect(new Set(previewed.stats.filesSkipped)).toEqual(new Set([
      { audioFileId: unmeasuredId, reason: 'not_analyzed', message: 'not measured yet' },
      { audioFileId: staleId, reason: 'not_analyzed', message: 'not measured yet' },
    ]));
    const items = await db.select().from(tagPlanItems).where(eq(tagPlanItems.tagPlanId, planId));
    const fieldsOf = (id: string) => (items.find((i: any) => i.audioFileId === id).diff as Array<{ field: string }>).map((d) => d.field).sort();
    expect(fieldsOf(measuredId)).toEqual(['replaygain_track_gain', 'replaygain_track_peak']);
    expect(fieldsOf(opusId)).toEqual(['replaygain_track_gain']);

    await tagsApplyJob(ctx, { planId });
    expect((await planOf(planId)).status).toBe('applied');
    const written = await writer.read(full);
    expect(written).toMatchObject({
      replaygain_track_gain: '-6.54 dB', replaygain_track_peak: '0.988547',
      title: 'Track 1', album: 'Untrue',
    });
    // the stored -7.10 dB album gain predates the album as it is now: not written
    expect(written['replaygain_album_gain']).toBeUndefined();
    const appliedItems = await db.select().from(tagPlanItems).where(eq(tagPlanItems.tagPlanId, planId));
    expect(appliedItems.map((i: any) => i.status)).toEqual(['applied', 'applied']);
    const applied = appliedItems.find((i: any) => i.audioFileId === measuredId);
    expect(applied.audioHashBefore).toBeTruthy();
    expect(applied.audioHashAfter).toBe(applied.audioHashBefore);
    // Opus: the gains as R128 (Q7.8 against -23 LUFS), no peaks
    const opusFull = path.join(tempDir, opusPath);
    const opusTags = await writer.read(opusFull);
    expect(opusTags).toMatchObject({ replaygain_track_gain: '-6.54 dB' });
    expect(opusTags['replaygain_track_peak']).toBeUndefined();
    const opusNative = (await parseFile(opusFull)).native['vorbis'] ?? [];
    expect(opusNative.find((t) => t.id === 'R128_TRACK_GAIN')?.value).toBe(String(Math.round((-6.54 - 5) * 256)));

    // a second preview finds the file already correct
    const again = randomUUID();
    await db.insert(tagPlans).values({
      id: again, libraryId, name: 'ReplayGain again', createdBy: userId, status: 'draft',
      scope: { type: 'albumIds', albumIds: [albumId] },
      policy: { preset: 'replaygain', id3Version: '2.4', multiValueSeparator: '; ', organize: false, split: false },
    });
    await tagsPreviewJob(ctx, again);
    // (the write kept the audio, so the measurement carried over to the new size and mtime)
    expect((await planOf(again)).stats).toMatchObject({ filesTouched: 0, filesAlreadyCorrect: 2 });

    const revertPlanId = randomUUID();
    await tagsRevertJob(ctx, { planId, revertPlanId });
    await tagsApplyJob(ctx, { planId: revertPlanId });
    expect((await planOf(revertPlanId)).status).toBe('applied');
    expect(await writer.read(full)).toEqual(original);
  }, 60_000);

  it('recomputes album gains from the current members once all are measured: a marked file is out, a peak-only track keeps its peak', async () => {
    // the stale file is marked for deletion; the unmeasured one gets a peak but no gain (too short to gate)
    await client`insert into file_deletions (file_id, library_id, scan_root_id, kind, state, rel_path, created_by)
                 values (${staleId}::uuid, ${libraryId}::uuid, ${rootId}::uuid, 'mark', 'marked', ${stalePath}, ${userId}::uuid)`;
    const u = stats.get(unmeasuredId)!;
    await client`
      insert into file_audio_analysis (file_id, library_id, file_size_bytes, file_mtime, rg_track_peak, rg_album_gain_db, rg_album_peak)
      values (${unmeasuredId}::uuid, ${libraryId}::uuid, ${u.size}, ${u.mtime}, 0.5, -7.1, 1)`;

    const planId = randomUUID();
    await db.insert(tagPlans).values({
      id: planId, libraryId, name: 'ReplayGain · album', createdBy: userId, status: 'draft',
      scope: { type: 'albumIds', albumIds: [albumId] },
      policy: { preset: 'replaygain', id3Version: '2.4', multiValueSeparator: '; ', organize: false, split: false },
    });
    await tagsPreviewJob(ctx, planId);
    const plan = await planOf(planId);
    expect(plan.status).toBe('previewed');
    const items = await db.select().from(tagPlanItems).where(eq(tagPlanItems.tagPlanId, planId));
    // the marked file is not in the plan at all
    expect(items.map((i: any) => i.audioFileId).sort()).toEqual([measuredId, opusId, unmeasuredId].sort());
    expect((plan.stats.filesSkipped ?? []).map((f: any) => f.audioFileId)).not.toContain(staleId);
    const diffOf = (id: string) => Object.fromEntries((items.find((i: any) => i.audioFileId === id).diff as Array<{ field: string; after: unknown }>).map((d) => [d.field, d.after]));
    // album values from the members as they are (two at -11.46 LUFS, peaks 0.988547 and 0.5), not the stored -7.10 dB / 1.0
    expect(diffOf(measuredId)).toMatchObject({ replaygain_album_gain: '-6.54 dB', replaygain_album_peak: '0.988547' });
    expect(diffOf(unmeasuredId)).toEqual({ replaygain_track_peak: '0.500000', replaygain_album_gain: '-6.54 dB', replaygain_album_peak: '0.988547' });
    // (the first test's Undo took the Opus R128 track gain off again)
    expect(diffOf(opusId)).toEqual({ replaygain_track_gain: '-6.54 dB', replaygain_album_gain: '-6.54 dB' });

    // the measured file is replaced on disk after the scan (files row and
    // analysis still agree with each other): the write keeps the new audio,
    // and the old measurement must not be carried over to it
    const full = path.join(tempDir, measuredPath);
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=2', '-y', full], { stdio: 'pipe' });
    await fs.utimes(full, new Date(), new Date(Date.now() + 120_000));
    await tagsApplyJob(ctx, { planId });
    expect((await planOf(planId)).status).toBe('applied');
    const fresh = async (id: string) => (await client`
      select (faa.file_size_bytes = f.size_bytes and faa.file_mtime = f.mtime) as fresh
        from file_audio_analysis faa join files f on f.id = faa.file_id where faa.file_id = ${id}::uuid`)[0].fresh;
    expect(await fresh(measuredId)).toBe(false);
    // an untouched file's measurement is carried over its tag write
    expect(await fresh(opusId)).toBe(true);
  }, 60_000);
});
