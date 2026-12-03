/**
 * Living Liner owned versions grouping & preferred-version toggle (Track 4 §3.6).
 *
 * Grouping key:
 * - Primary: `release_group_id` (joins all live non-ignored digital `local_albums`
 *   + listed physical `collection_items` sharing `(library_id, release_group_id)`).
 * - Fallback (when `release_group_id IS NULL` and `state != 'ignored'`):
 *   normalized `(tagave_display_artist(artist_guess), lower(trim(title_guess)))`.
 */
import { sql } from 'drizzle-orm';
import { albumLiveSql, fileDeletedSql, MC_COLLECTION_PROVIDER } from '@tagave/db';
import { physicalFormatLabel } from '@tagave/core';
import { displayArtistName, type OwnedDigitalVersion, type OwnedPhysicalVersion, type OwnedVersionsResponse } from '@tagave/shared';
import type { getDb } from '../db.js';
import { sourceLabel } from './physicalCollection.js';
import { ACCURATERIP_RANK, ripLogIdsByAlbum } from './ripLogs.js';

type Db = ReturnType<typeof getDb>;

const LIVE_ALBUM = sql.raw(albumLiveSql('la.id'));
const FILE_DELETED = sql.raw(fileDeletedSql('af.id'));

export interface AlbumVersionAnchor {
  id: string;
  libraryId: string;
  releaseGroupId: string | null;
  artistGuess: string | null;
  titleGuess: string | null;
  state: string;
}

function firstLabelInfo(rawLabels: unknown): { label: string | null; catalogNumber: string | null } {
  if (!Array.isArray(rawLabels) || rawLabels.length === 0) {
    return { label: null, catalogNumber: null };
  }
  const first = rawLabels[0] as Record<string, unknown> | undefined;
  const name = typeof first?.['name'] === 'string' && first['name'].trim() ? first['name'].trim() : null;
  const catno = typeof first?.['catalogNumber'] === 'string' && first['catalogNumber'].trim()
    ? first['catalogNumber'].trim()
    : typeof first?.['catno'] === 'string' && first['catno'].trim()
      ? first['catno'].trim()
      : null;
  return { label: name, catalogNumber: catno };
}

const AR_STATUSES = new Set(['verified', 'partial', 'mismatch', 'not_in_db', 'none']);

/** The quiet integrity badges of one digital copy; nothing at all before it was measured. */
function integrityBadges(r: { dr_score: number | null; suspect_tracks: number; accuraterip_status: string | null } | undefined): Pick<OwnedDigitalVersion, 'drScore' | 'accurateRipStatus' | 'suspectTracks'> {
  if (!r) return {};
  return {
    drScore: r.dr_score == null ? null : Number(r.dr_score),
    accurateRipStatus: r.accuraterip_status && AR_STATUSES.has(r.accuraterip_status) ? (r.accuraterip_status as OwnedDigitalVersion['accurateRipStatus']) : null,
    suspectTracks: Number(r.suspect_tracks ?? 0),
  };
}

export async function loadOwnedVersions(
  db: Db,
  anchor: AlbumVersionAnchor,
): Promise<OwnedVersionsResponse> {
  const { id: albumId, libraryId, releaseGroupId } = anchor;

  let digitalRows: Array<Record<string, unknown>> = [];
  if (releaseGroupId) {
    digitalRows = (await db.execute(sql`
      select la.id::text as id,
             la.title_guess,
             la.artist_guess,
             la.year_guess,
             la.formats,
             la.track_count,
             coalesce(la.preferred, false) as preferred,
             la.state,
             r.country,
             r.labels as release_labels,
             exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front') as has_art,
             coalesce(tech.all_lossless, false) as all_lossless,
             coalesce(tech.any_lossless, false) as any_lossless,
             coalesce(tech.deleted_tracks, 0)::int as deleted_tracks,
             tech.max_bit_depth,
             tech.max_sample_rate
        from local_albums la
        left join releases r on r.id = la.release_id
        left join lateral (
          select bool_and(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as all_lossless,
                 bool_or(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as any_lossless,
                 count(*) filter (where ${FILE_DELETED})::int as deleted_tracks,
                 max(af.bit_depth) filter (where not ${FILE_DELETED} and af.status = 'present') as max_bit_depth,
                 max(af.sample_rate) filter (where not ${FILE_DELETED} and af.status = 'present') as max_sample_rate
            from local_tracks lt
            join files af on af.id = lt.audio_file_id
           where lt.local_album_id = la.id
        ) tech on true
       where la.library_id = ${libraryId}::uuid
         and la.release_group_id = ${releaseGroupId}::uuid
         and ${LIVE_ALBUM}
         and (la.state <> 'ignored' or la.id = ${albumId}::uuid)
       order by coalesce(la.preferred, false) desc, la.year_guess asc nulls last, la.created_at asc, la.id asc
    `)) as unknown as Array<Record<string, unknown>>;
  } else if (anchor.state !== 'ignored' && anchor.titleGuess?.trim()) {
    digitalRows = (await db.execute(sql`
      select la.id::text as id,
             la.title_guess,
             la.artist_guess,
             la.year_guess,
             la.formats,
             la.track_count,
             coalesce(la.preferred, false) as preferred,
             la.state,
             r.country,
             r.labels as release_labels,
             exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front') as has_art,
             coalesce(tech.all_lossless, false) as all_lossless,
             coalesce(tech.any_lossless, false) as any_lossless,
             coalesce(tech.deleted_tracks, 0)::int as deleted_tracks,
             tech.max_bit_depth,
             tech.max_sample_rate
        from local_albums la
        left join releases r on r.id = la.release_id
        left join lateral (
          select bool_and(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as all_lossless,
                 bool_or(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as any_lossless,
                 count(*) filter (where ${FILE_DELETED})::int as deleted_tracks,
                 max(af.bit_depth) filter (where not ${FILE_DELETED} and af.status = 'present') as max_bit_depth,
                 max(af.sample_rate) filter (where not ${FILE_DELETED} and af.status = 'present') as max_sample_rate
            from local_tracks lt
            join files af on af.id = lt.audio_file_id
           where lt.local_album_id = la.id
        ) tech on true
       where la.library_id = ${libraryId}::uuid
         and la.release_group_id is null
         and ${LIVE_ALBUM}
         and la.state <> 'ignored'
         and tagave_display_artist(coalesce(la.artist_guess, '')) = tagave_display_artist(${anchor.artistGuess ?? ''}::text)
         and lower(trim(coalesce(la.title_guess, ''))) = lower(trim(${anchor.titleGuess}::text))
       order by coalesce(la.preferred, false) desc, la.year_guess asc nulls last, la.created_at asc, la.id asc
    `)) as unknown as Array<Record<string, unknown>>;
  } else {
    digitalRows = (await db.execute(sql`
      select la.id::text as id,
             la.title_guess,
             la.artist_guess,
             la.year_guess,
             la.formats,
             la.track_count,
             coalesce(la.preferred, false) as preferred,
             la.state,
             r.country,
             r.labels as release_labels,
             exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front') as has_art,
             coalesce(tech.all_lossless, false) as all_lossless,
             coalesce(tech.any_lossless, false) as any_lossless,
             coalesce(tech.deleted_tracks, 0)::int as deleted_tracks,
             tech.max_bit_depth,
             tech.max_sample_rate
        from local_albums la
        left join releases r on r.id = la.release_id
        left join lateral (
          select bool_and(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as all_lossless,
                 bool_or(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as any_lossless,
                 count(*) filter (where ${FILE_DELETED})::int as deleted_tracks,
                 max(af.bit_depth) filter (where not ${FILE_DELETED} and af.status = 'present') as max_bit_depth,
                 max(af.sample_rate) filter (where not ${FILE_DELETED} and af.status = 'present') as max_sample_rate
            from local_tracks lt
            join files af on af.id = lt.audio_file_id
           where lt.local_album_id = la.id
        ) tech on true
       where la.id = ${albumId}::uuid and la.library_id = ${libraryId}::uuid
    `)) as unknown as Array<Record<string, unknown>>;
  }

  const digitalIds = digitalRows.map((r) => String(r['id']));
  // Track 4 §4.1 quiet badges: album DR14, the AccurateRip verdict and
  // suspect transcodes per copy, once quality.audit and riplog.parse ran.
  // Same rules as GET …/integrity: only present files not marked for
  // deletion count, and a mismatch on any disc outranks a verified one.
  const integrityRows = digitalIds.length === 0 ? [] : (await db.execute(sql`
    select la.id::text as id,
           (select coalesce(max(faa.album_dr_score), round(avg(faa.dr_score)))::int
              from local_tracks lt
              join files af on af.id = lt.audio_file_id and af.status = 'present' and not ${FILE_DELETED}
              join file_audio_analysis faa on faa.file_id = af.id
             where lt.local_album_id = la.id) as dr_score,
           (select count(distinct af.id)::int
              from local_tracks lt
              join files af on af.id = lt.audio_file_id and af.status = 'present' and not ${FILE_DELETED}
              join file_audio_analysis faa on faa.file_id = af.id
             where lt.local_album_id = la.id and faa.transcode_verdict = 'suspect') as suspect_tracks,
           null::text as accuraterip_status
      from local_albums la
     where la.id in (${sql.join(digitalIds.map((id) => sql`${id}::uuid`), sql`, `)})
  `)) as unknown as Array<{ id: string; dr_score: number | null; suspect_tracks: number; accuraterip_status: string | null }>;
  // the AccurateRip verdict from the same logs GET …/integrity reads, worst first
  const logsByAlbum = await ripLogIdsByAlbum(db, libraryId, digitalIds);
  const allLogIds = [...new Set([...logsByAlbum.values()].flat())];
  const logStatus = new Map(allLogIds.length === 0 ? [] : ((await db.execute(sql`
    select sidecar_file_id::text as id, accuraterip_status as status from sidecar_rip_logs
     where sidecar_file_id in (${sql.join(allLogIds.map((id) => sql`${id}::uuid`), sql`, `)})
  `)) as unknown as Array<{ id: string; status: string | null }>).map((r) => [r.id, r.status]));
  for (const r of integrityRows) {
    let best: string | null = null;
    for (const id of logsByAlbum.get(r.id) ?? []) {
      const st = logStatus.get(id);
      if (st && (ACCURATERIP_RANK[st] ?? 0) > (best ? ACCURATERIP_RANK[best] ?? 0 : 0)) best = st;
    }
    r.accuraterip_status = best;
  }
  const integrityById = new Map(integrityRows.map((r) => [r.id, r]));
  const physicalRows = (await db.execute(sql`
    select ci.id::text as id,
           ci.folder_name,
           ci.media_condition,
           ci.sleeve_condition,
           ci.rating,
           ci.formats,
           ci.basic_info,
           ci.discogs_release_id,
           r.labels as release_labels,
           collection_source_relayed(ci.collection_source_id) as relayed,
           (select s.username from collection_sources s where s.id = ci.collection_source_id) as service
      from collection_items ci
      left join releases r on r.id = ci.release_id
     where ci.library_id = ${libraryId}::uuid
       and ci.removed_at is null
       and ci.push_state is distinct from 'removing'
       and collection_item_listed(ci)
       and (
         ${releaseGroupId ? sql`ci.release_group_id = ${releaseGroupId}::uuid or ` : sql``}
         ${digitalIds.length > 0
           ? sql`ci.local_album_id in (${sql.join(digitalIds.map((id) => sql`${id}::uuid`), sql`, `)})`
           : sql`ci.local_album_id = ${albumId}::uuid`}
       )
     order by ci.date_added desc nulls last, ci.created_at desc
  `)) as unknown as Array<Record<string, unknown>>;

  const digital: OwnedDigitalVersion[] = digitalRows.map((r) => {
    const id = String(r['id']);
    const lbl = firstLabelInfo(r['release_labels']);
    const allLossless = Boolean(r['all_lossless']);
    const anyLossless = Boolean(r['any_lossless']);
    return {
      id,
      title: String(r['title_guess'] ?? 'Unknown Album'),
      artistCredit: displayArtistName(r['artist_guess'] as string | null) ?? 'Unknown Artist',
      year: r['year_guess'] != null ? Number(r['year_guess']) : null,
      country: typeof r['country'] === 'string' && r['country'] ? r['country'] : null,
      formats: Array.isArray(r['formats']) ? (r['formats'] as string[]) : [],
      bitDepth: r['max_bit_depth'] != null ? Number(r['max_bit_depth']) : null,
      sampleRate: r['max_sample_rate'] != null ? Number(r['max_sample_rate']) : null,
      isLossless: allLossless,
      isMixed: anyLossless && !allLossless,
      trackCount: Math.max(0, Number(r['track_count'] ?? 0) - Number(r['deleted_tracks'] ?? 0)),
      preferred: Boolean(r['preferred']),
      state: String(r['state'] ?? 'pending'),
      label: lbl.label,
      catalogNumber: lbl.catalogNumber,
      coverUrl: r['has_art'] ? `/api/v1/images/album/${id}` : null,
      isCurrent: id === albumId,
      ...integrityBadges(integrityById.get(id)),
    };
  });

  const physical: OwnedPhysicalVersion[] = physicalRows.map((r) => {
    const basicInfo = (r['basic_info'] as Record<string, unknown> | null) ?? null;
    const lbl = firstLabelInfo(r['release_labels'] ?? basicInfo?.['labels']);
    return {
      id: String(r['id']),
      folder: r['relayed']
        ? sourceLabel(MC_COLLECTION_PROVIDER, (r['service'] as string | null) ?? null)
        : String(r['folder_name'] ?? 'All'),
      format: physicalFormatLabel(r['formats']) ?? physicalFormatLabel(basicInfo?.['formats']) ?? null,
      mediaCondition: typeof r['media_condition'] === 'string' && r['media_condition'] ? r['media_condition'] : null,
      sleeveCondition: typeof r['sleeve_condition'] === 'string' && r['sleeve_condition'] ? r['sleeve_condition'] : null,
      rating: typeof r['rating'] === 'number' && r['rating'] > 0 ? r['rating'] : null,
      discogsReleaseId: r['discogs_release_id'] != null ? Number(r['discogs_release_id']) : null,
      label: lbl.label,
      catalogNumber: lbl.catalogNumber,
    };
  });

  return {
    digital,
    physical,
    totalCount: digital.length + physical.length,
  };
}
