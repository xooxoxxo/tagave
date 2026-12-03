/**
 * Living Liner Credits & People API routes (Track 4 §3.3).
 *
 * - GET /api/v1/libraries/:libraryId/albums/:albumId/credits
 * - GET /api/v1/libraries/:libraryId/people/:artistId/credits
 * - GET /api/v1/libraries/:libraryId/credits
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { albumDeletedSql, albumLiveSql, artists, libraries, localAlbums } from '@tagave/db';
import {
  CREDIT_ROLE_GROUPS,
  ROLE_GROUP_LABELS,
  compareRoleGroups,
  type CreditRoleGroup,
} from '@tagave/core';
import {
  displayArtistName,
  type AlbumCreditEntry,
  type AlbumCreditGroup,
  type AlbumCreditHighlight,
  type CreditsBrowseItem,
} from '@tagave/shared';
import { getDb } from '../../db.js';
import { parsePagination } from '../../lib/pagination.js';
import { containsPattern, textMatches } from '../../lib/textMatch.js';
import { ApiError } from '../../middleware/errorHandler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_ROLE_GROUPS = new Set<string>(CREDIT_ROLE_GROUPS);
const LIVE_ALBUM = sql.raw(albumLiveSql('la.id'));

const HIGHLIGHT_LABELS: Record<string, string> = {
  producer: 'Produced by',
  mixing: 'Mixed by',
  mastering: 'Mastered by',
  engineer: 'Engineered by',
  studio: 'Recorded at',
};

function asRoleGroup(raw: string | null | undefined): CreditRoleGroup {
  if (raw && VALID_ROLE_GROUPS.has(raw)) return raw as CreditRoleGroup;
  return 'other';
}

function parseOptionalRoleGroup(raw: unknown): CreditRoleGroup | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = String(raw).trim().toLowerCase();
  if (!VALID_ROLE_GROUPS.has(v)) {
    throw new ApiError(400, 'Bad Request', `Invalid roleGroup: ${v}`);
  }
  return v as CreditRoleGroup;
}

export async function createCreditsRoutes(fastify: FastifyInstance) {
  /**
   * Album credits grouped by canonical roleGroup with top-3 highlights.
   */
  fastify.get(
    '/libraries/:libraryId/albums/:albumId/credits',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(albumId)) {
        throw new ApiError(404, 'Not Found', 'Album not found');
      }

      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const [album] = await db
        .select({ id: localAlbums.id, releaseId: localAlbums.releaseId })
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (!album) throw new ApiError(404, 'Not Found', 'Album not found');

      const [gone] = (await db.execute(sql`
        select ${sql.raw(albumDeletedSql(`'${album.id}'::uuid`))} as deleted
      `)) as unknown as Array<{ deleted: boolean }>;
      if (gone?.deleted) throw new ApiError(404, 'Not Found', 'Album not found');

      if (!album.releaseId) {
        return reply.send({ groups: [], highlights: [] });
      }

      const rows = (await db.execute(sql`
        select c.id::text as id,
               c.artist_id::text as artist_id,
               coalesce(nullif(btrim(c.credited_name), ''), a.name, c.place_name) as display_name,
               c.role,
               c.role_group,
               coalesce(c.attributes, '{}'::text[]) as attributes,
               c.place_name,
               c.place_mbid,
               c.track_position,
               c.source
          from credits c
          left join artists a on a.id = c.artist_id
         where c.entity_type = 'release'
           and c.entity_id = ${album.releaseId}::uuid
         order by c.track_position asc nulls first, lower(c.role) asc, lower(coalesce(c.credited_name, a.name, c.place_name, '')) asc
      `)) as unknown as Array<{
        id: string;
        artist_id: string | null;
        display_name: string | null;
        role: string;
        role_group: string;
        attributes: string[];
        place_name: string | null;
        place_mbid: string | null;
        track_position: number | null;
        source: string;
      }>;

      // Collapse per-track recording rows into one entry with trackPositions[]
      const byGroup = new Map<CreditRoleGroup, Map<string, AlbumCreditEntry>>();
      for (const row of rows) {
        const name = row.display_name?.trim();
        if (!name) continue;
        const rg = asRoleGroup(row.role_group);
        let groupMap = byGroup.get(rg);
        if (!groupMap) {
          groupMap = new Map();
          byGroup.set(rg, groupMap);
        }
        const actorKey = row.artist_id
          ? `a:${row.artist_id}`
          : row.place_mbid
            ? `p:${row.place_mbid}`
            : `n:${name.toLowerCase()}`;
        const collapseKey = `${actorKey}|${row.role.toLowerCase()}|${row.source}`;
        const existing = groupMap.get(collapseKey);
        const attrs = Array.isArray(row.attributes) ? row.attributes.filter(Boolean) : [];
        const pos = typeof row.track_position === 'number' && row.track_position > 0 ? row.track_position : null;

        if (!existing) {
          groupMap.set(collapseKey, {
            id: row.id,
            artistId: row.artist_id ?? null,
            name,
            role: row.role,
            attributes: [...new Set(attrs)],
            placeName: row.place_name ?? null,
            trackPositions: pos !== null ? [pos] : [],
            source: row.source,
          });
        } else {
          if (pos !== null && !existing.trackPositions.includes(pos)) {
            existing.trackPositions.push(pos);
          }
          for (const attr of attrs) {
            if (!existing.attributes.includes(attr)) {
              existing.attributes.push(attr);
            }
          }
        }
      }

      const groups: AlbumCreditGroup[] = [...byGroup.entries()]
        .sort(([a], [b]) => compareRoleGroups(a, b))
        .map(([roleGroup, entryMap]) => {
          const entries = [...entryMap.values()].map((e) => ({
            ...e,
            trackPositions: [...e.trackPositions].sort((a, b) => a - b),
          }));
          return {
            roleGroup,
            label: ROLE_GROUP_LABELS[roleGroup],
            entries,
          };
        });

      // Top-3 album-level highlights: Producer -> Mixing/Mastering -> Studio (fallback: Engineer)
      const highlights: AlbumCreditHighlight[] = [];
      const seenHighlight = new Set<string>();
      const pickOrder: CreditRoleGroup[][] = [
        ['producer'],
        ['mixing', 'mastering'],
        ['studio'],
        ['engineer'],
      ];

      for (const bucket of pickOrder) {
        if (highlights.length >= 3) break;
        for (const rg of bucket) {
          const group = groups.find((g) => g.roleGroup === rg);
          if (!group) continue;
          // Prefer release-level credit (trackPositions empty), else first entry
          const candidate =
            group.entries.find((e) => e.trackPositions.length === 0) ?? group.entries[0];
          if (!candidate) continue;
          const dedupKey = `${rg}|${candidate.artistId ?? candidate.name.toLowerCase()}`;
          if (seenHighlight.has(dedupKey)) continue;
          seenHighlight.add(dedupKey);
          highlights.push({
            roleGroup: rg,
            label: HIGHLIGHT_LABELS[rg] ?? ROLE_GROUP_LABELS[rg],
            artistId: candidate.artistId,
            name: candidate.name,
          });
          break;
        }
      }

      return reply.send({ groups, highlights });
    },
  );

  /**
   * All albums in the library credited to a person/artist, grouped by local_album,
   * with role-group counts and chronological sort (year DESC).
   */
  fastify.get(
    '/libraries/:libraryId/people/:artistId/credits',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, artistId } = request.params as { libraryId: string; artistId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(artistId)) {
        throw new ApiError(404, 'Not Found', 'Person not found');
      }

      const rawQuery = request.query as { roleGroup?: string; limit?: string; offset?: string };
      const roleGroup = parseOptionalRoleGroup(rawQuery.roleGroup);
      const { limit, offset } = parsePagination(rawQuery, { defaultLimit: 50, maxLimit: 200 });

      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const [artist] = await db
        .select({
          id: artists.id,
          name: artists.name,
          country: artists.country,
          type: artists.type,
        })
        .from(artists)
        .where(eq(artists.id, artistId))
        .limit(1);
      if (!artist) throw new ApiError(404, 'Not Found', 'Person not found');

      const [countRows, totalRows, itemRows] = await Promise.all([
        db.execute(sql`
          select c.role_group, count(distinct la.id)::int as cnt
            from credits c
            join local_albums la on la.release_id = c.entity_id
           where c.entity_type = 'release'
             and c.artist_id = ${artistId}::uuid
             and la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
           group by c.role_group
        `) as unknown as Promise<Array<{ role_group: string; cnt: number }>>,

        db.execute(sql`
          select count(distinct la.id)::int as total
            from credits c
            join local_albums la on la.release_id = c.entity_id
           where c.entity_type = 'release'
             and c.artist_id = ${artistId}::uuid
             and la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
             ${roleGroup ? sql`and c.role_group = ${roleGroup}` : sql``}
        `) as unknown as Promise<Array<{ total: number }>>,

        db.execute(sql`
          select la.id::text as album_id,
                 la.release_group_id::text as release_group_id,
                 la.title_guess,
                 la.artist_guess,
                 la.year_guess,
                 coalesce(la.track_count, 0)::int as track_count,
                 exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front') as has_art,
                 array_agg(distinct c.role order by c.role) as roles,
                 array_agg(distinct c.role_group order by c.role_group) as role_groups
            from credits c
            join local_albums la on la.release_id = c.entity_id
           where c.entity_type = 'release'
             and c.artist_id = ${artistId}::uuid
             and la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
             ${roleGroup ? sql`and c.role_group = ${roleGroup}` : sql``}
           group by la.id, la.release_group_id, la.title_guess, la.artist_guess, la.year_guess, la.track_count
           order by la.year_guess desc nulls last, lower(coalesce(la.title_guess, '')) asc, la.id asc
           limit ${limit}
           offset ${offset}
        `) as unknown as Promise<Array<{
          album_id: string;
          release_group_id: string | null;
          title_guess: string | null;
          artist_guess: string | null;
          year_guess: number | null;
          track_count: number;
          has_art: boolean;
          roles: string[];
          role_groups: string[];
        }>>,
      ]);

      const countsByRoleGroup: Record<string, number> = {};
      for (const r of countRows) {
        countsByRoleGroup[r.role_group] = Number(r.cnt);
      }

      const items = itemRows.map((r) => ({
        albumId: r.album_id,
        releaseGroupId: r.release_group_id ?? null,
        title: r.title_guess ?? 'Unknown Album',
        artistCredit: displayArtistName(r.artist_guess) ?? 'Unknown Artist',
        year: r.year_guess ?? null,
        coverUrl: r.has_art ? `/api/v1/images/album/${r.album_id}` : null,
        roles: Array.isArray(r.roles) ? r.roles : [],
        roleGroups: (Array.isArray(r.role_groups) ? r.role_groups.map(asRoleGroup) : []).sort(compareRoleGroups),
        trackCount: Number(r.track_count ?? 0),
      }));

      return reply.send({
        artist: {
          id: artist.id,
          name: artist.name,
          country: artist.country ?? null,
          type: artist.type ?? null,
        },
        countsByRoleGroup,
        items,
        total: Number(totalRows[0]?.total ?? 0),
      });
    },
  );

  /**
   * Browse/search credited people and studios across the library.
   */
  fastify.get(
    '/libraries/:libraryId/credits',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId } = request.params as { libraryId: string };
      if (!UUID_RE.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');

      const rawQuery = request.query as { roleGroup?: string; q?: string; limit?: string };
      const roleGroup = parseOptionalRoleGroup(rawQuery.roleGroup);
      const q = (rawQuery.q ?? '').trim();
      const { limit } = parsePagination({ limit: rawQuery.limit }, { defaultLimit: 50, maxLimit: 200 });

      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const like = q ? containsPattern(q) : null;

      const rows = (await db.execute(sql`
        with people as (
          select 'person'::text as kind,
                 a.id::text as artist_id,
                 null::text as place_mbid,
                 a.name as name,
                 array_agg(distinct c.role_group) as role_groups,
                 count(distinct la.id)::int as album_count
            from credits c
            join artists a on a.id = c.artist_id
            join local_albums la on la.release_id = c.entity_id
           where c.entity_type = 'release'
             and c.artist_id is not null
             and la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
             ${roleGroup ? sql`and c.role_group = ${roleGroup}` : sql``}
             ${like ? sql`and (${textMatches(sql`a.name`, like)} or ${textMatches(sql`c.credited_name`, like)})` : sql``}
           group by a.id, a.name
        ),
        studios as (
          select 'studio'::text as kind,
                 null::text as artist_id,
                 max(c.place_mbid)::text as place_mbid,
                 min(c.place_name) as name,
                 array_agg(distinct c.role_group) as role_groups,
                 count(distinct la.id)::int as album_count
            from credits c
            join local_albums la on la.release_id = c.entity_id
           where c.entity_type = 'release'
             and c.artist_id is null
             and nullif(btrim(c.place_name), '') is not null
             and la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
             ${roleGroup ? sql`and c.role_group = ${roleGroup}` : sql``}
             ${like ? sql`and ${textMatches(sql`c.place_name`, like)}` : sql``}
           group by coalesce(nullif(c.place_mbid, ''), lower(btrim(c.place_name)))
        )
        select * from (
          select * from people
          union all
          select * from studios
        ) combined
        order by album_count desc, lower(name) asc
        limit ${limit}
      `)) as unknown as Array<{
        kind: 'person' | 'studio';
        artist_id: string | null;
        place_mbid: string | null;
        name: string;
        role_groups: string[];
        album_count: number;
      }>;

      const items: CreditsBrowseItem[] = rows.map((r) => ({
        kind: r.kind,
        artistId: r.artist_id ?? null,
        placeMbid: r.place_mbid ?? null,
        name: r.name,
        roleGroups: (Array.isArray(r.role_groups) ? r.role_groups.map(asRoleGroup) : []).sort(compareRoleGroups),
        albumCount: Number(r.album_count ?? 0),
      }));

      return reply.send({ items });
    },
  );
}
