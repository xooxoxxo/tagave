/**
 * Pocket index (GET /api/v1/libraries/:libraryId/pocket-index, catalog.read):
 * the library as hash buckets a phone caches for the record shop.
 *
 *   - no `buckets`: the manifest (256 bucket hashes, counts) with an ETag of
 *     its version; If-None-Match with that ETag answers 304.
 *   - `?buckets=00,1f,…` (hex, at most 64): those buckets' rows.
 *
 * Both answers name the account they were computed for (`userId`, the
 * session user); a bucket answer carries the manifest version it was cut from
 * and each bucket's hash, so a client can tell the library moved in between.
 *
 * Bodies over 1 KiB are gzipped for a client that accepts it (a q of 0
 * refuses it).
 *
 * A phone syncing asks for the manifest and then a few bucket lists seconds
 * apart: the computed buckets are kept per library and person for 30 s (at
 * most 32 entries), so such a burst reads the library once.
 */
import { gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { parseBucketList, type PocketBucket, type PocketBucketsResponse, type PocketManifest } from '@tagave/shared';
import { ApiError } from '../../middleware/errorHandler.js';
import { getDb } from '../../db.js';
import { acceptsGzip, pocketBuckets, pocketManifest, readPocketRows } from '../../lib/pocketIndex.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GZIP_MIN_BYTES = 1024;
const CACHE_MAX_ENTRIES = 32;
let cacheTtlMs = 30_000;

interface PocketComputed { at: number; buckets: PocketBucket[]; manifest: PocketManifest }
/** Insertion-ordered: the first key is the oldest entry. */
const cache = new Map<string, PocketComputed>();
/**
 * Invalidation generations: a read started before a clear of its library (or
 * of all) must not be stored, or it would bring back what the write replaced.
 */
let allGeneration = 0;
const libraryGeneration = new Map<string, number>();
const generationOf = (libraryId: string): string => `${allGeneration}:${libraryGeneration.get(libraryId) ?? 0}`;

/**
 * Forget the computed index of one library (every person's), or of all with
 * no library: a write that must show at once (the collection and wantlist
 * routes, see clearPocketCacheOnWrite), tests. A read already running for it
 * is answered but not kept.
 */
export function clearPocketCache(libraryId?: string): void {
  if (libraryId === undefined) {
    allGeneration += 1;
    libraryGeneration.clear();
    cache.clear();
    return;
  }
  libraryGeneration.set(libraryId, (libraryGeneration.get(libraryId) ?? 0) + 1);
  for (const key of [...cache.keys()]) if (key.startsWith(`${libraryId}:`)) cache.delete(key);
}

/**
 * For a plugin of write routes: after a write that worked (not GET/HEAD,
 * status under 400), the pocket index is computed afresh, before the answer
 * goes, so a phone syncing right after sees the change. The library is the
 * route's `:lib` or `:libraryId`; a route without one clears every library.
 */
export function clearPocketCacheOnWrite(fastify: FastifyInstance): void {
  fastify.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'GET' || request.method === 'HEAD' || reply.statusCode >= 400) return payload;
    const params = (request.params ?? {}) as { lib?: string; libraryId?: string };
    clearPocketCache(params.lib ?? params.libraryId);
    return payload;
  });
}

/** For tests: how long a computed index is kept (0: never). */
export function setPocketCacheTtl(ms: number): void {
  cacheTtlMs = ms;
  cache.clear();
}

async function computed(db: ReturnType<typeof getDb>, libraryId: string, userId: string): Promise<PocketComputed> {
  const key = `${libraryId}:${userId}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < cacheTtlMs) return hit;
  cache.delete(key);
  const generation = generationOf(libraryId);
  const rows = await readPocketRows(db, libraryId, userId);
  const buckets = pocketBuckets(rows);
  const manifest = pocketManifest(buckets, { albums: rows.albums.length, physical: rows.physical.length, wantlist: rows.wantlist.length }, userId);
  const entry = { at: now, buckets, manifest };
  // a clear while this read ran: answer with it, but do not keep it
  if (cacheTtlMs > 0 && generation === generationOf(libraryId)) {
    cache.set(key, entry);
    while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  }
  return entry;
}

function sendJson(request: FastifyRequest, reply: FastifyReply, payload: unknown) {
  const body = JSON.stringify(payload);
  reply.header('content-type', 'application/json; charset=utf-8').header('vary', 'Accept-Encoding');
  if (Buffer.byteLength(body) > GZIP_MIN_BYTES && acceptsGzip(request.headers['accept-encoding'])) {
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
    const { buckets: rawBuckets } = (request.query ?? {}) as { buckets?: unknown };
    // a repeated parameter arrives as an array: a bad list, not a crash
    const wanted = typeof rawBuckets === 'string' ? parseBucketList(rawBuckets) : null;
    if (rawBuckets !== undefined && wanted === null) throw new ApiError(400, 'Bad Request', 'Bad bucket list');

    const db = getDb();
    const [lib] = await db.execute(sql`select id from libraries where id = ${libraryId}`) as unknown as Array<{ id: string }>;
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

    const { buckets, manifest } = await computed(db, libraryId, user.id);
    // on the 304 too: a cache keyed on the encoding must see the same Vary
    reply.header('cache-control', 'private, no-cache').header('vary', 'Accept-Encoding');

    if (wanted) {
      const body: PocketBucketsResponse = { userId: manifest.userId, version: manifest.version, buckets: wanted.map((n) => buckets[n]!) };
      return sendJson(request, reply, body);
    }
    const etag = `"${manifest.version}"`;
    reply.header('etag', etag);
    const seen = String(request.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (seen.includes(etag)) return reply.code(304).send();
    return sendJson(request, reply, manifest satisfies PocketManifest);
  });
}
