/**
 * quality.audit (Track 4 §4.1): single streaming `ffmpeg` PCM decode pass on
 * `worker-files` feeding pure-TS EBU R128 / ReplayGain 2.0, DR14 dynamic range,
 * and lossless spectral cutoff (fake-FLAC) analyzers.
 *
 * - Rides with `tags.apply` (`batchSize: 1`, `nice 15`, `fileGate` + `spawnGuarded`).
 * - Skips re-decoding when `(file_size_bytes, file_mtime)` match an analyzed row,
 *   or when `audio_hash` matches the existing row (e.g. after re-tagging) or
 *   another analyzed row (e.g. duplicate copy).
 * - Computes album-level ReplayGain (`rg_album_gain_db`, `rg_album_peak`) and
 *   `album_dr_score` across all present tracks in each audited album once every
 *   track in the album has been analyzed.
 * - Triggers `gaps.recompute` when any track is flagged `transcode_verdict = 'suspect'`.
 */
import path from 'node:path';
import {
  Dr14Analyzer,
  EbuR128Analyzer,
  SpectralCutoffAnalyzer,
  aggregateAlbumReplayGain,
  computeAlbumDrScore,
  type Dr14Result,
  type EbuR128Result,
  type SpectralCutoffResult,
} from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';
import { djAudioHash } from '../../lib/djDecode.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { gateOnDisk } from '../../lib/gatedPaths.js';
import { requireOnline } from '../../lib/parking.js';
import { spawnGuarded } from '../../lib/spawnGuarded.js';

export interface QualityAuditJobData {
  libraryId?: string;
  albumId?: string;
  fileId?: string;
  sweep?: boolean;
  force?: boolean;
  limit?: number;
}

export interface DecodedAudioAudit {
  ebur128: EbuR128Result;
  dr14: Dr14Result;
  spectral: SpectralCutoffResult;
}

export interface QualityAuditDeps {
  /** Stream-packet SHA-256 without decoding audio (defaults to `djAudioHash`). */
  hash?: (absPath: string, rootId: string) => Promise<string>;
  /** Single streaming ffmpeg f32le decode pass feeding all 3 analyzers. */
  decodeAndAnalyze?: (
    absPath: string,
    opts: { rootId: string; sampleRate: number; channels: number; lossless: boolean },
  ) => Promise<DecodedAudioAudit>;
}

const NICE = 15;
const IDLE_MS = 120_000;
const DEFAULT_SWEEP_LIMIT = 25;

function ffmpegBin(env: NodeJS.ProcessEnv = process.env): string {
  return env['FFMPEG'] ?? 'ffmpeg';
}

function lastLines(text: string): string {
  return text.trim().split('\n').slice(-2).join(' | ').slice(0, 400);
}

/**
 * Single streaming `ffmpeg` decode pass outputting interleaved `f32le` PCM and
 * feeding `EbuR128Analyzer`, `Dr14Analyzer`, and `SpectralCutoffAnalyzer` in lockstep.
 */
export async function decodeAndAuditFile(
  absPath: string,
  opts: { rootId: string; sampleRate: number; channels: number; lossless: boolean; env?: NodeJS.ProcessEnv },
): Promise<DecodedAudioAudit> {
  const sampleRate = opts.sampleRate >= 8000 ? opts.sampleRate : 44_100;
  const channels = opts.channels >= 1 && opts.channels <= 8 ? opts.channels : 2;
  const ebu = new EbuR128Analyzer(sampleRate, channels);
  const dr = new Dr14Analyzer(sampleRate, channels);
  const spectral = new SpectralCutoffAnalyzer(sampleRate, channels, { lossless: opts.lossless });

  const frameBytes = channels * 4;
  let carry: Buffer | null = null;

  const ffmpeg = ffmpegBin(opts.env);
  const args = [
    '-nostdin',
    '-v', 'error',
    '-threads', '1',
    '-i', absPath,
    '-map', '0:a:0',
    '-vn', '-sn', '-dn',
    '-ac', String(channels),
    '-ar', String(sampleRate),
    '-f', 'f32le',
    '-',
  ];

  let res;
  try {
    res = await spawnGuarded(ffmpeg, args, {
      rootId: opts.rootId,
      nice: NICE,
      idleMs: IDLE_MS,
      onStdout: (chunk) => {
        const buf: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
        const usable = buf.length - (buf.length % frameBytes);
        if (usable > 0) {
          const floats = new Float32Array(usable / 4);
          new Uint8Array(floats.buffer).set(buf.subarray(0, usable));
          ebu.push(floats);
          dr.push(floats);
          spectral.push(floats);
        }
        carry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null;
      },
    });
  } catch (err) {
    if (err instanceof FolderOfflineError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`${ffmpeg} not found. Install ffmpeg on this host or set FFMPEG`);
    }
    throw err;
  }

  if (res.code !== 0) {
    throw new Error(`ffmpeg decode failed: ${lastLines(res.stderr) || `exit ${res.code}`}`);
  }

  return {
    ebur128: ebu.finish(),
    dr14: dr.finish(),
    spectral: spectral.finish(),
  };
}

interface FileAuditRow {
  file_id: string;
  library_id: string;
  scan_root_id: string;
  root_path: string;
  rel_path: string;
  size_bytes: number | null;
  mtime: number | null;
  sample_rate: number | null;
  channels: number | null;
  lossless: boolean | null;
  status: string;
  a_hash: string | null;
  a_size: number | null;
  a_mtime: number | null;
  a_lufs: number | null;
  a_verdict: string | null;
  has_row: boolean;
}

type FileAuditOutcome = 'analyzed' | 'skipped_fresh' | 'rehashed' | 'copied' | 'missing' | 'failed';

async function auditSingleFile(
  ctx: WorkerContext,
  row: FileAuditRow,
  force: boolean,
  deps: Required<QualityAuditDeps>,
): Promise<{ outcome: FileAuditOutcome; suspect: boolean }> {
  const sameMeta =
    row.has_row &&
    row.a_size != null &&
    row.size_bytes != null &&
    Number(row.a_size) === Number(row.size_bytes) &&
    row.a_mtime != null &&
    row.mtime != null &&
    Number(row.a_mtime) === Number(row.mtime) &&
    (row.a_lufs != null || row.a_verdict != null);

  if (!force && sameMeta) {
    return { outcome: 'skipped_fresh', suspect: row.a_verdict === 'suspect' };
  }

  await requireOnline(ctx, row.scan_root_id);
  const absPath = await gateOnDisk(row.scan_root_id, row.root_path, row.rel_path);
  if (!absPath) {
    ctx.logger.warn({ fileId: row.file_id, relPath: row.rel_path }, 'quality.audit: file missing on disk');
    return { outcome: 'missing', suspect: false };
  }

  const audioHash = await deps.hash(absPath, row.scan_root_id);

  if (!force) {
    // Same audio stream as previous audit (e.g. re-tagged file): refresh size/mtime without re-decoding
    if (row.has_row && row.a_hash === audioHash && (row.a_lufs != null || row.a_verdict != null)) {
      await ctx.sql`
        update file_audio_analysis
           set file_size_bytes = ${row.size_bytes},
               file_mtime = ${row.mtime},
               analyzed_at = now()
         where file_id = ${row.file_id}::uuid`;
      return { outcome: 'rehashed', suspect: row.a_verdict === 'suspect' };
    }

    // Identical audio stream already analyzed on another file: copy DSP measurements
    const [twin] = (await ctx.sql`
      select file_id::text as file_id, transcode_verdict
        from file_audio_analysis
       where audio_hash = ${audioHash}
         and file_id <> ${row.file_id}::uuid
         and (lufs_integrated is not null or transcode_verdict is not null)
       limit 1
    `) as unknown as Array<{ file_id: string; transcode_verdict: string | null }>;

    if (twin) {
      await ctx.sql`
        insert into file_audio_analysis (
          file_id, library_id, audio_hash, file_size_bytes, file_mtime,
          lufs_integrated, true_peak_dbtp, rg_track_gain_db, rg_track_peak,
          dr_score, spectral_cutoff_hz, spectral_confidence, transcode_verdict,
          spectrogram_png, analyzed_at
        )
        select ${row.file_id}::uuid, ${row.library_id}::uuid, audio_hash, ${row.size_bytes}, ${row.mtime},
               lufs_integrated, true_peak_dbtp, rg_track_gain_db, rg_track_peak,
               dr_score, spectral_cutoff_hz, spectral_confidence, transcode_verdict,
               spectrogram_png, now()
          from file_audio_analysis
         where file_id = ${twin.file_id}::uuid
        on conflict (file_id) do update set
          library_id = excluded.library_id,
          audio_hash = excluded.audio_hash,
          file_size_bytes = excluded.file_size_bytes,
          file_mtime = excluded.file_mtime,
          lufs_integrated = excluded.lufs_integrated,
          true_peak_dbtp = excluded.true_peak_dbtp,
          rg_track_gain_db = excluded.rg_track_gain_db,
          rg_track_peak = excluded.rg_track_peak,
          dr_score = excluded.dr_score,
          spectral_cutoff_hz = excluded.spectral_cutoff_hz,
          spectral_confidence = excluded.spectral_confidence,
          transcode_verdict = excluded.transcode_verdict,
          spectrogram_png = excluded.spectrogram_png,
          analyzed_at = now()`;
      return { outcome: 'copied', suspect: twin.transcode_verdict === 'suspect' };
    }
  }

  const sampleRate = row.sample_rate && row.sample_rate >= 8000 ? row.sample_rate : 44_100;
  const channels = row.channels && row.channels >= 1 && row.channels <= 8 ? row.channels : 2;
  const lossless = row.lossless === true;

  const result = await deps.decodeAndAnalyze(absPath, {
    rootId: row.scan_root_id,
    sampleRate,
    channels,
    lossless,
  });

  const png = result.spectral.verdict === 'suspect' ? result.spectral.spectrogramPng : null;

  await ctx.sql`
    insert into file_audio_analysis (
      file_id, library_id, audio_hash, file_size_bytes, file_mtime,
      lufs_integrated, true_peak_dbtp, rg_track_gain_db, rg_track_peak,
      dr_score, spectral_cutoff_hz, spectral_confidence, transcode_verdict,
      spectrogram_png, analyzed_at
    )
    values (
      ${row.file_id}::uuid,
      ${row.library_id}::uuid,
      ${audioHash},
      ${row.size_bytes},
      ${row.mtime},
      ${result.ebur128.lufsIntegrated},
      ${result.ebur128.truePeakDbtp},
      ${result.ebur128.rgTrackGainDb},
      ${result.ebur128.rgTrackPeak},
      ${result.dr14.drScore},
      ${result.spectral.cutoffHz},
      ${result.spectral.confidence},
      ${result.spectral.verdict},
      ${png},
      now()
    )
    on conflict (file_id) do update set
      library_id = excluded.library_id,
      audio_hash = excluded.audio_hash,
      file_size_bytes = excluded.file_size_bytes,
      file_mtime = excluded.file_mtime,
      lufs_integrated = excluded.lufs_integrated,
      true_peak_dbtp = excluded.true_peak_dbtp,
      rg_track_gain_db = excluded.rg_track_gain_db,
      rg_track_peak = excluded.rg_track_peak,
      dr_score = excluded.dr_score,
      spectral_cutoff_hz = excluded.spectral_cutoff_hz,
      spectral_confidence = excluded.spectral_confidence,
      transcode_verdict = excluded.transcode_verdict,
      spectrogram_png = excluded.spectrogram_png,
      analyzed_at = now()`;

  return { outcome: 'analyzed', suspect: result.spectral.verdict === 'suspect' };
}

/**
 * Recompute album-level ReplayGain (`rg_album_gain_db`, `rg_album_peak`) and
 * `album_dr_score` across all present files of an album once every track has
 * been audited.
 */
export async function recomputeAlbumAudioAggregates(
  ctx: Pick<WorkerContext, 'sql'>,
  albumId: string,
): Promise<{ complete: boolean; rgAlbumGainDb: number | null; rgAlbumPeak: number | null; albumDrScore: number | null }> {
  const rows = (await ctx.sql`
    select distinct on (f.id)
           f.id::text as file_id,
           f.duration_ms,
           faa.lufs_integrated,
           faa.rg_track_peak,
           faa.dr_score,
           faa.file_id is not null as analyzed
      from local_tracks lt
      join files f on f.id = lt.audio_file_id and f.status = 'present'
      left join file_audio_analysis faa on faa.file_id = f.id
     where lt.local_album_id = ${albumId}::uuid
       and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
     order by f.id
  `) as unknown as Array<{
    file_id: string;
    duration_ms: number | null;
    lufs_integrated: number | null;
    rg_track_peak: number | null;
    dr_score: number | null;
    analyzed: boolean;
  }>;

  if (rows.length === 0) {
    return { complete: false, rgAlbumGainDb: null, rgAlbumPeak: null, albumDrScore: null };
  }

  const allAnalyzed = rows.every((r) => r.analyzed && (r.lufs_integrated != null || r.dr_score != null));
  if (!allAnalyzed) {
    return { complete: false, rgAlbumGainDb: null, rgAlbumPeak: null, albumDrScore: null };
  }

  const rg = aggregateAlbumReplayGain(
    rows.map((r) => ({
      lufsIntegrated: r.lufs_integrated != null ? Number(r.lufs_integrated) : null,
      rgTrackPeak: r.rg_track_peak != null ? Number(r.rg_track_peak) : null,
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
    })),
  );
  const albumDrScore = computeAlbumDrScore(rows.map((r) => (r.dr_score != null ? Number(r.dr_score) : null)));
  const fileIds = rows.map((r) => r.file_id);

  await ctx.sql`
    update file_audio_analysis
       set rg_album_gain_db = ${rg.rgAlbumGainDb},
           rg_album_peak = ${rg.rgAlbumPeak},
           album_dr_score = ${albumDrScore}
     where file_id = any(${fileIds}::uuid[])`;

  return {
    complete: true,
    rgAlbumGainDb: rg.rgAlbumGainDb,
    rgAlbumPeak: rg.rgAlbumPeak,
    albumDrScore,
  };
}

export interface QualityAuditResult {
  analyzed: number;
  skipped: number;
  rehashed: number;
  copied: number;
  failed: number;
  suspectAlbums: string[];
  more?: boolean;
}

const DEFAULT_DEPS: Required<QualityAuditDeps> = {
  hash: (absPath, rootId) => djAudioHash(absPath, {}, { rootId }),
  decodeAndAnalyze: (absPath, opts) => decodeAndAuditFile(absPath, opts),
};

export async function qualityAuditJob(
  ctx: WorkerContext,
  data: QualityAuditJobData = {},
  customDeps: QualityAuditDeps = {},
): Promise<QualityAuditResult> {
  const deps: Required<QualityAuditDeps> = {
    hash: customDeps.hash ?? DEFAULT_DEPS.hash,
    decodeAndAnalyze: customDeps.decodeAndAnalyze ?? DEFAULT_DEPS.decodeAndAnalyze,
  };
  const force = data.force === true;
  const limit = Math.max(1, Math.min(200, data.limit ?? DEFAULT_SWEEP_LIMIT));

  let targetFiles: FileAuditRow[] = [];

  if (data.fileId) {
    targetFiles = (await ctx.sql`
      select f.id::text as file_id, f.library_id::text as library_id, f.scan_root_id::text as scan_root_id,
             sr.path as root_path, f.rel_path, f.size_bytes::float8 as size_bytes, f.mtime::float8 as mtime,
             f.sample_rate, f.channels, f.lossless, f.status,
             faa.audio_hash as a_hash, faa.file_size_bytes::float8 as a_size, faa.file_mtime::float8 as a_mtime,
             faa.lufs_integrated as a_lufs, faa.transcode_verdict as a_verdict, faa.file_id is not null as has_row
        from files f
        join scan_roots sr on sr.id = f.scan_root_id
        left join file_audio_analysis faa on faa.file_id = f.id
       where f.id = ${data.fileId}::uuid
         and f.status = 'present'
    `) as unknown as FileAuditRow[];
  } else if (data.albumId) {
    targetFiles = (await ctx.sql`
      select distinct on (f.id)
             f.id::text as file_id, f.library_id::text as library_id, f.scan_root_id::text as scan_root_id,
             sr.path as root_path, f.rel_path, f.size_bytes::float8 as size_bytes, f.mtime::float8 as mtime,
             f.sample_rate, f.channels, f.lossless, f.status,
             faa.audio_hash as a_hash, faa.file_size_bytes::float8 as a_size, faa.file_mtime::float8 as a_mtime,
             faa.lufs_integrated as a_lufs, faa.transcode_verdict as a_verdict, faa.file_id is not null as has_row
        from local_tracks lt
        join files f on f.id = lt.audio_file_id and f.status = 'present'
        join scan_roots sr on sr.id = f.scan_root_id
        left join file_audio_analysis faa on faa.file_id = f.id
       where lt.local_album_id = ${data.albumId}::uuid
         and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
       order by f.id
    `) as unknown as FileAuditRow[];
  } else if (data.sweep) {
    targetFiles = (await ctx.sql`
      select f.id::text as file_id, f.library_id::text as library_id, f.scan_root_id::text as scan_root_id,
             sr.path as root_path, f.rel_path, f.size_bytes::float8 as size_bytes, f.mtime::float8 as mtime,
             f.sample_rate, f.channels, f.lossless, f.status,
             faa.audio_hash as a_hash, faa.file_size_bytes::float8 as a_size, faa.file_mtime::float8 as a_mtime,
             faa.lufs_integrated as a_lufs, faa.transcode_verdict as a_verdict, faa.file_id is not null as has_row
        from files f
        join scan_roots sr on sr.id = f.scan_root_id and sr.reach not in ('offline', 'unmounted')
        left join file_audio_analysis faa on faa.file_id = f.id
       where f.status = 'present'
         and f.handler = 'audio'
         and (${data.libraryId ?? null}::uuid is null or f.library_id = ${data.libraryId ?? null}::uuid)
         and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
         and (
           ${force}::boolean
           or faa.file_id is null
           or (faa.lufs_integrated is null and faa.transcode_verdict is null)
           or faa.file_size_bytes is distinct from f.size_bytes
           or faa.file_mtime is distinct from f.mtime
         )
       order by faa.analyzed_at asc nulls first, f.id asc
       limit ${limit}
    `) as unknown as FileAuditRow[];
  }

  let analyzed = 0;
  let skipped = 0;
  let rehashed = 0;
  let copied = 0;
  let failed = 0;
  const touchedFileIds: string[] = [];
  const suspectFileIds = new Set<string>();

  for (const row of targetFiles) {
    try {
      const r = await auditSingleFile(ctx, row, force, deps);
      if (r.outcome === 'analyzed') analyzed++;
      else if (r.outcome === 'skipped_fresh') skipped++;
      else if (r.outcome === 'rehashed') rehashed++;
      else if (r.outcome === 'copied') copied++;
      else if (r.outcome === 'missing') failed++;

      if (r.outcome !== 'missing') {
        touchedFileIds.push(row.file_id);
        if (r.suspect) suspectFileIds.add(row.file_id);
      }
    } catch (err) {
      if (err instanceof FolderOfflineError) throw err;
      failed++;
      ctx.logger.warn(
        { fileId: row.file_id, relPath: row.rel_path, err: (err as Error).message },
        'quality.audit: file audit failed',
      );
    }
  }

  // Recompute album-level RG & DR for all albums owning touched files
  const affectedAlbums = new Map<string, string>(); // albumId -> libraryId
  if (data.albumId && targetFiles[0]) {
    affectedAlbums.set(data.albumId, targetFiles[0].library_id);
  }
  if (touchedFileIds.length > 0) {
    const albumRows = (await ctx.sql`
      select distinct lt.local_album_id::text as album_id, la.library_id::text as library_id
        from local_tracks lt
        join local_albums la on la.id = lt.local_album_id
       where lt.audio_file_id = any(${touchedFileIds}::uuid[])
    `) as unknown as Array<{ album_id: string; library_id: string }>;
    for (const a of albumRows) affectedAlbums.set(a.album_id, a.library_id);
  }

  for (const albumId of affectedAlbums.keys()) {
    await recomputeAlbumAudioAggregates(ctx, albumId);
  }

  // Trigger gaps.recompute for albums that have any newly flagged suspect transcode
  const suspectAlbumsByLib = new Map<string, string[]>();
  const suspectAlbums: string[] = [];
  if (suspectFileIds.size > 0) {
    const rows = (await ctx.sql`
      select distinct lt.local_album_id::text as album_id, la.library_id::text as library_id
        from local_tracks lt
        join local_albums la on la.id = lt.local_album_id
       where lt.audio_file_id = any(${[...suspectFileIds]}::uuid[])
    `) as unknown as Array<{ album_id: string; library_id: string }>;
    for (const r of rows) {
      suspectAlbums.push(r.album_id);
      let list = suspectAlbumsByLib.get(r.library_id);
      if (!list) suspectAlbumsByLib.set(r.library_id, (list = []));
      list.push(r.album_id);
    }
    for (const [libId, albumIds] of suspectAlbumsByLib) {
      await ctx.boss.send(
        'gaps.recompute',
        { libraryId: libId, albumIds },
        { singletonKey: `gaps:${libId}:suspect` },
      );
    }
  }

  const more = data.sweep === true && targetFiles.length === limit && (analyzed + rehashed + copied) > 0;
  if (more) {
    await ctx.boss.send(
      'quality.audit',
      { ...(data.libraryId ? { libraryId: data.libraryId } : {}), sweep: true, limit },
      { singletonKey: `quality.audit:sweep:${data.libraryId ?? 'all'}`, priority: 0 },
    );
  }

  return {
    analyzed,
    skipped,
    rehashed,
    copied,
    failed,
    suspectAlbums,
    ...(data.sweep ? { more } : {}),
  };
}
