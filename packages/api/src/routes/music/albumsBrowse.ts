import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, sql, inArray, type SQLWrapper } from 'drizzle-orm';
import {
  gaps, images, libraries, localAlbums, releases, userReviews,
  albumLiveSql, fileDeletedSql,
} from '@tagave/db';
import { displayArtistName } from '@tagave/shared';
import { getDb } from '../../db.js';
import { summaryEligible, summaryFresh, summaryFilterCounts, type FilterDim } from '../../lib/filterCounts.js';
import { containsPattern, textMatches } from '../../lib/textMatch.js';
import { filesOfflineFields } from '../../lib/filesOffline.js';
import { parsePagination } from '../../lib/pagination.js';
import { ApiError } from '../../middleware/errorHandler.js';

/** Containers whose files are lossless regardless of codec; m4a is decided per file (ALAC vs AAC). */
const LOSSLESS_TRACKS = (albumId: SQLWrapper) =>
  sql`select 1 from local_tracks lt join files af on af.id = lt.audio_file_id where lt.local_album_id = ${albumId} and af.lossless`;
const LOSSY_TRACKS = (albumId: SQLWrapper) =>
  sql`select 1 from local_tracks lt join files af on af.id = lt.audio_file_id where lt.local_album_id = ${albumId} and not coalesce(af.lossless, false)`;

/** DSD & Hi-Res track predicates (Track 4 §2.2), matching filterCountsRefresh.ts over present files. */
const DSD_TRACKS = (albumId: SQLWrapper) => sql`
  select 1 from local_tracks lt join files af on af.id = lt.audio_file_id
   where lt.local_album_id = ${albumId}
     and af.status = 'present'
     and (lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
          or lower(coalesce(af.container, '')) in ('dsf', 'dff'))`;

const HI_RES_TRACKS = (albumId: SQLWrapper) => sql`
  select 1 from local_tracks lt join files af on af.id = lt.audio_file_id
   where lt.local_album_id = ${albumId}
     and af.status = 'present'
     and ((coalesce(af.lossless, false) and (coalesce(af.bit_depth, 0) >= 24 or coalesce(af.sample_rate, 0) > 48000))
          or lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
          or lower(coalesce(af.container, '')) in ('dsf', 'dff'))`;

const PRIMARY_RELEASE_TYPES = new Set(['Album', 'EP', 'Single']);
const SECONDARY_RELEASE_TYPES = new Set(['Live', 'Compilation', 'Soundtrack', 'Remix']);

/** Match provenance: how the live match was decided (owner audits auto-accepts here). */
const DECIDED_CLAUSES: Record<string, ReturnType<typeof sql>> = {
  auto_strong: sql`am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'auto-accept:%'`,
  chip_rule: sql`am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'chip-rule%'`,
  first_candidate: sql`am.decided_by = 'system' and am.decided_kind <> 'model' and am.reason like 'first-candidate%'`,
  by_me: sql`am.decided_by = 'user' and am.reason not like 'manual MBID%'`,
  manual_mbid: sql`am.decided_kind <> 'model' and am.reason like 'manual MBID%'`,
  // a decision model's accept: automatic, and never the owner's
  model: sql`am.decided_kind = 'model'`,
};
const decidedExists = (clause: ReturnType<typeof sql>) => sql`exists (
  select 1 from album_matches am
  where am.local_album_id = ${localAlbums.id} and am.status in ('auto', 'confirmed') and ${clause})`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Album grid filters (spec BRW-1 + Focus 2.0) shared by the list, queue, and facets
 * endpoints. Own rating / review state / listens live per release group (REV-3)
 * and player_listens per local album; correlated subqueries keep the drizzle select
 * intact and cost one index probe per row. Query keys mirror `albumsQuerySchema`
 * (`q` ≡ `search`, `state` ≡ `filter` for older clients).
 */
export function albumQueryParts(
  libraryId: string,
  userId: string,
  rawQuery: Record<string, unknown>,
  /** Facet dimension to ignore, so a dimension's own counts stay browsable while it is filtered. */
  omit?: FilterDim,
) {
  const q = (omit
    ? {
        ...rawQuery,
        [omit]: undefined,
        [`not_${omit}`]: undefined,
        ...(omit === 'state' ? { filter: undefined } : {}),
      }
    : rawQuery) as Record<string, unknown>;
  /** Fastify gives a string for one value and an array for a repeated parameter. */
  const arr = (v: unknown): string[] =>
    v === undefined || v === null || v === '' ? [] : (Array.isArray(v) ? v : [v]).map(String).filter((s) => s !== '');
  const inList = (values: Array<string | number>) => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
  const anyOf = (parts: ReturnType<typeof sql>[]) => sql`(${sql.join(parts, sql` or `)})`;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined);
  const int = (v: unknown): number | undefined => {
    if (typeof v === 'number') return Number.isInteger(v) ? v : undefined;
    const s = str(v);
    if (!s) return undefined;
    const n = Number(s);
    return Number.isInteger(n) ? n : undefined;
  };

  // an album whose every track is deleted (Mark or Trash, 0073) is out of the library
  const conds = [eq(localAlbums.libraryId, libraryId), sql.raw(albumLiveSql('local_albums.id'))];
  const search = str(q['q']) ?? str(q['search']);
  const artist = str(q['artist']);
  // Unresolved artists are listed by their shown name (numbering stripped,
  // VA spellings folded, migration 0028), so the filter matches the same way.
  if (artist) conds.push(sql`tagave_display_artist(${localAlbums.artistGuess}) = tagave_display_artist(${artist}::text)`);
  // One artist by id (the CLI, an artist's albums): every release group that
  // credits them, in any position, so a credit under another album artist
  // counts. A malformed id matches nothing.
  const artistId = str(q['artistId']);
  if (artistId) {
    if (!UUID_RE.test(artistId)) conds.push(sql`false`);
    else conds.push(sql`exists (select 1 from release_group_artists rga
      where rga.release_group_id = ${localAlbums.releaseGroupId} and rga.artist_id = ${artistId}::uuid)`);
  }
  // "Show albums in this folder" (album page): the folder itself or anything
  // below it, relative to the scan root as dir_paths are.
  const folder = str(q['folder'])?.replace(/\/+$/, '');
  if (folder) conds.push(sql`exists (select 1 from unnest(${localAlbums.dirPaths}) as d(p) where d.p = ${folder} or starts_with(d.p, ${folder + '/'}))`);
  // ...and, with `root`, only under that scan root (the same relative path
  // can exist under two roots). A malformed id matches nothing.
  const root = str(q['root']);
  if (root) {
    if (!UUID_RE.test(root)) conds.push(sql`false`);
    else conds.push(sql`exists (select 1 from local_tracks lt join files af on af.id = lt.audio_file_id
      where lt.local_album_id = ${localAlbums.id} and af.scan_root_id = ${root}::uuid)`);
  }
  if (search) {
    // Column references stay qualified: the facet queries join tables that
    // carry the same names (gaps.state, releases.date, …).
    const like = containsPattern(search);
    conds.push(sql`(${textMatches(sql`${localAlbums.titleGuess}`, like)} or ${textMatches(sql`${localAlbums.artistGuess}`, like)})`);
  }
  const states = arr(q['state'] ?? q['filter']).filter((s) => s !== 'all');
  if (states.length) conds.push(sql`${localAlbums.state} in ${inList(states)}`);
  const notStates = arr(q['not_state']).filter((s) => s !== 'all');
  if (notStates.length) conds.push(sql`${localAlbums.state} not in ${inList(notStates)}`);

  const decidedClause = str(q['decided']) ? DECIDED_CLAUSES[str(q['decided'])!] : undefined;
  if (decidedClause) conds.push(decidedExists(decidedClause));

  const ownReviewWhere = sql`ur.library_id = ${localAlbums.libraryId} and ur.release_group_id = ${localAlbums.releaseGroupId} and ur.user_id = ${userId}`;
  const listensWhere = sql`l.library_id = ${localAlbums.libraryId} and l.release_group_id = ${localAlbums.releaseGroupId} and l.user_id = ${userId}`;
  const playerListensWhere = sql`pl.library_id = ${localAlbums.libraryId} and pl.local_album_id = ${localAlbums.id} and pl.user_id = ${userId}`;
  const ownRatingSql = sql`(select ur.rating from user_reviews ur where ${ownReviewWhere} limit 1)`;
  const lastListenSql = sql`(select max(l.listened_at) from listens l where ${listensWhere})`;
  const lastPlayedSql = sql`greatest(
    (select max(l.listened_at) from listens l where ${listensWhere}),
    (select max(pl.ended_at) from player_listens pl where ${playerListensWhere})
  )`;
  const playCountSql = sql`(
    coalesce((select count(*)::int from listens l where ${listensWhere}), 0)
    + coalesce((select count(*)::int from player_listens pl where ${playerListensWhere} and (pl.listen_id is null or ${localAlbums.releaseGroupId} is null)), 0)
  )`;

  const unplayedSql = sql`(not exists (select 1 from listens l where ${listensWhere}) and not exists (select 1 from player_listens pl where ${playerListensWhere}))`;
  const playedSql = sql`(exists (select 1 from listens l where ${listensWhere}) or exists (select 1 from player_listens pl where ${playerListensWhere}))`;
  const played90dSql = sql`(${lastPlayedSql} >= now() - interval '90 days')`;
  const stale1ySql = sql`(${lastPlayedSql} < now() - interval '1 year')`;

  const REVIEW_CLAUSES: Record<string, ReturnType<typeof sql>> = {
    reviewed: sql`exists (select 1 from user_reviews ur where ${ownReviewWhere} and coalesce(ur.body_md, '') <> '')`,
    unreviewed: sql`not exists (select 1 from user_reviews ur where ${ownReviewWhere} and coalesce(ur.body_md, '') <> '')`,
    rated: sql`exists (select 1 from user_reviews ur where ${ownReviewWhere} and ur.rating is not null)`,
    listened: sql`exists (select 1 from listens l where ${listensWhere})`,
    unplayed: unplayedSql,
  };
  const reviewClause = str(q['review']) ? REVIEW_CLAUSES[str(q['review'])!] : undefined;
  if (reviewClause) conds.push(reviewClause);

  const PLAYED_CLAUSES: Record<string, ReturnType<typeof sql>> = {
    unplayed: unplayedSql,
    played: playedSql,
    played_90d: played90dSql,
    stale_1y: stale1ySql,
  };
  const playedClause = str(q['played']) ? PLAYED_CLAUSES[str(q['played'])!] : undefined;
  if (playedClause) conds.push(playedClause);

  const minPlays = int(q['min_plays']);
  if (minPlays !== undefined && minPlays >= 0) conds.push(sql`${playCountSql} >= ${minPlays}`);
  const maxPlays = int(q['max_plays']);
  if (maxPlays !== undefined && maxPlays >= 0) conds.push(sql`${playCountSql} <= ${maxPlays}`);

  // Liked (0085): the person liked its release group, or the album itself before it was identified
  const likedSql = sql`exists (select 1 from likes lk where lk.user_id = ${userId} and lk.kind = 'album'
    and (lk.release_group_id = ${localAlbums.releaseGroupId} or lk.local_album_id = ${localAlbums.id}
      or (${localAlbums.releaseGroupId} is null and lk.release_group_id = (select r.release_group_id from releases r where r.id = ${localAlbums.releaseId}))))`;
  if (str(q['liked']) === 'yes') conds.push(likedSql);

  const genres = arr(q['genre']);
  if (genres.length) {
    // `in (a, b)` (not `= a or = b`) lets the planner probe idx_entity_tags_entity_id
    // once per album; a null release id simply matches nothing.
    conds.push(sql`exists (select 1 from entity_tags et where lower(et.tag) in ${inList(genres.map((genre) => genre.toLowerCase()))} and et.kind in ('genre', 'style')
      and et.entity_id in (${localAlbums.releaseGroupId}, ${localAlbums.releaseId}))`);
  }
  const notGenres = arr(q['not_genre']);
  if (notGenres.length) {
    conds.push(sql`not exists (select 1 from entity_tags et where lower(et.tag) in ${inList(notGenres.map((genre) => genre.toLowerCase()))} and et.kind in ('genre', 'style')
      and et.entity_id in (${localAlbums.releaseGroupId}, ${localAlbums.releaseId}))`);
  }

  const decades = arr(q['decade']).map((d) => parseInt(d, 10)).filter(Number.isFinite);
  if (decades.length) {
    conds.push(anyOf(decades.map((d) => sql`(${localAlbums.yearGuess} >= ${d} and ${localAlbums.yearGuess} < ${d + 10})`)));
  }
  const notDecades = arr(q['not_decade']).map((d) => parseInt(d, 10)).filter(Number.isFinite);
  if (notDecades.length) {
    // NULL-safe: albums without a year (or outside 1900..2100) are not excluded
    conds.push(sql`(${localAlbums.yearGuess} is null or ${localAlbums.yearGuess} < 1900 or ${localAlbums.yearGuess} > 2100 or not ${anyOf(
      notDecades.map((d) => sql`(${localAlbums.yearGuess} >= ${d} and ${localAlbums.yearGuess} < ${d + 10})`),
    )})`);
  }

  const yearFrom = int(q['year_from']);
  if (yearFrom !== undefined) conds.push(sql`(${localAlbums.yearGuess} between 1900 and 2100 and ${localAlbums.yearGuess} >= ${yearFrom})`);
  const yearTo = int(q['year_to']);
  if (yearTo !== undefined) conds.push(sql`(${localAlbums.yearGuess} between 1900 and 2100 and ${localAlbums.yearGuess} <= ${yearTo})`);

  const formatClause = (f: string) =>
    f === 'lossless' ? sql`(exists (${LOSSLESS_TRACKS(localAlbums.id)}) and not exists (${LOSSY_TRACKS(localAlbums.id)}))`
      : f === 'lossy' ? sql`(not exists (${LOSSLESS_TRACKS(localAlbums.id)}))`
        : f === 'mixed' ? sql`(exists (${LOSSLESS_TRACKS(localAlbums.id)}) and exists (${LOSSY_TRACKS(localAlbums.id)}))`
          : sql`(${f} = any(${localAlbums.formats}))`;
  const formats = arr(q['format']);
  if (formats.length) conds.push(anyOf(formats.map(formatClause)));
  const notFormats = arr(q['not_format']);
  if (notFormats.length) conds.push(sql`not ${anyOf(notFormats.map(formatClause))}`);

  const resolutionClause = (r: string): ReturnType<typeof sql> | null => {
    if (r === 'hi_res') return sql`exists (${HI_RES_TRACKS(localAlbums.id)})`;
    if (r === 'dsd') return sql`exists (${DSD_TRACKS(localAlbums.id)})`;
    if (r === 'cd') {
      return sql`(exists (${LOSSLESS_TRACKS(localAlbums.id)}) and not exists (${LOSSY_TRACKS(localAlbums.id)}) and not exists (${HI_RES_TRACKS(localAlbums.id)}) and not exists (${DSD_TRACKS(localAlbums.id)}))`;
    }
    if (r === 'lossy') {
      return sql`(not exists (${LOSSLESS_TRACKS(localAlbums.id)}) and not exists (${HI_RES_TRACKS(localAlbums.id)}) and not exists (${DSD_TRACKS(localAlbums.id)}))`;
    }
    return null;
  };
  const resolutions = arr(q['resolution']).map(resolutionClause).filter((c): c is ReturnType<typeof sql> => c !== null);
  if (resolutions.length) conds.push(anyOf(resolutions));
  const notResolutions = arr(q['not_resolution']).map(resolutionClause).filter((c): c is ReturnType<typeof sql> => c !== null);
  if (notResolutions.length) conds.push(sql`not ${anyOf(notResolutions)}`);

  const minBitDepth = int(q['min_bit_depth']);
  if (minBitDepth !== undefined) {
    conds.push(sql`exists (select 1 from local_tracks lt join files af on af.id = lt.audio_file_id
      where lt.local_album_id = ${localAlbums.id} and af.status = 'present' and af.bit_depth >= ${minBitDepth})`);
  }
  const minSampleRate = int(q['min_sample_rate']);
  if (minSampleRate !== undefined) {
    conds.push(sql`exists (select 1 from local_tracks lt join files af on af.id = lt.audio_file_id
      where lt.local_album_id = ${localAlbums.id} and af.status = 'present' and af.sample_rate >= ${minSampleRate})`);
  }

  const releaseTypeClause = (rt: string): ReturnType<typeof sql> | null => {
    if (PRIMARY_RELEASE_TYPES.has(rt)) {
      return sql`exists (select 1 from release_groups rg where rg.id = ${localAlbums.releaseGroupId} and rg.primary_type = ${rt})`;
    }
    if (SECONDARY_RELEASE_TYPES.has(rt)) {
      return sql`exists (select 1 from release_groups rg where rg.id = ${localAlbums.releaseGroupId} and ${rt} = any(coalesce(rg.secondary_types, '{}'::text[])))`;
    }
    if (rt === 'Bootleg') {
      return sql`(exists (select 1 from releases r where r.id = ${localAlbums.releaseId} and r.status = 'Bootleg')
        or exists (select 1 from release_groups rg where rg.id = ${localAlbums.releaseGroupId} and 'Bootleg' = any(coalesce(rg.secondary_types, '{}'::text[]))))`;
    }
    return null;
  };
  const releaseTypes = arr(q['release_type']).map(releaseTypeClause).filter((c): c is ReturnType<typeof sql> => c !== null);
  if (releaseTypes.length) conds.push(anyOf(releaseTypes));
  const notReleaseTypes = arr(q['not_release_type']).map(releaseTypeClause).filter((c): c is ReturnType<typeof sql> => c !== null);
  if (notReleaseTypes.length) conds.push(sql`not ${anyOf(notReleaseTypes)}`);

  const countries = arr(q['country']).map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (countries.length) {
    conds.push(sql`exists (select 1 from releases r where r.id = ${localAlbums.releaseId} and upper(r.country) in ${inList(countries)})`);
  }
  const notCountries = arr(q['not_country']).map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (notCountries.length) {
    conds.push(sql`not exists (select 1 from releases r where r.id = ${localAlbums.releaseId} and upper(r.country) in ${inList(notCountries)})`);
  }

  const labelNames = arr(q['label']);
  if (labelNames.length) {
    conds.push(sql`exists (select 1 from releases r where r.id = ${localAlbums.releaseId} and ${anyOf(
      labelNames.map((l) => sql`r.labels @> ${JSON.stringify([{ name: l }])}::jsonb`),
    )})`);
  }
  const notLabelNames = arr(q['not_label']);
  if (notLabelNames.length) {
    conds.push(sql`not exists (select 1 from releases r where r.id = ${localAlbums.releaseId} and ${anyOf(
      notLabelNames.map((l) => sql`r.labels @> ${JSON.stringify([{ name: l }])}::jsonb`),
    )})`);
  }

  // a record relayed by a linked app counts while Music Connections is on (collection_item_shown, 0098)
  const ownedSql = sql`exists (select 1 from collection_items ci where ci.library_id = ${localAlbums.libraryId} and ci.removed_at is null and ci.push_state is distinct from 'removing'
    and (ci.release_group_id = ${localAlbums.releaseGroupId} or ci.local_album_id = ${localAlbums.id}) and collection_item_shown(ci))`;
  const owned = str(q['owned']);
  if (owned === 'both') conds.push(ownedSql);
  else if (owned === 'digital') conds.push(sql`not ${ownedSql}`);
  // Same `in` shape for idx_gaps_subject: the `or` form was a 15k-row scan per
  // album (27 s per count on prod, 2026-09-08).
  const openGap = (kindClause: ReturnType<typeof sql>) => sql`exists (select 1 from gaps g where g.state = 'open' ${kindClause}
    and g.subject_id in (${localAlbums.id}, ${localAlbums.releaseGroupId}))`;
  const gapKinds = arr(q['gap']);
  if (gapKinds.length) {
    conds.push(anyOf(gapKinds.map((g) => (g === 'none' ? sql`(not ${openGap(sql``)})` : openGap(sql`and g.kind = ${g}`)))));
  }
  const notGapKinds = arr(q['not_gap']);
  if (notGapKinds.length) {
    conds.push(sql`not ${anyOf(notGapKinds.map((g) => (g === 'none' ? sql`(not ${openGap(sql``)})` : openGap(sql`and g.kind = ${g}`))))}`);
  }

  // Living Liner versions collapse (Track 4 §3.6): when versions=preferred, keep one
  // representative digital album per release_group_id (preferring preferred=true, else
  // newest updated_at), leaving unmatched albums untouched. Default 'all' preserves
  // every row unchanged.
  if (str(q['versions']) === 'preferred') {
    conds.push(sql`(
      ${localAlbums.releaseGroupId} is null or ${localAlbums.id} = (
        select s.id from local_albums s
         where s.library_id = ${localAlbums.libraryId}
           and s.release_group_id = ${localAlbums.releaseGroupId}
           and ${sql.raw(albumLiveSql('s.id'))}
           and (s.state <> 'ignored' or ${localAlbums.state} = 'ignored')
         order by coalesce(s.preferred, false) desc, (s.state <> 'ignored') desc, s.updated_at desc, s.id asc
         limit 1
      )
    )`);
  }

  const orderings: Record<string, ReturnType<typeof sql>> = {
    artist: sql`lower(coalesce(artist_guess, '')), year_guess nulls last, lower(coalesce(title_guess, ''))`,
    title: sql`lower(coalesce(title_guess, '')), lower(coalesce(artist_guess, ''))`,
    year: sql`year_guess desc nulls last, lower(coalesce(artist_guess, ''))`,
    added_date: sql`created_at desc`,
    rating: sql`${ownRatingSql} desc nulls last, lower(coalesce(artist_guess, ''))`,
    listened: sql`${lastListenSql} desc nulls last, lower(coalesce(artist_guess, ''))`,
  };
  return { conds, orderings, REVIEW_CLAUSES, PLAYED_CLAUSES, ownedSql, openGap, likedSql };
}

function assertValidYearRange(rawQuery: Record<string, unknown>): void {
  const from = rawQuery['year_from'] !== undefined && rawQuery['year_from'] !== '' ? Number(rawQuery['year_from']) : undefined;
  const to = rawQuery['year_to'] !== undefined && rawQuery['year_to'] !== '' ? Number(rawQuery['year_to']) : undefined;
  if (from !== undefined && to !== undefined && Number.isFinite(from) && Number.isFinite(to) && from > to) {
    throw new ApiError(400, 'Bad Request', 'year_from must be less than or equal to year_to');
  }
}

/**
 * Facet responses are cached per (library, user, query) for a few seconds:
 * the rail refetches on every toggle and the count statements cost ~1 s
 * cold even with the indexes. Short enough that identify decisions landing in
 * the worker show up on the next click; handlers that change many albums at
 * once (bulk actions) call bustFilterCountsCache() so the grid's immediate refetch
 * is fresh.
 */
const FILTER_COUNTS_CACHE_TTL_MS = 15_000;
const FILTER_COUNTS_CACHE_MAX = 200;
const filterCountsCache = new Map<string, { at: number; libraryId: string; body: unknown }>();

export function bustFilterCountsCache(libraryId?: string): void {
  for (const [key, entry] of filterCountsCache) {
    if (!libraryId || entry.libraryId === libraryId) filterCountsCache.delete(key);
  }
}

function filterCountsCacheKey(libraryId: string, userId: string, rawQuery: Record<string, unknown>): string {
  const pairs = Object.keys(rawQuery).sort().map((k) => [k, rawQuery[k]]);
  return `${libraryId}|${userId}|${JSON.stringify(pairs)}`;
}

function storeFilterCountsCache(cacheKey: string, libraryId: string, body: unknown): void {
  if (filterCountsCache.size >= FILTER_COUNTS_CACHE_MAX) {
    const oldest = filterCountsCache.keys().next().value;
    if (oldest !== undefined) filterCountsCache.delete(oldest);
  }
  filterCountsCache.set(cacheKey, { at: Date.now(), libraryId, body });
}


export async function createAlbumsBrowseRoutes(fastify: FastifyInstance) {
  /**
   * Facet counts for the filter rail (spec BRW-1 + Focus 2.0): each dimension
   * counted over the albums matching the current query, so the rail narrows down.
   */
  fastify.get('/libraries/:libraryId/albums/facets', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    const db = getDb();
    const lib = await db.select({ id: libraries.id }).from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

    const rawQuery = request.query as Record<string, unknown>;
    assertValidYearRange(rawQuery);
    const userId = request.user.id;
    const cacheKey = filterCountsCacheKey(libraryId, userId, rawQuery);
    const hit = filterCountsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < FILTER_COUNTS_CACHE_TTL_MS) {
      reply.header('x-tagave-cache', 'hit');
      return reply.send(hit.body);
    }
    // XO-363: the worker-maintained album_filter_counts table answers every request
    // whose filters it covers, unless a bulk action marked it stale.
    if (summaryEligible(rawQuery) && (await summaryFresh(db, libraryId))) {
      const body = await summaryFilterCounts(db, libraryId, userId, rawQuery);
      storeFilterCountsCache(cacheKey, libraryId, body);
      reply.header('x-tagave-cache', 'miss');
      reply.header('x-tagave-facets', 'summary');
      return reply.send(body);
    }
    reply.header('x-tagave-facets', 'live');
    const { conds, REVIEW_CLAUSES, PLAYED_CLAUSES, ownedSql, openGap, likedSql } = albumQueryParts(libraryId, userId, rawQuery);
    const where = and(...conds)!;
    // A dimension's own filter is dropped from its own counts, so a checked
    // box still shows what its siblings would add (standard faceted search).
    const whereWithout = (omit: FilterDim) =>
      and(...albumQueryParts(libraryId, userId, rawQuery, omit).conds)!;
    const [wState, wFormat, wDecade, wGenre, wLabel, wGap, wResolution, wReleaseType, wCountry] = (
      ['state', 'format', 'decade', 'genre', 'label', 'gap', 'resolution', 'release_type', 'country'] as const
    ).map(whereWithout);
    type Row = Record<string, string | number | null>;
    const rows = async (query: ReturnType<typeof sql>) => (await db.execute(query)) as unknown as Row[];
    const facet = (list: Row[], key: string, label?: (v: string) => string) =>
      list.filter((r) => r[key] != null).map((r) => ({
        value: String(r[key]), ...(label ? { label: label(String(r[key])) } : {}), count: Number(r['n']),
      }));

    // Independent count statements run concurrently over the pool.
    const [
      [totals],
      states,
      formats,
      containers,
      decades,
      genres,
      labels,
      gapRows,
      [gapNone],
      [resRow],
      releaseTypes,
      countries,
    ] = await Promise.all([
      rows(sql`
        select count(*)::int as total,
               count(*) filter (where ${ownedSql})::int as owned_both,
               count(*) filter (where ${REVIEW_CLAUSES['reviewed']})::int as reviewed,
               count(*) filter (where ${REVIEW_CLAUSES['rated']})::int as rated,
               count(*) filter (where ${REVIEW_CLAUSES['listened']})::int as listened,
               count(*) filter (where ${likedSql})::int as liked,
               count(*) filter (where not ${openGap(sql``)})::int as no_gap,
               count(*) filter (where ${PLAYED_CLAUSES['unplayed']})::int as played_unplayed,
               count(*) filter (where ${PLAYED_CLAUSES['played']})::int as played_played,
               count(*) filter (where ${PLAYED_CLAUSES['played_90d']})::int as played_90d,
               count(*) filter (where ${PLAYED_CLAUSES['stale_1y']})::int as played_stale_1y,
               min(year_guess) filter (where year_guess between 1900 and 2100)::int as year_min,
               max(year_guess) filter (where year_guess between 1900 and 2100)::int as year_max,
               ${sql.join(Object.entries(DECIDED_CLAUSES).map(([k, c]) => sql`count(*) filter (where ${decidedExists(c)})::int as ${sql.raw(`decided_${k}`)}`), sql`, `)}
        from local_albums where ${where}`),
      rows(sql`select state, count(*)::int as n from local_albums where ${wState} group by state order by n desc`),
      // One pass over the album's files instead of three correlated EXISTS per
      // album (2.3 s → 0.8 s on prod). Left joins keep track-less albums as
      // 'lossy'; a track whose losslessness is unknown counts as lossy, exactly
      // as the format filter above treats it, so counts match what a click shows.
      rows(sql`
        select k, count(*)::int as n from (
          select local_albums.id,
                 case when bool_or(af.lossless is true) and not bool_or(not coalesce(af.lossless, false)) then 'lossless'
                      when bool_or(af.lossless is true) then 'mixed'
                      else 'lossy' end as k
          from local_albums
          left join local_tracks lt on lt.local_album_id = local_albums.id
          left join files af on af.id = lt.audio_file_id
          where ${wFormat} group by local_albums.id) x group by k order by n desc`),
      rows(sql`select f, count(*)::int as n from local_albums, unnest(formats) f where ${wFormat} group by f order by n desc limit 12`),
      // tag garbage produces years like 1000 or 1720; the rail only offers plausible decades
      rows(sql`select (year_guess / 10) * 10 as decade, count(*)::int as n from local_albums where ${wDecade} and year_guess between 1900 and 2100 group by 1 order by 1`),
      rows(sql`
        select lower(et.tag) as tag, coalesce(min(et.tag) filter (where et.tag <> lower(et.tag) and et.tag <> upper(et.tag)), min(et.tag)) as label,
               count(distinct local_albums.id)::int as n from local_albums
        join entity_tags et on et.kind in ('genre', 'style') and et.entity_id in (local_albums.release_group_id, local_albums.release_id)
        where ${wGenre} group by lower(et.tag) order by n desc, lower(et.tag) limit 60`),
      rows(sql`
        select l->>'name' as name, count(*)::int as n from local_albums
        join releases r on r.id = local_albums.release_id
        cross join lateral jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) l
        where ${wLabel} and l->>'name' is not null group by 1 order by n desc, 1 limit 60`),
      rows(sql`
        select g.kind, count(distinct local_albums.id)::int as n from local_albums
        join gaps g on g.state = 'open' and g.subject_id in (local_albums.id, local_albums.release_group_id)
        where ${wGap} group by g.kind order by n desc`),
      rows(sql`select count(*)::int as n from local_albums where ${wGap} and not ${openGap(sql``)}`),
      rows(sql`
        select count(*) filter (where x.is_hi_res)::int as hi_res,
               count(*) filter (where x.is_dsd)::int as dsd,
               count(*) filter (where x.fmt = 'lossless' and not x.is_hi_res and not x.is_dsd)::int as cd,
               count(*) filter (where x.fmt = 'lossy' and not x.is_hi_res and not x.is_dsd)::int as lossy
          from (
            select local_albums.id,
                   case when bool_or(af.lossless is true) and not bool_or(not coalesce(af.lossless, false)) then 'lossless'
                        when bool_or(af.lossless is true) then 'mixed'
                        else 'lossy' end as fmt,
                   coalesce(bool_or(
                     lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                     or lower(coalesce(af.container, '')) in ('dsf', 'dff')
                   ) filter (where af.status = 'present'), false) as is_dsd,
                   coalesce(bool_or(
                     (coalesce(af.lossless, false) and (coalesce(af.bit_depth, 0) >= 24 or coalesce(af.sample_rate, 0) > 48000))
                     or lower(coalesce(af.codec, '')) in ('dsd', 'dsd_lsbf', 'dsd_msbf', 'dsd_lsbf_planar', 'dsd_msbf_planar')
                     or lower(coalesce(af.container, '')) in ('dsf', 'dff')
                   ) filter (where af.status = 'present'), false) as is_hi_res
              from local_albums
              left join local_tracks lt on lt.local_album_id = local_albums.id
              left join files af on af.id = lt.audio_file_id
             where ${wResolution}
             group by local_albums.id
          ) x`),
      rows(sql`
        select t.val as rt, count(distinct local_albums.id)::int as n
          from local_albums
          left join release_groups rg on rg.id = local_albums.release_group_id
          left join releases r on r.id = local_albums.release_id
          cross join lateral (
            select rg.primary_type as val where rg.primary_type in ('Album', 'EP', 'Single')
            union all
            select s as val from unnest(coalesce(rg.secondary_types, '{}'::text[])) s where s in ('Live', 'Compilation', 'Soundtrack', 'Remix', 'Bootleg')
            union all
            select 'Bootleg'::text as val where r.status = 'Bootleg'
          ) t
         where ${wReleaseType}
         group by t.val order by n desc, t.val`),
      rows(sql`
        select upper(r.country) as code, count(*)::int as n
          from local_albums
          join releases r on r.id = local_albums.release_id
         where ${wCountry} and r.country ~ '^[A-Za-z]{2}$'
         group by upper(r.country) order by n desc, upper(r.country) limit 40`),
    ]);
    const total = Number(totals?.['total'] ?? 0);

    const n = (k: string) => Number(totals?.[k] ?? 0);
    const r = (k: string) => Number(resRow?.[k] ?? 0);
    const body = {
      total,
      states: facet(states, 'state'),
      formats: facet(formats, 'k'),
      containers: facet(containers, 'f'),
      decades: facet(decades, 'decade', (d) => `${d}s`),
      genres: genres.map((row) => ({ value: String(row['tag']), label: String(row['label']), count: Number(row['n']) })),
      labels: facet(labels, 'name'),
      review: [
        { value: 'reviewed', count: n('reviewed') }, { value: 'unreviewed', count: total - n('reviewed') },
        { value: 'rated', count: n('rated') }, { value: 'listened', count: n('listened') },
      ],
      gaps: [...facet(gapRows, 'kind'), { value: 'none', count: Number(gapNone?.['n'] ?? 0) }],
      owned: [{ value: 'both', count: n('owned_both') }, { value: 'digital', count: total - n('owned_both') }],
      decided: Object.keys(DECIDED_CLAUSES).map((k) => ({ value: k, count: n(`decided_${k}`) })),
      liked: [{ value: 'yes', count: n('liked') }],
      resolutions: [
        { value: 'hi_res', count: r('hi_res') },
        { value: 'dsd', count: r('dsd') },
        { value: 'cd', count: r('cd') },
        { value: 'lossy', count: r('lossy') },
      ],
      releaseTypes: facet(releaseTypes, 'rt'),
      countries: facet(countries, 'code'),
      played: [
        { value: 'unplayed', count: n('played_unplayed') },
        { value: 'played', count: n('played_played') },
        { value: 'played_90d', count: n('played_90d') },
        { value: 'stale_1y', count: n('played_stale_1y') },
      ],
      yearBounds: {
        min: totals?.['year_min'] != null ? Number(totals['year_min']) : null,
        max: totals?.['year_max'] != null ? Number(totals['year_max']) : null,
      },
    };
    storeFilterCountsCache(cacheKey, libraryId, body);
    reply.header('x-tagave-cache', 'miss');
    reply.send(body);
  });

  // Get albums for a library with pagination and filters
  fastify.get('/libraries/:libraryId/albums', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
    const rawQuery = request.query as Record<string, unknown>;
    assertValidYearRange(rawQuery);
    const { limit = '50', offset = '0', sort = 'artist' } = rawQuery as Record<string, string>;
    const userId = request.user.id;

    const db = getDb();

    // Verify library ownership
    const lib = await db
      .select()
      .from(libraries)
      .where(
        eq(libraries.id, libraryId)
      );

    if (lib.length === 0) {
      throw new ApiError(404, 'Not Found', 'Library not found');
    }

    const { conds, orderings } = albumQueryParts(libraryId, userId, rawQuery);
    const { limit: limitN, offset: offsetN } = parsePagination({ limit, offset }, { defaultLimit: 50, maxLimit: 500 });
    const albums = await db
      .select()
      .from(localAlbums)
      .where(and(...conds))
      .orderBy(orderings[sort] ?? orderings['artist']!)
      .limit(limitN)
      .offset(offsetN);
    // Shared contract (spec §13): cursor envelope { items, nextCursor }.
    // Cursor is the next offset until true keyset pagination lands.
    reply.status(200).send({
      items: await (async () => {
        const artRows = albums.length
          ? await db
              .select({ localAlbumId: images.localAlbumId })
              .from(images)
              .where(and(eq(images.kind, 'front'), inArray(images.localAlbumId, albums.map((a) => a.id))))
          : [];
        const withArt = new Set(artRows.map((r) => r.localAlbumId));
        // canonical track counts + open attention gaps for n/N badges (XO-311)
        const relIds = [...new Set(albums.map((a) => a.releaseId).filter((x): x is string => !!x))];
        const relRows = relIds.length
          ? await db.select({ id: releases.id, trackCount: releases.trackCount }).from(releases).where(inArray(releases.id, relIds))
          : [];
        const canonCount = new Map(relRows.map((r) => [r.id, r.trackCount]));
        const subjectIds = [...new Set(albums.flatMap((a) => [a.id, a.releaseGroupId]).filter((x): x is string => !!x))];
        const gapRows = subjectIds.length
          ? await db
              .select({ subjectId: gaps.subjectId })
              .from(gaps)
              .where(and(
                inArray(gaps.state, ['open', 'todo']),
                inArray(gaps.kind, ['incomplete_album', 'duplicate']),
                inArray(gaps.subjectId, subjectIds),
              ))
          : [];
        const flagged = new Set(gapRows.map((g) => g.subjectId));
        const matchRows = albums.length
          ? ((await db.execute(sql`
              select distinct on (local_album_id) local_album_id, decided_by, decided_kind, reason
              from album_matches
              where local_album_id in ${sql`(${sql.join(albums.map((a) => sql`${a.id}`), sql`, `)})`}
                and status in ('auto', 'confirmed')
              order by local_album_id, decided_at desc nulls last`)) as unknown as {
              local_album_id: string; decided_by: string; decided_kind: string; reason: string | null;
            }[])
          : [];
        const kindOf = (r: { decided_by: string; decided_kind: string; reason: string | null }): string => {
          if (r.decided_kind === 'model') return 'model';
          const reason = r.reason ?? '';
          if (reason.startsWith('manual MBID')) return 'manual_mbid';
          if (reason.startsWith('chip-rule')) return 'chip_rule';
          if (reason.startsWith('first-candidate')) return 'first_candidate';
          if (r.decided_by === 'user') return 'by_me';
          return 'auto_strong';
        };
        const matchKind = new Map(matchRows.map((r) => [r.local_album_id, kindOf(r)]));
        // own rating / reviewed / last listen for badges and sorts (REV-3)
        const rgIds = [...new Set(albums.map((a) => a.releaseGroupId).filter((x): x is string => !!x))];
        const reviewRows = rgIds.length
          ? await db
              .select({ releaseGroupId: userReviews.releaseGroupId, rating: userReviews.rating, bodyMd: userReviews.bodyMd })
              .from(userReviews)
              .where(and(eq(userReviews.libraryId, libraryId), eq(userReviews.userId, userId), inArray(userReviews.releaseGroupId, rgIds)))
          : [];
        const ownReview = new Map(reviewRows.map((r) => [r.releaseGroupId, r]));
        const listenRows = rgIds.length
          ? ((await db.execute(sql`
              select release_group_id, max(listened_at) as last_listened_at
              from listens
              where library_id = ${libraryId} and user_id = ${userId}
                and release_group_id in ${sql`(${sql.join(rgIds.map((id) => sql`${id}`), sql`, `)})`}
              group by release_group_id`)) as unknown as { release_group_id: string; last_listened_at: Date | string }[])
          : [];
        const lastListened = new Map(listenRows.map((r) => [r.release_group_id, new Date(r.last_listened_at).toISOString()]));
        // lossless / lossy / mixed badge per album from the files themselves (m4a can be either)
        const losslessRows = albums.length
          ? ((await db.execute(sql`
              select lt.local_album_id, bool_and(coalesce(af.lossless, false)) filter (where not t.deleted) as all_lossless,
                     bool_or(coalesce(af.lossless, false)) filter (where not t.deleted) as any_lossless,
                     count(*) filter (where t.deleted)::int as deleted_tracks
              from local_tracks lt join files af on af.id = lt.audio_file_id
              cross join lateral (select ${sql.raw(fileDeletedSql('af.id'))} as deleted) t
              where lt.local_album_id in ${sql`(${sql.join(albums.map((a) => sql`${a.id}`), sql`, `)})`}
              group by lt.local_album_id`)) as unknown as { local_album_id: string; all_lossless: boolean; any_lossless: boolean; deleted_tracks: number }[])
          : [];
        const losslessOf = new Map(losslessRows.map((r) => [r.local_album_id, r]));
        const versionCountRows = rgIds.length
          ? ((await db.execute(sql`
              select release_group_id::text as rg_id, count(*)::int as cnt
                from local_albums la
               where la.library_id = ${libraryId}::uuid
                 and la.release_group_id in ${sql`(${sql.join(rgIds.map((id) => sql`${id}::uuid`), sql`, `)})`}
                 and la.state <> 'ignored'
                 and ${sql.raw(albumLiveSql('la.id'))}
               group by release_group_id`)) as unknown as Array<{ rg_id: string; cnt: number }>)
          : [];
        const versionCountOf = new Map(versionCountRows.map((r) => [r.rg_id, Number(r.cnt)]));
        const offlineOf = await filesOfflineFields(albums.map((a) => a.id));
        return albums.map((album) => {
          const vCount = album.releaseGroupId ? versionCountOf.get(album.releaseGroupId) : undefined;
          return {
          id: album.id,
          libraryId: album.libraryId,
          localAlbumId: album.id,
          title: album.titleGuess ?? 'Unknown Album',
          artistCredit: displayArtistName(album.artistGuess) ?? 'Unknown Artist',
          ...(album.yearGuess ? { year: album.yearGuess } : {}),
          formats: album.formats ?? [],
          isLossless: losslessOf.get(album.id)?.all_lossless ?? false,
          isMixed: (losslessOf.get(album.id)?.any_lossless ?? false) && !(losslessOf.get(album.id)?.all_lossless ?? false),
          state: album.state,
          preferred: Boolean(album.preferred),
          ...(vCount && vCount > 1 ? { versionCount: vCount } : {}),
          // deleted songs (0073) no longer count
          trackCount: Math.max(0, (album.trackCount ?? 0) - (losslessOf.get(album.id)?.deleted_tracks ?? 0)),
          canonicalTrackCount: (album.releaseId && canonCount.get(album.releaseId)) || null,
          needsAttention: flagged.has(album.id) || (!!album.releaseGroupId && flagged.has(album.releaseGroupId)),
          matchKind: matchKind.get(album.id) ?? null,
          totalDurationMs: album.totalDurationMs ?? 0,
          coverUrl: withArt.has(album.id) ? `/api/v1/images/album/${album.id}` : null,
          hasReview: !!(album.releaseGroupId && (ownReview.get(album.releaseGroupId)?.bodyMd ?? '').trim()),
          ownRating: album.releaseGroupId && ownReview.get(album.releaseGroupId)?.rating != null
            ? Number(ownReview.get(album.releaseGroupId)!.rating) : null,
          lastListenedAt: (album.releaseGroupId && lastListened.get(album.releaseGroupId)) || null,
          ...(album.releaseId ? { releaseId: album.releaseId } : {}),
          ...(album.releaseGroupId ? { releaseGroupId: album.releaseGroupId } : {}),
          createdAt: album.createdAt?.toISOString() || new Date().toISOString(),
          ...offlineOf(album.id),
          };
        });
      })(),
      nextCursor: albums.length === limitN ? String(offsetN + limitN) : null,
    });
  });
}
