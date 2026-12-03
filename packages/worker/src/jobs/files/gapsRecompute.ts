import { sql as dsql } from 'drizzle-orm';
import { lintAlbum } from '@tagave/core';
import { rawTracksForLint } from '../../lib/canonicalTags.js';
import type { WorkerContext } from '../../lib/context.js';
import { recomputeMissingAlbumGaps } from '../../lib/missingAlbumGaps.js';
import { keepDecisionOnConflict } from '../../lib/gapUpsert.js';
import { reportProgress } from '../identify/progress.js';
import { albumLiveSql, recomputeAlbumGaps } from '@tagave/db';

export interface GapsRecomputeJobData {
  libraryId: string;
  /**
   * Only these albums: the ones an operation touched (a tag plan, a move, a
   * merge, a rescan …). Their album-level gaps and quality flags are
   * recomputed; the library-wide missing-albums pass is left to the nightly
   * unscoped run.
   */
  albumIds?: string[];
  /**
   * Only the album-level gaps (incomplete, duplicate, one file, gone), for
   * the whole library: the worker's boot sweep (rr85). Cheap SQL that puts
   * right what an operation left stale before albums changed rechecked their
   * gaps, without waiting for the nightly run.
   */
  albumGapsOnly?: boolean;
}

/**
 * spec GAP-1/4/5. Recomputes gap rows set-based in SQL; the natural key
 * (library, kind, subject_type, subject_id, flag) lets each run upsert while
 * dismissed rows and tasks keep their state (keepDecisionOnConflict). Gaps
 * whose condition no longer holds are marked resolved — a task included: it
 * keeps accepted_at, so the Tasks list shows it crossed out as done.
 */
export async function gapsRecomputeJob(ctx: WorkerContext, data: GapsRecomputeJobData): Promise<void> {
  const lib = data.libraryId;
  const started = Date.now();

  const scoped = data.albumIds !== undefined;
  const albumScope = data.albumIds ?? [];

  // --- GAP-1/4 and whole album in one file (0078): incomplete albums,
  // duplicates, one-file albums, and the gaps of albums that are gone. One
  // definition shared with the api, which runs it for the albums an
  // operation touched in the same request (@tagave/db › recomputeAlbumGaps).
  await recomputeAlbumGaps(ctx.sql, lib, scoped ? albumScope : null);
  if (data.albumGapsOnly && !scoped) {
    await reportProgress(ctx, null, { libraryId: lib, type: 'gaps.recompute', state: 'completed', message: 'album gaps rechecked' });
    ctx.logger.info({ libraryId: lib, elapsedMs: Date.now() - started }, 'album gaps rechecked');
    return;
  }

  // --- GAP-2: missing albums per followed artist (release groups not owned
  // locally, filtered by the artist's follow rules). Shared with artist.refresh,
  // which runs the same pass scoped to the refreshed artist.
  if (!scoped) await recomputeMissingAlbumGaps(ctx, lib);

  // --- GAP-5: quality flags per album, one row per (album, flag) (0032), so
  // each flag can be hidden or taken on as a task on its own
  // Mark-and-sweep: pre-mark every live quality row, let the upsert clear the
  // mark on rows still flagged, then resolve whatever stayed marked. (A
  // condition-recheck here would have to mirror every flag; a stale mirror
  // wrongly resolved lowBitrate-only rows on the first run.)

  // Fetch library settings to get lint rule toggles
  const libSettings = await ctx.sql`
    select settings from libraries where id = ${lib}` as unknown as Array<{ settings: string | null }>;

  const settingsObj = libSettings?.[0]?.settings
    ? (typeof libSettings[0].settings === 'string' ? JSON.parse(libSettings[0].settings) : libSettings[0].settings)
    : {};
  const lintRulesToggle = (settingsObj as Record<string, any>)['lintRules'] ?? {
    inconsistentAlbumFields: true,
    missingMbIds: true,
    trackNumberIssues: true,
    titleCaseAnomalies: true,
    emptyRequiredFields: true,
    discNumberGaps: true,
    noEmbeddedArt: true,
  };

  // Fetch all live albums and their audio quality info in one aggregated CTE
  // instead of 4 lateral joins + correlated EXISTS per album (O-02/O-03).
  const albumQualityRows = await ctx.sql`
    with album_files as (
      select lt.local_album_id,
             count(*) filter (where af.status = 'error') as err_n,
             count(distinct af.lossless) filter (where af.lossless is not null) as loss_kinds,
             count(*) filter (where af.lossless = false and af.bitrate_kbps < 192) as lowbr_n,
             count(*) as track_n,
             count(*) filter (where lt.origin = 'cue'
                                 or nullif(btrim(af.tags_raw->'common'->>'album'), '') is not null) as tagged_n,
             bool_or(af.has_embedded_art) as has_embedded_art,
             -- file-level measurements: a cue-sheet image backs many tracks and counts once
             count(distinct af.id) filter (where faa.transcode_verdict = 'suspect') as suspect_transcode_n,
             count(distinct af.id) filter (where faa.integrity_status in ('corrupt', 'truncated')) as corrupt_audio_n
        from local_tracks lt
        join files af on af.id = lt.audio_file_id
        join local_albums la2 on la2.id = lt.local_album_id
        left join file_audio_analysis faa on faa.file_id = af.id
       where la2.library_id = ${lib}
         and la2.state not in ('ignored')
         and (${!scoped} or la2.id = any(${albumScope}::uuid[]))
       group by lt.local_album_id
    )
    select la.id::text as id,
           jsonb_strip_nulls(jsonb_build_object(
             'noCover', case when not exists (
               select 1 from images i where i.local_album_id = la.id and i.kind = 'front'
             ) then true else null end,
             'parseErrors', nullif(coalesce(af.err_n, 0), 0),
             'mixedLossless', case when coalesce(af.loss_kinds, 0) = 2 then true else null end,
             'lowBitrate', nullif(coalesce(af.lowbr_n, 0), 0),
             -- a folder of files without album tags, titled after the folder
             -- (cluster.dir; QA 2026-10-26 Q-05)
             'noAlbumTags', case when coalesce(af.track_n, 0) > 0 and coalesce(af.tagged_n, 0) = 0 then true else null end,
             -- Track 4 §4.1: Audiophile Integrity & Mastering Lab quality flags
             'suspect_transcode', nullif(coalesce(af.suspect_transcode_n, 0), 0),
             'corrupt_audio', nullif(coalesce(af.corrupt_audio_n, 0), 0)
           )) as audio_flags,
           -- the files' own pictures (scan.parse), not the stored front cover:
           -- an album with art in its files but no cover fetched yet is not
           -- "No embedded art" (QA 2026-10-26 Q-19)
           coalesce(af.has_embedded_art, false) as has_embedded_art
      from local_albums la
      left join album_files af on af.local_album_id = la.id
     where la.library_id = ${lib} and la.state not in ('ignored')
       and (${!scoped} or la.id = any(${albumScope}::uuid[]))
       and ${ctx.sql.unsafe(albumLiveSql('la.id'))}
  ` as unknown as Array<{ id: string; audio_flags: Record<string, unknown>; has_embedded_art: boolean }>;

  // Process albums in chunks of 250: 1 bulk tags_raw fetch + 1 transactional bulk upsert & sweep per chunk.
  // Never pre-stamps resolved_at across the whole library up front, so a mid-run crash leaves unvisited albums intact.
  const GAPS_CHUNK_SIZE = 250;
  const processedAlbumIds: string[] = [];

  for (let start = 0; start < albumQualityRows.length; start += GAPS_CHUNK_SIZE) {
    const chunk = albumQualityRows.slice(start, start + GAPS_CHUNK_SIZE);
    const chunkIds = chunk.map((r) => r.id);
    processedAlbumIds.push(...chunkIds);

    const trackRows = await ctx.sql`
      select lt.local_album_id::text as album_id, af.tags_raw
        from local_tracks lt
        join files af on af.id = lt.audio_file_id
       where lt.local_album_id = any(${chunkIds}::uuid[])
       order by lt.local_album_id, coalesce(lt.disc_no, 1), coalesce(lt.track_no, 0)
    ` as unknown as Array<{ album_id: string; tags_raw: Record<string, unknown> | null }>;

    const tracksByAlbum = new Map<string, Array<Record<string, unknown> | null>>();
    for (const tr of trackRows) {
      let list = tracksByAlbum.get(tr.album_id);
      if (!list) tracksByAlbum.set(tr.album_id, (list = []));
      list.push(tr.tags_raw);
    }

    const upsertSubjectIds: string[] = [];
    const upsertFlags: string[] = [];
    const upsertDetails: string[] = [];

    for (const row of chunk) {
      const albumId = row.id;
      const audioFlags = row.audio_flags || {};
      const albumTracks = tracksByAlbum.get(albumId) ?? [];

      let tagFlagsObj: Record<string, unknown> = {};
      if (albumTracks.length > 0) {
        const rawTracks = rawTracksForLint(albumTracks.map((tr) => tr ?? {}))
          .filter((t) => Object.keys(t).length > 0);
        if (rawTracks.length > 0) {
          const lintFlags = lintAlbum(rawTracks, lintRulesToggle, row.has_embedded_art);
          for (const flag of lintFlags) {
            tagFlagsObj[flag.rule] = flag.details ?? true;
          }
        }
      }

      const allFlags = { ...audioFlags, ...tagFlagsObj };
      for (const [flagKey, flagVal] of Object.entries(allFlags)) {
        upsertSubjectIds.push(albumId);
        upsertFlags.push(flagKey);
        upsertDetails.push(JSON.stringify({ flags: { [flagKey]: flagVal } }));
      }
    }

    await ctx.sql.begin(async (tx) => {
      await tx`
        update gaps set resolved_at = now()
         where library_id = ${lib} and kind = 'quality' and state != 'resolved'
           and subject_id = any(${chunkIds}::uuid[])`;

      if (upsertSubjectIds.length > 0) {
        await tx`
          insert into gaps (library_id, kind, subject_type, subject_id, details, state, flag)
          select ${lib}, 'quality', 'local_album', u.subject_id, u.details, 'open', u.flag
            from unnest(${upsertSubjectIds}::uuid[], ${upsertFlags}::text[], ${upsertDetails}::jsonb[])
                 as u(subject_id, flag, details)
          ${keepDecisionOnConflict(ctx.sql)}`;
      }

      await tx`
        update gaps set state = 'resolved'
         where library_id = ${lib} and kind = 'quality' and state != 'resolved'
           and resolved_at is not null
           and subject_id = any(${chunkIds}::uuid[])`;
    });
  }

  // Resolve any lingering live quality gaps for albums in scope that are no longer live/eligible (e.g. ignored or deleted)
  if (scoped) {
    const processedSet = new Set(processedAlbumIds);
    const remaining = albumScope.filter((id) => !processedSet.has(id));
    if (remaining.length > 0) {
      await ctx.sql`
        update gaps set state = 'resolved', resolved_at = coalesce(resolved_at, now())
         where library_id = ${lib} and kind = 'quality' and state != 'resolved'
           and subject_id = any(${remaining}::uuid[])`;
    }
  } else {
    await ctx.sql`
      update gaps set state = 'resolved', resolved_at = coalesce(resolved_at, now())
       where library_id = ${lib} and kind = 'quality' and state != 'resolved'
         and not (subject_id = any(${processedAlbumIds}::uuid[]))`;
  }

  const counts = await ctx.sql`
    select kind, count(*) filter (where state = 'open') as open
    from gaps where library_id = ${lib} group by kind` as unknown as { kind: string; open: string }[];

  await reportProgress(ctx, null, {
    libraryId: lib,
    type: 'gaps.recompute',
    state: 'completed',
    message: counts.map((c) => `${c.kind}:${c.open}`).join(' '),
  });
  ctx.logger.info({ libraryId: lib, counts, elapsedMs: Date.now() - started }, 'gaps recomputed');
}
