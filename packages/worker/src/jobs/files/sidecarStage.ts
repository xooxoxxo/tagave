/**
 * sidecar.stage: reads a PDF booklet or extra sleeve scan on `worker-files`
 * through the file gate, verifies symlink containment and magic bytes,
 * downscales scan images via sharp to <= 2000px / <= 2 MiB WebP, stores into
 * `sidecar_cache`, and enforces the 512 MiB LRU cap (Track 4 §3.5).
 *
 * Rides with `art.fetch` on `worker-files` so split-host deployments where
 * `app` never mounts `/mnt/music` stream sidecars safely.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import type { Sql, WorkerContext } from '../../lib/context.js';
import { MAX_COVER_INPUT_PIXELS } from '../../lib/coverThumbs.js';
import { fileGate } from '../../lib/fileGate.js';
import { gateInsideRoot, gateOnDisk, gateStat } from '../../lib/gatedPaths.js';
import { requireOnline } from '../../lib/parking.js';

export interface SidecarStageJobData {
  sidecarFileId: string;
}

export const MAX_PDF_BYTES = 30 * 1024 * 1024;
export const MAX_SCAN_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_SCAN_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MAX_SCAN_DIMENSION = 2000;
export const SIDECAR_CACHE_CAP_BYTES = 512 * 1024 * 1024;

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const ALLOWED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif']);

export class SidecarUnsupportedMediaError extends Error {
  readonly status = 415;
  constructor(message: string) {
    super(message);
    this.name = 'SidecarUnsupportedMediaError';
  }
}

export class SidecarTooLargeError extends Error {
  readonly status = 413;
  constructor(message: string) {
    super(message);
    this.name = 'SidecarTooLargeError';
  }
}

function isOutsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

/**
 * Validate and normalize staged sidecar bytes by declared kind (`pdf` or `image`).
 * Rejects non-%PDF- files and unsupported image formats with `SidecarUnsupportedMediaError` (415).
 */
export async function validateAndTransformSidecar(
  kind: string,
  raw: Buffer,
): Promise<{ contentType: string; bytes: Buffer }> {
  if (kind === 'pdf') {
    if (raw.byteLength > MAX_PDF_BYTES) {
      throw new SidecarTooLargeError(`PDF exceeds maximum size of ${MAX_PDF_BYTES} bytes`);
    }
    if (raw.byteLength < PDF_MAGIC.length || !raw.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
      throw new SidecarUnsupportedMediaError('Sidecar PDF failed %PDF- magic-byte verification');
    }
    return { contentType: 'application/pdf', bytes: raw };
  }

  if (kind === 'image') {
    if (raw.byteLength > MAX_SCAN_INPUT_BYTES) {
      throw new SidecarTooLargeError(`Scan image exceeds maximum size of ${MAX_SCAN_INPUT_BYTES} bytes`);
    }
    let meta: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
    try {
      meta = await sharp(raw, { failOn: 'error', limitInputPixels: MAX_COVER_INPUT_PIXELS }).metadata();
    } catch {
      throw new SidecarUnsupportedMediaError('Sidecar image failed sharp verification');
    }
    if (!meta.format || !ALLOWED_IMAGE_FORMATS.has(meta.format)) {
      throw new SidecarUnsupportedMediaError(`Unsupported sidecar image format: ${meta.format ?? 'unknown'}`);
    }

    const attempts: Array<{ maxDim: number; quality: number }> = [
      { maxDim: MAX_SCAN_DIMENSION, quality: 82 },
      { maxDim: MAX_SCAN_DIMENSION, quality: 65 },
      { maxDim: 1600, quality: 55 },
      { maxDim: 1200, quality: 45 },
    ];
    let out: Buffer | null = null;
    for (const attempt of attempts) {
      const candidate = await sharp(raw, { failOn: 'none', limitInputPixels: MAX_COVER_INPUT_PIXELS })
        .rotate()
        .resize({
          width: attempt.maxDim,
          height: attempt.maxDim,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: attempt.quality })
        .toBuffer();
      if (candidate.byteLength <= MAX_SCAN_OUTPUT_BYTES) {
        out = candidate;
        break;
      }
    }
    if (!out) {
      throw new SidecarTooLargeError(`Downscaled scan image still exceeds ${MAX_SCAN_OUTPUT_BYTES} bytes`);
    }
    return { contentType: 'image/webp', bytes: out };
  }

  throw new SidecarUnsupportedMediaError(`Unsupported sidecar kind: ${kind}`);
}

/**
 * Enforce the `sidecar_cache` byte cap using LRU eviction (`accessed_at ASC`),
 * never evicting `keepId` (the entry just written).
 */
export async function evictSidecarCache(
  sql: Sql,
  capBytes: number = SIDECAR_CACHE_CAP_BYTES,
  keepId?: string,
): Promise<number> {
  const [sumRow] = (await sql`select coalesce(sum(size_bytes), 0)::bigint as total from sidecar_cache`) as unknown as Array<{
    total: string | number;
  }>;
  let total = Number(sumRow?.total ?? 0);
  if (total <= capBytes) return 0;

  const candidates = (await sql`
    select sidecar_file_id::text as id, size_bytes
      from sidecar_cache
     ${keepId ? sql`where sidecar_file_id <> ${keepId}::uuid` : sql``}
     order by accessed_at asc, sidecar_file_id asc
  `) as unknown as Array<{ id: string; size_bytes: number }>;

  const doomed: string[] = [];
  for (const row of candidates) {
    if (total <= capBytes) break;
    doomed.push(row.id);
    total -= Number(row.size_bytes ?? 0);
  }
  if (doomed.length === 0) return 0;

  await sql`delete from sidecar_cache where sidecar_file_id = any(${doomed}::uuid[])`;
  return doomed.length;
}

export interface SidecarStageResult {
  status: 'staged' | 'fresh' | 'not_found' | 'missing_on_disk';
  contentType?: string;
  sizeBytes?: number;
  evicted?: number;
}

export async function sidecarStageJob(
  ctx: WorkerContext,
  data: SidecarStageJobData,
  opts?: { capBytes?: number },
): Promise<SidecarStageResult> {
  const rows = (await ctx.sql`
    select sf.id::text as id,
           sf.scan_root_id::text as scan_root_id,
           sf.rel_path,
           sf.kind,
           sf.mtime,
           sr.path as root_path,
           sc.mtime as cached_mtime,
           sc.content_type as cached_content_type,
           sc.size_bytes as cached_size_bytes
      from sidecar_files sf
      join scan_roots sr on sr.id = sf.scan_root_id
      left join sidecar_cache sc on sc.sidecar_file_id = sf.id
     where sf.id = ${data.sidecarFileId}::uuid
     limit 1
  `) as unknown as Array<{
    id: string;
    scan_root_id: string;
    rel_path: string;
    kind: string;
    mtime: string | number | null;
    root_path: string;
    cached_mtime: string | number | null;
    cached_content_type: string | null;
    cached_size_bytes: number | null;
  }>;

  const row = rows[0];
  if (!row) return { status: 'not_found' };

  if (row.kind !== 'pdf' && row.kind !== 'image') {
    throw new SidecarUnsupportedMediaError(`Sidecar kind "${row.kind}" cannot be staged`);
  }

  // Already staged and mtime matches
  if (
    row.cached_content_type != null &&
    row.cached_mtime != null &&
    row.mtime != null &&
    Number(row.cached_mtime) === Number(row.mtime)
  ) {
    await ctx.sql`update sidecar_cache set accessed_at = now() where sidecar_file_id = ${row.id}::uuid`;
    return {
      status: 'fresh',
      contentType: row.cached_content_type,
      ...(row.cached_size_bytes != null ? { sizeBytes: row.cached_size_bytes } : {}),
    };
  }

  await requireOnline(ctx, row.scan_root_id);

  // Resolve NFC/NFD spelling on disk through the file gate
  const absPath = await gateOnDisk(row.scan_root_id, row.root_path, row.rel_path);
  if (!absPath) {
    ctx.logger.warn({ sidecarFileId: row.id, relPath: row.rel_path }, 'sidecar.stage: file missing on disk');
    return { status: 'missing_on_disk' };
  }

  // Containment check: both parent path (gateInsideRoot) AND target realpath (blocks symlink escape)
  await gateInsideRoot(row.scan_root_id, row.root_path, absPath);
  const [realRoot, realTarget] = await Promise.all([
    fileGate().run<string>(row.scan_root_id, { op: 'realpath', path: path.resolve(row.root_path) }),
    fileGate().run<string>(row.scan_root_id, { op: 'realpath', path: absPath }),
  ]);
  if (isOutsideRoot(realRoot, realTarget)) {
    throw new Error('The sidecar symlink escapes its music folder');
  }

  const st = await gateStat(row.scan_root_id, realTarget);
  if (!st || !st.isFile) {
    return { status: 'missing_on_disk' };
  }

  const maxBytes = row.kind === 'pdf' ? MAX_PDF_BYTES : MAX_SCAN_INPUT_BYTES;
  if (Number(st.size) > maxBytes) {
    throw new SidecarTooLargeError(`Sidecar exceeds ${maxBytes} bytes (${st.size})`);
  }

  const rawBytes = Buffer.from(
    await fileGate().run<Uint8Array>(row.scan_root_id, { op: 'readSmall', path: realTarget, maxBytes }),
  );
  const { contentType, bytes } = await validateAndTransformSidecar(row.kind, rawBytes);
  const sha256 = createHash('sha256').update(bytes).digest();
  const effectiveMtime = row.mtime != null ? Number(row.mtime) : Math.floor(Number(st.mtimeMs) / 1000);

  await ctx.sql`
    insert into sidecar_cache (sidecar_file_id, content_type, size_bytes, mtime, sha256, bytes, accessed_at, created_at)
    values (${row.id}::uuid, ${contentType}, ${bytes.byteLength}, ${effectiveMtime}, ${sha256}, ${bytes}, now(), now())
    on conflict (sidecar_file_id) do update set
      content_type = excluded.content_type,
      size_bytes = excluded.size_bytes,
      mtime = excluded.mtime,
      sha256 = excluded.sha256,
      bytes = excluded.bytes,
      accessed_at = now(),
      created_at = now()
  `;

  const evicted = await evictSidecarCache(ctx.sql, opts?.capBytes ?? SIDECAR_CACHE_CAP_BYTES, row.id);
  return {
    status: 'staged',
    contentType,
    sizeBytes: bytes.byteLength,
    evicted,
  };
}
