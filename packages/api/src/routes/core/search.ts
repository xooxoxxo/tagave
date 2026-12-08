import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { albumLiveSql, libraries, trackLiveSql } from '@tagave/db';

/** Deleted songs and albums (0073) are not found. */
const LIVE_ALBUM = sql.raw(albumLiveSql('la.id'));
const LIVE_TRACK = sql.raw(trackLiveSql('lt.audio_file_id'));
import { getDb } from '../../db.js';
import { containsPattern, escapeLike, foldedColumn, foldedValue, textMatches, textSimilar } from '../../lib/textMatch.js';
import { filesOfflineFields } from '../../lib/filesOffline.js';
import { ApiError } from '../../middleware/errorHandler.js';

/**
 * Match tier of one text column against the query, lower is better:
 *   0 exact
 *   1 starts with the query as whole words   ("road salt" → "Road Salt One")
 *   2 the query's whole words appear anywhere ("salt" → "Road Salt One")
 *   3 starts with the query mid-word          ("salt" → "Salty Dog")
 *   4 a later word starts with the query      ("salt" → "Sea Saltwater")
 *   5 substring anywhere
 *   6 fuzzy only, or a null column            ("salt" → "Salva")
 *
 * `words` is the query folded to lowercase words joined by single spaces;
 * the column is folded the same way in SQL, so punctuation never breaks a
 * word match.
 */
export function rankSql(column: SQL, lowered: string, words: string, like: string): SQL {
  const plain = foldedColumn(column);
  const folded = sql`(' ' || regexp_replace(${plain}, '[^[:alnum:]]+', ' ', 'g') || ' ')`;
  const w = escapeLike(words);
  const hasWords = words !== '';
  return sql`(case
    when ${plain} = ${foldedValue(lowered)} then 0
    ${hasWords ? sql`when ${folded} like ${foldedValue(' ' + w + ' %')} then 1
    when ${folded} like ${foldedValue('% ' + w + ' %')} then 2` : sql``}
    when ${plain} like ${foldedValue(escapeLike(lowered) + '%')} then 3
    ${hasWords ? sql`when ${folded} like ${foldedValue('% ' + w + '%')} then 4` : sql``}
    when ${textMatches(column, like)} then 5
    else 6 end)`;
}


/** The query folded to lowercase words, the same way rankSql folds a column. */
export function foldWords(query: string): string {
  return query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The kinds a search can be narrowed to (⌘K `@album`, `@artist`, `@song`, `@label`, `@credit`). */
export const SEARCH_KINDS = ['albums', 'artists', 'tracks', 'labels', 'credits'] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

/** `?kind=` read leniently: anything else searches every kind but labels. */
export function searchKind(raw: unknown): SearchKind | null {
  return typeof raw === 'string' && (SEARCH_KINDS as readonly string[]).includes(raw) ? (raw as SearchKind) : null;
}

/** Rows per group: 8 side by side, more when the search is narrowed to one kind. */
export const GROUP_LIMIT = 8;
export const KIND_LIMIT = 24;

/**
 * BRW-4: one box over albums, artists, tracks. Trigram similarity handles
 * typos; ilike prefix keeps short queries sane (similarity on 2 chars is
 * noise). Grouped result, 8 per group.
 *
 * `?kind=albums|artists|tracks|labels` narrows it to one kind (the search's
 * `@album` chip): only that query runs, with up to 24 rows. Labels (from
 * the matched releases) are searched only when asked for.
 *
 * Rows are ordered by match tier first (rankSql) and similarity second: a
 * trigram score alone let fuzzy "Salva" push "Road Salt One" down for "salt".
 * Each album, artist and track carries its tier as `rank` (an album or track
 * found by its artist: that tier plus one); albums also `titleRank`, the
 * title's own tier, so a client can tell "the album called that" apart.
 */
export async function createSearchRoutes(fastify: FastifyInstance) {
  fastify.get('/libraries/:libraryId/search', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    const { q, kind: rawKind } = request.query as { q?: string; kind?: string };
    const kind = searchKind(rawKind);
    const db = getDb();

    const lib = await db
      .select({ id: libraries.id })
      .from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

    const query = (q ?? '').trim();
    if (query.length < 2) {
      reply.send({
        albums: [],
        artists: [],
        tracks: [],
        ...(kind === 'labels' ? { labels: [] } : {}),
        ...(kind === null || kind === 'credits' ? { credits: [] } : {}),
      });
      return;
    }
    const wants = (k: SearchKind) => (kind ? kind === k : k !== 'labels');
    const limit = sql.raw(String(kind ? KIND_LIMIT : GROUP_LIMIT));
    const useSimilarity = query.length >= 4;
    const like = containsPattern(query);
    const lowered = query.toLowerCase();
    const words = foldWords(query);
    const rank = (column: SQL) => rankSql(column, lowered, words, like);

    const [albums, artists, tracks, labels, credits] = await Promise.all([
      !wants('albums') ? Promise.resolve([] as Record<string, unknown>[]) : db.execute(sql`
      select la.id, la.title_guess as title, la.artist_guess as artist,
             la.year_guess as year, la.state, la.track_count,
             least(${rank(sql`la.title_guess`)}, ${rank(sql`la.artist_guess`)} + 1) as rank,
             ${rank(sql`la.title_guess`)} as title_rank,
             greatest(similarity(immutable_unaccent(lower(coalesce(la.title_guess, ''))), immutable_unaccent(lower(${query}::text))),
                      similarity(immutable_unaccent(lower(coalesce(la.artist_guess, ''))), immutable_unaccent(lower(${query}::text)))) as score
      from local_albums la
      where la.library_id = ${libraryId} and ${LIVE_ALBUM}
        and (${textMatches(sql`la.title_guess`, like)}
             or ${textMatches(sql`la.artist_guess`, like)}
             ${useSimilarity ? sql`or ${textSimilar(sql`la.title_guess`, query)} or ${textSimilar(sql`la.artist_guess`, query)}` : sql``})
      order by rank asc, score desc nulls last, lower(la.title_guess) asc
      limit ${limit}`) as unknown as Promise<Record<string, unknown>[]>,

      // Canonical artists credited on this library's release groups, plus the
      // names that exist only in tags (albums with no credited release group).
      // Tag-only names are most of a young library, and leaving them out kept
      // this group empty. A tag-only name that also has a canonical row is
      // dropped so the same artist never shows twice.
      !wants('artists') ? Promise.resolve([] as Record<string, unknown>[]) : db.execute(sql`
      with canon as (
        select a.id, a.name, count(distinct la.id)::int as album_count,
               least(${rank(sql`a.name`)}, ${rank(sql`a.sort_name`)},
                     ${rank(sql`array_to_string(a.aliases, ' ')`)} + 1) as rank,
               greatest(
                 similarity(immutable_unaccent(lower(a.name)), immutable_unaccent(lower(${query}::text))),
                 similarity(immutable_unaccent(lower(coalesce(a.sort_name, ''))), immutable_unaccent(lower(${query}::text))),
                 similarity(immutable_unaccent(lower(array_to_string(a.aliases, ' '))), immutable_unaccent(lower(${query}::text)))
               ) as score
        from local_albums la
        join release_groups rg on rg.id = la.release_group_id
        join release_group_artists rga on rga.release_group_id = rg.id
        join artists a on a.id = rga.artist_id
        where la.library_id = ${libraryId} and ${LIVE_ALBUM}
          and (${textMatches(sql`a.name`, like)}
               or ${textMatches(sql`a.sort_name`, like)}
               or ${textMatches(sql`array_to_string(a.aliases, ' ')`, like)}
               ${useSimilarity ? sql`or ${textSimilar(sql`a.name`, query)} or ${textSimilar(sql`a.sort_name`, query)} or ${textSimilar(sql`array_to_string(a.aliases, ' ')`, query)}` : sql``})
        group by a.id, a.name, a.sort_name, a.aliases
      ),
      guess as (
        select null::uuid as id, la.artist_guess as name, count(distinct la.id)::int as album_count,
               min(${rank(sql`la.artist_guess`)}) as rank,
               max(similarity(immutable_unaccent(lower(la.artist_guess)), immutable_unaccent(lower(${query}::text)))) as score
        from local_albums la
        where la.library_id = ${libraryId} and ${LIVE_ALBUM}
          and la.artist_guess is not null
          and (la.release_group_id is null or not exists (
            select 1 from release_group_artists rga where rga.release_group_id = la.release_group_id))
          and (${textMatches(sql`la.artist_guess`, like)}
               ${useSimilarity ? sql`or ${textSimilar(sql`la.artist_guess`, query)}` : sql``})
          and not exists (select 1 from canon c where lower(c.name) = lower(la.artist_guess))
        group by la.artist_guess
      )
      select * from (select * from canon union all select * from guess) combined
      order by rank asc, score desc nulls last, album_count desc, lower(name) asc
      limit ${limit}`) as unknown as Promise<Record<string, unknown>[]>,

      // Tracks match on their title or their own artist: on a compilation
      // each track credits someone else, and the row names that artist.
      !wants('tracks') ? Promise.resolve([] as Record<string, unknown>[]) : db.execute(sql`
      select lt.id, lt.title_guess as title, lt.local_album_id,
             la.title_guess as album_title,
             coalesce(nullif(btrim(lt.artist_guess), ''), la.artist_guess) as artist,
             least(${rank(sql`lt.title_guess`)}, ${rank(sql`lt.artist_guess`)} + 1) as rank,
             greatest(similarity(immutable_unaccent(lower(coalesce(lt.title_guess, ''))), immutable_unaccent(lower(${query}::text))),
                      similarity(immutable_unaccent(lower(coalesce(lt.artist_guess, ''))), immutable_unaccent(lower(${query}::text)))) as score
      from local_tracks lt
      join local_albums la on la.id = lt.local_album_id
      where la.library_id = ${libraryId} and ${LIVE_TRACK}
        and (${textMatches(sql`lt.title_guess`, like)}
             or ${textMatches(sql`lt.artist_guess`, like)}
             ${useSimilarity ? sql`or ${textSimilar(sql`lt.title_guess`, query)} or ${textSimilar(sql`lt.artist_guess`, query)}` : sql``})
      order by rank asc, score desc nulls last, lower(lt.title_guess) asc
      limit ${limit}`) as unknown as Promise<Record<string, unknown>[]>,

      // Labels of the matched releases, with how many albums carry each: the
      // client opens the albums filtered by that label (the rail's label filter).
      !wants('labels') ? Promise.resolve([] as Record<string, unknown>[]) : db.execute(sql`
      select l.name, count(distinct la.id)::int as album_count,
             min(${rank(sql`l.name`)}) as rank,
             max(similarity(immutable_unaccent(lower(l.name)), immutable_unaccent(lower(${query}::text)))) as score
      from local_albums la
      join releases r on r.id = la.release_id
      cross join lateral (select btrim(x->>'name') as name from jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) x) l
      where la.library_id = ${libraryId} and ${LIVE_ALBUM}
        and l.name is not null and l.name <> ''
        and (${textMatches(sql`l.name`, like)}
             ${useSimilarity ? sql`or ${textSimilar(sql`l.name`, query)}` : sql``})
      group by l.name
      order by rank asc, score desc nulls last, album_count desc, lower(l.name) asc
      limit ${limit}`) as unknown as Promise<Record<string, unknown>[]>,

      // Credited people and studios across the library (Living Liner §3.3).
      !wants('credits') ? Promise.resolve([] as Record<string, unknown>[]) : db.execute(sql`
      with people as (
        select 'person'::text as kind,
               a.id::text as artist_id,
               null::text as place_mbid,
               a.name as name,
               array_agg(distinct c.role_group) as role_groups,
               count(distinct la.id)::int as album_count,
               min(least(${rank(sql`a.name`)}, ${rank(sql`c.credited_name`)})) as rank,
               max(greatest(
                 similarity(immutable_unaccent(lower(a.name)), immutable_unaccent(lower(${query}::text))),
                 similarity(immutable_unaccent(lower(coalesce(c.credited_name, ''))), immutable_unaccent(lower(${query}::text)))
               )) as score
          from credits c
          join artists a on a.id = c.artist_id
          join local_albums la on la.release_id = c.entity_id
         where c.entity_type = 'release'
           and c.artist_id is not null
           and la.library_id = ${libraryId} and ${LIVE_ALBUM}
           and (${textMatches(sql`a.name`, like)}
                or ${textMatches(sql`c.credited_name`, like)}
                ${useSimilarity ? sql`or ${textSimilar(sql`a.name`, query)} or ${textSimilar(sql`c.credited_name`, query)}` : sql``})
         group by a.id, a.name
      ),
      studios as (
        select 'studio'::text as kind,
               null::text as artist_id,
               max(c.place_mbid)::text as place_mbid,
               min(c.place_name) as name,
               array_agg(distinct c.role_group) as role_groups,
               count(distinct la.id)::int as album_count,
               min(${rank(sql`c.place_name`)}) as rank,
               max(similarity(immutable_unaccent(lower(c.place_name)), immutable_unaccent(lower(${query}::text)))) as score
          from credits c
          join local_albums la on la.release_id = c.entity_id
         where c.entity_type = 'release'
           and c.artist_id is null
           and nullif(btrim(c.place_name), '') is not null
           and la.library_id = ${libraryId} and ${LIVE_ALBUM}
           and (${textMatches(sql`c.place_name`, like)}
                ${useSimilarity ? sql`or ${textSimilar(sql`c.place_name`, query)}` : sql``})
         group by coalesce(nullif(c.place_mbid, ''), lower(btrim(c.place_name)))
      )
      select * from (select * from people union all select * from studios) combined
      order by rank asc, score desc nulls last, album_count desc, lower(name) asc
      limit ${limit}`) as unknown as Promise<Record<string, unknown>[]>,
    ]);

    const offlineOf = await filesOfflineFields(albums.map((a) => String(a['id'])));
    reply.send({
      albums: albums.map((a) => ({
        id: a['id'], title: a['title'], artist: a['artist'],
        year: a['year'], state: a['state'], trackCount: a['track_count'],
        rank: Number(a['rank']), titleRank: Number(a['title_rank']),
        ...offlineOf(String(a['id'])),
      })),
      // id is null for a tag-only artist: the client opens the albums
      // filtered by that name instead of an artist page.
      artists: artists.map((a) => ({ id: a['id'], name: a['name'], albumCount: a['album_count'], rank: Number(a['rank']) })),
      tracks: tracks.map((t) => ({
        id: t['id'], title: t['title'], albumId: t['local_album_id'],
        albumTitle: t['album_title'], artist: t['artist'], rank: Number(t['rank']),
      })),
      ...(wants('labels') ? { labels: labels.map((l) => ({ name: l['name'], albumCount: l['album_count'] })) } : {}),
      ...(wants('credits') ? {
        credits: credits.map((c) => ({
          kind: c['kind'],
          artistId: c['artist_id'] ?? null,
          placeMbid: c['place_mbid'] ?? null,
          name: c['name'],
          roleGroups: Array.isArray(c['role_groups']) ? c['role_groups'] : [],
          albumCount: Number(c['album_count'] ?? 0),
        })),
      } : {}),
    });
  });
}
