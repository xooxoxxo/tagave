/**
 * Pocket index (GET /api/v1/libraries/:libraryId/pocket-index, catalog.read):
 * the library as hash buckets a phone caches for the record shop.
 *
 *   - no `buckets`: the manifest (256 bucket hashes, counts) with an ETag of
 *     its version; If-None-Match with that ETag answers 304.
 *   - `?buckets=00,1f,…` (hex, at most 64): those buckets' rows.
 *
 * Bodies over 1 KiB are gzipped for a client that accepts it.
 */
import { gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { parseBucketList, type PocketBucketsResponse, type PocketManifest } from '@tagave/shared';
import { ApiError } from '../../middleware/errorHandler.js';
import { getDb } from '../../db.js';
import { pocketBuckets, pocketManifest, readPocketRows } from '../../lib/pocketIndex.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GZIP_MIN_BYTES = 1024;

function sendJson(request: FastifyRequest, reply: FastifyReply, payload: unknown) {
  const body = JSON.stringify(payload);
  reply.header('content-type', 'application/json; charset=utf-8').header('vary', 'Accept-Encoding');
  const accepts = String(request.headers['accept-encoding'] ?? '');
  if (Buffer.byteLength(body) > GZIP_MIN_BYTES && /\bgzip\b/i.test(accepts)) {
    return reply.header('content-encoding', 'gzip').send(gzipSync(body));
  }
  return reply.send(body);
}

export async function createPocketIndexRoutes(fastify: FastifyInstance) {
  fastify.get('/libraries/:libraryId/pocket-index', async (request, reply) => {
    const user = request.user;
    if (!user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    if (!UUID_RE.test(libraryId)) throw new ApiError(404, 'Not Found', 'Library not found');
    const { buckets: rawBuckets } = request.query as { buckets?: string };
    const wanted = rawBuckets === undefined ? null : parseBucketList(rawBuckets);
    if (rawBuckets !== undefined && wanted === null) throw new ApiError(400, 'Bad Request', 'Bad bucket list');

    const db = getDb();
    const [lib] = await db.execute(sql`select id from libraries where id = ${libraryId}`) as unknown as Array<{ id: string }>;
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

    const rows = await readPocketRows(db, libraryId, user.id);
    const buckets = pocketBuckets(rows);
    const manifest = pocketManifest(buckets, { albums: rows.albums.length, physical: rows.physical.length, wantlist: rows.wantlist.length });
    reply.header('cache-control', 'private, no-cache');

    if (wanted) {
      const body: PocketBucketsResponse = { version: manifest.version, buckets: wanted.map((n) => buckets[n]!) };
      return sendJson(request, reply, body);
    }
    const etag = `"${manifest.version}"`;
    reply.header('etag', etag);
    const seen = String(request.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (seen.includes(etag)) return reply.code(304).send();
    return sendJson(request, reply, manifest satisfies PocketManifest);
  });
}
