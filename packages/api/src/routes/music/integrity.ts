/**
 * Audiophile Integrity & Mastering Lab API routes (Track 4 §4.1):
 *
 * - GET  /api/v1/libraries/:libraryId/albums/:albumId/integrity  (catalog.read)
 * - GET  /api/v1/libraries/:libraryId/files/:fileId/spectrogram  (catalog.read)
 * - POST /api/v1/libraries/:libraryId/integrity/audit            (library.edit)
 * - POST /api/v1/libraries/:libraryId/integrity/verify           (library.edit)
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { albumDeletedSql, files, libraries, localAlbums } from '@tagave/db';
import { aggregateAlbumReplayGain, computeAlbumDrScore } from '@tagave/core';
import {
  triggerIntegrityAuditSchema,
  triggerIntegrityVerifySchema,
  type AlbumIntegrityResponse,
  type AudioAccurateRipStatus,
  type AudioRipperKind,
  type AudioTranscodeVerdict,
  type IntegrityStatus,
  type RipLogView,
  type TrackIntegrityView,
  type TriggerIntegrityResponse,
} from '@tagave/shared';
import { getBoss } from '../../boss.js';
import { ACCURATERIP_RANK, ripLogIdsByAlbum } from '../../lib/ripLogs.js';
import { getDb, getSql } from '../../db.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { etagMatches } from '../core/images.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface IntegrityRoutesOptions {
  /** Test seam: enqueue pg-boss jobs without a live pg-boss instance. */
  enqueue?: (queue: string, data: Record<string, unknown>, opts: { singletonKey: string }) => Promise<string | null>;
}

function toIso(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toNum(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Pick highest-priority AccurateRip summary across an album's rip logs. */
function summarizeAccurateRip(logs: readonly RipLogView[]): {
  status: AudioAccurateRipStatus | null;
  confidence: number | null;
} {
  if (logs.length === 0) return { status: null, confidence: null };
  const rank = ACCURATERIP_RANK;
  let bestStatus: AudioAccurateRipStatus | null = null;
  let bestRank = 0;
  let minConf: number | null = null;

  for (const log of logs) {
    if (log.accurateRipStatus && (rank[log.accurateRipStatus] ?? 0) > bestRank) {
      bestRank = rank[log.accurateRipStatus] ?? 0;
      bestStatus = log.accurateRipStatus;
    }
    if (log.accurateRipConfidence != null) {
      minConf = minConf == null ? log.accurateRipConfidence : Math.min(minConf, log.accurateRipConfidence);
    }
  }
  return { status: bestStatus, confidence: minConf };
}

export async function createIntegrityRoutes(
  fastify: FastifyInstance,
  opts: IntegrityRoutesOptions = {},
) {
  const enqueue =
    opts.enqueue ??
    (async (queue: string, data: Record<string, unknown>, sendOpts: { singletonKey: string }) => {
      const boss = await getBoss();
      await boss.createQueue(queue);
      return boss.send(queue, data, sendOpts);
    });

  /**
   * Per-track DR14, LUFS, ReplayGain, flac -t / decode integrity, spectral verdict,
   * AccurateRip rip logs, and album-level summary.
   */
  fastify.get(
    '/libraries/:libraryId/albums/:albumId/integrity',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(albumId)) {
        throw new ApiError(404, 'Not Found', 'Album not found');
      }

      const db = getDb();
      const [lib] = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId)).limit(1);
      if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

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

      const pgSql = getSql();
      const trackRows = (await pgSql`
        select lt.id::text as local_track_id,
               lt.disc_no,
               lt.track_no,
               lt.title_guess,
               f.id::text as file_id,
               f.rel_path,
               f.container,
               f.codec,
               f.lossless,
               f.sample_rate,
               f.bit_depth,
               f.duration_ms,
               faa.integrity_status,
               faa.integrity_error,
               faa.integrity_checked_at,
               faa.lufs_integrated,
               faa.true_peak_dbtp,
               faa.rg_track_gain_db,
               faa.rg_track_peak,
               faa.rg_album_gain_db,
               faa.rg_album_peak,
               faa.dr_score,
               faa.album_dr_score,
               faa.spectral_cutoff_hz,
               faa.spectral_confidence,
               faa.transcode_verdict,
               (faa.spectrogram_png is not null) as has_spectrogram,
               faa.analyzed_at,
               (faa.file_id is not null and (faa.file_size_bytes is distinct from f.size_bytes or faa.file_mtime is distinct from f.mtime)) as stale
          from local_tracks lt
          join files f on f.id = lt.audio_file_id and f.status = 'present'
          left join file_audio_analysis faa on faa.file_id = f.id
         where lt.local_album_id = ${albumId}::uuid
           and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
         order by coalesce(lt.disc_no, 1) asc, coalesce(lt.track_no, 0) asc, f.rel_path asc
      `) as unknown as Array<Record<string, unknown>>;

      const tracks: TrackIntegrityView[] = trackRows.map((r) => {
        const fileId = String(r['file_id']);
        const hasSpectrogram = Boolean(r['has_spectrogram']);
        return {
          fileId,
          localTrackId: String(r['local_track_id']),
          discNo: toNum(r['disc_no']),
          trackNo: toNum(r['track_no']),
          title: (r['title_guess'] as string | null) ?? null,
          relPath: String(r['rel_path']),
          container: (r['container'] as string | null) ?? null,
          codec: (r['codec'] as string | null) ?? null,
          lossless: r['lossless'] == null ? null : Boolean(r['lossless']),
          sampleRate: toNum(r['sample_rate']),
          bitDepth: toNum(r['bit_depth']),
          integrityStatus: (r['integrity_status'] as IntegrityStatus | null) ?? null,
          integrityError: (r['integrity_error'] as string | null) ?? null,
          integrityCheckedAt: toIso(r['integrity_checked_at'] as Date | string | null),
          lufsIntegrated: toNum(r['lufs_integrated']),
          truePeakDbtp: toNum(r['true_peak_dbtp']),
          rgTrackGainDb: toNum(r['rg_track_gain_db']),
          rgTrackPeak: toNum(r['rg_track_peak']),
          rgAlbumGainDb: toNum(r['rg_album_gain_db']),
          rgAlbumPeak: toNum(r['rg_album_peak']),
          drScore: toNum(r['dr_score']),
          albumDrScore: toNum(r['album_dr_score']),
          spectralCutoffHz: toNum(r['spectral_cutoff_hz']),
          spectralConfidence: toNum(r['spectral_confidence']),
          transcodeVerdict: (r['transcode_verdict'] as AudioTranscodeVerdict | null) ?? null,
          hasSpectrogram,
          spectrogramUrl: hasSpectrogram ? `/api/v1/libraries/${libraryId}/files/${fileId}/spectrogram` : null,
          analyzedAt: toIso(r['analyzed_at'] as Date | string | null),
          stale: Boolean(r['stale']),
        };
      });

      const logIds = (await ripLogIdsByAlbum(db, libraryId, [albumId])).get(albumId) ?? [];
      const ripLogRows = logIds.length === 0 ? [] : (await pgSql`
        select srl.sidecar_file_id::text as sidecar_file_id,
               sf.rel_path,
               srl.ripper,
               srl.accuraterip_status,
               srl.accuraterip_confidence,
               srl.tracks_verified,
               srl.tracks_total,
               srl.checksum_valid,
               srl.summary,
               srl.parsed_at
          from sidecar_rip_logs srl
          join sidecar_files sf on sf.id = srl.sidecar_file_id
         where srl.sidecar_file_id = any(${logIds}::uuid[])
         order by lower(sf.rel_path) asc
      `) as unknown as Array<Record<string, unknown>>;

      const ripLogs: RipLogView[] = ripLogRows.map((r) => ({
        sidecarFileId: String(r['sidecar_file_id']),
        filename: path.posix.basename(String(r['rel_path'])),
        ripper: (r['ripper'] as AudioRipperKind | null) ?? null,
        accurateRipStatus: (r['accuraterip_status'] as AudioAccurateRipStatus | null) ?? null,
        accurateRipConfidence: toNum(r['accuraterip_confidence']),
        tracksVerified: toNum(r['tracks_verified']),
        tracksTotal: toNum(r['tracks_total']),
        checksumValid: r['checksum_valid'] == null ? null : Boolean(r['checksum_valid']),
        summary: (r['summary'] as Record<string, unknown> | null) ?? null,
        parsedAt: toIso(r['parsed_at'] as Date | string) ?? new Date(0).toISOString(),
      }));

      // Compute album-level summary (preferring stored album aggregates, falling back to live aggregation)
      const analyzedTracks = tracks.filter((t) => t.lufsIntegrated != null || t.drScore != null || t.transcodeVerdict != null).length;
      const verifiedTracks = tracks.filter((t) => t.integrityStatus === 'ok').length;
      const corruptTracks = tracks.filter((t) => t.integrityStatus === 'corrupt' || t.integrityStatus === 'truncated').length;
      const suspectTranscodeTracks = tracks.filter((t) => t.transcodeVerdict === 'suspect').length;

      const storedAlbumDr = tracks.find((t) => t.albumDrScore != null)?.albumDrScore ?? null;
      const storedRgGain = tracks.find((t) => t.rgAlbumGainDb != null)?.rgAlbumGainDb ?? null;
      const storedRgPeak = tracks.find((t) => t.rgAlbumPeak != null)?.rgAlbumPeak ?? null;

      const liveRg = aggregateAlbumReplayGain(
        trackRows.map((r) => ({
          lufsIntegrated: toNum(r['lufs_integrated']),
          rgTrackPeak: toNum(r['rg_track_peak']),
          durationMs: toNum(r['duration_ms']),
        })),
      );
      const albumDrScore = storedAlbumDr ?? computeAlbumDrScore(tracks.map((t) => t.drScore));
      const rgAlbumGainDb = storedRgGain ?? liveRg.rgAlbumGainDb;
      const rgAlbumPeak = storedRgPeak ?? liveRg.rgAlbumPeak;

      const lufsValues = tracks.map((t) => t.lufsIntegrated).filter((v): v is number => v != null);
      const avgLufsIntegrated =
        lufsValues.length > 0
          ? Math.round((lufsValues.reduce((a, b) => a + b, 0) / lufsValues.length) * 100) / 100
          : null;

      const tpValues = tracks.map((t) => t.truePeakDbtp).filter((v): v is number => v != null);
      const maxTruePeakDbtp = tpValues.length > 0 ? Math.max(...tpValues) : null;

      const ar = summarizeAccurateRip(ripLogs);

      // Album facts the Duplicate Quality Advisor compares beside the measurements
      const [facts] = (await pgSql`
        select la.title_guess as title, la.artist_guess as artist, la.release_group_id::text as release_group_id,
               r.track_count as expected_tracks, coalesce(la.preferred, false) as preferred,
               (la.dir_paths)[1] as folder,
               exists (
                 select 1 from local_tracks lt join files f on f.id = lt.audio_file_id
                  where lt.local_album_id = la.id and f.status = 'present' and f.has_embedded_art
                    and not exists (select 1 from file_deletions fd where fd.file_id = f.id)
               ) as has_embedded_art,
               -- the signed-in person's own plays only: another household
               -- member's listening is never read here (as listeningLedger)
               (select count(*)::int from player_plays pp
                 where pp.local_album_id = la.id and pp.user_id = ${request.user.id}::uuid and pp.heard) as play_count
          from local_albums la
          left join releases r on r.id = la.release_id
         where la.id = ${albumId}::uuid
      `) as unknown as Array<Record<string, unknown>>;

      // an audit or decode check of this album still queued or running: the
      // page keeps polling until both are done (the jobs write file by file)
      let measuring = false;
      try {
        const pending = (await pgSql`
          select 1 from pgboss.job
           where name in ('quality.audit', 'quality.integrity')
             and singleton_key in (${`quality.audit:album:${albumId}`}, ${`quality.integrity:album:${albumId}`})
             and state in ('created', 'retry', 'active')
           limit 1`) as unknown as unknown[];
        measuring = pending.length > 0;
      } catch {
        measuring = false; // no job queue schema yet (a fresh install before the worker started)
      }

      const response: AlbumIntegrityResponse = {
        albumId,
        measuring,
        ...(facts ? {
          album: {
            title: (facts['title'] as string | null) ?? null,
            artist: (facts['artist'] as string | null) ?? null,
            releaseGroupId: (facts['release_group_id'] as string | null) ?? null,
            expectedTracks: toNum(facts['expected_tracks']),
            hasEmbeddedArt: Boolean(facts['has_embedded_art']),
            playCount: Number(facts['play_count'] ?? 0),
            folder: (facts['folder'] as string | null) ?? null,
            preferred: Boolean(facts['preferred']),
          },
        } : {}),
        summary: {
          totalTracks: tracks.length,
          analyzedTracks,
          verifiedTracks,
          corruptTracks,
          suspectTranscodeTracks,
          albumDrScore,
          rgAlbumGainDb,
          rgAlbumPeak,
          avgLufsIntegrated,
          maxTruePeakDbtp,
          accurateRipStatus: ar.status,
          accurateRipConfidence: ar.confidence,
        },
        tracks,
        ripLogs,
      };

      return reply.send(response);
    },
  );

  /**
   * Serve compact 320x120 spectrogram PNG for a suspect-transcode file.
   * Enforces cross-library isolation (404) and safe image headers.
   */
  fastify.get(
    '/libraries/:libraryId/files/:fileId/spectrogram',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, fileId } = request.params as { libraryId: string; fileId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(fileId)) {
        throw new ApiError(404, 'Not Found', 'Spectrogram not found');
      }

      const pgSql = getSql();
      const [row] = (await pgSql`
        select faa.spectrogram_png
          from file_audio_analysis faa
          join files f on f.id = faa.file_id
         where faa.file_id = ${fileId}::uuid
           and faa.library_id = ${libraryId}::uuid
           and f.library_id = ${libraryId}::uuid
         limit 1
      `) as unknown as Array<{ spectrogram_png: Buffer | Uint8Array | null }>;

      if (!row?.spectrogram_png) {
        throw new ApiError(404, 'Not Found', 'Spectrogram not found');
      }

      const bytes = Buffer.from(row.spectrogram_png);
      if (bytes.byteLength < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
        throw new ApiError(404, 'Not Found', 'Spectrogram not found');
      }

      const etag = `"${createHash('sha256').update(bytes).digest('hex')}"`;
      reply
        .header('ETag', etag)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=86400');

      if (etagMatches(request.headers['if-none-match'], etag)) {
        return reply.status(304).send();
      }

      return reply.header('Content-Type', 'image/png').send(bytes);
    },
  );

  /**
   * Enqueue `quality.audit` (EBU R128 + DR14 + spectral cutoff) for an album,
   * single file, or library sweep.
   */
  fastify.post(
    '/libraries/:libraryId/integrity/audit',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId } = request.params as { libraryId: string };
      if (!UUID_RE.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');

      const parsed = triggerIntegrityAuditSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ApiError(400, 'Bad Request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid request');
      }
      const body = parsed.data;

      const db = getDb();
      const [lib] = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId)).limit(1);
      if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

      if (body.albumId) {
        const [album] = await db
          .select({ id: localAlbums.id })
          .from(localAlbums)
          .where(and(eq(localAlbums.id, body.albumId), eq(localAlbums.libraryId, libraryId)))
          .limit(1);
        if (!album) throw new ApiError(404, 'Not Found', 'Album not found');

        const jobId = await enqueue(
          'quality.audit',
          { libraryId, albumId: body.albumId, ...(body.force ? { force: true } : {}) },
          { singletonKey: `quality.audit:album:${body.albumId}` },
        );
        // Also parse any .log sidecars in this album's folder
        await enqueue(
          'riplog.parse',
          { libraryId, albumId: body.albumId },
          { singletonKey: `riplog:album:${body.albumId}` },
        ).catch(() => null);

        const resp: TriggerIntegrityResponse = { queued: true, scope: 'album', jobId };
        return reply.status(202).send(resp);
      }

      if (body.fileId) {
        const [file] = await db
          .select({ id: files.id })
          .from(files)
          .where(and(eq(files.id, body.fileId), eq(files.libraryId, libraryId)))
          .limit(1);
        if (!file) throw new ApiError(404, 'Not Found', 'File not found');

        const jobId = await enqueue(
          'quality.audit',
          { libraryId, fileId: body.fileId, ...(body.force ? { force: true } : {}) },
          { singletonKey: `quality.audit:file:${body.fileId}` },
        );
        const resp: TriggerIntegrityResponse = { queued: true, scope: 'file', jobId };
        return reply.status(202).send(resp);
      }

      const jobId = await enqueue(
        'quality.audit',
        { libraryId, sweep: true, ...(body.force ? { force: true } : {}) },
        { singletonKey: `quality.audit:sweep:${libraryId}` },
      );
      const resp: TriggerIntegrityResponse = { queued: true, scope: 'library', jobId };
      return reply.status(202).send(resp);
    },
  );

  /**
   * Enqueue `quality.integrity` (`flac -t` / `ffmpeg -f null`) for an album,
   * single file, or library sweep.
   */
  fastify.post(
    '/libraries/:libraryId/integrity/verify',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId } = request.params as { libraryId: string };
      if (!UUID_RE.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');

      const parsed = triggerIntegrityVerifySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ApiError(400, 'Bad Request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid request');
      }
      const body = parsed.data;

      const db = getDb();
      const [lib] = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId)).limit(1);
      if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

      if (body.albumId) {
        const [album] = await db
          .select({ id: localAlbums.id })
          .from(localAlbums)
          .where(and(eq(localAlbums.id, body.albumId), eq(localAlbums.libraryId, libraryId)))
          .limit(1);
        if (!album) throw new ApiError(404, 'Not Found', 'Album not found');

        const jobId = await enqueue(
          'quality.integrity',
          { libraryId, albumId: body.albumId, ...(body.force ? { force: true } : {}) },
          { singletonKey: `quality.integrity:album:${body.albumId}` },
        );
        const resp: TriggerIntegrityResponse = { queued: true, scope: 'album', jobId };
        return reply.status(202).send(resp);
      }

      if (body.fileId) {
        const [file] = await db
          .select({ id: files.id })
          .from(files)
          .where(and(eq(files.id, body.fileId), eq(files.libraryId, libraryId)))
          .limit(1);
        if (!file) throw new ApiError(404, 'Not Found', 'File not found');

        const jobId = await enqueue(
          'quality.integrity',
          { libraryId, fileId: body.fileId, ...(body.force ? { force: true } : {}) },
          { singletonKey: `quality.integrity:file:${body.fileId}` },
        );
        const resp: TriggerIntegrityResponse = { queued: true, scope: 'file', jobId };
        return reply.status(202).send(resp);
      }

      const jobId = await enqueue(
        'quality.integrity',
        {
          libraryId,
          sweep: true,
          ...(body.force ? { force: true } : {}),
          ...(body.limit != null ? { limit: body.limit } : {}),
        },
        { singletonKey: `quality.integrity:sweep:${libraryId}` },
      );
      const resp: TriggerIntegrityResponse = { queued: true, scope: 'library', jobId };
      return reply.status(202).send(resp);
    },
  );
}
