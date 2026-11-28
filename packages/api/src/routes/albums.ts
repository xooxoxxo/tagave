import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, or, isNotNull, sql, inArray, desc, type SQLWrapper } from 'drizzle-orm';
import {
  albumMatches, artists as canonicalArtists, files, canonicalTracks, gaps, images, libraries, localAlbums,
  localTracks, matchCandidates, releaseGroups, releases, externalIds, entityTags, userReviews,
  releaseGroupArtists, fieldLocks, auditLog, albumLiveSql, albumDeletedSql, fileDeletedSql, trackLiveSql,
  saveMaintenanceTask, restartMaintenanceTask, latestMaintenanceTask, notOnlineRoots,
} from '@tagave/db';
import { normalizeGenreMap, effectiveGenres, physicalFormatLabel } from '@tagave/core';
import { getDb, getSql } from '../db.js';
import { getBoss } from '../boss.js';
import { IDENTIFY_PRIORITY, IDENTIFY_SINGLETON, pendingIdentifyJob, cancelQueuedIdentifyFor, cancelIdentifyJob, identifyRequestView, identifyRequestStates, recordCancelled } from '../lib/identifyRequests.js';
import { parseMatchInput, pinnedJobData } from '../lib/matchInput.js';
import { mediaSummary, labelSummary } from '../lib/releaseSummary.js';
import { summaryEligible, summaryFresh, summaryFilterCounts, markFilterCountsDirty } from '../lib/filterCounts.js';
import { splitAlbumByFormat, mergeSplitAlbum, splitOriginOf, SplitError } from '../lib/splitByFormat.js';
import { mergeAlbums, unmergeAlbum, findMergeCandidates, isMergedKey, MergeError, MERGE_MAX_ALBUMS } from '../lib/mergeAlbums.js';
import { displayArtistName, IDENTIFY_REQUESTED_BY_OWNER, type AlbumRescanResponse, type DecidedKind, type MatchProvenance } from '@tagave/shared';
import { MC_COLLECTION_PROVIDER, scanRoots as scanRootRows, files as audioFileRows, localTracks as localTrackRows } from '@tagave/db';
import { sourceLabel } from '../lib/physicalCollection.js';
import { albumFolders } from '../lib/folderLinks.js';
import { artFetchState } from '../lib/artFetchState.js';
import { dispatchMaintenance, liveMaintenanceView } from '../lib/maintenance.js';
import { albumsChanged } from '../lib/albumCare.js';
import { containsPattern, textMatches } from '../lib/textMatch.js';
import { filesOfflineFields } from '../lib/filesOffline.js';
import { ApiError } from '../middleware/errorHandler.js';

/** Containers whose files are lossless regardless of codec; m4a is decided per file (ALAC vs AAC). */
const LOSSLESS_TRACKS = (albumId: SQLWrapper) =>
  sql`select 1 from local_tracks lt join files af on af.id = lt.audio_file_id where lt.local_album_id = ${albumId} and af.lossless`;
const LOSSY_TRACKS = (albumId: SQLWrapper) =>
  sql`select 1 from local_tracks lt join files af on af.id = lt.audio_file_id where lt.local_album_id = ${albumId} and not coalesce(af.lossless, false)`;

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

/**
 * Album grid filters (spec BRW-1) shared by the list and the facets endpoint.
 * Own rating / review state / listens live per release group (REV-3);
 * correlated subqueries keep the drizzle select intact and cost one index
 * probe per row. Query keys mirror `albumsQuerySchema` (`q` ≡ `search`,
 * `state` ≡ `filter` for older clients).
 */
export function albumQueryParts(
  libraryId: string,
  userId: string,
  rawQuery: Record<string, unknown>,
  /** Facet dimension to ignore, so a dimension's own counts stay browsable while it is filtered. */
  omit?: 'state' | 'genre' | 'decade' | 'format' | 'label' | 'gap',
) {
  const q = (omit ? { ...rawQuery, [omit]: undefined, ...(omit === 'state' ? { filter: undefined } : {}) } : rawQuery) as Record<string, unknown>;
  /** Fastify gives a string for one value and an array for a repeated parameter. */
  const arr = (v: unknown): string[] =>
    v === undefined || v === null || v === '' ? [] : (Array.isArray(v) ? v : [v]).map(String).filter((s) => s !== '');
  const inList = (values: string[]) => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
  const anyOf = (parts: ReturnType<typeof sql>[]) => sql`(${sql.join(parts, sql` or `)})`;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined);

  // an album whose every track is deleted (Mark or Trash, 0073) is out of the library
  const conds = [eq(localAlbums.libraryId, libraryId), sql.raw(albumLiveSql('local_albums.id'))];
  const search = str(q['q']) ?? str(q['search']);
  const artist = str(q['artist']);
  // Unresolved artists are listed by their shown name (numbering stripped,
  // VA spellings folded, migration 0028), so the filter matches the same way.
  if (artist) conds.push(sql`tagave_display_artist(${localAlbums.artistGuess}) = tagave_display_artist(${artist}::text)`);
  // "Show albums in this folder" (album page): the folder itself or anything
  // below it, relative to the scan root as dir_paths are.
  const folder = str(q['folder'])?.replace(/\/+$/, '');
  if (folder) conds.push(sql`exists (select 1 from unnest(${localAlbums.dirPaths}) as d(p) where d.p = ${folder} or starts_with(d.p, ${folder + '/'}))`);
  // ...and, with `root`, only under that scan root (the same relative path
  // can exist under two roots). A malformed id matches nothing.
  const root = str(q['root']);
  if (root) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(root)) conds.push(sql`false`);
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
  const decidedClause = str(q['decided']) ? DECIDED_CLAUSES[str(q['decided'])!] : undefined;
  if (decidedClause) conds.push(decidedExists(decidedClause));

  const ownReviewWhere = sql`ur.library_id = ${localAlbums.libraryId} and ur.release_group_id = ${localAlbums.releaseGroupId} and ur.user_id = ${userId}`;
  const listensWhere = sql`l.library_id = ${localAlbums.libraryId} and l.release_group_id = ${localAlbums.releaseGroupId} and l.user_id = ${userId}`;
  const ownRatingSql = sql`(select ur.rating from user_reviews ur where ${ownReviewWhere} limit 1)`;
  const lastListenSql = sql`(select max(l.listened_at) from listens l where ${listensWhere})`;
  const REVIEW_CLAUSES: Record<string, ReturnType<typeof sql>> = {
    reviewed: sql`exists (select 1 from user_reviews ur where ${ownReviewWhere} and coalesce(ur.body_md, '') <> '')`,
    unreviewed: sql`not exists (select 1 from user_reviews ur where ${ownReviewWhere} and coalesce(ur.body_md, '') <> '')`,
    rated: sql`exists (select 1 from user_reviews ur where ${ownReviewWhere} and ur.rating is not null)`,
    listened: sql`exists (select 1 from listens l where ${listensWhere})`,
  };
  const reviewClause = str(q['review']) ? REVIEW_CLAUSES[str(q['review'])!] : undefined;
  if (reviewClause) conds.push(reviewClause);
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
  const decades = arr(q['decade']).map((d) => parseInt(d, 10)).filter(Number.isFinite);
  if (decades.length) {
    conds.push(anyOf(decades.map((d) => sql`(${localAlbums.yearGuess} >= ${d} and ${localAlbums.yearGuess} < ${d + 10})`)));
  }
  const formats = arr(q['format']);
  if (formats.length) {
    const formatClause = (f: string) =>
      f === 'lossless' ? sql`(exists (${LOSSLESS_TRACKS(localAlbums.id)}) and not exists (${LOSSY_TRACKS(localAlbums.id)}))`
        : f === 'lossy' ? sql`(not exists (${LOSSLESS_TRACKS(localAlbums.id)}))`
          : f === 'mixed' ? sql`(exists (${LOSSLESS_TRACKS(localAlbums.id)}) and exists (${LOSSY_TRACKS(localAlbums.id)}))`
            : sql`(${f} = any(${localAlbums.formats}))`;
    conds.push(anyOf(formats.map(formatClause)));
  }
  const labelNames = arr(q['label']);
  if (labelNames.length) {
    conds.push(sql`exists (select 1 from releases r where r.id = ${localAlbums.releaseId} and ${anyOf(
      labelNames.map((l) => sql`r.labels @> ${JSON.stringify([{ name: l }])}::jsonb`),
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

  const orderings: Record<string, ReturnType<typeof sql>> = {
    artist: sql`lower(coalesce(artist_guess, '')), year_guess nulls last, lower(coalesce(title_guess, ''))`,
    title: sql`lower(coalesce(title_guess, '')), lower(coalesce(artist_guess, ''))`,
    year: sql`year_guess desc nulls last, lower(coalesce(artist_guess, ''))`,
    added_date: sql`created_at desc`,
    rating: sql`${ownRatingSql} desc nulls last, lower(coalesce(artist_guess, ''))`,
    listened: sql`${lastListenSql} desc nulls last, lower(coalesce(artist_guess, ''))`,
  };
  return { conds, orderings, REVIEW_CLAUSES, ownedSql, openGap, likedSql };
}

/**
 * Facet responses are cached per (library, user, query) for a few seconds:
 * the rail refetches on every toggle and the ten count statements cost ~1 s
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

export async function createAlbumRoutes(fastify: FastifyInstance) {
  /**
   * Facet counts for the filter rail (spec BRW-1): each dimension counted
   * over the albums matching the current query, so the rail narrows down.
   */
  fastify.get('/libraries/:libraryId/albums/facets', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    const db = getDb();
    const lib = await db.select({ id: libraries.id }).from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

    const rawQuery = request.query as Record<string, unknown>;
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
    const { conds, REVIEW_CLAUSES, ownedSql, openGap, likedSql } = albumQueryParts(libraryId, userId, rawQuery);
    const where = and(...conds)!;
    // A dimension's own filter is dropped from its own counts, so a checked
    // box still shows what its siblings would add (standard faceted search).
    const whereWithout = (omit: Parameters<typeof albumQueryParts>[3]) =>
      and(...albumQueryParts(libraryId, userId, rawQuery, omit).conds)!;
    const [wState, wFormat, wDecade, wGenre, wLabel, wGap] = (['state', 'format', 'decade', 'genre', 'label', 'gap'] as const).map(whereWithout);
    type Row = Record<string, string | number | null>;
    const rows = async (query: ReturnType<typeof sql>) => (await db.execute(query)) as unknown as Row[];
    const facet = (list: Row[], key: string, label?: (v: string) => string) =>
      list.filter((r) => r[key] != null).map((r) => ({
        value: String(r[key]), ...(label ? { label: label(String(r[key])) } : {}), count: Number(r['n']),
      }));

    // The ten statements are independent; run them together (pool of
    // connections) instead of one after another.
    const [[totals], states, formats, containers, decades, genres, labels, gapRows, [gapNone]] = await Promise.all([
      rows(sql`
        select count(*)::int as total,
               count(*) filter (where ${ownedSql})::int as owned_both,
               count(*) filter (where ${REVIEW_CLAUSES['reviewed']})::int as reviewed,
               count(*) filter (where ${REVIEW_CLAUSES['rated']})::int as rated,
               count(*) filter (where ${REVIEW_CLAUSES['listened']})::int as listened,
               count(*) filter (where ${likedSql})::int as liked,
               count(*) filter (where not ${openGap(sql``)})::int as no_gap,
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
    ]);
    const total = Number(totals?.['total'] ?? 0);

    const n = (k: string) => Number(totals?.[k] ?? 0);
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
    const { limit = '50', offset = '0', sort = 'artist' } = request.query as Record<string, string>;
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

    const { conds, orderings } = albumQueryParts(libraryId, userId, request.query as Record<string, string>);
    const albums = await db
      .select()
      .from(localAlbums)
      .where(and(...conds))
      .orderBy(orderings[sort] ?? orderings['artist']!)
      .limit(Math.min(parseInt(limit, 10), 500))
      .offset(parseInt(offset, 10));

    const limitN = parseInt(limit, 10);
    const offsetN = parseInt(offset, 10);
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
        const offlineOf = await filesOfflineFields(albums.map((a) => a.id));
        return albums.map((album) => ({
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
        }));
      })(),
      nextCursor: albums.length === limitN ? String(offsetN + limitN) : null,
    });
  });

  // Get single album details
  fastify.get(
    '/libraries/:libraryId/albums/:albumId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };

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

      // Get album
      const albums = await db
        .select()
        .from(localAlbums)
        .where(
          and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId))
        );

      if (albums.length === 0) {
        throw new ApiError(404, 'Not Found', 'Album not found');
      }

      const album = albums[0];
      if (!album) {
        // Invariant: this should never happen since we checked albums.length > 0 above
        throw new ApiError(404, 'Not Found', 'Album not found');
      }
      // Deleted songs (Mark or Trash, 0073) are out of the album; an album
      // with all of them deleted is out of the library until Unmark / Restore.
      const [gone] = (await db.execute(sql`
        select ${sql.raw(albumDeletedSql(`'${album.id}'::uuid`))} as album,
               count(*)::int as tracks, coalesce(sum(lt.duration_ms), 0)::int as ms
          from local_tracks lt
         where lt.local_album_id = ${album.id} and ${sql.raw(fileDeletedSql('lt.audio_file_id'))}`)) as unknown as Array<{ album: boolean; tracks: number; ms: number }>;
      if (gone?.album) throw new ApiError(404, 'Not Found', 'Album not found');
      if (gone && gone.tracks > 0) {
        album.trackCount = Math.max(0, (album.trackCount ?? 0) - gone.tracks);
        album.totalDurationMs = Math.max(0, (album.totalDurationMs ?? 0) - gone.ms);
      }

      // Everything below depends only on the album row: run the independent
      // lookups together instead of ~24 awaits in a row (audit 2026-10-10:
      // p50 83 ms / p99 325 ms). Each group keeps its own internal order.
      const tracksP = db
        .select({
          id: localTracks.id,
          discNo: localTracks.discNo,
          trackNo: localTracks.trackNo,
          title: localTracks.titleGuess,
          artist: localTracks.artistGuess,
          durationMs: localTracks.durationMs,
          origin: localTracks.origin,
          cueStartMs: localTracks.cueStartMs,
          cueRelPath: localTracks.cueRelPath,
          fileId: files.id,
          relPath: files.relPath,
          container: files.container,
          codec: files.codec,
          lossless: files.lossless,
          bitrateKbps: files.bitrateKbps,
          sampleRate: files.sampleRate,
          bitDepth: files.bitDepth,
          sizeBytes: files.sizeBytes,
          fileStatus: files.status,
          hasEmbeddedArt: files.hasEmbeddedArt,
        })
        .from(localTracks)
        .innerJoin(files, eq(files.id, localTracks.audioFileId))
        .where(and(eq(localTracks.localAlbumId, albumId), sql.raw(trackLiveSql('files.id'))));

      const releaseP = (async () => {
        let release: Record<string, unknown> | null = null;
        let canonicalTrackRows: Record<string, unknown>[] = [];
        if (album.releaseId) {
          const relRows = await db
            .select()
            .from(releases)
            .where(eq(releases.id, album.releaseId))
            .limit(1);
          const rel = relRows[0];
          if (rel) {
            const rgRows = await db
              .select()
              .from(releaseGroups)
              .where(eq(releaseGroups.id, rel.releaseGroupId))
              .limit(1);

            // Collect external links from release.mbid, rg.mbid, discogs ids, and external_ids
            const externalLinks: Array<{ title: string; url: string; source: string }> = [];

            // Add MusicBrainz release link
            if (rel.mbid) {
              externalLinks.push({
                title: 'MusicBrainz Release',
                url: `https://musicbrainz.org/release/${rel.mbid}`,
                source: 'musicbrainz',
              });
            }

            // Add MusicBrainz release group link
            if (rgRows[0]?.mbid) {
              externalLinks.push({
                title: 'MusicBrainz Release Group',
                url: `https://musicbrainz.org/release-group/${rgRows[0].mbid}`,
                source: 'musicbrainz',
              });
            }

            // Add Discogs release link
            if (rel.discogsReleaseId) {
              externalLinks.push({
                title: 'Discogs Release',
                url: `https://www.discogs.com/release/${rel.discogsReleaseId}`,
                source: 'discogs',
              });
            }

            // Add Discogs master link
            if (rgRows[0]?.discogsmasterId) {
              externalLinks.push({
                title: 'Discogs Master',
                url: `https://www.discogs.com/master/${rgRows[0].discogsmasterId}`,
                source: 'discogs',
              });
            }

            // external ids (release and release group), tags and canonical
            // tracks only need rel and rg: fetch them together
            const extIdRowsP = db
              .select()
              .from(externalIds)
              .where(
                and(
                  inArray(externalIds.provider, ['wikidata', 'wikipedia']),
                  eq(externalIds.entityType, 'release'),
                  eq(externalIds.entityId, rel.id)
                )
              );
            const rgExtIdRowsP = rgRows[0]
              ? db
                  .select()
                  .from(externalIds)
                  .where(
                    and(
                      inArray(externalIds.provider, ['wikidata', 'wikipedia']),
                      eq(externalIds.entityType, 'release_group'),
                      eq(externalIds.entityId, rgRows[0].id)
                    )
                  )
              : Promise.resolve([]);
            const tagRowsP = db
              .select({ tag: entityTags.tag, kind: entityTags.kind, entityId: entityTags.entityId })
              .from(entityTags)
              .where(and(
                inArray(entityTags.entityId, rgRows[0] ? [rel.id, rgRows[0].id] : [rel.id]),
                inArray(entityTags.kind, ['genre', 'style']),
              ));
            const canonicalP = db
              .select()
              .from(canonicalTracks)
              .where(eq(canonicalTracks.releaseId, rel.id));
            const [extIdRows, rgExtIdRows, tagRows, canonicalRows] = await Promise.all([extIdRowsP, rgExtIdRowsP, tagRowsP, canonicalP]);
            extIdRows.forEach((row) => {
              if (row.url) {
                externalLinks.push({
                  title: row.provider === 'wikidata' ? 'Wikidata' : 'Wikipedia',
                  url: row.url,
                  source: row.provider,
                });
              }
            });

            // Also the release_group external_ids
            {
              rgExtIdRows.forEach((row) => {
                if (row.url) {
                  externalLinks.push({
                    title: row.provider === 'wikidata' ? 'Wikidata' : 'Wikipedia',
                    url: row.url,
                    source: row.provider,
                  });
                }
              });
            }

            const uniq = (kind: string) => [...new Set(tagRows.filter((t) => t.kind === kind).map((t) => t.tag))];
            release = {
              id: rel.id,
              mbid: rel.mbid ?? null,
              genres: uniq('genre'),
              styles: uniq('style'),
              title: rel.title,
              date: rel.date,
              country: rel.country,
              status: rel.status,
              barcode: rel.barcode,
              labels: rel.labels,
              trackCount: rel.trackCount,
              artistCredit: rgRows[0]?.artistCredit ?? null,
              releaseGroupMbid: rgRows[0]?.mbid ?? null,
              discogsReleaseId: rel.discogsReleaseId ?? null,
              discogsMasterId: rgRows[0]?.discogsmasterId ?? null,
              sourceOfTruth: rel.sourceOfTruth,
              externalLinks,
              fetchedAt: rel.fetchedAt?.toISOString() ?? null,
            };
            canonicalTrackRows = canonicalRows as unknown as Record<string, unknown>[];
          }
        }
        return { release, canonicalTrackRows };
      })();

      const matchP = (async () => {
        const matchRows = await db
          .select()
          .from(albumMatches)
          .where(eq(albumMatches.localAlbumId, albumId));
        const liveMatch = matchRows.find((m) => m.status === 'auto' || m.status === 'confirmed');
        // who decided it: the person by name, and the accept batch with who started it
        let provenance: MatchProvenance | null = null;
        if (liveMatch) {
          const [who] = liveMatch.decidedByUserId
            ? await getSql()<Array<{ name: string | null }>>`select display_name as name from users where id = ${liveMatch.decidedByUserId}`
            : [];
          const [batch] = liveMatch.batchId
            ? await getSql()<Array<{ id: string; created_at: Date | string; started_by: string | null }>>`
                select b.id::text as id, b.created_at, u.display_name as started_by
                  from decider_batches b left join users u on u.id = b.started_by_user_id where b.id = ${liveMatch.batchId}`
            : [];
          provenance = {
            decidedKind: liveMatch.decidedKind as DecidedKind,
            decidedBy: liveMatch.decidedBy as 'system' | 'user',
            deciderId: liveMatch.deciderId ?? null,
            deciderVersion: liveMatch.deciderVersion ?? null,
            probability: liveMatch.probability === null || liveMatch.probability === undefined ? null : Number(liveMatch.probability),
            batch: batch ? { id: batch.id, createdAt: new Date(batch.created_at).toISOString(), startedBy: batch.started_by } : null,
            person: who?.name ?? null,
            reason: liveMatch.reason ?? null,
          };
        }

        // Get editions if matched and release group has an mbid
        let editions = null;
        if (album.releaseGroupId && liveMatch) {
          const rgRow = await db
            .select()
            .from(releaseGroups)
            .where(eq(releaseGroups.id, album.releaseGroupId))
            .limit(1);
          if (rgRow[0]?.mbid) {
            const editionRows = await db
              .select({
                id: releases.id,
                mbid: releases.mbid,
                title: releases.title,
                status: releases.status,
                date: releases.date,
                country: releases.country,
                barcode: releases.barcode,
                packaging: releases.packaging,
                labels: releases.labels,
                media: releases.media,
                trackCount: releases.trackCount,
                discogsReleaseId: releases.discogsReleaseId,
              })
              .from(releases)
              .where(eq(releases.releaseGroupId, album.releaseGroupId))
              .orderBy(releases.date);

            // Count other local_albums with each release (spec ENR-1)
            const otherAlbumCounts = new Map<string, number>();
            if (editionRows.length > 0) {
              const countRows = await db.execute(sql`
                select release_id, count(*)::int as cnt from local_albums
                where release_id in ${sql`(${sql.join(editionRows.map((e) => sql`${e.id}`), sql`, `)})`}
                  and library_id = ${libraryId}
                  and id != ${albumId}
                group by release_id
              `) as unknown as Array<{ release_id: string; cnt: number }>;
              countRows.forEach((row) => otherAlbumCounts.set(row.release_id, row.cnt));
            }

            editions = {
              fetchedAt: rgRow[0].editionsFetchedAt?.toISOString() ?? null,
              releaseGroupMbid: rgRow[0].mbid,
              editions: editionRows.map((e) => ({
                releaseId: e.id,
                mbid: e.mbid,
                title: e.title,
                ...(e.status ? { status: e.status } : {}),
                ...(e.date ? { date: e.date } : {}),
                ...(e.country ? { country: e.country } : {}),
                ...(e.barcode ? { barcode: e.barcode } : {}),
                ...(e.packaging ? { packaging: e.packaging } : {}),
                labels: e.labels || [],
                media: e.media || [],
                trackCount: e.trackCount ?? 0,
                owned: e.id === album.releaseId,
                ownedByOtherAlbums: otherAlbumCounts.get(e.id) ?? 0,
                discogsReleaseId: e.discogsReleaseId ?? undefined,
              })),
            };
          }
        }
        return { liveMatch, editions, provenance };
      })();

      const artP = db
        .select({ id: images.id, origin: images.origin, license: images.licenseNote })
        .from(images)
        .where(and(eq(images.localAlbumId, albumId), eq(images.kind, 'front')))
        .limit(1);

      // Everything the album page needs to act without leaving (XO-311):
      // open/dismissed gaps, tasks (open, and done in the last 30 days),
      // scored candidates, sibling copies of the same RG.
      const gapSubjects = album.releaseGroupId ? [albumId, album.releaseGroupId] : [albumId];
      const gapsP = db
        .select()
        .from(gaps)
        .where(and(
          inArray(gaps.subjectId, gapSubjects),
          or(
            inArray(gaps.state, ['open', 'todo', 'dismissed']),
            and(eq(gaps.state, 'resolved'), isNotNull(gaps.acceptedAt), sql`${gaps.resolvedAt} > now() - interval '30 days'`),
          ),
        ))
        .orderBy(gaps.kind, gaps.flag);

      const candidatesP = (async () => {
        const candRows = await db
          .select({
            id: matchCandidates.id,
            distance: matchCandidates.distance,
            breakdown: matchCandidates.breakdown,
            source: matchCandidates.source,
            excluded: matchCandidates.excluded,
            releaseId: releases.id,
            releaseMbid: releases.mbid,
            discogsReleaseId: releases.discogsReleaseId,
            releaseTitle: releases.title,
            releaseDate: releases.date,
            releaseCountry: releases.country,
            releaseStatus: releases.status,
            releaseTrackCount: releases.trackCount,
            releaseLabels: releases.labels,
            releaseMedia: releases.media,
            sourceOfTruth: releases.sourceOfTruth,
            rgArtistCredit: releaseGroups.artistCredit,
            rgMbid: releaseGroups.mbid,
          })
          .from(matchCandidates)
          .innerJoin(releases, eq(releases.id, matchCandidates.releaseId))
          .innerJoin(releaseGroups, eq(releaseGroups.id, releases.releaseGroupId))
          .where(eq(matchCandidates.localAlbumId, albumId))
          .orderBy(sql`distance asc`);

        // Each candidate's track lengths, so the "Choose a match" comparison can
        // mark lengths that differ from your files (one query for all of them).
        const candReleaseIds = [...new Set(candRows.map((c) => c.releaseId))];
        const candTrackRows = candReleaseIds.length
          ? await db
              .select({
                releaseId: canonicalTracks.releaseId,
                mediumNo: canonicalTracks.mediumNo,
                position: canonicalTracks.position,
                title: canonicalTracks.title,
                lengthMs: canonicalTracks.lengthMs,
              })
              .from(canonicalTracks)
              .where(inArray(canonicalTracks.releaseId, candReleaseIds))
          : [];
        const candTracksByRelease = new Map<string, Array<{ disc: number; position: number | null; title: string; lengthMs: number | null }>>();
        for (const t of candTrackRows) {
          const list = candTracksByRelease.get(t.releaseId) ?? [];
          list.push({ disc: t.mediumNo ?? 1, position: t.position, title: t.title, lengthMs: t.lengthMs });
          candTracksByRelease.set(t.releaseId, list);
        }
        return { candRows, candTracksByRelease };
      })();

      const duplicatesP = album.releaseGroupId
        ? db
            .select({
              id: localAlbums.id,
              title: localAlbums.titleGuess,
              artist: localAlbums.artistGuess,
              trackCount: localAlbums.trackCount,
              formats: localAlbums.formats,
              state: localAlbums.state,
              dirPaths: localAlbums.dirPaths,
            })
            .from(localAlbums)
            .where(and(
              eq(localAlbums.releaseGroupId, album.releaseGroupId),
              sql`${localAlbums.id} != ${albumId}`,
              sql.raw(albumLiveSql('local_albums.id')),
            ))
        : Promise.resolve([]);

      // GAP-3: physical copies of this release group from the synced Discogs
      // collection (user data — stays inside this library).
      // An item the owner added from this album carries local_album_id even
      // before the album has a release group.
      const physicalP = db.execute(sql`
            select id, folder_name, media_condition, sleeve_condition, rating, push_state, push_error,
                   formats, basic_info, discogs_release_id, created_at,
                   collection_source_relayed(collection_source_id) as relayed,
                   (select s.username from collection_sources s where s.id = collection_source_id) as service
            from collection_items
            where library_id = ${libraryId} and removed_at is null and push_state is distinct from 'removing'
              and (local_album_id = ${albumId}${album.releaseGroupId ? sql` or release_group_id = ${album.releaseGroupId}` : sql``})
              -- a relayed copy of a record tagave's own source holds is listed once (0098)
              and collection_item_listed(collection_items)
            order by date_added desc nulls last, created_at desc`) as unknown as Promise<Array<Record<string, unknown>>>;

      const artistsGenresP = (async () => {
        let artists: Array<{ id: string | null; name: string; position: number }> = [];
        let genres: { effective: string[]; styles: string[]; raw: Array<{ tag: string; kind: string; source: string; weight: number | null }> } = {
          effective: [],
          styles: [],
          raw: [],
        };

        if (album.releaseGroupId) {
          // artists from release_group_artists and the release group's tags, together
          const [artistRows, rgTagRows] = await Promise.all([
            db
              .select({
                artistId: releaseGroupArtists.artistId,
                creditedName: sql<string>`coalesce(nullif(${releaseGroupArtists.creditedName}, ''), ${canonicalArtists.name})`,
                position: releaseGroupArtists.position,
              })
              .from(releaseGroupArtists)
              .innerJoin(canonicalArtists, eq(releaseGroupArtists.artistId, canonicalArtists.id))
              .where(eq(releaseGroupArtists.releaseGroupId, album.releaseGroupId))
              .orderBy(releaseGroupArtists.position),
            db
              .select()
              .from(entityTags)
              .where(
                and(
                  eq(entityTags.entityType, 'release_group'),
                  eq(entityTags.entityId, album.releaseGroupId)
                )
              ),
          ]);

          artists = artistRows.map((row) => ({
            id: row.artistId,
            name: row.creditedName,
            position: row.position,
          }));

          let rawTags = rgTagRows.map((row) => ({
            tag: row.tag,
            kind: row.kind as 'genre' | 'style' | 'tag',
            source: row.source,
            weight: row.weight ? Number(row.weight) : null,
          }));

          const libSettings2 = lib[0];
          const settings2 = typeof libSettings2?.settings === 'string'
            ? JSON.parse(libSettings2.settings)
            : (libSettings2?.settings ?? {});
          const genreMapRaw2 = (settings2 as Record<string, any>)['genreMap'] ?? null;
          const map2 = normalizeGenreMap(genreMapRaw2);

          const effective = effectiveGenres(rawTags, map2);
          genres = {
            effective: effective.genres,
            styles: effective.styles,
            raw: rawTags,
          };
        }
        return { artists, genres };
      })();

      // Folder maintenance (XO-364): a lossless+lossy mix can be split; a
      // split-off album can be merged back.
      const mixP = db.execute(sql`
        select bool_or(af.lossless is true) as any_lossless, bool_or(af.lossless is false) as any_lossy
          from local_tracks lt join files af on af.id = lt.audio_file_id
         where lt.local_album_id = ${album.id}`) as unknown as Promise<Array<{ any_lossless: boolean | null; any_lossy: boolean | null }>>;

      const [
        trackRows, { release, canonicalTrackRows }, { liveMatch, editions, provenance }, art, gapRows,
        { candRows, candTracksByRelease }, duplicateRows, physicalRows, { artists, genres },
        idStates, [mix], mergeCandidates, artFetch, folders, offlineOf,
      ] = await Promise.all([
        tracksP, releaseP, matchP, artP, gapsP,
        candidatesP, duplicatesP, physicalP, artistsGenresP,
        identifyRequestStates([album.id]), mixP,
        // Compilations: an album built by "Treat as one album" can be split
        // back; albums that look like more pieces of this one are offered.
        findMergeCandidates(db, { libraryId: album.libraryId, albumId: album.id, limit: 200 }),
        artFetchState(album.id, album.libraryId),
        albumFolders(db, album.id, album.dirPaths ?? [], lib[0]?.settings),
        filesOfflineFields([album.id]),
      ]);

      const discogsCollectionItems = physicalRows.map((r) => ({
        id: String(r['id']),
        // a relayed copy names the app it comes from in place of a Discogs folder
        folder: r['relayed'] ? sourceLabel(MC_COLLECTION_PROVIDER, (r['service'] as string | null) ?? null) : String(r['folder_name'] ?? 'All'),
        format: physicalFormatLabel(r['formats']) ?? physicalFormatLabel((r['basic_info'] as Record<string, unknown> | null)?.['formats']),
        ...(r['discogs_release_id'] != null ? { discogsReleaseId: Number(r['discogs_release_id']) } : {}),
        ...(r['media_condition'] ? { mediaCondition: String(r['media_condition']) } : {}),
        ...(r['sleeve_condition'] ? { sleeveCondition: String(r['sleeve_condition']) } : {}),
        ...(typeof r['rating'] === 'number' && r['rating'] > 0 ? { rating: r['rating'] } : {}),
        ...(r['push_state'] ? { pushState: String(r['push_state']) } : {}),
        ...(r['push_error'] ? { pushError: String(r['push_error']) } : {}),
      }));

      const missingTracks = canonicalTrackRows
        .filter((c) => !c['isDataTrack'] && !c['isVideo'])
        .filter((c) => !trackRows.some(
          (t) => (t.discNo ?? 1) === ((c['mediumNo'] as number | null) ?? 1) && t.trackNo === c['position'],
        ))
        .map((c) => ({
          disc: c['mediumNo'] ?? 1,
          position: c['position'],
          title: c['title'],
          lengthMs: c['lengthMs'] ?? null,
        }));

      const isCueImage = trackRows.some((t) => t.origin === 'cue');
      const cueRelPath = trackRows.find((t) => t.origin === 'cue')?.cueRelPath ?? null;

      const idState = idStates.get(album.id);
      const pendingIdentify = idState?.pending ?? null;
      const identifyRequest = idState?.request ?? null;
      const mixed = mix?.any_lossless === true && mix?.any_lossy === true;
      const splitFrom = splitOriginOf(album.clusterKey);
      const merged = isMergedKey(album.clusterKey);

      reply.status(200).send({
        id: album.id,
        libraryId: album.libraryId,
        releaseGroupId: album.releaseGroupId ?? null,
        title: album.titleGuess,
        artistCredit: displayArtistName(album.artistGuess),
        year: album.yearGuess,
        state: album.state,
        pendingIdentify,
        identifyRequest,
        mixed,
        splitFrom,
        merged,
        mergeCandidates,
        ...offlineOf(album.id),
        dirPaths: album.dirPaths,
        formats: album.formats,
        discCount: album.discCount,
        trackCount: album.trackCount,
        totalDurationMs: album.totalDurationMs,
        coverUrl: art[0] ? `/api/v1/images/album/${album.id}` : null,
        coverOrigin: art[0]?.origin ?? null,
        artFetch,
        folders,
        isCueImage,
        cueRelPath,
        release,
        match: liveMatch
          ? {
              status: liveMatch.status,
              decidedBy: liveMatch.decidedBy,
              distance: Number(liveMatch.distance),
              decidedAt: liveMatch.decidedAt?.toISOString() ?? null,
              reason: liveMatch.reason,
              releaseGroupOnly: liveMatch.releaseGroupOnly,
              ...(provenance ? {
                decidedKind: provenance.decidedKind, deciderId: provenance.deciderId, deciderVersion: provenance.deciderVersion,
                probability: provenance.probability, batch: provenance.batch, person: provenance.person,
              } : {}),
            }
          : null,
        editions,
        tracks: trackRows
          .sort((a, b) => (a.discNo ?? 1) - (b.discNo ?? 1) || (a.trackNo ?? 0) - (b.trackNo ?? 0))
          .map((t) => {
            const canon = canonicalTrackRows.find(
              (c) => (c['mediumNo'] ?? 1) === (t.discNo ?? 1) && c['position'] === t.trackNo,
            );
            return {
              id: t.id,
              discNo: t.discNo,
              trackNo: t.trackNo,
              title: t.title,
              artist: t.artist,
              durationMs: t.durationMs,
              origin: t.origin,
              cueStartMs: t.cueStartMs,
              canonicalTitle: (canon?.['title'] as string) ?? null,
              canonicalDurationMs: (canon?.['lengthMs'] as number) ?? null,
              file: {
                id: t.fileId,
                relPath: t.relPath,
                container: t.container,
                codec: t.codec,
                lossless: t.lossless,
                bitrateKbps: t.bitrateKbps,
                sampleRate: t.sampleRate,
                bitDepth: t.bitDepth,
                sizeBytes: t.sizeBytes,
                status: t.fileStatus,
                hasEmbeddedArt: t.hasEmbeddedArt,
              },
            };
          }),
        createdAt: album.createdAt?.toISOString() || new Date().toISOString(),
        missingTracks,
        // A noCover flag on an album that has its front image is stale (the
        // flag was computed before the art landed); never show it.
        gaps: gapRows.filter((g) => !(art[0] && g.kind === 'quality' && g.flag === 'noCover' && g.state !== 'resolved')).map((g) => ({
          id: g.id,
          kind: g.kind,
          state: g.state,
          dismissReason: g.dismissReason,
          details: g.details,
          flag: g.flag,
          acceptedAt: g.acceptedAt?.toISOString() ?? null,
          resolvedAt: g.resolvedAt?.toISOString() ?? null,
          note: g.note,
        })),
        candidates: candRows.map((c) => ({
          id: c.id,
          releaseId: c.releaseId,
          releaseMbid: c.releaseMbid ?? null,
          discogsReleaseId: c.discogsReleaseId ?? null,
          title: c.releaseTitle,
          artistCredit: Array.isArray(c.rgArtistCredit)
            ? (c.rgArtistCredit as string[]).join(', ')
            : String(c.rgArtistCredit ?? ''),
          date: c.releaseDate,
          country: c.releaseCountry,
          status: c.releaseStatus,
          trackCount: c.releaseTrackCount,
          labels: c.releaseLabels,
          // media + first label tell apart two Discogs pressings that share
          // title, date, country and track count (same distance, same row)
          format: mediaSummary(c.releaseMedia),
          label: labelSummary(c.releaseLabels),
          distance: Number(c.distance),
          breakdown: c.breakdown,
          source: c.source,
          provider: c.sourceOfTruth,
          rgMbid: c.rgMbid ?? null,
          excluded: c.excluded,
          tracks: (candTracksByRelease.get(c.releaseId) ?? [])
            .sort((a, b) => a.disc - b.disc || (a.position ?? 0) - (b.position ?? 0)),
        })),
        artists,
        genres,
        duplicates: duplicateRows,
        physicalOwnershipState: discogsCollectionItems.length > 0 ? 'owned' : 'not_owned',
        discogsCollectionItems,
      });
    }
  );

  // Re-fetch cover art for one album
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/fetch-art',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const [album] = await getDb().select({ id: localAlbums.id }).from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId))).limit(1);
      if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
      const task = await saveMaintenanceTask(getSql(), {
        libraryId, kind: 'cover', scope: albumId, subjectId: albumId, queue: 'art.fetch',
        input: { localAlbumId: albumId }, stage: 'Waiting to look for cover art',
      });
      const queued = task.state === 'failed' || task.state === 'interrupted'
        ? await restartMaintenanceTask(getSql(), libraryId, task.id, task.attempt)
        : task;
      await dispatchMaintenance(task.id, request.log);
      reply.status(202).send({ ok: true, jobId: queued?.attempt_id ?? null, artFetch: await artFetchState(albumId, libraryId) });
    }
  );

  const coverEmbedPath = '/libraries/:libraryId/albums/:albumId/embed-cover';
  const coverOwner = { config: { permission: 'system.manage' as const } };
  type CoverParams = { libraryId: string; albumId: string };
  fastify.get<{ Params: CoverParams }>(coverEmbedPath, coverOwner, async ({ params: { libraryId, albumId } }) => {
    const task = await latestMaintenanceTask(getSql(), libraryId, 'embed-cover', albumId);
    return { task: task ? await liveMaintenanceView(task) : null };
  });

  fastify.post<{ Params: CoverParams }>(coverEmbedPath, coverOwner, async (request, reply) => {
    const { libraryId, albumId } = request.params;
    const sql = getSql();
    const [album] = await sql<{ enabled: boolean | null }[]>`
      select libraries.settings->'tagWritesEnabled' = 'true'::jsonb as enabled
        from libraries join local_albums a on a.library_id = libraries.id
       where libraries.id = ${libraryId} and a.id = ${albumId}`;
    if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
    if (!album.enabled) throw new ApiError(403, 'Forbidden', 'Enable tag writes in Tag preferences to embed artwork.');
    const rows = await sql<{ id: string }[]>`
      select distinct f.id from local_tracks t join files f on f.id = t.audio_file_id
       where t.local_album_id = ${albumId} and f.library_id = ${libraryId}
         and not exists (select 1 from file_deletions d where d.file_id = f.id)`;
    if (rows.length === 0) throw new ApiError(409, 'Conflict', 'There are no music files to update.');
    const task = await saveMaintenanceTask(sql, {
      libraryId, kind: 'embed-cover', scope: albumId, subjectId: albumId, queue: 'files.embedCover',
      input: { albumId, fileIds: rows.map(({ id }) => id) }, stage: 'Cover embedding queued',
    });
    await dispatchMaintenance(task.id, request.log);
    return reply.status(202).send({ task: await liveMaintenanceView(task) });
  });

  // IDN-6 manual entry: paste a MusicBrainz release / release-group URL or id,
  // or a Discogs release / master URL or id. A release matches outright; a
  // release group (a bare id may be one) comes back from the worker as a list
  // of its releases to pick from — see identifyRequest on the album detail.
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/match-mbid',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const { input } = (request.body ?? {}) as { input?: string };
      const parsed = parseMatchInput(input);
      if (!parsed.ok) throw new ApiError(400, 'Bad Request', parsed.message);

      const db = getDb();
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const pending = await pendingIdentifyJob(albumId);
      if (pending) {
        reply.status(409).send({ status: 409, title: 'Conflict', detail: 'An identification request is already queued for this album — cancel it before submitting another.', pending });
        return;
      }
      const boss = await getBoss();
      const jobId = await boss.send('identify.album', { localAlbumId: albumId, force: true, requestedBy: IDENTIFY_REQUESTED_BY_OWNER, requestedByUserId: request.user.id, ...pinnedJobData(parsed.target) }, {
        singletonKey: IDENTIFY_SINGLETON(albumId),
        priority: IDENTIFY_PRIORITY.manual,
      });
      // Two requests that both passed the check above (a double click): the
      // singleton key keeps one job, and the second send returns no id. Say
      // so, instead of answering 202 for a request that was not queued.
      if (!jobId) {
        const winner = await pendingIdentifyJob(albumId);
        if (winner) {
          reply.status(409).send({ status: 409, title: 'Conflict', detail: 'An identification request is already queued for this album — cancel it before submitting another.', pending: winner });
          return;
        }
      }
      const t = parsed.target;
      const now = (await identifyRequestStates([albumId])).get(albumId);
      reply.status(202).send({
        ok: true,
        ...(t.source === 'musicbrainz' ? { mbid: t.mbid, entity: t.entity } : { discogs: { kind: t.kind, id: t.id } }),
        jobId,
        pending: now?.pending ?? null,
        identifyRequest: now?.request ?? null,
      });
    }
  );

  // Re-run identification for one album (spec IDN-6)
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/identify',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const pending = await pendingIdentifyJob(albumId);
      if (pending) {
        reply.status(409).send({ status: 409, title: 'Conflict', detail: 'An identification request is already queued for this album — cancel it before submitting another.', pending });
        return;
      }
      const boss = await getBoss();
      const jobId = await boss.send('identify.album', { localAlbumId: albumId, force: true, requestedBy: IDENTIFY_REQUESTED_BY_OWNER }, {
        singletonKey: IDENTIFY_SINGLETON(albumId),
        priority: IDENTIFY_PRIORITY.manual,
      });
      reply.status(202).send({ ok: true, jobId, pending: await pendingIdentifyJob(albumId) });
    }
  );

  // Cancel the queued identification request for an album (manual pin,
  // re-identify or the sweep's own job). An active job cannot be interrupted;
  // it is marked cancelled and finishes on the worker.
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/identify-request/cancel',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const pending = await pendingIdentifyJob(albumId);
      if (!pending) throw new ApiError(404, 'Not Found', 'No identification request is queued for this album');
      await cancelIdentifyJob(await getBoss(), pending.id);
      // a running job finishes on the worker and records its own outcome
      if (pending.state !== 'active') await recordCancelled(albumId, pending);
      reply.send({ cancelled: pending.id, wasActive: pending.state === 'active', identifyRequest: await identifyRequestView(albumId) });
    }
  );

  // BRW-2: Get editions for an album (on-demand fetch with polling)
  fastify.get(
    '/libraries/:libraryId/albums/:albumId/editions',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');
      const album = albums[0]!;

      if (!album.releaseGroupId) {
        // Unmatched albums simply have no editions yet (the page asks for every album).
        return reply.status(200).send({ fetchedAt: null, releaseGroupMbid: null, editions: [] });
      }

      const rgRows = await db
        .select()
        .from(releaseGroups)
        .where(eq(releaseGroups.id, album.releaseGroupId))
        .limit(1);
      if (!rgRows[0]) throw new ApiError(404, 'Not Found', 'Release group not found');
      const rg = rgRows[0]!;

      if (!rg.mbid) {
        throw new ApiError(400, 'Bad Request', 'Release group has no MusicBrainz ID');
      }

      // Opening the page fetches nothing (owner's rule, 2026-09-08): the Editions
      // tab offers "Fetch editions", which passes ?fetch=1 on first fetch, and
      // POST …/editions/refresh for a re-fetch. `fetching` tells the page whether
      // to poll.
      if ((request.query as Record<string, unknown>)['fetch'] === '1' && !rg.editionsFetchedAt) {
        const boss = await getBoss();
        await boss.send('editions.fetch', { releaseGroupId: album.releaseGroupId }, { singletonKey: `editions:${rg.id}` });
      }
      const editionsInFlight = ((await db.execute(sql`
        select 1 as x from pgboss.job
        where name = 'editions.fetch' and singleton_key = ${'editions:' + rg.id} and state in ('created', 'retry', 'active')
        limit 1`)) as unknown as unknown[]).length > 0;

      const editionRows = await db
        .select({
          id: releases.id,
          mbid: releases.mbid,
          title: releases.title,
          status: releases.status,
          date: releases.date,
          country: releases.country,
          barcode: releases.barcode,
          packaging: releases.packaging,
          labels: releases.labels,
          media: releases.media,
          trackCount: releases.trackCount,
        })
        .from(releases)
        .where(eq(releases.releaseGroupId, album.releaseGroupId))
        .orderBy(releases.date);

      // Count other local_albums with each release
      const otherAlbumCounts = new Map<string, number>();
      if (editionRows.length > 0) {
        const countRows = await db.execute(sql`
          select release_id, count(*)::int as cnt from local_albums
          where release_id in ${sql`(${sql.join(editionRows.map((e) => sql`${e.id}`), sql`, `)})`}
            and library_id = ${libraryId}
            and id != ${albumId}
          group by release_id
        `) as unknown as Array<{ release_id: string; cnt: number }>;
        countRows.forEach((row) => otherAlbumCounts.set(row.release_id, row.cnt));
      }

      reply.status(200).send({
        fetchedAt: rg.editionsFetchedAt?.toISOString() ?? null,
        fetching: editionsInFlight,
        releaseGroupMbid: rg.mbid,
        editions: editionRows.map((e) => ({
          releaseId: e.id,
          mbid: e.mbid,
          title: e.title,
          ...(e.status ? { status: e.status } : {}),
          ...(e.date ? { date: e.date } : {}),
          ...(e.country ? { country: e.country } : {}),
          ...(e.barcode ? { barcode: e.barcode } : {}),
          ...(e.packaging ? { packaging: e.packaging } : {}),
          labels: e.labels || [],
          media: e.media || [],
          trackCount: e.trackCount ?? 0,
          owned: e.id === album.releaseId,
          ownedByOtherAlbums: otherAlbumCounts.get(e.id) ?? 0,
        })),
      });
    }
  );

  // BRW-2: Refresh editions (force re-fetch)
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/editions/refresh',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');
      const album = albums[0]!;

      if (!album.releaseGroupId) {
        throw new ApiError(400, 'Bad Request', 'Album has no matched release group');
      }

      const boss = await getBoss();
      await boss.send(
        'editions.fetch',
        { releaseGroupId: album.releaseGroupId, force: true },
        { singletonKey: `editions:${album.releaseGroupId}` }
      );
      reply.status(202).send({ ok: true });
    }
  );

  // IDN-3: Match at release-group level (owner chooses "any edition")
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/match-any-edition',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      // Verify album belongs to the specified library
      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');

      const matches = await db
        .select()
        .from(albumMatches)
        .where(
          and(
            eq(albumMatches.localAlbumId, albumId),
            sql`status in ('auto', 'confirmed')`
          )
        )
        .limit(1);
      if (matches.length === 0) throw new ApiError(404, 'Not Found', 'No live match');

      const match = matches[0]!;
      await db
        .update(albumMatches)
        .set({
          releaseGroupOnly: true,
          reason: (match.reason ? `${match.reason}; ` : '') + 'any edition (owner)',
          decidedBy: 'user',
          decidedKind: 'user',
          decidedByUserId: request.user.id,
        })
        .where(eq(albumMatches.id, match.id));

      reply.status(200).send({ ok: true });
    }
  );

  // IDN-3: Clear "any edition" flag
  fastify.delete(
    '/libraries/:libraryId/albums/:albumId/match-any-edition',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      // Verify album belongs to the specified library
      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');

      const matches = await db
        .select()
        .from(albumMatches)
        .where(
          and(
            eq(albumMatches.localAlbumId, albumId),
            sql`status in ('auto', 'confirmed')`
          )
        )
        .limit(1);
      if (matches.length === 0) throw new ApiError(404, 'Not Found', 'No live match');

      const match = matches[0]!;
      const newReason = match.reason
        ? match.reason.replace(/;\s*any edition \(owner\)$/, '')
        : null;
      await db
        .update(albumMatches)
        .set({
          releaseGroupOnly: false,
          reason: newReason,
        })
        .where(eq(albumMatches.id, match.id));

      reply.status(200).send({ ok: true });
    }
  );

  // Create field lock for an album
  fastify.patch(
    '/libraries/:libraryId/albums/:albumId/fields',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const { field, value, reason } = request.body as { field: string; value: unknown; reason?: string };

      if (!field) throw new ApiError(400, 'Bad Request', 'field is required');

      const db = getDb();

      // Verify library ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      // Verify album belongs to the specified library
      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');

      // Create the field lock
      const result = await db
        .insert(fieldLocks)
        .values({
          libraryId,
          scope: 'album',
          scopeId: albumId,
          field,
          value,
          reason: reason ?? null,
          createdBy: request.user.id,
        })
        .returning({
          id: fieldLocks.id,
          field: fieldLocks.field,
          value: fieldLocks.value,
          createdAt: fieldLocks.createdAt,
          createdBy: fieldLocks.createdBy,
        });

      if (result.length === 0) throw new ApiError(500, 'Internal Server Error', 'Failed to create field lock');

      // Write to audit log
      const lock = result[0]!;
      await db.insert(auditLog).values({
        libraryId,
        actorUserId: request.user.id,
        action: 'lock.create',
        subjectType: 'field',
        subjectId: lock.id,
        payload: {
          album_id: albumId,
          field,
          value,
        },
      });

      reply.status(201).send(lock);
    }
  );

  // Search albums
  fastify.get('/search', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { q, type = 'album', limit = '20' } = request.query as Record<string, string>;

    if (!q) {
      throw new ApiError(400, 'Bad Request', 'Search query required');
    }

    const db = getDb();

    // Every library on the install (all of them are shared)
    const userLibraries = await db
      .select()
      .from(libraries);

    const libraryIds = userLibraries.map((l) => l.id);

    // Search albums across libraries
    const results: any[] = [];

    if (type === 'album' || type === 'all') {
      const albums = await db
        .select()
        .from(localAlbums)
        .where(sql.raw(albumLiveSql('local_albums.id')))
        .limit(parseInt(limit, 10));

      const filtered = albums.filter(
        (a) =>
          libraryIds.includes(a.libraryId) &&
          (a.titleGuess?.toLowerCase().includes(q.toLowerCase()) ||
            a.artistGuess?.toLowerCase().includes(q.toLowerCase()))
      );

      const offlineOf = await filesOfflineFields(filtered.map((a) => a.id));
      results.push(
        ...filtered.map((a) => ({
          type: 'album',
          id: a.id,
          title: a.titleGuess,
          artist: a.artistGuess,
          libraryId: a.libraryId,
          ...offlineOf(a.id),
        }))
      );
    }

    reply.status(200).send({ results: results.slice(0, parseInt(limit, 10)) });
  });

  // --- Folder maintenance (XO-364) ------------------------------------------

  const ownedAlbum = async (userId: string, libraryId: string, albumId: string) => {
    const db = getDb();
    const lib = await db.select({ id: libraries.id }).from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
    const [album] = await db.select({ id: localAlbums.id, dirPaths: localAlbums.dirPaths, clusterKey: localAlbums.clusterKey })
      .from(localAlbums)
      .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)));
    if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
    return album;
  };
  const relDirOf = (relPath: string) => {
    const i = relPath.lastIndexOf('/');
    return i < 0 ? '' : relPath.slice(0, i);
  };
  const recluster = async (libraryId: string, dirs: Array<{ scanRootId: string; dirPath: string }>) => {
    const boss = await getBoss();
    for (const d of dirs) {
      await boss.send('cluster.dir', { libraryId, scanRootId: d.scanRootId, dirPath: d.dirPath },
        { singletonKey: `cluster:${d.scanRootId}:${d.dirPath}`, singletonSeconds: 30, startAfter: 5 });
    }
  };
  const splitFailure = (err: unknown): never => {
    if (err instanceof SplitError) throw new ApiError(err.status, err.status === 404 ? 'Not Found' : 'Conflict', err.message);
    throw err;
  };
  const mergeFailure = (err: unknown): never => {
    if (err instanceof MergeError) {
      throw new ApiError(err.status, err.status === 404 ? 'Not Found' : err.status === 400 ? 'Bad Request' : 'Conflict', err.message);
    }
    throw err;
  };

  /**
   * Rescan the album's folder(s): one scan.dir per (root, directory) holding
   * its files — new files indexed, vanished ones dropped, changed and
   * previously failed ones re-parsed, the folder re-clustered. Seconds.
   */
  fastify.post('/libraries/:libraryId/albums/:albumId/rescan', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    const album = await ownedAlbum(request.user.id, libraryId, albumId);
    const db = getDb();

    const fileRows = await db
      .select({ scanRootId: audioFileRows.scanRootId, relPath: audioFileRows.relPath })
      .from(localTrackRows)
      .innerJoin(audioFileRows, eq(audioFileRows.id, localTrackRows.audioFileId))
      .where(eq(localTrackRows.localAlbumId, albumId));
    const targets = new Map<string, { scanRootId: string; dirPath: string }>();
    for (const f of fileRows) {
      const dirPath = relDirOf(f.relPath);
      targets.set(`${f.scanRootId}\n${dirPath}`, { scanRootId: f.scanRootId, dirPath });
    }
    if (targets.size === 0) {
      // Every track row is gone (folder already re-clustered away): fall back
      // to the recorded folders — only when the library has a single root, so
      // a same-named folder on another root cannot be marked missing by mistake.
      const roots = await db.select({ id: scanRootRows.id }).from(scanRootRows).where(eq(scanRootRows.libraryId, libraryId));
      if (roots.length === 1) {
        for (const dirPath of album.dirPaths ?? []) targets.set(`${roots[0]!.id}\n${dirPath}`, { scanRootId: roots[0]!.id, dirPath });
      }
    }
    if (targets.size === 0) throw new ApiError(409, 'Conflict', 'This album has no folder to rescan');

    const boss = await getBoss();
    // pg-boss returns null when the same folder is already queued (singleton key)
    const queued: AlbumRescanResponse['queued'] = [];
    for (const t of targets.values()) {
      const jobId = await boss.send('scan.dir', { ...t, reason: `album:${albumId}` }, { singletonKey: `scan.dir:${t.scanRootId}:${t.dirPath}` });
      queued.push({ ...t, jobId: jobId ?? null, alreadyQueued: jobId === null });
    }
    // a folder it queued is on an offline music folder: the scan still queues, and waits for it (spec §5)
    const away = await notOnlineRoots(getSql());
    const body: AlbumRescanResponse = queued.some((q) => away.has(q.scanRootId)) ? { queued, waiting: true } : { queued };
    reply.status(202).send(body);
  });

  /** Split a lossless+lossy album; the other copies get their own album, pinned by cluster overrides. */
  fastify.post('/libraries/:libraryId/albums/:albumId/split-by-format', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    await ownedAlbum(request.user.id, libraryId, albumId);
    const keep = (request.body as { keep?: unknown } | null)?.keep === 'lossy' ? 'lossy' : 'lossless';
    const db = getDb();

    const result = await splitAlbumByFormat(db, { libraryId, albumId, userId: request.user.id, keep }).catch(splitFailure);
    await recluster(libraryId, result.dirs);
    await albumsChanged(libraryId, [albumId, result.newAlbumId], request.log);
    // the new album is pending; identify it now rather than at the sweep's pace
    const boss = await getBoss();
    await boss.send('identify.album', { localAlbumId: result.newAlbumId },
      { singletonKey: IDENTIFY_SINGLETON(result.newAlbumId), priority: IDENTIFY_PRIORITY.manual });
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ newAlbumId: result.newAlbumId, moved: result.movedFileIds.length, kept: result.keptFileIds.length });
  });

  /** Undo a split: the split-off album's files return to the original; the folder re-clusters. */
  fastify.post('/libraries/:libraryId/albums/:albumId/merge-back', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    await ownedAlbum(request.user.id, libraryId, albumId);
    const db = getDb();

    const result = await mergeSplitAlbum(db, { libraryId, albumId }).catch(splitFailure);
    // The split-off album is gone: its queued identify jobs go too.
    await cancelQueuedIdentifyFor(await getBoss(), [albumId]).catch((err: Error) =>
      request.log.warn({ err: err.message }, 'could not cancel identify jobs of the merged-back album'));
    await recluster(libraryId, result.dirs);
    await albumsChanged(libraryId, [result.originalAlbumId, albumId], request.log);
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ originalAlbumId: result.originalAlbumId, moved: result.fileIds.length });
  });

  /**
   * "Treat as one album": the selected albums become one without moving a
   * file. Every file is pinned to the kept album (targetId, else the one with
   * the most tracks) so rescans keep the merge; the others are removed. An
   * album that was not identified is queued for identification with all its
   * tracks in view.
   */
  fastify.post('/libraries/:libraryId/albums/merge', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    const db = getDb();
    const lib = await db.select({ id: libraries.id }).from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
    const body = (request.body ?? {}) as { albumIds?: unknown; targetId?: unknown };
    const uuid = /^[0-9a-f-]{36}$/i;
    const albumIds = Array.isArray(body.albumIds) ? body.albumIds.filter((x): x is string => typeof x === 'string' && uuid.test(x)) : [];
    const targetId = typeof body.targetId === 'string' && uuid.test(body.targetId) ? body.targetId : undefined;
    if (albumIds.length > MERGE_MAX_ALBUMS) throw new ApiError(400, 'Bad Request', `At most ${MERGE_MAX_ALBUMS} albums can be merged at once`);

    const result = await mergeAlbums(db, { libraryId, albumIds, userId: request.user.id, ...(targetId ? { targetId } : {}) }).catch(mergeFailure);
    const boss = await getBoss();
    // The merged-away albums are gone: their queued identify jobs go too.
    await cancelQueuedIdentifyFor(boss, result.mergedAlbumIds).catch((err: Error) =>
      request.log.warn({ err: err.message }, 'could not cancel identify jobs of merged albums'));
    if (result.needsIdentify) {
      await boss.send('identify.album', { localAlbumId: result.albumId },
        { singletonKey: IDENTIFY_SINGLETON(result.albumId), priority: IDENTIFY_PRIORITY.manual });
    }
    await albumsChanged(libraryId, [result.albumId, ...result.mergedAlbumIds], request.log);
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ albumId: result.albumId, mergedAlbumIds: result.mergedAlbumIds, files: result.fileIds.length, identifyQueued: result.needsIdentify });
  });

  /** Undo "Treat as one album": the files are unpinned and their folders re-cluster by the usual rules. */
  fastify.post('/libraries/:libraryId/albums/:albumId/unmerge', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    await ownedAlbum(request.user.id, libraryId, albumId);
    const db = getDb();
    const result = await unmergeAlbum(db, { libraryId, albumId }).catch(mergeFailure);
    await recluster(libraryId, result.dirs);
    await albumsChanged(libraryId, [result.albumId, ...result.restoredAlbumIds], request.log);
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ albumId: result.albumId, files: result.fileIds.length, folders: result.dirs.length, restoredAlbumIds: result.restoredAlbumIds });
  });
}
