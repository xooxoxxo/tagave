/**
 * XO-363 + Track 4 Focus 2.0: the filter rail's counts from the worker-maintained
 * album_filter_counts table.
 *
 * album_filter_counts holds one narrow row per album (state, format, containers,
 * decade, labels, genres, open gap kinds, owned, decided, year_guess, country,
 * primary_type, secondary_types, max_bit_depth, max_sample_rate, is_hi_res,
 * is_dsd); the file worker's facets.refresh job rebuilds it whenever albums,
 * gaps or the collection change. Requests whose filters are all covered by those
 * columns aggregate this table instead of joining six tables per dimension.
 * Anything else (free text, artist, folder, root, review, decided, played,
 * min_plays, max_plays) keeps the live path in routes/music/albumsBrowse.ts.
 */
import { and, sql, type SQL } from 'drizzle-orm';
import { getBoss } from '../boss.js';
import type { getDb } from '../db.js';

type Db = ReturnType<typeof getDb>;
type Row = Record<string, string | number | null>;

const SUMMARY_KEYS = new Set([
  'state', 'filter', 'not_state',
  'genre', 'not_genre',
  'decade', 'not_decade',
  'format', 'not_format',
  'label', 'not_label',
  'owned',
  'gap', 'not_gap',
  'liked',
  'resolution', 'not_resolution',
  'release_type', 'not_release_type',
  'country', 'not_country',
  'year_from', 'year_to',
  'min_bit_depth', 'min_sample_rate',
]);
// `_` is the conventional cache-buster parameter; it never filters anything.
const IGNORED_KEYS = new Set(['sort', 'order', 'page', 'limit', 'offset', 'cursor', 'view', 'pageSize', '_']);
const FORMAT_CLASSES = new Set(['lossless', 'lossy', 'mixed']);
const PRIMARY_RELEASE_TYPES = new Set(['Album', 'EP', 'Single']);
const SECONDARY_RELEASE_TYPES = new Set(['Live', 'Compilation', 'Soundtrack', 'Remix', 'Bootleg']);
const DECIDED_KEYS = ['auto_strong', 'chip_rule', 'first_candidate', 'by_me', 'manual_mbid', 'model'] as const;

export type FilterDim =
  | 'state'
  | 'genre'
  | 'decade'
  | 'format'
  | 'label'
  | 'gap'
  | 'resolution'
  | 'release_type'
  | 'country';

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** Every filter in the request is one album_filter_counts can answer. */
export function summaryEligible(rawQuery: Record<string, unknown>): boolean {
  return Object.entries(rawQuery).every(([k, v]) =>
    IGNORED_KEYS.has(k) || empty(v) || SUMMARY_KEYS.has(k) || (k === 'versions' && v === 'all'),
  );
}

/**
 * How old a build may be before the live queries answer instead. A working
 * file worker rebuilds at least every ~10 minutes (facets.refresh's
 * MAX_AGE_MS) even when nothing changed, so an older build means rebuilds are
 * failing or not running (a worker that is down, or one still on table names
 * an update changed): its counts may be out of date.
 */
export const SUMMARY_MAX_AGE_MS = 30 * 60_000;

/** A build exists, is recent, and no bulk action has stamped the library dirty since. */
export async function summaryFresh(db: Db, libraryId: string, now: number = Date.now()): Promise<boolean> {
  const rows = (await db.execute(sql`select computed_at, dirty_at from filter_rail_state where library_id = ${libraryId}`)) as unknown as Array<{
    computed_at: Date | string | null; dirty_at: Date | string | null;
  }>;
  const st = rows[0];
  if (!st?.computed_at) return false;
  const computed = new Date(st.computed_at).getTime();
  if (now - computed > SUMMARY_MAX_AGE_MS) return false;
  if (!st.dirty_at) return true;
  return new Date(st.dirty_at).getTime() <= computed;
}

/**
 * Stamp the library's summary stale and ask the worker for a rebuild. Until
 * the rebuild lands the facets endpoint answers from the live queries.
 */
export async function markFilterCountsDirty(db: Db, libraryId: string): Promise<void> {
  await db.execute(sql`
    insert into filter_rail_state (library_id, dirty_at) values (${libraryId}, now())
    on conflict (library_id) do update set dirty_at = now()`);
  try {
    const boss = await getBoss();
    await boss.createQueue('facets.refresh');
    await boss.send('facets.refresh', { libraryId }, { singletonKey: `facets:${libraryId}` });
  } catch {
    // the every-minute schedule on the worker picks the change up anyway
  }
}

/** The person's liked albums (0085) as album_filter_counts rows: by release group, or the album itself. */
export function likedSummarySql(userId: string): SQL {
  return sql`(af.release_group_id in (select lk.release_group_id from likes lk where lk.user_id = ${userId} and lk.kind = 'album' and lk.release_group_id is not null)
    or af.album_id in (select lk.local_album_id from likes lk where lk.user_id = ${userId} and lk.kind = 'album' and lk.local_album_id is not null))`;
}

function summaryResolutionClause(res: string): SQL | null {
  if (res === 'hi_res') return sql`af.is_hi_res`;
  if (res === 'dsd') return sql`af.is_dsd`;
  if (res === 'cd') return sql`(af.format = 'lossless' and not af.is_hi_res and not af.is_dsd)`;
  if (res === 'lossy') return sql`(af.format = 'lossy' and not af.is_hi_res and not af.is_dsd)`;
  return null;
}

function summaryReleaseTypeClause(rt: string): SQL | null {
  if (PRIMARY_RELEASE_TYPES.has(rt)) return sql`af.primary_type = ${rt}`;
  if (SECONDARY_RELEASE_TYPES.has(rt)) return sql`${rt} = any(af.secondary_types)`;
  return null;
}

/** Filter predicates over album_filter_counts `af`, mirroring albumQueryParts() for the covered keys. */
export function summaryConds(libraryId: string, rawQuery: Record<string, unknown>, omit?: FilterDim, userId?: string): SQL[] {
  const q = (omit
    ? {
        ...rawQuery,
        [omit]: undefined,
        [`not_${omit}`]: undefined,
        ...(omit === 'state' ? { filter: undefined } : {}),
      }
    : rawQuery) as Record<string, unknown>;
  const arr = (v: unknown): string[] => (empty(v) ? [] : (Array.isArray(v) ? v : [v]).map(String).filter((s) => s !== ''));
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined);
  const int = (v: unknown): number | undefined => {
    if (typeof v === 'number') return Number.isInteger(v) ? v : undefined;
    const s = str(v);
    if (!s) return undefined;
    const n = Number(s);
    return Number.isInteger(n) ? n : undefined;
  };
  const inList = (values: Array<string | number>) => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
  // one bound parameter per element: a JS array bound as a single parameter is
  // not reliably encoded as a Postgres array by the driver stack
  const textArray = (values: string[]) => sql`array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const anyOf = (parts: SQL[]) => sql`(${sql.join(parts, sql` or `)})`;

  const out: SQL[] = [sql`af.library_id = ${libraryId}`];

  const states = arr(q['state'] ?? q['filter']).filter((s) => s !== 'all');
  if (states.length) out.push(sql`af.state in ${inList(states)}`);
  const notStates = arr(q['not_state']).filter((s) => s !== 'all');
  if (notStates.length) out.push(sql`af.state not in ${inList(notStates)}`);

  const genres = arr(q['genre']);
  if (genres.length) out.push(sql`immutable_lower_array(af.genres) && ${textArray(genres.map((genre) => genre.toLowerCase()))}`);
  const notGenres = arr(q['not_genre']);
  if (notGenres.length) out.push(sql`not (immutable_lower_array(af.genres) && ${textArray(notGenres.map((genre) => genre.toLowerCase()))})`);

  const decades = arr(q['decade']).map((d) => parseInt(d, 10)).filter(Number.isFinite);
  if (decades.length) out.push(sql`af.decade in ${inList(decades)}`);
  const notDecades = arr(q['not_decade']).map((d) => parseInt(d, 10)).filter(Number.isFinite);
  if (notDecades.length) out.push(sql`(af.decade is null or af.decade not in ${inList(notDecades)})`);

  const yearFrom = int(q['year_from']);
  if (yearFrom !== undefined) out.push(sql`af.year_guess >= ${yearFrom}`);
  const yearTo = int(q['year_to']);
  if (yearTo !== undefined) out.push(sql`af.year_guess <= ${yearTo}`);

  const formats = arr(q['format']);
  if (formats.length) out.push(anyOf(formats.map((f) => (FORMAT_CLASSES.has(f) ? sql`af.format = ${f}` : sql`${f} = any(af.containers)`))));
  const notFormats = arr(q['not_format']);
  if (notFormats.length) out.push(sql`not ${anyOf(notFormats.map((f) => (FORMAT_CLASSES.has(f) ? sql`af.format = ${f}` : sql`${f} = any(af.containers)`)))}`);

  const resolutions = arr(q['resolution']).map(summaryResolutionClause).filter((c): c is SQL => c !== null);
  if (resolutions.length) out.push(anyOf(resolutions));
  const notResolutions = arr(q['not_resolution']).map(summaryResolutionClause).filter((c): c is SQL => c !== null);
  if (notResolutions.length) out.push(sql`not ${anyOf(notResolutions)}`);

  const minBitDepth = int(q['min_bit_depth']);
  if (minBitDepth !== undefined) out.push(sql`af.max_bit_depth >= ${minBitDepth}`);
  const minSampleRate = int(q['min_sample_rate']);
  if (minSampleRate !== undefined) out.push(sql`af.max_sample_rate >= ${minSampleRate}`);

  const releaseTypes = arr(q['release_type']).map(summaryReleaseTypeClause).filter((c): c is SQL => c !== null);
  if (releaseTypes.length) out.push(anyOf(releaseTypes));
  const notReleaseTypes = arr(q['not_release_type']).map(summaryReleaseTypeClause).filter((c): c is SQL => c !== null);
  if (notReleaseTypes.length) out.push(sql`not ${anyOf(notReleaseTypes)}`);

  const countries = arr(q['country']).map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (countries.length) out.push(sql`af.country in ${inList(countries)}`);
  const notCountries = arr(q['not_country']).map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (notCountries.length) out.push(sql`(af.country is null or af.country not in ${inList(notCountries)})`);

  const labels = arr(q['label']);
  if (labels.length) out.push(sql`af.labels && ${textArray(labels)}`);
  const notLabels = arr(q['not_label']);
  if (notLabels.length) out.push(sql`not (af.labels && ${textArray(notLabels)})`);

  const owned = str(q['owned']);
  if (owned === 'both') out.push(sql`af.owned`);
  else if (owned === 'digital') out.push(sql`not af.owned`);

  const gapKinds = arr(q['gap']);
  if (gapKinds.length) out.push(anyOf(gapKinds.map((g) => (g === 'none' ? sql`cardinality(af.gap_kinds) = 0` : sql`${g} = any(af.gap_kinds)`))));
  const notGapKinds = arr(q['not_gap']);
  if (notGapKinds.length) out.push(sql`not ${anyOf(notGapKinds.map((g) => (g === 'none' ? sql`cardinality(af.gap_kinds) = 0` : sql`${g} = any(af.gap_kinds)`)))}`);

  if (str(q['liked']) === 'yes') out.push(userId ? likedSummarySql(userId) : sql`false`);
  return out;
}

/** Same response shape as the live facets handler. */
export async function summaryFilterCounts(db: Db, libraryId: string, userId: string, rawQuery: Record<string, unknown>) {
  const where = (omit?: FilterDim) => and(...summaryConds(libraryId, rawQuery, omit, userId))!;
  const rows = async (query: SQL) => (await db.execute(query)) as unknown as Row[];
  const facet = (list: Row[], key: string, label?: (v: string) => string) =>
    list.filter((r) => r[key] != null).map((r) => ({
      value: String(r[key]), ...(label ? { label: label(String(r[key])) } : {}), count: Number(r['n']),
    }));
  // The owner's reviews and listens are a few hundred rows: a semi-join against
  // them costs one hash, where a correlated EXISTS per album cost 45 ms of 28k probes.
  const reviewedRgs = sql`(select ur.release_group_id from user_reviews ur where ur.library_id = ${libraryId} and ur.user_id = ${userId} and coalesce(ur.body_md, '') <> '')`;
  const ratedRgs = sql`(select ur.release_group_id from user_reviews ur where ur.library_id = ${libraryId} and ur.user_id = ${userId} and ur.rating is not null)`;
  const listenedRgs = sql`(select l.release_group_id from listens l where l.library_id = ${libraryId} and l.user_id = ${userId})`;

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
      with user_rg_listens as (
        select l.release_group_id, max(l.listened_at) as last_at
          from listens l
         where l.library_id = ${libraryId} and l.user_id = ${userId}
         group by l.release_group_id
      ),
      user_album_listens as (
        select pl.local_album_id, max(pl.ended_at) as last_at
          from player_listens pl
         where pl.library_id = ${libraryId} and pl.user_id = ${userId}
         group by pl.local_album_id
      )
      select count(*)::int as total,
             count(*) filter (where af.owned)::int as owned_both,
             count(*) filter (where af.release_group_id in ${reviewedRgs})::int as reviewed,
             count(*) filter (where af.release_group_id in ${ratedRgs})::int as rated,
             count(*) filter (where af.release_group_id in ${listenedRgs})::int as listened,
             count(*) filter (where cardinality(af.gap_kinds) = 0)::int as no_gap,
             count(*) filter (where ${likedSummarySql(userId)})::int as liked,
             count(*) filter (where greatest(url.last_at, ual.last_at) is null)::int as played_unplayed,
             count(*) filter (where greatest(url.last_at, ual.last_at) is not null)::int as played_played,
             count(*) filter (where greatest(url.last_at, ual.last_at) >= now() - interval '90 days')::int as played_90d,
             count(*) filter (where greatest(url.last_at, ual.last_at) < now() - interval '1 year')::int as played_stale_1y,
             min(af.year_guess) filter (where af.year_guess between 1900 and 2100)::int as year_min,
             max(af.year_guess) filter (where af.year_guess between 1900 and 2100)::int as year_max,
             ${sql.join(DECIDED_KEYS.map((k) => sql`count(*) filter (where ${k} = any(af.decided))::int as ${sql.raw(`decided_${k}`)}`), sql`, `)}
      from album_filter_counts af
      left join user_rg_listens url on url.release_group_id = af.release_group_id
      left join user_album_listens ual on ual.local_album_id = af.album_id
      where ${where()}`),
    rows(sql`select af.state, count(*)::int as n from album_filter_counts af where ${where('state')} group by 1 order by n desc`),
    rows(sql`select af.format as k, count(*)::int as n from album_filter_counts af where ${where('format')} group by 1 order by n desc`),
    rows(sql`select f, count(*)::int as n from album_filter_counts af, unnest(af.containers) f where ${where('format')} group by f order by n desc limit 12`),
    rows(sql`select af.decade, count(*)::int as n from album_filter_counts af where ${where('decade')} and af.decade between 1900 and 2100 group by 1 order by 1`),
    rows(sql`select lower(t) as tag, coalesce(min(t) filter (where t <> lower(t) and t <> upper(t)), min(t)) as label,
                    count(distinct af.album_id)::int as n
               from album_filter_counts af, unnest(af.genres) t
              where ${where('genre')} group by lower(t) order by n desc, lower(t) limit 60`),
    rows(sql`select l as name, count(*)::int as n from album_filter_counts af, unnest(af.labels) l where ${where('label')} group by l order by n desc, l limit 60`),
    rows(sql`select k as kind, count(*)::int as n from album_filter_counts af, unnest(af.gap_kinds) k where ${where('gap')} group by k order by n desc`),
    rows(sql`select count(*)::int as n from album_filter_counts af where ${where('gap')} and cardinality(af.gap_kinds) = 0`),
    rows(sql`
      select count(*) filter (where af.is_hi_res)::int as hi_res,
             count(*) filter (where af.is_dsd)::int as dsd,
             count(*) filter (where af.format = 'lossless' and not af.is_hi_res and not af.is_dsd)::int as cd,
             count(*) filter (where af.format = 'lossy' and not af.is_hi_res and not af.is_dsd)::int as lossy
        from album_filter_counts af
       where ${where('resolution')}`),
    rows(sql`
      select t.val as rt, count(distinct af.album_id)::int as n
        from album_filter_counts af
        cross join lateral (
          select af.primary_type as val where af.primary_type in ('Album', 'EP', 'Single')
          union all
          select s as val from unnest(af.secondary_types) s where s in ('Live', 'Compilation', 'Soundtrack', 'Remix', 'Bootleg')
        ) t
       where ${where('release_type')}
       group by t.val order by n desc, t.val`),
    rows(sql`
      select af.country as code, count(*)::int as n
        from album_filter_counts af
       where ${where('country')} and af.country is not null
       group by af.country order by n desc, af.country limit 40`),
  ]);
  const total = Number(totals?.['total'] ?? 0);
  const n = (k: string) => Number(totals?.[k] ?? 0);
  const r = (k: string) => Number(resRow?.[k] ?? 0);
  return {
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
    decided: DECIDED_KEYS.map((k) => ({ value: k, count: n(`decided_${k}`) })),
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
}
