/**
 * Living Liner Sidecars & Safe Split-Host Content Streaming API (Track 4 §3.5).
 *
 * - GET /api/v1/libraries/:libraryId/albums/:albumId/sidecars
 * - GET /api/v1/libraries/:libraryId/sidecars/:sidecarId/content
 */
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { albumDeletedSql, files, images, libraries, localAlbums, localTracks, scanRoots } from '@tagave/db';
import type { ScanKind, SidecarBooklet, SidecarFileSummary, SidecarScan } from '@tagave/shared';
import { getBoss } from '../../boss.js';
import { getDb, getSql } from '../../db.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { etagMatches } from '../core/images.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const SAFE_IMAGE_TYPES = new Set(['image/webp', 'image/jpeg', 'image/png', 'image/gif']);
const DEFAULT_STAGE_WAIT_MS = 8_000;
const STAGE_POLL_MS = 200;

export interface SidecarRoutesOptions {
  /** Test seam: enqueue `sidecar.stage` for a sidecar id. */
  requestStage?: (sidecarFileId: string) => Promise<void>;
  /** Max time (ms) to wait for staging before returning 202 Accepted. */
  stageWaitMs?: number;
}

/** Classify a secondary sleeve scan by filename heuristic (spec §3.5). */
export function classifyScanKind(filename: string): ScanKind {
  const lower = filename.toLowerCase();
  if (/\bback\b|rear/.test(lower)) return 'back';
  if (/\binlay\b|\binsert\b|\binside\b/.test(lower)) return 'inlay';
  if (/\btray\b/.test(lower)) return 'tray';
  if (/\b(?:disc|disk|cd|media|matrix|vinyl|side)\b/.test(lower)) return 'disc';
  if (/\b(?:booklet|page|pg|liner)\b|^p\d+/.test(lower)) return 'booklet';
  return 'other';
}

/** Sanitize a basename to printable ASCII safe for Content-Disposition header. */
export function sanitizeDownloadFilename(relPath: string): string {
  const base = path.posix.basename(relPath.replaceAll('\\', '/'));
  const clean = base
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;\r\n/]/g, '_')
    .trim();
  return (clean || 'sidecar').slice(0, 180);
}

function relDirOf(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? '' : relPath.slice(0, i);
}

function isSafeCachedContent(kind: string, contentType: string, bytes: Buffer): boolean {
  if (kind === 'pdf') {
    return (
      contentType === 'application/pdf' &&
      bytes.byteLength >= PDF_MAGIC.length &&
      bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)
    );
  }
  if (kind === 'image') {
    return SAFE_IMAGE_TYPES.has(contentType) && bytes.byteLength > 0;
  }
  return false;
}

export async function createSidecarRoutes(
  fastify: FastifyInstance,
  opts: SidecarRoutesOptions = {},
) {
  const stageWaitMs = opts.stageWaitMs ?? DEFAULT_STAGE_WAIT_MS;
  const requestStage =
    opts.requestStage ??
    (async (sidecarFileId: string) => {
      const boss = await getBoss();
      await boss.createQueue('sidecar.stage');
      await boss.send(
        'sidecar.stage',
        { sidecarFileId },
        { priority: 10, singletonKey: `sidecar:${sidecarFileId}` },
      );
    });

  /**
   * List sidecars in the album's folder(s): booklets (PDF), extra sleeve scans, logs, cues.
   */
  fastify.get(
    '/libraries/:libraryId/albums/:albumId/sidecars',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(albumId)) {
        throw new ApiError(404, 'Not Found', 'Album not found');
      }

      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const [album] = await db
        .select({ id: localAlbums.id, dirPaths: localAlbums.dirPaths })
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (!album) throw new ApiError(404, 'Not Found', 'Album not found');

      const [gone] = (await db.execute(sql`
        select ${sql.raw(albumDeletedSql(`'${album.id}'::uuid`))} as deleted
      `)) as unknown as Array<{ deleted: boolean }>;
      if (gone?.deleted) throw new ApiError(404, 'Not Found', 'Album not found');

      // Determine (scanRootId, dirPath) pairs from the album's files (fallback to album.dirPaths for single root)
      const trackFiles = await db
        .select({ scanRootId: files.scanRootId, relPath: files.relPath })
        .from(localTracks)
        .innerJoin(files, eq(files.id, localTracks.audioFileId))
        .where(eq(localTracks.localAlbumId, albumId));

      const dirPairs = new Map<string, { scanRootId: string; dir: string }>();
      for (const f of trackFiles) {
        const dir = relDirOf(f.relPath);
        dirPairs.set(`${f.scanRootId}\n${dir}`, { scanRootId: f.scanRootId, dir });
      }
      if (dirPairs.size === 0 && (album.dirPaths?.length ?? 0) > 0) {
        const roots = await db.select({ id: scanRoots.id }).from(scanRoots).where(eq(scanRoots.libraryId, libraryId));
        if (roots.length === 1) {
          for (const dir of album.dirPaths ?? []) {
            dirPairs.set(`${roots[0]!.id}\n${dir}`, { scanRootId: roots[0]!.id, dir });
          }
        }
      }

      if (dirPairs.size === 0) {
        return reply.send({ booklets: [], scans: [], logs: [], cues: [] });
      }

      const frontArt = await db
        .select({ sidecarFileId: images.sidecarFileId })
        .from(images)
        .where(and(eq(images.localAlbumId, albumId), eq(images.kind, 'front')))
        .limit(1);
      const frontSidecarId = frontArt[0]?.sidecarFileId ?? null;

      const rootIds = [...new Set([...dirPairs.values()].map((p) => p.scanRootId))];
      const dirConds = [...dirPairs.values()].map(({ scanRootId, dir }) => {
        if (dir === '') {
          return sql`(sf.scan_root_id = ${scanRootId}::uuid and strpos(sf.rel_path, '/') = 0)`;
        }
        const prefix = dir + '/';
        const escaped = prefix.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
        return sql`(sf.scan_root_id = ${scanRootId}::uuid and sf.rel_path like ${escaped + '%'} escape '\\' and strpos(substring(sf.rel_path from length(${prefix}::text) + 1), '/') = 0)`;
      });

      const rows = (await db.execute(sql`
        select sf.id::text as id,
               sf.rel_path,
               sf.kind,
               sf.size_bytes,
               sf.mtime,
               (sc.sidecar_file_id is not null and (sf.mtime is null or sc.mtime is null or sc.mtime = sf.mtime)) as ready
          from sidecar_files sf
          left join sidecar_cache sc on sc.sidecar_file_id = sf.id
         where sf.library_id = ${libraryId}::uuid
           and sf.scan_root_id in (${sql.join(rootIds.map((id) => sql`${id}::uuid`), sql`, `)})
           and (${sql.join(dirConds, sql` or `)})
         order by lower(sf.rel_path) asc
      `)) as unknown as Array<{
        id: string;
        rel_path: string;
        kind: string;
        size_bytes: string | number | null;
        ready: boolean;
      }>;

      const booklets: SidecarBooklet[] = [];
      const scans: SidecarScan[] = [];
      const logs: SidecarFileSummary[] = [];
      const cues: SidecarFileSummary[] = [];

      for (const r of rows) {
        const filename = path.posix.basename(r.rel_path);
        const sizeBytes = r.size_bytes != null ? Number(r.size_bytes) : null;
        const contentUrl = `/api/v1/libraries/${libraryId}/sidecars/${r.id}/content`;
        if (r.kind === 'pdf') {
          booklets.push({ id: r.id, filename, sizeBytes, ready: Boolean(r.ready), contentUrl });
        } else if (r.kind === 'image') {
          if (frontSidecarId && r.id === frontSidecarId) continue;
          scans.push({
            id: r.id,
            filename,
            scanKind: classifyScanKind(filename),
            sizeBytes,
            ready: Boolean(r.ready),
            contentUrl,
          });
        } else if (r.kind === 'log') {
          logs.push({ id: r.id, filename, sizeBytes });
        } else if (r.kind === 'cue') {
          cues.push({ id: r.id, filename, sizeBytes });
        }
      }

      return reply.send({ booklets, scans, logs, cues });
    },
  );

  /**
   * Stream staged sidecar bytes (PDF booklet or downscaled sleeve scan) with strict
   * security headers, ETag/304 support, cross-library isolation, and on-demand staging.
   */
  fastify.get(
    '/libraries/:libraryId/sidecars/:sidecarId/content',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, sidecarId } = request.params as { libraryId: string; sidecarId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(sidecarId)) {
        throw new ApiError(404, 'Not Found', 'Sidecar not found');
      }

      const rawQuery = request.query as { download?: string };
      const disposition = rawQuery.download === '1' ? 'attachment' : 'inline';

      const pgSql = getSql();
      const [meta] = (await pgSql`
        select sf.id::text as id,
               sf.rel_path,
               sf.kind,
               sf.mtime,
               sr.reach
          from sidecar_files sf
          join scan_roots sr on sr.id = sf.scan_root_id
         where sf.id = ${sidecarId}::uuid
           and sf.library_id = ${libraryId}::uuid
         limit 1
      `) as unknown as Array<{
        id: string;
        rel_path: string;
        kind: string;
        mtime: string | number | null;
        reach: string | null;
      }>;

      if (!meta) {
        throw new ApiError(404, 'Not Found', 'Sidecar not found');
      }
      if (meta.kind !== 'pdf' && meta.kind !== 'image') {
        throw new ApiError(415, 'Unsupported Media Type', `Sidecar kind "${meta.kind}" cannot be streamed`);
      }

      const readFreshCache = async () => {
        const [hit] = (await pgSql`
          select content_type, size_bytes, mtime, sha256, bytes
            from sidecar_cache
           where sidecar_file_id = ${sidecarId}::uuid
           limit 1
        `) as unknown as Array<{
          content_type: string;
          size_bytes: number;
          mtime: string | number | null;
          sha256: Buffer;
          bytes: Buffer;
        }>;
        if (!hit) return null;
        if (meta.mtime != null && hit.mtime != null && Number(hit.mtime) !== Number(meta.mtime)) {
          return null;
        }
        return hit;
      };

      const sendCached = async (hit: { content_type: string; sha256: Buffer; bytes: Buffer }) => {
        const bytes = Buffer.from(hit.bytes);
        if (!isSafeCachedContent(meta.kind, hit.content_type, bytes)) {
          throw new ApiError(415, 'Unsupported Media Type', 'Sidecar content failed media validation');
        }
        // Touch LRU timestamp
        await pgSql`update sidecar_cache set accessed_at = now() where sidecar_file_id = ${sidecarId}::uuid`.catch(
          () => undefined,
        );

        const etag = `"${Buffer.from(hit.sha256).toString('hex')}"`;
        const safeName = sanitizeDownloadFilename(meta.rel_path);
        reply
          .header('ETag', etag)
          .header('Cache-Control', 'private, max-age=86400')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          .header('Content-Disposition', `${disposition}; filename="${safeName}"`);

        if (etagMatches(request.headers['if-none-match'], etag)) {
          return reply.status(304).send();
        }
        return reply.header('Content-Type', hit.content_type).send(bytes);
      };

      const initial = await readFreshCache();
      if (initial) {
        return sendCached(initial);
      }

      // Cache miss: fail fast with 503 if the scan root is known offline/unmounted
      if (meta.reach === 'offline' || meta.reach === 'unmounted') {
        reply.header('Retry-After', '5');
        throw new ApiError(503, 'Service Unavailable', 'The music folder is currently offline');
      }

      // Enqueue high-priority staging on worker-files and wait briefly
      try {
        await requestStage(sidecarId);
      } catch (err) {
        fastify.log.warn({ sidecarId, err: err instanceof Error ? err.message : String(err) }, 'sidecar.stage enqueue failed');
      }

      const deadline = Date.now() + stageWaitMs;
      while (Date.now() < deadline) {
        const hit = await readFreshCache();
        if (hit) return sendCached(hit);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(STAGE_POLL_MS, remaining)));
      }

      // One final check after the wait window
      const afterWait = await readFreshCache();
      if (afterWait) return sendCached(afterWait);

      return reply
        .status(202)
        .header('Retry-After', '2')
        .header('Cache-Control', 'no-store')
        .send({ status: 'staging', sidecarId });
    },
  );
}
