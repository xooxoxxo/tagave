import { albumLiveSql, fetchArtistRows } from '@tagave/db';
import { artistListPositions } from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';

export interface FilterCountsRefreshJobData {
  /** one library, or every library when absent (the every-minute schedule) */
  libraryId?: string;
  /** rebuild even when nothing changed since the last build */
  force?: boolean;
}

/** A build older than this is redone even without a detected change (belt and braces). */
const MAX_AGE_MS = 10 * 60_000;

/**
 * XO-363 (job facets.refresh): maintains album_filter_counts for a library inside
 * one transaction (readers see the old rows or the new rows, never a mix).
 *
 * Uses incremental delta upserts when only album/gap/collection timestamps moved
 * since the last build (O-03/O-09), falling back to a full rebuild on force,
 * dirty_at stamps, first run, or MAX_AGE_MS expiry.
 */
export async function filterCountsRefreshJob(ctx: WorkerContext, data: FilterCountsRefreshJobData): Promise<void> {
  const libraries = data.libraryId
    ? [data.libraryId]
    : ((await ctx.sql`select id from libraries`) as unknown as Array<{ id: string }>).map((r) => r.id);
  for (const libraryId of libraries) {
    const result = await refreshFilterCounts(ctx, libraryId, data.force ?? false);
    if (result.skipped) ctx.logger.debug({ libraryId }, 'facets.refresh: up to date');
    else ctx.logger.info({ libraryId, mode: result.mode, albums: result.albums, artists: result.artists, ms: result.ms }, 'facets.refresh: rebuilt');
  }
}

export async function refreshFilterCounts(
  ctx: WorkerContext,
  libraryId: string,
  force: boolean,
): Promise<{ skipped: boolean; mode?: 'full' | 'delta'; albums?: number; artists?: number; ms?: number }> {
  const [st] = (await ctx.sql`
    select fs.computed_at, fs.dirty_at, fs.artists_at,
           (select max(updated_at) from local_albums where library_id = ${libraryId}) as albums_changed,
           (select greatest(max(first_seen_at), max(resolved_at)) from gaps where library_id = ${libraryId}) as gaps_changed,
           (select greatest(max(created_at), max(removed_at), max(mapped_at)) from collection_items where library_id = ${libraryId}) as collection_changed
    from (select 1) x
    left join filter_rail_state fs on fs.library_id = ${libraryId}`) as unknown as Array<{
    computed_at: Date | string | null; dirty_at: Date | string | null; artists_at: Date | string | null;
    albums_changed: Date | string | null; gaps_changed: Date | string | null; collection_changed: Date | string | null;
  }>;
  // drizzle's driver swaps the timestamp parsers on the shared client, so raw
  // queries hand these back as strings
  const toDate = (v: Date | string | null | undefined): Date | null => (v ? new Date(v) : null);
  const computedAt = toDate(st?.computed_at);
  const dirtyAt = toDate(st?.dirty_at);
  const artistsAt = toDate(st?.artists_at);
  const albumsChanged = toDate(st?.albums_changed);
  const gapsChanged = toDate(st?.gaps_changed);
  const collectionChanged = toDate(st?.collection_changed);

  const changed = [dirtyAt, albumsChanged, gapsChanged, collectionChanged]
    .filter((d): d is Date => d !== null);
  const stale = force || !computedAt || !artistsAt
    || changed.some((d) => d.getTime() > computedAt.getTime())
    || Date.now() - computedAt.getTime() > MAX_AGE_MS;
  if (!stale) return { skipped: true };

  // Full rebuild when forced, first run, dirty_at stamped (cross-cutting changes),
  // or periodic belt-and-braces expiry; otherwise incremental delta upsert.
  const fullRebuild = force || !computedAt || !artistsAt
    || (dirtyAt !== null && dirtyAt.getTime() > computedAt.getTime())
    || Date.now() - computedAt.getTime() > MAX_AGE_MS;

  const started = Date.now();
  let albums = 0;

  await ctx.sql.begin(async (tx) => {
    if (fullRebuild) {
      await tx`delete from album_filter_counts where library_id = ${libraryId}`;
      const inserted = await tx`
        insert into album_filter_counts (
          album_id, library_id, release_group_id, state, format, containers, decade, labels, genres, gap_kinds, owned, decided,
          year_guess, country, primary_type, secondary_types, max_bit_depth, max_sample_rate, is_hi_res, is_dsd
        )
        select la.id, la.library_id, la.release_group_id, la.state,
               case when f.has_lossless and not coalesce(f.has_lossy, false) then 'lossless'
                    when f.has_lossless then 'mixed'
                    else 'lossy' end,
               coalesce(la.formats, '{}'),
               -- tag garbage produces years like 1000 or 11289299; the rail lists 1900–2100 only
               case when la.year_guess between 1900 and 2100 then (la.year_guess / 10) * 10 end,
               coalesce(lb.labels, '{}'),
               coalesce(g.genres, '{}'),
               coalesce(gp.kinds, '{}'),
               exists (select 1 from collection_items ci where ci.library_id = la.library_id and ci.removed_at is null and ci.push_state is distinct from 'removing'
                         and (ci.release_group_id = la.release_group_id or ci.local_album_id = la.id) and collection_item_shown(ci)),
               coalesce(dec.decided, '{}'),
               case when la.year_guess between 1900 and 2100 then la.year_guess end,
               case when rel.country ~ '^[A-Za-z]{2}$' then upper(rel.country) end,
               rg.primary_type,
               coalesce((
                 select array_agg(distinct s)
                 from unnest(
                   coalesce(rg.secondary_types, '{}'::text[])
                   || case when rel.status = 'Bootleg' then array['Bootleg']::text[] else '{}'::text[] end
                 ) as s
               ), '{}'::text[]),
               f.max_bit_depth,
               f.max_sample_rate,
               coalesce(f.is_hi_res, false),
               coalesce(f.is_dsd, false)
        from local_albums la
        left join release_groups rg on rg.id = la.release_group_id
        left join releases rel on rel.id = la.release_id
        left join lateral (
          -- a track whose losslessness is unknown counts as lossy, as the format filter does;
          -- resolution / bit depth / sample rate / DSD follow Track 4 §2.2 over present files
          select bool_or(af.lossless is true) as has_lossless,
                 bool_or(not coalesce(af.lossless, false)) as has_lossy,
                 max(af.bit_depth) filter (where af.status = 'present')::smallint as max_bit_depth,
                 max(af.sample_rate) filter (where af.status = 'present')::integer as max_sample_rate,
                 coalesce(bool_or(
                   lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                   or lower(coalesce(af.container, '')) in ('dsf', 'dff')
                 ) filter (where af.status = 'present'), false) as is_dsd,
                 coalesce(bool_or(
                   (coalesce(af.lossless, false) and (coalesce(af.bit_depth, 0) >= 24 or coalesce(af.sample_rate, 0) > 48000))
                   or lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                   or lower(coalesce(af.container, '')) in ('dsf', 'dff')
                 ) filter (where af.status = 'present'), false) as is_hi_res
          from local_tracks lt join files af on af.id = lt.audio_file_id
          where lt.local_album_id = la.id) f on true
        left join lateral (
          select array_agg(l->>'name') as labels
          from releases r cross join lateral jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) l
          where r.id = la.release_id and l->>'name' is not null) lb on true
        left join lateral (
          select array_agg(distinct et.tag) as genres from entity_tags et
          where et.kind in ('genre', 'style') and et.entity_id in (la.release_group_id, la.release_id)) g on true
        left join lateral (
          select array_agg(distinct gg.kind) as kinds from gaps gg
          where gg.state = 'open' and gg.subject_id in (la.id, la.release_group_id)) gp on true
        left join lateral (
          select array_remove(array[
            case when bool_or(am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'auto-accept:%') then 'auto_strong' end,
            case when bool_or(am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'chip-rule%') then 'chip_rule' end,
            case when bool_or(am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'first-candidate%') then 'first_candidate' end,
            case when bool_or(am.decided_by = 'user' and am.reason not like 'manual MBID%') then 'by_me' end,
            case when bool_or(am.decided_kind <> 'model' and am.reason like 'manual MBID%') then 'manual_mbid' end,
            case when bool_or(am.decided_kind = 'model') then 'model' end
          ]::text[], null) as decided
          from album_matches am
          where am.local_album_id = la.id and am.status in ('auto', 'confirmed')) dec on true
        -- an album whose every song is deleted (0073) is out of the library
        where la.library_id = ${libraryId} and ${tx.unsafe(albumLiveSql('la.id'))}`;
      albums = inserted.count;
    } else {
      // Incremental delta path: remove rows for deleted/non-live albums and upsert only changed albums
      const since = computedAt!.toISOString();
      await tx`
        delete from album_filter_counts afc
         where afc.library_id = ${libraryId}
           and not exists (
             select 1 from local_albums la
              where la.id = afc.album_id and la.library_id = ${libraryId} and ${tx.unsafe(albumLiveSql('la.id'))}
           )`;

      await tx`
        with affected as (
          select la.id from local_albums la
           where la.library_id = ${libraryId} and la.updated_at > ${since}::timestamptz
          union
          select la.id from local_albums la
            join gaps gg on gg.library_id = la.library_id and gg.subject_id in (la.id, la.release_group_id)
           where la.library_id = ${libraryId}
             and (gg.first_seen_at > ${since}::timestamptz or gg.resolved_at > ${since}::timestamptz)
          union
          select la.id from local_albums la
            join collection_items ci on ci.library_id = la.library_id
             and (ci.local_album_id = la.id or ci.release_group_id = la.release_group_id)
           where la.library_id = ${libraryId}
             and (ci.created_at > ${since}::timestamptz or ci.removed_at > ${since}::timestamptz or ci.mapped_at > ${since}::timestamptz)
        )
        insert into album_filter_counts (
          album_id, library_id, release_group_id, state, format, containers, decade, labels, genres, gap_kinds, owned, decided,
          year_guess, country, primary_type, secondary_types, max_bit_depth, max_sample_rate, is_hi_res, is_dsd
        )
        select la.id, la.library_id, la.release_group_id, la.state,
               case when f.has_lossless and not coalesce(f.has_lossy, false) then 'lossless'
                    when f.has_lossless then 'mixed'
                    else 'lossy' end,
               coalesce(la.formats, '{}'),
               case when la.year_guess between 1900 and 2100 then (la.year_guess / 10) * 10 end,
               coalesce(lb.labels, '{}'),
               coalesce(g.genres, '{}'),
               coalesce(gp.kinds, '{}'),
               exists (select 1 from collection_items ci where ci.library_id = la.library_id and ci.removed_at is null and ci.push_state is distinct from 'removing'
                         and (ci.release_group_id = la.release_group_id or ci.local_album_id = la.id) and collection_item_shown(ci)),
               coalesce(dec.decided, '{}'),
               case when la.year_guess between 1900 and 2100 then la.year_guess end,
               case when rel.country ~ '^[A-Za-z]{2}$' then upper(rel.country) end,
               rg.primary_type,
               coalesce((
                 select array_agg(distinct s)
                 from unnest(
                   coalesce(rg.secondary_types, '{}'::text[])
                   || case when rel.status = 'Bootleg' then array['Bootleg']::text[] else '{}'::text[] end
                 ) as s
               ), '{}'::text[]),
               f.max_bit_depth,
               f.max_sample_rate,
               coalesce(f.is_hi_res, false),
               coalesce(f.is_dsd, false)
        from affected a
        join local_albums la on la.id = a.id
        left join release_groups rg on rg.id = la.release_group_id
        left join releases rel on rel.id = la.release_id
        left join lateral (
          select bool_or(af.lossless is true) as has_lossless,
                 bool_or(not coalesce(af.lossless, false)) as has_lossy,
                 max(af.bit_depth) filter (where af.status = 'present')::smallint as max_bit_depth,
                 max(af.sample_rate) filter (where af.status = 'present')::integer as max_sample_rate,
                 coalesce(bool_or(
                   lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                   or lower(coalesce(af.container, '')) in ('dsf', 'dff')
                 ) filter (where af.status = 'present'), false) as is_dsd,
                 coalesce(bool_or(
                   (coalesce(af.lossless, false) and (coalesce(af.bit_depth, 0) >= 24 or coalesce(af.sample_rate, 0) > 48000))
                   or lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                   or lower(coalesce(af.container, '')) in ('dsf', 'dff')
                 ) filter (where af.status = 'present'), false) as is_hi_res
          from local_tracks lt join files af on af.id = lt.audio_file_id
          where lt.local_album_id = la.id) f on true
        left join lateral (
          select array_agg(l->>'name') as labels
          from releases r cross join lateral jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) l
          where r.id = la.release_id and l->>'name' is not null) lb on true
        left join lateral (
          select array_agg(distinct et.tag) as genres from entity_tags et
          where et.kind in ('genre', 'style') and et.entity_id in (la.release_group_id, la.release_id)) g on true
        left join lateral (
          select array_agg(distinct gg.kind) as kinds from gaps gg
          where gg.state = 'open' and gg.subject_id in (la.id, la.release_group_id)) gp on true
        left join lateral (
          select array_remove(array[
            case when bool_or(am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'auto-accept:%') then 'auto_strong' end,
            case when bool_or(am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'chip-rule%') then 'chip_rule' end,
            case when bool_or(am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'first-candidate%') then 'first_candidate' end,
            case when bool_or(am.decided_by = 'user' and am.reason not like 'manual MBID%') then 'by_me' end,
            case when bool_or(am.decided_kind <> 'model' and am.reason like 'manual MBID%') then 'manual_mbid' end,
            case when bool_or(am.decided_kind = 'model') then 'model' end
          ]::text[], null) as decided
          from album_matches am
          where am.local_album_id = la.id and am.status in ('auto', 'confirmed')) dec on true
        where la.library_id = ${libraryId} and ${tx.unsafe(albumLiveSql('la.id'))}
        on conflict (album_id) do update set
          release_group_id = excluded.release_group_id,
          state = excluded.state,
          format = excluded.format,
          containers = excluded.containers,
          decade = excluded.decade,
          labels = excluded.labels,
          genres = excluded.genres,
          gap_kinds = excluded.gap_kinds,
          owned = excluded.owned,
          decided = excluded.decided,
          year_guess = excluded.year_guess,
          country = excluded.country,
          primary_type = excluded.primary_type,
          secondary_types = excluded.secondary_types,
          max_bit_depth = excluded.max_bit_depth,
          max_sample_rate = excluded.max_sample_rate,
          is_hi_res = excluded.is_hi_res,
          is_dsd = excluded.is_dsd`;

      const [countRow] = (await tx`select count(*)::int as n from album_filter_counts where library_id = ${libraryId}`) as unknown as Array<{ n: number }>;
      albums = countRow?.n ?? 0;
    }

    await tx`
      insert into filter_rail_state (library_id, computed_at, album_count, duration_ms)
      values (${libraryId}, now(), ${albums}, ${Date.now() - started})
      on conflict (library_id) do update
        set computed_at = excluded.computed_at, album_count = excluded.album_count, duration_ms = excluded.duration_ms`;
  });

  const artistsStale = fullRebuild
    || !artistsAt
    || (albumsChanged !== null && albumsChanged.getTime() > artistsAt.getTime())
    || (dirtyAt !== null && dirtyAt.getTime() > artistsAt.getTime());
  const artists = artistsStale ? await refreshArtistList(ctx, libraryId) : undefined;
  return {
    skipped: false,
    mode: fullRebuild ? 'full' : 'delta',
    albums,
    ...(artists !== undefined ? { artists } : {}),
    ms: Date.now() - started,
  };
}

/**
 * Rebuilds artist_list (migration 0035) for a library: the artists page rows,
 * aggregated once here and stored with their position under each sort, so
 * the API pages them with an index range instead of re-aggregating ~14.5k
 * artists per request. Readers see the old list or the new one, never a mix.
 */
export async function refreshArtistList(ctx: WorkerContext, libraryId: string): Promise<number> {
  const positioned = artistListPositions(await fetchArtistRows(ctx.db, libraryId, ''));
  const rows = positioned.map((p) => ({
    library_id: libraryId,
    pos_name: p.posName,
    pos_albums: p.posAlbums,
    pos_recent: p.posRecent,
    artist_id: p.row.id,
    name: p.row.name,
    sort_name: p.row.sortName,
    resolved: p.row.resolved,
    album_count: p.row.albumCount,
    track_count: p.row.trackCount,
    year_from: p.row.yearFrom,
    year_to: p.row.yearTo,
    added_at: p.row.addedAt,
    group_key: p.group,
  }));
  await ctx.sql.begin(async (tx) => {
    await tx`delete from artist_list where library_id = ${libraryId}`;
    for (let i = 0; i < rows.length; i += 1000) {
      await tx`insert into artist_list ${tx(rows.slice(i, i + 1000))}`;
    }
    await tx`
      insert into filter_rail_state (library_id, artists_at) values (${libraryId}, now())
      on conflict (library_id) do update set artists_at = excluded.artists_at`;
  });
  return rows.length;
}
