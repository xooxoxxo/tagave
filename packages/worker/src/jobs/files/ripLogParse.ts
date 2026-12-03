/**
 * riplog.parse (Track 4 §4.1): reads `.log` sidecars on `worker-files` through
 * `gateOnDisk()` + `fileGate()` (`<= 512 KiB`, symlink containment checked),
 * parses EAC / XLD / Whipper AccurateRip verdicts via `parseAccurateRipLog()`,
 * links them to the owning `local_album_id`, and upserts `sidecar_rip_logs`.
 *
 * Rides with `scan.parse` on `worker-files`.
 */
import path from 'node:path';
import { MAX_RIP_LOG_BYTES, parseAccurateRipLog } from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';
import { fileGate } from '../../lib/fileGate.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { gateInsideRoot, gateOnDisk, gateStat } from '../../lib/gatedPaths.js';
import { requireOnline } from '../../lib/parking.js';

export interface RipLogParseJobData {
  sidecarFileId?: string;
  libraryId?: string;
  albumId?: string;
  sweep?: boolean;
  limit?: number;
}

const DEFAULT_SWEEP_LIMIT = 50;

function isOutsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

function relDirOf(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? '' : relPath.slice(0, i);
}

interface SidecarLogRow {
  id: string;
  library_id: string;
  scan_root_id: string;
  rel_path: string;
  size_bytes: number | null;
  root_path: string;
}

async function resolveAlbumForSidecar(
  ctx: Pick<WorkerContext, 'sql'>,
  row: SidecarLogRow,
): Promise<string | null> {
  const dir = relDirOf(row.rel_path);
  // First match by local_albums.dir_paths containing this folder
  const [byDir] = (await ctx.sql`
    select la.id::text as id
      from local_albums la
     where la.library_id = ${row.library_id}::uuid
       and ${dir} = any(la.dir_paths)
       and la.state <> 'ignored'
     order by la.updated_at desc
     limit 1
  `) as unknown as Array<{ id: string }>;
  if (byDir?.id) return byDir.id;

  // Fallback: look up any present track in the same scan_root & folder
  const prefix = dir ? `${dir}/` : '';
  const escaped = prefix.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
  const [byTrack] = (await ctx.sql`
    select lt.local_album_id::text as id
      from files f
      join local_tracks lt on lt.audio_file_id = f.id
     where f.library_id = ${row.library_id}::uuid
       and f.scan_root_id = ${row.scan_root_id}::uuid
       and f.status = 'present'
       and (
         (${prefix} = '' and strpos(f.rel_path, '/') = 0)
         or (${prefix} <> '' and f.rel_path like ${escaped + '%'} escape '\\'
             and strpos(substring(f.rel_path from length(${prefix}::text) + 1), '/') = 0)
       )
     limit 1
  `) as unknown as Array<{ id: string }>;
  return byTrack?.id ?? null;
}

async function parseSingleLog(ctx: WorkerContext, row: SidecarLogRow): Promise<'parsed' | 'skipped' | 'missing'> {
  if (row.size_bytes != null && Number(row.size_bytes) > MAX_RIP_LOG_BYTES) {
    ctx.logger.debug({ sidecarFileId: row.id, sizeBytes: row.size_bytes }, 'riplog.parse: skipping oversized .log');
    return 'skipped';
  }

  await requireOnline(ctx, row.scan_root_id);
  const absPath = await gateOnDisk(row.scan_root_id, row.root_path, row.rel_path);
  if (!absPath) return 'missing';

  await gateInsideRoot(row.scan_root_id, row.root_path, absPath);
  const [realRoot, realTarget] = await Promise.all([
    fileGate().run<string>(row.scan_root_id, { op: 'realpath', path: path.resolve(row.root_path) }),
    fileGate().run<string>(row.scan_root_id, { op: 'realpath', path: absPath }),
  ]);
  if (isOutsideRoot(realRoot, realTarget)) {
    throw new Error('The rip log symlink escapes its music folder');
  }

  const st = await gateStat(row.scan_root_id, realTarget);
  if (!st || !st.isFile) return 'missing';
  if (Number(st.size) > MAX_RIP_LOG_BYTES) return 'skipped';

  const rawBytes = Buffer.from(
    await fileGate().run<Uint8Array>(row.scan_root_id, {
      op: 'readSmall',
      path: realTarget,
      maxBytes: MAX_RIP_LOG_BYTES,
    }),
  );

  const parsed = parseAccurateRipLog(rawBytes);
  const localAlbumId = await resolveAlbumForSidecar(ctx, row);

  await ctx.sql`
    insert into sidecar_rip_logs (
      sidecar_file_id, library_id, local_album_id, ripper,
      accuraterip_status, accuraterip_confidence, tracks_verified, tracks_total,
      checksum_valid, summary, parsed_at
    )
    values (
      ${row.id}::uuid,
      ${row.library_id}::uuid,
      ${localAlbumId}::uuid,
      ${parsed.ripper},
      ${parsed.accurateripStatus},
      ${parsed.accurateripConfidence},
      ${parsed.tracksVerified},
      ${parsed.tracksTotal},
      ${parsed.checksumValid},
      ${JSON.stringify(parsed.summary)}::jsonb,
      now()
    )
    on conflict (sidecar_file_id) do update set
      library_id = excluded.library_id,
      local_album_id = coalesce(excluded.local_album_id, sidecar_rip_logs.local_album_id),
      ripper = excluded.ripper,
      accuraterip_status = excluded.accuraterip_status,
      accuraterip_confidence = excluded.accuraterip_confidence,
      tracks_verified = excluded.tracks_verified,
      tracks_total = excluded.tracks_total,
      checksum_valid = excluded.checksum_valid,
      summary = excluded.summary,
      parsed_at = now()`;

  return 'parsed';
}

export interface RipLogParseResult {
  parsed: number;
  skipped: number;
  missing: number;
  failed: number;
}

export async function ripLogParseJob(
  ctx: WorkerContext,
  data: RipLogParseJobData = {},
): Promise<RipLogParseResult> {
  const limit = Math.max(1, Math.min(200, data.limit ?? DEFAULT_SWEEP_LIMIT));
  let rows: SidecarLogRow[] = [];

  if (data.sidecarFileId) {
    rows = (await ctx.sql`
      select sf.id::text as id, sf.library_id::text as library_id, sf.scan_root_id::text as scan_root_id,
             sf.rel_path, sf.size_bytes::float8 as size_bytes, sr.path as root_path
        from sidecar_files sf
        join scan_roots sr on sr.id = sf.scan_root_id
       where sf.id = ${data.sidecarFileId}::uuid
         and sf.kind = 'log'
    `) as unknown as SidecarLogRow[];
  } else if (data.albumId) {
    const [album] = (await ctx.sql`
      select library_id::text as library_id, dir_paths
        from local_albums
       where id = ${data.albumId}::uuid
       limit 1
    `) as unknown as Array<{ library_id: string; dir_paths: string[] | null }>;

    if (album && (album.dir_paths?.length ?? 0) > 0) {
      const dirs = album.dir_paths!;
      rows = (await ctx.sql`
        select sf.id::text as id, sf.library_id::text as library_id, sf.scan_root_id::text as scan_root_id,
               sf.rel_path, sf.size_bytes::float8 as size_bytes, sr.path as root_path
          from sidecar_files sf
          join scan_roots sr on sr.id = sf.scan_root_id
         where sf.library_id = ${album.library_id}::uuid
           and sf.kind = 'log'
           and coalesce(nullif(regexp_replace(sf.rel_path, '/[^/]+$', ''), sf.rel_path), '') = any(${dirs}::text[])
      `) as unknown as SidecarLogRow[];
    }
  } else {
    // Sweep unparsed .log sidecars (<= 512 KiB) in online roots
    rows = (await ctx.sql`
      select sf.id::text as id, sf.library_id::text as library_id, sf.scan_root_id::text as scan_root_id,
             sf.rel_path, sf.size_bytes::float8 as size_bytes, sr.path as root_path
        from sidecar_files sf
        join scan_roots sr on sr.id = sf.scan_root_id and sr.reach not in ('offline', 'unmounted')
        left join sidecar_rip_logs srl on srl.sidecar_file_id = sf.id
       where sf.kind = 'log'
         and (sf.size_bytes is null or sf.size_bytes <= ${MAX_RIP_LOG_BYTES})
         and (${data.libraryId ?? null}::uuid is null or sf.library_id = ${data.libraryId ?? null}::uuid)
         and srl.sidecar_file_id is null
       order by sf.last_seen_at desc, sf.id asc
       limit ${limit}
    `) as unknown as SidecarLogRow[];
  }

  let parsed = 0;
  let skipped = 0;
  let missing = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const outcome = await parseSingleLog(ctx, row);
      if (outcome === 'parsed') parsed++;
      else if (outcome === 'skipped') skipped++;
      else missing++;
    } catch (err) {
      if (err instanceof FolderOfflineError) throw err;
      failed++;
      ctx.logger.warn(
        { sidecarFileId: row.id, relPath: row.rel_path, err: (err as Error).message },
        'riplog.parse: failed to parse rip log',
      );
    }
  }

  return { parsed, skipped, missing, failed };
}
