/**
 * Quiet Personal Listening Ledger API (Track 4 §4.3 item 3):
 *
 *   GET /api/v1/me/listening/ledger?window=month|year|all|YYYY&libraryId=&cursor=&limit=
 *
 * STRICT PER-USER PRIVACY:
 * Every single query and CTE filters `user_id = request.user.id` across
 * `player_plays`, `player_listens`, and `listens`. Another household member's
 * plays or listens are never read or leaked.
 *
 * Existing `GET /api/v1/me/listening/history` in `playerListening.ts` remains
 * untouched for backward compatibility.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type postgres from 'postgres';
import {
  displayArtistName,
  listeningLedgerQuerySchema,
  type ListeningLedgerSummary,
  type ListeningLedgerTimelineDay,
  type ListeningLedgerTimelineItem,
  type ListeningLedgerTimelineKind,
  type ListeningLedgerTopAlbum,
  type ListeningLedgerTopArtist,
  type ListeningLedgerTopLabel,
  type ListeningLedgerView,
  type ListeningLedgerYearBucket,
} from '@tagave/shared';
import { getSql } from '../../db.js';
import { ApiError } from '../../middleware/errorHandler.js';

type Sql = postgres.Sql;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YEAR_RE = /^(19|20)\d{2}$/;

/** `date`'s wall-clock fields in `tz`. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function zonedParts(date: Date, tz: string): { y: number; m: number; d: number; h: number; min: number; s: number } {
  let format = formatters.get(tz);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(tz, format);
  }
  const parts = format.formatToParts(date);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: n('year'), m: n('month') - 1, d: n('day'), h: n('hour'), min: n('minute'), s: n('second') };
}

/**
 * The first instant of the local date y-m-d (month 0-based, may overflow) in
 * `tz`. Usually local midnight; where a clock change skips midnight (America/
 * Lima, 1 January 1990) it is the moment the day begins. The local date only
 * moves forward with time, so a binary search over a 36-hour span around the
 * wall-clock guess finds it to the millisecond.
 */
export function zonedMidnight(y: number, m: number, d: number, tz: string): Date {
  const wall = Date.UTC(y, m, d, 0, 0, 0, 0);
  const target = new Date(wall).toISOString().slice(0, 10);
  let lo = wall - 18 * 3_600_000; // still the day before in every zone (offsets reach -12 h)
  let hi = wall + 18 * 3_600_000; // already the day in every zone (offsets reach +14 h)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (zonedDay(new Date(mid), tz) >= target) hi = mid;
    else lo = mid;
  }
  return new Date(hi);
}

/** `date`'s calendar day (YYYY-MM-DD) in `tz`. */
export function zonedDay(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.y).padStart(4, '0')}-${String(p.m + 1).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** Pure window bounds calculation (calendar windows in `tz`, UTC by default; `[from, to)`). */
export function resolveLedgerWindow(
  window: string,
  now: Date = new Date(),
  tz = 'UTC',
): { from: Date | null; to: Date | null } {
  if (window === 'all') return { from: null, to: null };
  const here = zonedParts(now, tz);
  if (window === 'month') {
    return { from: zonedMidnight(here.y, here.m, 1, tz), to: zonedMidnight(here.y, here.m + 1, 1, tz) };
  }
  if (window === 'year') {
    return { from: zonedMidnight(here.y, 0, 1, tz), to: zonedMidnight(here.y + 1, 0, 1, tz) };
  }
  if (YEAR_RE.test(window)) {
    const y = Number(window);
    return { from: zonedMidnight(y, 0, 1, tz), to: zonedMidnight(y + 1, 0, 1, tz) };
  }
  return { from: null, to: null };
}

function parseCursor(raw: string): { ts: string; id: string } | null {
  const sep = raw.lastIndexOf('|');
  if (sep <= 0) return null;
  const iso = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (!UUID_RE.test(id)) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return { ts: new Date(parsed).toISOString(), id };
}

function encodeCursor(occurredAtIso: string, id: string): string {
  return `${occurredAtIso}|${id}`;
}

/**
 * Unified per-user listening activity across `player_plays` (heard = true),
 * standalone `player_listens` (not already backed by heard `player_plays`),
 * and manual `listens` (`source <> 'player'`, avoiding double-counting
 * player-derived album listens).
 *
 * Every branch strictly filters `user_id = ${userId}::uuid`.
 */
function userEventsFragment(sql: Sql, userId: string, libraryId: string | null) {
  return sql`
    select pp.id as event_id,
           'play'::text as kind,
           pp.started_at as occurred_at,
           coalesce(pp.library_id, la.library_id) as library_id,
           pp.local_album_id,
           coalesce(pp.release_id, la.release_id) as release_id,
           coalesce(la.release_group_id, r.release_group_id) as release_group_id,
           1::int as play_weight,
           greatest(0, coalesce(pp.played_ms, pp.duration_ms, 0))::bigint as duration_ms,
           pp.title as item_title,
           pp.artist as item_artist,
           pp.album as item_album,
           null::int as tracks_heard,
           null::int as tracks_total,
           null::text as format,
           pp.source as source
      from player_plays pp
      left join local_albums la on la.id = pp.local_album_id
      left join releases r on r.id = coalesce(pp.release_id, la.release_id)
     where pp.user_id = ${userId}::uuid
       and pp.heard = true
       -- a play the player server could not match to a local track has no library:
       -- it is still this person's listening, so every library's ledger keeps it
       and (${libraryId}::uuid is null
            or coalesce(pp.library_id, la.library_id) = ${libraryId}::uuid
            or coalesce(pp.library_id, la.library_id) is null)
    union all
    select pl.id as event_id,
           'album_listen'::text as kind,
           pl.ended_at as occurred_at,
           pl.library_id,
           pl.local_album_id,
           coalesce(pl.release_id, la.release_id) as release_id,
           coalesce(pl.release_group_id, la.release_group_id, r.release_group_id) as release_group_id,
           greatest(1, pl.tracks_heard)::int as play_weight,
           coalesce(alb_dur.total_ms, 0)::bigint as duration_ms,
           coalesce(rg.title, r.title, la.title_guess, 'Untitled') as item_title,
           la.artist_guess as item_artist,
           coalesce(rg.title, r.title, la.title_guess) as item_album,
           pl.tracks_heard,
           pl.tracks_total,
           'digital'::text as format,
           'player'::text as source
      from player_listens pl
      join local_albums la on la.id = pl.local_album_id
      left join releases r on r.id = coalesce(pl.release_id, la.release_id)
      left join release_groups rg on rg.id = coalesce(pl.release_group_id, la.release_group_id, r.release_group_id)
      left join lateral (
        select coalesce(sum(lt.duration_ms), 0)::bigint as total_ms
          from local_tracks lt
         where lt.local_album_id = pl.local_album_id
      ) alb_dur on true
     where pl.user_id = ${userId}::uuid
       and (${libraryId}::uuid is null or pl.library_id = ${libraryId}::uuid)
       and not exists (
         select 1 from player_plays pp
          where pp.user_id = ${userId}::uuid
            and pp.player_listen_id = pl.id
            and pp.heard = true
       )
    union all
    select l.id as event_id,
           'manual_listen'::text as kind,
           l.listened_at as occurred_at,
           l.library_id,
           la.id as local_album_id,
           coalesce(l.release_id, la.release_id) as release_id,
           l.release_group_id,
           1::int as play_weight,
           coalesce(alb_dur.total_ms, 0)::bigint as duration_ms,
           coalesce(rg.title, r.title, la.title_guess, 'Untitled') as item_title,
           coalesce(rga_a.artist, la.artist_guess) as item_artist,
           coalesce(rg.title, r.title, la.title_guess) as item_album,
           null::int as tracks_heard,
           null::int as tracks_total,
           l.format::text as format,
           l.source as source
      from listens l
      left join release_groups rg on rg.id = l.release_group_id
      left join lateral (
        select la2.id, la2.release_id, la2.title_guess, la2.artist_guess
          from local_albums la2
         where la2.library_id = l.library_id
           and la2.release_group_id = l.release_group_id
           and la2.state <> 'ignored'
         order by la2.preferred desc nulls last, la2.created_at desc, la2.id
         limit 1
      ) la on true
      left join releases r on r.id = coalesce(l.release_id, la.release_id)
      left join lateral (
        select coalesce(nullif(rga.credited_name, ''), a.name) as artist
          from release_group_artists rga
          join artists a on a.id = rga.artist_id
         where rga.release_group_id = l.release_group_id
         order by rga.position limit 1
      ) rga_a on true
      left join lateral (
        select coalesce(sum(lt.duration_ms), 0)::bigint as total_ms
          from local_tracks lt
         where lt.local_album_id = la.id
      ) alb_dur on la.id is not null
     where l.user_id = ${userId}::uuid
       and l.source <> 'player'
       and (${libraryId}::uuid is null or l.library_id = ${libraryId}::uuid)
  `;
}

function windowFilterFragment(sql: Sql, fromIso: string | null, toIso: string | null) {
  return sql`
    (${fromIso}::timestamptz is null or e.occurred_at >= ${fromIso}::timestamptz)
    and (${toIso}::timestamptz is null or e.occurred_at < ${toIso}::timestamptz)
  `;
}

const minutesOf = (ms: number | string | null | undefined): number =>
  Math.round(Number(ms ?? 0) / 60_000);

const coverUrlOf = (albumId: string | null, hasCover: boolean): string | null =>
  albumId && hasCover ? `/api/v1/images/album/${albumId}` : null;

export async function createListeningLedgerRoutes(fastify: FastifyInstance) {
  fastify.get('/me/listening/ledger', async (request: FastifyRequest): Promise<ListeningLedgerView> => {
    const user = request.user;
    if (!user) throw new ApiError(401, 'Unauthorized', 'Authentication required');

    const parsed = listeningLedgerQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid query');
    }

    const { window, tz, libraryId = null, cursor: rawCursor, limit } = parsed.data;
    const cursor = rawCursor ? parseCursor(rawCursor) : null;
    if (rawCursor && !cursor) {
      throw new ApiError(400, 'Bad Request', 'Invalid timeline cursor');
    }

    const sql = getSql();
    if (libraryId) {
      const [lib] = await sql<Array<{ id: string }>>`
        select id::text as id from libraries where id = ${libraryId}::uuid`;
      if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');
    }

    const bounds = resolveLedgerWindow(window, new Date(), tz);
    const fromIso = bounds.from ? bounds.from.toISOString() : null;
    const toIso = bounds.to ? bounds.to.toISOString() : null;
    const eventsSql = userEventsFragment(sql, user.id, libraryId);
    const inWindowSql = windowFilterFragment(sql, fromIso, toIso);

    const [
      summaryRows,
      discoveryRows,
      topAlbumRows,
      topArtistRows,
      topLabelRows,
      histogramRows,
      yearRows,
      timelineRows,
    ] = await Promise.all([
      // 1. Summary totals & unique album/artist counts
      sql<Array<{
        total_plays: number | string;
        total_ms: number | string;
        unique_albums: number | string;
        unique_artists: number | string;
      }>>`
        with all_events as (${eventsSql}),
        win as (
          select e.* from all_events e where ${inWindowSql}
        ),
        event_artists as (
          select distinct
                 w.event_id,
                 coalesce(
                   (select rga.artist_id::text
                      from release_group_artists rga
                     where rga.release_group_id = w.release_group_id
                     order by rga.position limit 1),
                   lower(nullif(trim(w.item_artist), ''))
                 ) as artist_key
            from win w
        )
        select coalesce(sum(w.play_weight), 0)::int as total_plays,
               coalesce(sum(w.duration_ms), 0)::bigint as total_ms,
               count(distinct coalesce(
                 w.release_group_id::text,
                 w.local_album_id::text,
                 lower(nullif(trim(w.item_album), ''))
               ))::int as unique_albums,
               (select count(distinct artist_key)::int from event_artists where artist_key is not null) as unique_artists
          from win w`,

      // 2. First-time vs rediscovered (>=90d gap before window start) albums
      sql<Array<{
        first_time_albums: number | string;
        rediscovered_albums: number | string;
      }>>`
        with all_events as (${eventsSql}),
        keyed as (
          select coalesce(e.release_group_id::text, e.local_album_id::text) as album_key,
                 e.occurred_at
            from all_events e
           where coalesce(e.release_group_id::text, e.local_album_id::text) is not null
        ),
        in_win as (
          select distinct album_key
            from keyed
           where (${fromIso}::timestamptz is null or occurred_at >= ${fromIso}::timestamptz)
             and (${toIso}::timestamptz is null or occurred_at < ${toIso}::timestamptz)
        ),
        prior as (
          select album_key, max(occurred_at) as last_prior_at
            from keyed
           where ${fromIso}::timestamptz is not null
             and occurred_at < ${fromIso}::timestamptz
           group by album_key
        )
        select count(*) filter (where p.last_prior_at is null)::int as first_time_albums,
               count(*) filter (
                 where ${fromIso}::timestamptz is not null
                   and p.last_prior_at is not null
                   and p.last_prior_at < (${fromIso}::timestamptz - interval '90 days')
               )::int as rediscovered_albums
          from in_win w
          left join prior p on p.album_key = w.album_key`,

      // 3. Top albums (up to 12)
      sql<Array<{
        id: string;
        title: string | null;
        artist: string | null;
        year: number | null;
        has_cover: boolean;
        plays: number | string;
        total_ms: number | string;
      }>>`
        with all_events as (${eventsSql}),
        win as (
          select e.* from all_events e where ${inWindowSql} and e.local_album_id is not null
        ),
        agg as (
          select local_album_id,
                 sum(play_weight)::int as plays,
                 sum(duration_ms)::bigint as total_ms
            from win
           group by local_album_id
        )
        select la.id::text as id,
               coalesce(rg.title, r.title, la.title_guess) as title,
               coalesce(rga_a.artist, la.artist_guess) as artist,
               coalesce(
                 extract(year from rg.first_release_date)::int,
                 extract(year from r.date)::int,
                 la.year_guess
               ) as year,
               exists (select 1 from images im where im.local_album_id = la.id and im.kind = 'front') as has_cover,
               agg.plays,
               agg.total_ms
          from agg
          join local_albums la on la.id = agg.local_album_id
          left join releases r on r.id = la.release_id
          left join release_groups rg on rg.id = coalesce(la.release_group_id, r.release_group_id)
          left join lateral (
            select coalesce(nullif(rga.credited_name, ''), a.name) as artist
              from release_group_artists rga
              join artists a on a.id = rga.artist_id
             where rga.release_group_id = coalesce(la.release_group_id, r.release_group_id)
             order by rga.position limit 1
          ) rga_a on coalesce(la.release_group_id, r.release_group_id) is not null
         order by agg.plays desc, agg.total_ms desc, lower(coalesce(rg.title, r.title, la.title_guess, '')) asc, la.id asc
         limit 12`,

      // 4. Top artists (up to 10)
      sql<Array<{
        id: string;
        name: string;
        plays: number | string;
        total_ms: number | string;
      }>>`
        with all_events as (${eventsSql}),
        win as (
          select e.* from all_events e where ${inWindowSql} and e.release_group_id is not null
        ),
        rg_artists as (
          select distinct release_group_id, artist_id
            from release_group_artists
        )
        select a.id::text as id,
               a.name,
               sum(w.play_weight)::int as plays,
               sum(w.duration_ms)::bigint as total_ms
          from win w
          join rg_artists rga on rga.release_group_id = w.release_group_id
          join artists a on a.id = rga.artist_id
         group by a.id, a.name
         order by plays desc, total_ms desc, lower(a.name) asc, a.id asc
         limit 10`,

      // 5. Top labels (up to 8 — joining release_labels + labels from PR #49)
      sql<Array<{
        id: string;
        name: string;
        plays: number | string;
        total_ms: number | string;
      }>>`
        with all_events as (${eventsSql}),
        win as (
          select e.* from all_events e where ${inWindowSql} and e.release_id is not null
        ),
        distinct_rl as (
          select distinct release_id, label_id
            from release_labels
        )
        select lb.id::text as id,
               lb.name,
               sum(w.play_weight)::int as plays,
               sum(w.duration_ms)::bigint as total_ms
          from win w
          join distinct_rl rl on rl.release_id = w.release_id
          join labels lb on lb.id = rl.label_id
         group by lb.id, lb.name
         order by plays desc, total_ms desc, lower(lb.name) asc, lb.id asc
         limit 8`,

      // 6. Release year histogram
      sql<Array<{
        year: number;
        count: number | string;
      }>>`
        with all_events as (${eventsSql}),
        win as (
          select e.* from all_events e where ${inWindowSql}
        ),
        dated as (
          select coalesce(
                   extract(year from rg.first_release_date)::int,
                   extract(year from r.date)::int,
                   la.year_guess
                 ) as release_year,
                 w.play_weight
            from win w
            left join local_albums la on la.id = w.local_album_id
            left join releases r on r.id = coalesce(w.release_id, la.release_id)
            left join release_groups rg on rg.id = coalesce(w.release_group_id, la.release_group_id, r.release_group_id)
        )
        select release_year as year,
               sum(play_weight)::int as count
          from dated
         where release_year between 1900 and 2100
         group by release_year
         order by release_year asc`,

      // 7. Available calendar years with listening activity for THIS user
      sql<Array<{ year: number }>>`
        with all_events as (${eventsSql})
        select distinct extract(year from occurred_at at time zone ${tz}::text)::int as year
          from all_events
         order by year desc`,

      // 8. Cursor-paginated timeline (limit + 1 to detect nextCursor)
      sql<Array<{
        event_id: string;
        kind: ListeningLedgerTimelineKind;
        occurred_at: Date | string;
        item_title: string | null;
        item_artist: string | null;
        item_album: string | null;
        local_album_id: string | null;
        has_cover: boolean;
        duration_ms: number | string | null;
        tracks_heard: number | null;
        tracks_total: number | null;
        format: string | null;
        source: string;
      }>>`
        with all_events as (${eventsSql}),
        win as (
          select e.* from all_events e where ${inWindowSql}
        )
        select w.event_id::text as event_id,
               w.kind,
               w.occurred_at,
               w.item_title,
               w.item_artist,
               w.item_album,
               w.local_album_id::text as local_album_id,
               (w.local_album_id is not null and exists (
                 select 1 from images im where im.local_album_id = w.local_album_id and im.kind = 'front'
               )) as has_cover,
               w.duration_ms,
               w.tracks_heard,
               w.tracks_total,
               w.format,
               w.source
          from win w
         where (
           ${cursor?.ts ?? null}::timestamptz is null
           or w.occurred_at < ${cursor?.ts ?? null}::timestamptz
           or (w.occurred_at = ${cursor?.ts ?? null}::timestamptz and w.event_id < ${cursor?.id ?? null}::uuid)
         )
         order by w.occurred_at desc, w.event_id desc
         limit ${limit + 1}`,
    ]);

    const s = summaryRows[0];
    const d = discoveryRows[0];
    const summary: ListeningLedgerSummary = {
      totalPlays: Number(s?.total_plays ?? 0),
      totalMinutes: minutesOf(s?.total_ms),
      uniqueAlbums: Number(s?.unique_albums ?? 0),
      uniqueArtists: Number(s?.unique_artists ?? 0),
      firstTimeAlbums: Number(d?.first_time_albums ?? 0),
      rediscoveredAlbums: Number(d?.rediscovered_albums ?? 0),
    };

    const topAlbums: ListeningLedgerTopAlbum[] = topAlbumRows.map((r) => ({
      id: r.id,
      title: r.title ?? 'Untitled',
      artistCredit: displayArtistName(r.artist) ?? r.artist,
      year: r.year != null && r.year >= 1900 && r.year <= 2100 ? Number(r.year) : null,
      coverUrl: coverUrlOf(r.id, Boolean(r.has_cover)),
      plays: Number(r.plays ?? 0),
      minutes: minutesOf(r.total_ms),
    }));

    const topArtists: ListeningLedgerTopArtist[] = topArtistRows.map((r) => ({
      id: r.id,
      name: displayArtistName(r.name) ?? r.name,
      plays: Number(r.plays ?? 0),
      minutes: minutesOf(r.total_ms),
    }));

    const topLabels: ListeningLedgerTopLabel[] = topLabelRows.map((r) => ({
      id: r.id,
      name: r.name,
      plays: Number(r.plays ?? 0),
      minutes: minutesOf(r.total_ms),
    }));

    const releaseYearHistogram: ListeningLedgerYearBucket[] = histogramRows.map((r) => ({
      year: Number(r.year),
      count: Number(r.count ?? 0),
    }));

    const availableYears = yearRows.map((r) => Number(r.year)).filter((y) => Number.isInteger(y));

    const hasMore = timelineRows.length > limit;
    const pageRows = hasMore ? timelineRows.slice(0, limit) : timelineRows;
    const items: ListeningLedgerTimelineItem[] = pageRows.map((r) => ({
      id: r.event_id,
      kind: r.kind,
      occurredAt: new Date(r.occurred_at).toISOString(),
      title: r.item_title ?? 'Untitled',
      artist: displayArtistName(r.item_artist) ?? r.item_artist,
      album: r.item_album,
      localAlbumId: r.local_album_id,
      coverUrl: coverUrlOf(r.local_album_id, Boolean(r.has_cover)),
      durationMs: r.duration_ms != null && Number(r.duration_ms) > 0 ? Number(r.duration_ms) : null,
      tracksHeard: r.tracks_heard != null ? Number(r.tracks_heard) : null,
      tracksTotal: r.tracks_total != null ? Number(r.tracks_total) : null,
      format: r.format,
      source: r.source,
    }));

    const byDate = new Map<string, ListeningLedgerTimelineItem[]>();
    for (const item of items) {
      const date = zonedDay(new Date(item.occurredAt), tz);
      const bucket = byDate.get(date);
      if (bucket) bucket.push(item);
      else byDate.set(date, [item]);
    }
    const timeline: ListeningLedgerTimelineDay[] = [...byDate.entries()].map(([date, dayItems]) => ({
      date,
      items: dayItems,
    }));

    const lastItem = hasMore ? items[items.length - 1] : null;
    const nextCursor = lastItem ? encodeCursor(lastItem.occurredAt, lastItem.id) : null;

    return {
      window,
      tz,
      libraryId,
      availableYears,
      summary,
      topAlbums,
      topArtists,
      topLabels,
      releaseYearHistogram,
      timeline,
      nextCursor,
    };
  });
}
