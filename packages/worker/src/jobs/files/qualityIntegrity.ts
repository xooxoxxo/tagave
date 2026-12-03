/**
 * quality.integrity (Track 4 §4.1): bit-level audio decode verification on
 * `worker-files`, riding with `tags.apply` (`batchSize: 1`).
 *
 * - Runs `FlacTools.forRoot(scanRootId).decodes(absPath)` (`flac -t -s`) for FLAC
 *   and `ffmpeg -v error -i <file> -f null -` for all other formats.
 * - Nightly low-priority sweep checks up to 100 files not verified in 180 days.
 * - On `'corrupt'` or `'truncated'`, records the error in `file_audio_analysis`
 *   and enqueues `gaps.recompute` for the affected album(s).
 */
import path from 'node:path';
import type { WorkerContext } from '../../lib/context.js';
import { FlacTools } from '../../lib/flacTools.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { gateOnDisk } from '../../lib/gatedPaths.js';
import { requireOnline } from '../../lib/parking.js';
import { spawnGuarded } from '../../lib/spawnGuarded.js';

export interface QualityIntegrityJobData {
  libraryId?: string;
  albumId?: string;
  fileId?: string;
  sweep?: boolean;
  limit?: number;
  force?: boolean;
}

export type IntegrityVerdict = {
  status: 'ok' | 'corrupt' | 'truncated' | 'error';
  error: string | null;
};

export interface QualityIntegrityDeps {
  flacTools?: FlacTools;
  verifyWithFfmpeg?: (absPath: string, rootId: string) => Promise<IntegrityVerdict>;
}

const NICE = 15;
const IDLE_MS = 120_000;
const DEFAULT_SWEEP_LIMIT = 100;
const STALE_DAYS = 180;

function ffmpegBin(env: NodeJS.ProcessEnv = process.env): string {
  return env['FFMPEG'] ?? 'ffmpeg';
}

function isFlacFile(container: string | null, relPath: string): boolean {
  if (container && container.toLowerCase() === 'flac') return true;
  return path.posix.extname(relPath).toLowerCase() === '.flac';
}

function classifyDecodeError(stderr: string, code: number | null): IntegrityVerdict {
  const cleaned = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 500);
  const msg = cleaned || `decode failed (exit ${code ?? 'unknown'})`;
  if (/truncat|premature|unexpected\s+eof|end of file|incomplete frame/i.test(msg)) {
    return { status: 'truncated', error: msg };
  }
  return { status: 'corrupt', error: msg };
}

/** Verify a non-FLAC (or fallback) file via `ffmpeg -v error -i <file> -f null -`. */
export async function verifyAudioWithFfmpeg(
  absPath: string,
  rootId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<IntegrityVerdict> {
  const ffmpeg = ffmpegBin(env);
  try {
    const r = await spawnGuarded(
      ffmpeg,
      ['-nostdin', '-v', 'error', '-i', absPath, '-f', 'null', '-'],
      { rootId, nice: NICE, idleMs: IDLE_MS, maxStdout: 64 * 1024 },
    );
    if (r.code === 0) {
      const errText = r.stderr.trim();
      if (errText && /corrupt|truncat|invalid data|error while decoding|premature|crc|damaged/i.test(errText)) {
        return classifyDecodeError(errText, r.code);
      }
      return { status: 'ok', error: null };
    }
    return classifyDecodeError(r.stderr, r.code);
  } catch (err) {
    if (err instanceof FolderOfflineError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'error', error: `${ffmpeg} not found` };
    }
    return { status: 'error', error: (err as Error).message.slice(0, 500) };
  }
}

/** Verify a single audio file on disk: `flac -t -s` for FLAC, `ffmpeg -f null` for other formats. */
export async function verifySingleAudioFile(
  absPath: string,
  opts: { rootId: string; container: string | null; relPath: string },
  deps: QualityIntegrityDeps = {},
): Promise<IntegrityVerdict> {
  if (isFlacFile(opts.container, opts.relPath)) {
    const tools = (deps.flacTools ?? new FlacTools()).forRoot(opts.rootId);
    try {
      const ok = await tools.decodes(absPath);
      return ok ? { status: 'ok', error: null } : { status: 'corrupt', error: 'FLAC stream verification failed (flac -t)' };
    } catch (err) {
      if (err instanceof FolderOfflineError) throw err;
      // Fallback to ffmpeg decode check if `flac` binary is missing on host
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const verifyFfmpeg = deps.verifyWithFfmpeg ?? verifyAudioWithFfmpeg;
        return verifyFfmpeg(absPath, opts.rootId);
      }
      return { status: 'error', error: (err as Error).message.slice(0, 500) };
    }
  }

  const verifyFfmpeg = deps.verifyWithFfmpeg ?? verifyAudioWithFfmpeg;
  return verifyFfmpeg(absPath, opts.rootId);
}

interface IntegrityTargetRow {
  file_id: string;
  library_id: string;
  scan_root_id: string;
  root_path: string;
  rel_path: string;
  container: string | null;
  size_bytes: number | null;
  mtime: number | null;
}

export interface QualityIntegrityResult {
  checked: number;
  ok: number;
  corrupt: number;
  truncated: number;
  errors: number;
  flaggedAlbums: string[];
}

export async function qualityIntegrityJob(
  ctx: WorkerContext,
  data: QualityIntegrityJobData = {},
  deps: QualityIntegrityDeps = {},
): Promise<QualityIntegrityResult> {
  const limit = Math.max(1, Math.min(500, data.limit ?? DEFAULT_SWEEP_LIMIT));
  const force = data.force === true;

  let targets: IntegrityTargetRow[] = [];

  if (data.fileId) {
    targets = (await ctx.sql`
      select f.id::text as file_id, f.library_id::text as library_id, f.scan_root_id::text as scan_root_id,
             sr.path as root_path, f.rel_path, f.container, f.size_bytes::float8 as size_bytes, f.mtime::float8 as mtime
        from files f
        join scan_roots sr on sr.id = f.scan_root_id
       where f.id = ${data.fileId}::uuid
         and f.status = 'present'
    `) as unknown as IntegrityTargetRow[];
  } else if (data.albumId) {
    targets = (await ctx.sql`
      select distinct on (f.id)
             f.id::text as file_id, f.library_id::text as library_id, f.scan_root_id::text as scan_root_id,
             sr.path as root_path, f.rel_path, f.container, f.size_bytes::float8 as size_bytes, f.mtime::float8 as mtime
        from local_tracks lt
        join files f on f.id = lt.audio_file_id and f.status = 'present'
        join scan_roots sr on sr.id = f.scan_root_id
       where lt.local_album_id = ${data.albumId}::uuid
         and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
       order by f.id
    `) as unknown as IntegrityTargetRow[];
  } else {
    // Nightly sweep (or explicit library sweep): up to 100 files not checked in 180 days
    targets = (await ctx.sql`
      select f.id::text as file_id, f.library_id::text as library_id, f.scan_root_id::text as scan_root_id,
             sr.path as root_path, f.rel_path, f.container, f.size_bytes::float8 as size_bytes, f.mtime::float8 as mtime
        from files f
        join scan_roots sr on sr.id = f.scan_root_id and sr.reach not in ('offline', 'unmounted')
        left join file_audio_analysis faa on faa.file_id = f.id
       where f.status = 'present'
         and f.handler = 'audio'
         and (${data.libraryId ?? null}::uuid is null or f.library_id = ${data.libraryId ?? null}::uuid)
         and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
         and (
           ${force}::boolean
           or faa.integrity_checked_at is null
           or faa.integrity_checked_at < now() - make_interval(days => ${STALE_DAYS})
         )
       order by faa.integrity_checked_at asc nulls first, f.id asc
       limit ${limit}
    `) as unknown as IntegrityTargetRow[];
  }

  let checked = 0;
  let ok = 0;
  let corrupt = 0;
  let truncated = 0;
  let errors = 0;
  const badFileIds: string[] = [];
  /** files that were corrupt or truncated before this check: a clean result has to close their gap */
  const wasBad = new Set(targets.length === 0 ? [] : ((await ctx.sql`
    select file_id::text as file_id from file_audio_analysis
     where file_id = any(${targets.map((t) => t.file_id)}::uuid[])
       and integrity_status in ('corrupt', 'truncated')`) as unknown as Array<{ file_id: string }>).map((r) => r.file_id));
  const clearedFileIds: string[] = [];

  for (const row of targets) {
    await requireOnline(ctx, row.scan_root_id);
    const absPath = await gateOnDisk(row.scan_root_id, row.root_path, row.rel_path);

    let verdict: IntegrityVerdict;
    if (!absPath) {
      verdict = { status: 'error', error: 'File missing on disk' };
    } else {
      verdict = await verifySingleAudioFile(
        absPath,
        { rootId: row.scan_root_id, container: row.container, relPath: row.rel_path },
        deps,
      );
    }

    await ctx.sql`
      insert into file_audio_analysis (
        file_id, library_id, file_size_bytes, file_mtime,
        integrity_status, integrity_error, integrity_checked_at, analyzed_at
      )
      values (
        ${row.file_id}::uuid,
        ${row.library_id}::uuid,
        ${row.size_bytes},
        ${row.mtime},
        ${verdict.status},
        ${verdict.error},
        now(),
        now()
      )
      on conflict (file_id) do update set
        integrity_status = excluded.integrity_status,
        integrity_error = excluded.integrity_error,
        integrity_checked_at = now()`;

    checked++;
    if (verdict.status === 'ok') {
      ok++;
      // an explicit album or file check reconciles its gap whatever the file's
      // last verdict was (corrupt, then 'error' while missing, then ok)
      if (wasBad.has(row.file_id) || data.albumId || data.fileId) clearedFileIds.push(row.file_id);
    }
    else if (verdict.status === 'corrupt') {
      corrupt++;
      badFileIds.push(row.file_id);
    } else if (verdict.status === 'truncated') {
      truncated++;
      badFileIds.push(row.file_id);
    } else {
      errors++;
    }
  }

  const flaggedAlbums: string[] = [];
  // Albums with a bad file get (or keep) their corrupt_audio gap; albums whose
  // bad files now decode get it closed: "Check again" promises that.
  const recomputeFileIds = [...badFileIds, ...clearedFileIds];
  if (recomputeFileIds.length > 0) {
    const albums = (await ctx.sql`
      select distinct lt.local_album_id::text as album_id, la.library_id::text as library_id,
             bool_or(lt.audio_file_id = any(${badFileIds}::uuid[])) over (partition by lt.local_album_id) as flagged
        from local_tracks lt
        join local_albums la on la.id = lt.local_album_id
       where lt.audio_file_id = any(${recomputeFileIds}::uuid[])
    `) as unknown as Array<{ album_id: string; library_id: string; flagged: boolean }>;

    const byLib = new Map<string, string[]>();
    for (const a of albums) {
      if (a.flagged && !flaggedAlbums.includes(a.album_id)) flaggedAlbums.push(a.album_id);
      if (byLib.get(a.library_id)?.includes(a.album_id)) continue;
      let list = byLib.get(a.library_id);
      if (!list) byLib.set(a.library_id, (list = []));
      list.push(a.album_id);
    }

    for (const [libId, albumIds] of byLib) {
      await ctx.boss.send(
        'gaps.recompute',
        { libraryId: libId, albumIds },
        { singletonKey: `gaps:${libId}:integrity` },
      );
    }
  }

  return { checked, ok, corrupt, truncated, errors, flaggedAlbums };
}
