import { albumLiveSql, fetchArtistRows } from '@tagave/db';
import { artistListPositions } from '@tagave/core';
import type { WorkerContext } from '../lib/context.js';

export interface FilterCountsRefreshJobData {
  /** one library, or every library when absent (the every-minute schedule) */
  libraryId?: string;
  /** rebuild even when nothing changed since the last build */
  force?: boolean;
}

/** A build older than this is redone even without a detected change (belt and braces). */
const MAX_AGE_MS = 10 * 60_000;

/**
 * XO-363 (job facets.refresh): rebuilds album_filter_counts for a library inside one transaction (readers
 * see the old rows or the new rows, never a mix). The row shapes mirror the
 * live facet queries in api/routes/albums.ts exactly — the API's smoke
 * compares the two — so keep them in step when a dimension changes.
 */
export async function filterCountsRefreshJob(ctx: WorkerContext, data: FilterCountsRefreshJobData): Promise<void> {
  const libraries = data.libraryId
    ? [data.libraryId]
    : ((await ctx.sql`select id from libraries`) as unknown as Array<{ id: string }>).map((r) => r.id);
  for (const libraryId of libraries) {
    const result = await refreshFilterCounts(ctx, libraryId, data.force ?? false);
    if (result.skipped) ctx.logger.debug({ libraryId }, 'facets.refresh: up to date');
    else ctx.logger.info({ libraryId, albums: result.albums, artists: result.artists, ms: result.ms }, 'facets.refresh: rebuilt');
  }
}

export async function refreshFilterCounts(
  ctx: WorkerContext,
  libraryId: string,
  force: boolean,
): Promise<{ skipped: boolean; albums?: number; artists?: number; ms?: number }> {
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
  const changed = [st?.dirty_at, st?.albums_changed, st?.gaps_changed, st?.collection_changed]
    .map(toDate)
    .filter((d): d is Date => d !== null);
  const stale = force || !computedAt || !st?.artists_at
    || changed.some((d) => d.getTime() > computedAt.getTime())
    || Date.now() - computedAt.getTime() > MAX_AGE_MS;
  if (!stale) return { skipped: true };

  const started = Date.now();
  let albums = 0;
  await ctx.sql.begin(async (tx) => {
    await tx`delete from album_filter_counts where library_id = ${libraryId}`;
    const inserted = await tx`
      insert into album_filter_counts (album_id, library_id, release_group_id, state, format, containers, decade, labels, genres, gap_kinds, owned, decided)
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
             array_remove(array[
               case when exists (select 1 from album_matches am where am.local_album_id = la.id and am.status in ('auto', 'confirmed')
                                   and am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'auto-accept:%') then 'auto_strong' end,
               case when exists (select 1 from album_matches am where am.local_album_id = la.id and am.status in ('auto', 'confirmed')
                                   and am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'chip-rule%') then 'chip_rule' end,
               case when exists (select 1 from album_matches am where am.local_album_id = la.id and am.status in ('auto', 'confirmed')
                                   and am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'first-candidate%') then 'first_candidate' end,
               case when exists (select 1 from album_matches am where am.local_album_id = la.id and am.status in ('auto', 'confirmed')
                                   and am.decided_by = 'user' and am.reason not like 'manual MBID%') then 'by_me' end,
               case when exists (select 1 from album_matches am where am.local_album_id = la.id and am.status in ('auto', 'confirmed')
                                   and am.decided_kind <> 'model' and am.reason like 'manual MBID%') then 'manual_mbid' end,
               case when exists (select 1 from album_matches am where am.local_album_id = la.id and am.status in ('auto', 'confirmed')
                                   and am.decided_kind = 'model') then 'model' end
             ]::text[], null)
      from local_albums la
      left join lateral (
        -- a track whose losslessness is unknown counts as lossy, as the format filter does
        select bool_or(af.lossless is true) as has_lossless, bool_or(not coalesce(af.lossless, false)) as has_lossy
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
      -- an album whose every song is deleted (0073) is out of the library
      where la.library_id = ${libraryId} and ${tx.unsafe(albumLiveSql('la.id'))}
      returning 1`;
    albums = inserted.length;
    await tx`
      insert into filter_rail_state (library_id, computed_at, album_count, duration_ms)
      values (${libraryId}, now(), ${albums}, ${Date.now() - started})
      on conflict (library_id) do update
        set computed_at = excluded.computed_at, album_count = excluded.album_count, duration_ms = excluded.duration_ms`;
  });
  const artists = await refreshArtistList(ctx, libraryId);
  return { skipped: false, albums, artists, ms: Date.now() - started };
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
