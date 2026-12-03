/**
 * Living Liner Label Catalogues API routes (Track 4 §3.4).
 *
 * - GET /api/v1/libraries/:libraryId/labels?q=&sort=albums|name&limit=&offset=
 * - GET /api/v1/libraries/:libraryId/labels/:labelId?sort=year|catalog|artist
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { albumLiveSql, fileDeletedSql, labels, libraries } from '@tagave/db';
import { displayArtistName, type LabelAlbumItem, type LabelSummary } from '@tagave/shared';
import { getDb } from '../../db.js';
import { parsePagination } from '../../lib/pagination.js';
import { containsPattern, textMatches } from '../../lib/textMatch.js';
import { ApiError } from '../../middleware/errorHandler.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_ALBUM = sql.raw(albumLiveSql('la.id'));
const FILE_DELETED = sql.raw(fileDeletedSql('af.id'));

function formatSummaryOf(formats: string[], allLossless: boolean, anyLossless: boolean): string {
  const unique = [...new Set(formats.map((f) => f.toUpperCase()).filter(Boolean))];
  if (unique.length > 0) return unique.join(' / ');
  if (allLossless) return 'Lossless';
  if (anyLossless) return 'Mixed';
  return 'Lossy';
}

export async function createLabelsRoutes(fastify: FastifyInstance) {
  /**
   * List labels present in the library with owned album count and year span.
   */
  fastify.get(
    '/libraries/:libraryId/labels',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId } = request.params as { libraryId: string };
      if (!UUID_RE.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');

      const rawQuery = request.query as { q?: string; sort?: string; limit?: string; offset?: string };
      const q = (rawQuery.q ?? '').trim();
      const sort = rawQuery.sort === 'name' ? 'name' : 'albums';
      const { limit, offset } = parsePagination(rawQuery, { defaultLimit: 50, maxLimit: 200 });

      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const like = q ? containsPattern(q) : null;
      const orderClause = sort === 'name'
        ? sql`lower(lb.name) asc, lb.id asc`
        : sql`count(distinct la.id) desc, lower(lb.name) asc, lb.id asc`;

      const [countRows, rows] = await Promise.all([
        db.execute(sql`
          select count(distinct lb.id)::int as total
            from labels lb
            join release_labels rl on rl.label_id = lb.id
            join local_albums la on la.release_id = rl.release_id
           where la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
             ${like ? sql`and ${textMatches(sql`lb.name`, like)}` : sql``}
        `) as unknown as Promise<Array<{ total: number }>>,

        db.execute(sql`
          select lb.id::text as id,
                 lb.name,
                 lb.country,
                 lb.mbid,
                 lb.discogs_id,
                 count(distinct la.id)::int as album_count,
                 min(la.year_guess) filter (where la.year_guess between 1900 and 2100)::int as year_from,
                 max(la.year_guess) filter (where la.year_guess between 1900 and 2100)::int as year_to
            from labels lb
            join release_labels rl on rl.label_id = lb.id
            join local_albums la on la.release_id = rl.release_id
           where la.library_id = ${libraryId}::uuid
             and ${LIVE_ALBUM}
             ${like ? sql`and ${textMatches(sql`lb.name`, like)}` : sql``}
           group by lb.id, lb.name, lb.country, lb.mbid, lb.discogs_id
           order by ${orderClause}
           limit ${limit}
           offset ${offset}
        `) as unknown as Promise<Array<{
          id: string;
          name: string;
          country: string | null;
          mbid: string | null;
          discogs_id: number | null;
          album_count: number;
          year_from: number | null;
          year_to: number | null;
        }>>,
      ]);

      const items: LabelSummary[] = rows.map((r) => ({
        id: r.id,
        name: r.name,
        country: r.country ?? null,
        mbid: r.mbid ?? null,
        discogsId: r.discogs_id != null ? Number(r.discogs_id) : null,
        albumCount: Number(r.album_count ?? 0),
        yearFrom: r.year_from != null ? Number(r.year_from) : null,
        yearTo: r.year_to != null ? Number(r.year_to) : null,
      }));

      return reply.send({
        items,
        total: Number(countRows[0]?.total ?? 0),
      });
    },
  );

  /**
   * Label catalogue detail: metadata, format distribution, and chronological albums with catalog numbers.
   */
  fastify.get(
    '/libraries/:libraryId/labels/:labelId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, labelId } = request.params as { libraryId: string; labelId: string };
      if (!UUID_RE.test(libraryId) || !UUID_RE.test(labelId)) {
        throw new ApiError(404, 'Not Found', 'Label not found');
      }

      const rawQuery = request.query as { sort?: string };
      const sort = rawQuery.sort === 'catalog' || rawQuery.sort === 'artist' ? rawQuery.sort : 'year';

      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const [labelRow] = await db
        .select({
          id: labels.id,
          name: labels.name,
          country: labels.country,
          mbid: labels.mbid,
          discogsId: labels.discogsId,
        })
        .from(labels)
        .where(eq(labels.id, labelId))
        .limit(1);
      if (!labelRow) throw new ApiError(404, 'Not Found', 'Label not found');

      const orderClause =
        sort === 'catalog'
          ? sql`nullif(min(rl.catalog_number), '') asc nulls last, la.year_guess asc nulls last, lower(coalesce(la.title_guess, '')) asc`
          : sort === 'artist'
            ? sql`lower(coalesce(la.artist_guess, '')) asc, la.year_guess asc nulls last, lower(coalesce(la.title_guess, '')) asc`
            : sql`la.year_guess asc nulls last, nullif(min(rl.catalog_number), '') asc nulls last, lower(coalesce(la.title_guess, '')) asc`;

      const rows = (await db.execute(sql`
        select la.id::text as id,
               la.title_guess,
               la.artist_guess,
               la.year_guess,
               la.formats,
               r.date as release_date,
               nullif(min(rl.catalog_number), '') as catalog_number,
               exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front') as has_art,
               coalesce(tech.all_lossless, false) as all_lossless,
               coalesce(tech.any_lossless, false) as any_lossless
          from release_labels rl
          join local_albums la on la.release_id = rl.release_id
          join releases r on r.id = rl.release_id
          left join lateral (
            select bool_and(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as all_lossless,
                   bool_or(coalesce(af.lossless, false)) filter (where not ${FILE_DELETED}) as any_lossless
              from local_tracks lt
              join files af on af.id = lt.audio_file_id
             where lt.local_album_id = la.id
          ) tech on true
         where rl.label_id = ${labelId}::uuid
           and la.library_id = ${libraryId}::uuid
           and ${LIVE_ALBUM}
         group by la.id, la.title_guess, la.artist_guess, la.year_guess, la.formats, r.date, tech.all_lossless, tech.any_lossless
         order by ${orderClause}
      `)) as unknown as Array<{
        id: string;
        title_guess: string | null;
        artist_guess: string | null;
        year_guess: number | null;
        formats: string[] | null;
        release_date: Date | string | null;
        catalog_number: string | null;
        has_art: boolean;
        all_lossless: boolean;
        any_lossless: boolean;
      }>;

      let yearFrom: number | null = null;
      let yearTo: number | null = null;
      const formatCounts = new Map<string, number>();

      const albums: LabelAlbumItem[] = rows.map((r) => {
        const y = r.year_guess != null && r.year_guess >= 1900 && r.year_guess <= 2100 ? Number(r.year_guess) : null;
        if (y !== null) {
          if (yearFrom === null || y < yearFrom) yearFrom = y;
          if (yearTo === null || y > yearTo) yearTo = y;
        }
        const bucket = r.all_lossless ? 'lossless' : r.any_lossless ? 'mixed' : 'lossy';
        formatCounts.set(bucket, (formatCounts.get(bucket) ?? 0) + 1);

        const releaseDate =
          r.release_date instanceof Date
            ? r.release_date.toISOString().slice(0, 10)
            : typeof r.release_date === 'string' && r.release_date
              ? r.release_date.slice(0, 10)
              : null;

        return {
          id: r.id,
          title: r.title_guess ?? 'Unknown Album',
          artistCredit: displayArtistName(r.artist_guess) ?? 'Unknown Artist',
          year: r.year_guess != null ? Number(r.year_guess) : null,
          catalogNumber: r.catalog_number ?? null,
          formatSummary: formatSummaryOf(r.formats ?? [], Boolean(r.all_lossless), Boolean(r.any_lossless)),
          coverUrl: r.has_art ? `/api/v1/images/album/${r.id}` : null,
          releaseDate,
        };
      });

      const formats = [...formatCounts.entries()]
        .map(([format, count]) => ({ format, count }))
        .sort((a, b) => b.count - a.count || a.format.localeCompare(b.format));

      return reply.send({
        label: {
          id: labelRow.id,
          name: labelRow.name,
          country: labelRow.country ?? null,
          mbid: labelRow.mbid ?? null,
          discogsId: labelRow.discogsId ?? null,
        },
        albumCount: albums.length,
        yearFrom,
        yearTo,
        formats,
        albums,
      });
    },
  );
}
