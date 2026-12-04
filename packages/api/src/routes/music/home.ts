/**
 * Quiet Listener Home (GET /api/v1/libraries/:libraryId/home, catalog.read):
 *
 * One parallel round-trip feeding the Direction A editorial home canvas:
 *   - jumpBackIn: up to 6 distinct local albums most recently played by
 *     request.user.id across player_listens, listens, and player_plays.
 *   - newFromFollowed: up to 8 release groups from followed_artists released
 *     in the last 120 days matching artist follow rules, enriched with local
 *     ownership and Lidarr request status.
 *   - recentlyAdded: up to 6 most recently added local albums.
 *   - fromTheVault: up to 6 deterministic daily-seeded picks combining
 *     "On this day" anniversaries (added or released on today's month/day in
 *     an earlier year) padded with unplayed additions >30 days old for
 *     request.user.id.
 *
 * Per-user isolation: jumpBackIn and fromTheVault unplayed checks filter
 * strictly on request.user.id.
 */
import type { FastifyInstance } from 'fastify';
import { albumLiveSql } from '@tagave/db';
import {
  displayArtistName,
  type HomeJumpBackInItem,
  type HomeNewFromFollowedItem,
  type HomeRecentlyAddedItem,
  type HomeVaultItem,
  type HomeVaultReason,
  type HomeView,
  type LidarrRequestState,
} from '@tagave/shared';
import { ApiError } from '../../middleware/errorHandler.js';
import { getAuthHandle } from '../../middleware/auth.js';
import { canUserGetViaLidarr } from '../extensions/lidarr.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const yearOf = (date: string | Date | null | undefined): number | null => {
  if (!date) return null;
  const y = date instanceof Date ? date.getUTCFullYear() : parseInt(String(date).slice(0, 4), 10);
  return Number.isFinite(y) && y > 0 ? y : null;
};

const dateOnly = (date: string | Date): string => {
  if (date instanceof Date) return date.toISOString().slice(0, 10);
  return String(date).slice(0, 10);
};

const coverUrlOf = (albumId: string | null, hasCover: boolean): string | null =>
  albumId && hasCover ? `/api/v1/images/album/${albumId}` : null;

export async function createHomeRoutes(fastify: FastifyInstance) {
  fastify.get('/libraries/:libraryId/home', async (request): Promise<HomeView> => {
    const user = request.user;
    if (!user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    if (!UUID_RE.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');
    const { sql } = getAuthHandle();
    const [lib] = await sql<Array<{ id: string }>>`select id::text as id from libraries where id = ${libraryId}`;
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

    const liveLa = albumLiveSql('la.id');
    const now = new Date();
    const daySeed = now.toISOString().slice(0, 10);
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth() + 1;
    const currentDay = now.getUTCDate();

    const [jumpRows, followedRows, recentRows, vaultRows, lidarrCanGet, listeningRows] = await Promise.all([
      // 1. Jump back in: distinct local albums most recently played by THIS user
      sql<Array<{
        id: string;
        title: string | null;
        artist: string | null;
        first_release_date: string | Date | null;
        year_guess: number | null;
        has_cover: boolean;
        last_played_at: Date | string;
      }>>`
        with user_activity as (
          select pl.local_album_id as album_id, pl.ended_at as played_at
            from player_listens pl
           where pl.library_id = ${libraryId} and pl.user_id = ${user.id}
          union all
          select la.id as album_id, l.listened_at as played_at
            from listens l
            join local_albums la on la.library_id = l.library_id and la.release_group_id = l.release_group_id
           where l.library_id = ${libraryId} and l.user_id = ${user.id}
          union all
          select pp.local_album_id as album_id, pp.started_at as played_at
            from player_plays pp
            join local_albums la on la.id = pp.local_album_id
           where la.library_id = ${libraryId} and pp.user_id = ${user.id} and pp.local_album_id is not null
        ),
        latest as (
          select album_id, max(played_at) as last_played_at
            from user_activity
           group by album_id
        )
        select la.id::text as id,
               coalesce(rg.title, la.title_guess) as title,
               coalesce(rga_a.artist, la.artist_guess) as artist,
               rg.first_release_date,
               la.year_guess,
               exists (select 1 from images im where im.local_album_id = la.id and im.kind = 'front') as has_cover,
               latest.last_played_at
          from latest
          join local_albums la on la.id = latest.album_id
          left join release_groups rg on rg.id = la.release_group_id
          left join lateral (
            select coalesce(rga.credited_name, a.name) as artist
              from release_group_artists rga
              join artists a on a.id = rga.artist_id
             where rga.release_group_id = la.release_group_id
             order by rga.position limit 1
          ) rga_a on la.release_group_id is not null
         where la.library_id = ${libraryId}
           and la.state <> 'ignored'
           and ${sql.unsafe(liveLa)}
         order by latest.last_played_at desc, la.id
         limit 6`,

      // 2. New from followed artists (released within the last 120 days matching artist follow rules)
      sql<Array<{
        rg_id: string;
        rg_mbid: string | null;
        title: string;
        artist_id: string;
        artist_name: string;
        first_release_date: string | Date;
        primary_type: string | null;
        local_album_id: string | null;
        has_cover: boolean;
        lidarr_state: LidarrRequestState | null;
        lidarr_progress: number | null;
      }>>`
        with matched as (
          select distinct on (rg.id)
                 rg.id as rg_id,
                 rg.mbid as rg_mbid,
                 rg.title,
                 a.id as artist_id,
                 coalesce(rga.credited_name, a.name) as artist_name,
                 rg.first_release_date,
                 rg.primary_type
            from followed_artists fa
            join artists a on a.id = fa.artist_id
            join release_group_artists rga on rga.artist_id = fa.artist_id
            join release_groups rg on rg.id = rga.release_group_id
           where fa.library_id = ${libraryId}
             and rg.first_release_date is not null
             and rg.first_release_date >= current_date - interval '120 days'
             and rg.first_release_date <= current_date
             and (fa.include_primary is null or cardinality(fa.include_primary) = 0 or rg.primary_type = any(fa.include_primary))
             and (fa.exclude_secondary is null or cardinality(fa.exclude_secondary) = 0 or not (coalesce(rg.secondary_types, '{}'::text[]) && fa.exclude_secondary))
           order by rg.id, rga.position asc, fa.artist_id
        )
        select m.rg_id::text as rg_id,
               m.rg_mbid,
               m.title,
               m.artist_id::text as artist_id,
               m.artist_name,
               m.first_release_date,
               m.primary_type,
               la.id::text as local_album_id,
               coalesce(la.has_cover, false) as has_cover,
               lr.state as lidarr_state,
               lr.progress as lidarr_progress
          from matched m
          left join lateral (
            select la.id,
                   exists (select 1 from images im where im.local_album_id = la.id and im.kind = 'front') as has_cover
              from local_albums la
             where la.library_id = ${libraryId}
               and la.release_group_id = m.rg_id
               and la.state <> 'ignored'
               and ${sql.unsafe(liveLa)}
             order by la.preferred desc nulls last, la.created_at desc, la.id
             limit 1
          ) la on true
          left join lidarr_requests lr on lr.library_id = ${libraryId} and lr.release_group_id = m.rg_id
         order by m.first_release_date desc, m.title asc, m.rg_id
         limit 8`,

      // 3. Recently added (up to 6 live local albums)
      sql<Array<{
        id: string;
        title: string | null;
        artist: string | null;
        first_release_date: string | Date | null;
        year_guess: number | null;
        has_cover: boolean;
        created_at: Date | string;
      }>>`
        select la.id::text as id,
               coalesce(rg.title, la.title_guess) as title,
               coalesce(rga_a.artist, la.artist_guess) as artist,
               rg.first_release_date,
               la.year_guess,
               exists (select 1 from images im where im.local_album_id = la.id and im.kind = 'front') as has_cover,
               la.created_at
          from local_albums la
          left join release_groups rg on rg.id = la.release_group_id
          left join lateral (
            select coalesce(rga.credited_name, a.name) as artist
              from release_group_artists rga
              join artists a on a.id = rga.artist_id
             where rga.release_group_id = la.release_group_id
             order by rga.position limit 1
          ) rga_a on la.release_group_id is not null
         where la.library_id = ${libraryId}
           and la.state <> 'ignored'
           and ${sql.unsafe(liveLa)}
         order by la.created_at desc, la.id
         limit 6`,

      // 4. From the vault: daily-seeded anniversaries padded with unplayed additions >30d old for THIS user
      sql<Array<{
        id: string;
        title: string | null;
        artist: string | null;
        first_release_date: string | Date | null;
        year_guess: number | null;
        has_cover: boolean;
        reason: HomeVaultReason;
        added_year: number | null;
        release_year: number | null;
      }>>`
        with candidates as (
          -- Priority 1: Added on this day in an earlier year
          select la.id,
                 1 as priority,
                 'added_anniversary'::text as reason,
                 extract(year from la.created_at at time zone 'UTC')::int as added_year,
                 null::int as release_year
            from local_albums la
           where la.library_id = ${libraryId}
             and la.state <> 'ignored'
             and ${sql.unsafe(liveLa)}
             and extract(month from la.created_at at time zone 'UTC')::int = ${currentMonth}
             and extract(day from la.created_at at time zone 'UTC')::int = ${currentDay}
             and extract(year from la.created_at at time zone 'UTC')::int < ${currentYear}
          union all
          -- Priority 2: Released on this day in an earlier year
          select la.id,
                 2 as priority,
                 'released_anniversary'::text as reason,
                 null::int as added_year,
                 extract(year from rg.first_release_date)::int as release_year
            from local_albums la
            join release_groups rg on rg.id = la.release_group_id
           where la.library_id = ${libraryId}
             and la.state <> 'ignored'
             and ${sql.unsafe(liveLa)}
             and rg.first_release_date is not null
             and extract(month from rg.first_release_date)::int = ${currentMonth}
             and extract(day from rg.first_release_date)::int = ${currentDay}
             and extract(year from rg.first_release_date)::int < ${currentYear}
          union all
          -- Priority 3: Unplayed additions >30d old for THIS user
          select la.id,
                 3 as priority,
                 'unplayed'::text as reason,
                 null::int as added_year,
                 null::int as release_year
            from local_albums la
           where la.library_id = ${libraryId}
             and la.state <> 'ignored'
             and ${sql.unsafe(liveLa)}
             and la.created_at < now() - interval '30 days'
             and not exists (
               select 1 from player_listens pl
                where pl.library_id = ${libraryId} and pl.user_id = ${user.id} and pl.local_album_id = la.id
             )
             and not exists (
               select 1 from player_plays pp
                where pp.user_id = ${user.id} and pp.local_album_id = la.id
             )
             and (la.release_group_id is null or not exists (
               select 1 from listens l
                where l.library_id = ${libraryId} and l.user_id = ${user.id} and l.release_group_id = la.release_group_id
             ))
        ),
        deduped as (
          select distinct on (id) id, priority, reason, added_year, release_year
            from candidates
           order by id, priority asc
        )
        select la.id::text as id,
               coalesce(rg.title, la.title_guess) as title,
               coalesce(rga_a.artist, la.artist_guess) as artist,
               rg.first_release_date,
               la.year_guess,
               exists (select 1 from images im where im.local_album_id = la.id and im.kind = 'front') as has_cover,
               d.reason,
               d.added_year,
               d.release_year
          from deduped d
          join local_albums la on la.id = d.id
          left join release_groups rg on rg.id = la.release_group_id
          left join lateral (
            select coalesce(rga.credited_name, a.name) as artist
              from release_group_artists rga
              join artists a on a.id = rga.artist_id
             where rga.release_group_id = la.release_group_id
             order by rga.position limit 1
          ) rga_a on la.release_group_id is not null
         order by d.priority asc, md5(la.id::text || ${daySeed})
         limit 6`,

      canUserGetViaLidarr(sql, user.role),

      // 5. Any listening history of THIS user (any library, unmatched plays too): Home's link to the ledger
      sql<Array<{ has: boolean }>>`
        select (exists (select 1 from player_plays pp where pp.user_id = ${user.id} and pp.heard = true)
             or exists (select 1 from player_listens pl where pl.user_id = ${user.id})
             or exists (select 1 from listens l where l.user_id = ${user.id})) as has`,
    ]);

    const jumpBackIn: HomeJumpBackInItem[] = jumpRows.map((r) => ({
      id: r.id,
      title: r.title ?? 'Untitled',
      artistCredit: displayArtistName(r.artist) ?? r.artist,
      year: yearOf(r.first_release_date) ?? r.year_guess,
      coverUrl: coverUrlOf(r.id, r.has_cover),
      lastPlayedAt: new Date(r.last_played_at).toISOString(),
    }));

    const newFromFollowed: HomeNewFromFollowedItem[] = followedRows.map((r) => {
      const lidarrState = r.lidarr_state ?? null;
      return {
        releaseGroupId: r.rg_id,
        releaseGroupMbid: r.rg_mbid,
        title: r.title,
        artistId: r.artist_id,
        artistName: displayArtistName(r.artist_name) ?? r.artist_name,
        firstReleaseDate: dateOnly(r.first_release_date),
        primaryType: r.primary_type,
        localAlbumId: r.local_album_id,
        coverUrl: coverUrlOf(r.local_album_id, r.has_cover),
        lidarrState,
        lidarrProgress: lidarrState === 'downloading' ? (r.lidarr_progress ?? null) : null,
        canGetViaLidarr: lidarrCanGet && r.rg_mbid !== null && r.local_album_id === null && (lidarrState === null || lidarrState === 'not_found'),
      };
    });

    const recentlyAdded: HomeRecentlyAddedItem[] = recentRows.map((r) => ({
      id: r.id,
      title: r.title ?? 'Untitled',
      artistCredit: displayArtistName(r.artist) ?? r.artist,
      year: yearOf(r.first_release_date) ?? r.year_guess,
      coverUrl: coverUrlOf(r.id, r.has_cover),
      createdAt: new Date(r.created_at).toISOString(),
    }));

    const fromTheVault: HomeVaultItem[] = vaultRows.map((r) => {
      const year = yearOf(r.first_release_date) ?? r.year_guess;
      let caption = 'Unplayed';
      if (r.reason === 'added_anniversary' && r.added_year !== null) {
        const diff = Math.max(1, currentYear - r.added_year);
        caption = diff === 1 ? 'Added 1 year ago' : `Added ${diff} years ago`;
      } else if (r.reason === 'released_anniversary' && r.release_year !== null) {
        caption = `Released ${r.release_year}`;
      }
      return {
        id: r.id,
        title: r.title ?? 'Untitled',
        artistCredit: displayArtistName(r.artist) ?? r.artist,
        year,
        coverUrl: coverUrlOf(r.id, r.has_cover),
        reason: r.reason,
        caption,
      };
    });

    return {
      jumpBackIn,
      newFromFollowed,
      recentlyAdded,
      fromTheVault,
      canGetViaLidarr: lidarrCanGet,
      hasListening: Boolean(listeningRows[0]?.has),
    };
  });
}
