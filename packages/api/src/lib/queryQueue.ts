/**
 * Playable Smart Views (Track 4 §2.4): resolves any Focus 2.0 AlbumsQuery or
 * Saved View into a capped, ordered or shuffled list of playable QueueTracks.
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { PgBoss } from 'pg-boss';
import { and, sql } from 'drizzle-orm';
import { fileDeletedSql, localAlbums } from '@tagave/db';
import type { AlbumsQuery, QueryQueueMode, QueryQueueResponse } from '@tagave/shared';
import type { getDb } from '../db.js';
import { albumQueryParts } from '../routes/music/albumsBrowse.js';
import { PlayerNotInstalled, queueTracks } from './playQueue.js';
import { backendFor, libraryById } from './player.js';

type Db = ReturnType<typeof getDb>;
type Sql = postgres.Sql<any>;

export interface ResolveQueryQueueOpts {
  db: Db;
  sql: Sql;
  boss: Pick<PgBoss, 'send'> | null;
  libraryId: string;
  userId: string;
  query: AlbumsQuery;
  mode: QueryQueueMode;
  maxTracks: number;
  seed?: string;
}

/**
 * Selects matching albums via `albumQueryParts()`, pulls up to `maxTracks`
 * live track IDs in album order or deterministic seeded shuffle, and resolves
 * them through `queueTracks()`.
 */
export async function resolveQueryQueue(opts: ResolveQueryQueueOpts): Promise<QueryQueueResponse> {
  const { db, sql: pgSql, boss, libraryId, userId, query, mode, maxTracks } = opts;
  const lib = await libraryById(pgSql, libraryId);
  if (!lib || !backendFor(lib.settings)) throw new PlayerNotInstalled();

  const { conds, orderings } = albumQueryParts(libraryId, userId, query as Record<string, unknown>);
  const where = and(...conds)!;

  const [countRow] = (await db.execute(
    sql`select count(*)::int as n from local_albums where ${where}`,
  )) as unknown as Array<{ n: number }>;
  const totalMatchingAlbums = Number(countRow?.n ?? 0);
  if (totalMatchingAlbums === 0) {
    return { tracks: [], totalMatchingAlbums: 0, truncated: false };
  }

  const sortKey = query.sort ?? 'artist';
  const seed = opts.seed ?? randomUUID();
  const albumOrder = mode === 'shuffle'
    ? sql`md5(${localAlbums.id}::text || ${seed})`
    : (orderings[sortKey] ?? orderings['artist']!);
  const trackOrder = mode === 'shuffle'
    ? sql`md5(lt.id::text || ${seed})`
    : sql`coalesce(lt.disc_no, 1), coalesce(lt.track_no, 0), lt.id`;

  // Pick a bounded window of matching albums (maxTracks albums is always enough
  // for maxTracks tracks since every live album has >= 1 live track) and select
  // maxTracks + 1 live track IDs to detect truncation without scanning the whole library.
  const albumLimit = Math.min(maxTracks, totalMatchingAlbums);
  const trackRows = (await db.execute(sql`
    with matched_albums as (
      select local_albums.id, row_number() over (order by ${albumOrder}) as album_ord
        from local_albums
       where ${where}
       order by ${albumOrder}
       limit ${albumLimit}
    )
    select lt.id::text as id
      from matched_albums ma
      join local_tracks lt on lt.local_album_id = ma.id
      join files af on af.id = lt.audio_file_id
     where not ${sql.raw(fileDeletedSql('af.id'))}
     order by ${mode === 'shuffle' ? trackOrder : sql`ma.album_ord, ${trackOrder}`}
     limit ${maxTracks + 1}
  `)) as unknown as Array<{ id: string }>;

  const truncated = trackRows.length > maxTracks || totalMatchingAlbums > albumLimit;
  const ids = trackRows.slice(0, maxTracks).map((r) => r.id);
  if (ids.length === 0) {
    return { tracks: [], totalMatchingAlbums, truncated: false };
  }

  const tracks = await queueTracks({ sql: pgSql, boss }, ids);
  return { tracks, totalMatchingAlbums, truncated };
}
