/**
 * The opt-in ReplayGain 2.0 plan (Track 4 §4.1, PR 3B), end to end against a
 * real database and the mutagen sidecar: quality.audit's measurements in
 * file_audio_analysis → preview (only the four ReplayGain fields, on an album
 * that is not identified) → apply (audio hash verified) → revert, which
 * removes the tags again. A file with no measurement is skipped, never
 * blanked.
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
  const dir = 'Burial/2007 - Untrue';
  const measuredPath = `${dir}/01 - Archangel.flac`;
  const unmeasuredPath = `${dir}/02 - Near Dark.flac`;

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
    for (const [id, rel, n] of [[measuredId, measuredPath, 1], [unmeasuredId, unmeasuredPath, 2]] as const) {
      const full = path.join(tempDir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', full], { stdio: 'pipe' });
      await writer.write(full, { title: `Track ${n}`, album: 'Untrue', artist: 'Burial', tracknumber: String(n) }, { id3Version: '2.4' });
      const stat = await fs.stat(full);
      await db.insert(files).values({ handler: 'audio',
        id, libraryId, scanRootId: rootId, relPath: rel, sizeBytes: stat.size, container: 'FLAC', codec: 'FLAC',
        lossless: true, durationMs: 1000, status: 'present', tagsRaw: tagSnapshotOf(await parseFile(full)),
      });
      await db.insert(localTracks).values({ localAlbumId: albumId, audioFileId: id, trackNo: n, state: 'unmatched' });
    }
    await client`
      insert into file_audio_analysis (file_id, library_id, lufs_integrated, true_peak_dbtp, rg_track_gain_db, rg_track_peak, rg_album_gain_db, rg_album_peak, dr_score)
      values (${measuredId}::uuid, ${libraryId}::uuid, -11.46, -0.05, -6.54, 0.988547, -7.1, 1, 8)`;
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

  it('writes only the four ReplayGain tags, skips the unmeasured file, and reverts to no tags', async () => {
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
    expect(previewed.stats).toMatchObject({ filesTouched: 1, fieldsModified: 4 });
    expect(previewed.stats.filesSkipped).toEqual([{ audioFileId: unmeasuredId, reason: 'not_analyzed', message: 'not measured yet' }]);
    const [item] = await db.select().from(tagPlanItems).where(eq(tagPlanItems.tagPlanId, planId));
    expect((item.diff as Array<{ field: string }>).map((d) => d.field).sort()).toEqual([
      'replaygain_album_gain', 'replaygain_album_peak', 'replaygain_track_gain', 'replaygain_track_peak',
    ]);

    await tagsApplyJob(ctx, { planId });
    expect((await planOf(planId)).status).toBe('applied');
    const written = await writer.read(full);
    expect(written).toMatchObject({
      replaygain_track_gain: '-6.54 dB', replaygain_track_peak: '0.988547',
      replaygain_album_gain: '-7.10 dB', replaygain_album_peak: '1.000000',
      title: 'Track 1', album: 'Untrue',
    });
    const [applied] = await db.select().from(tagPlanItems).where(eq(tagPlanItems.tagPlanId, planId));
    expect(applied.audioHashBefore).toBeTruthy();
    expect(applied.audioHashAfter).toBe(applied.audioHashBefore);

    // a second preview finds the file already correct
    const again = randomUUID();
    await db.insert(tagPlans).values({
      id: again, libraryId, name: 'ReplayGain again', createdBy: userId, status: 'draft',
      scope: { type: 'albumIds', albumIds: [albumId] },
      policy: { preset: 'replaygain', id3Version: '2.4', multiValueSeparator: '; ', organize: false, split: false },
    });
    await tagsPreviewJob(ctx, again);
    expect((await planOf(again)).stats).toMatchObject({ filesTouched: 0, filesAlreadyCorrect: 1 });

    const revertPlanId = randomUUID();
    await tagsRevertJob(ctx, { planId, revertPlanId });
    await tagsApplyJob(ctx, { planId: revertPlanId });
    expect((await planOf(revertPlanId)).status).toBe('applied');
    expect(await writer.read(full)).toEqual(original);
  }, 60_000);
});
