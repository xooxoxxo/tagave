import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, sql } from 'drizzle-orm';
import { albumDeletedSql, libraries, localAlbums, fieldLocks, auditLog } from '@tagave/db';
import { getDb } from '../../db.js';
import { loadAlbumDetail } from '../../lib/albumDetailQuery.js';
import { loadOwnedVersions } from '../../lib/albumVersions.js';
import { ApiError } from '../../middleware/errorHandler.js';

export async function createAlbumDetailRoutes(fastify: FastifyInstance) {
  // Get single album details
  fastify.get(
    '/libraries/:libraryId/albums/:albumId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const detail = await loadAlbumDetail(libraryId, albumId);
      reply.status(200).send(detail);
    }
  );

  // Get owned digital + physical versions for an album (Track 4 §3.6)
  fastify.get(
    '/libraries/:libraryId/albums/:albumId/versions',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();
      const lib = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const [album] = await db
        .select({
          id: localAlbums.id,
          libraryId: localAlbums.libraryId,
          releaseGroupId: localAlbums.releaseGroupId,
          artistGuess: localAlbums.artistGuess,
          titleGuess: localAlbums.titleGuess,
          state: localAlbums.state,
        })
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (!album) throw new ApiError(404, 'Not Found', 'Album not found');

      const [gone] = (await db.execute(sql`
        select ${sql.raw(albumDeletedSql(`'${album.id}'::uuid`))} as deleted
      `)) as unknown as Array<{ deleted: boolean }>;
      if (gone?.deleted) throw new ApiError(404, 'Not Found', 'Album not found');

      const versions = await loadOwnedVersions(db, {
        id: album.id,
        libraryId: album.libraryId,
        releaseGroupId: album.releaseGroupId ?? null,
        artistGuess: album.artistGuess ?? null,
        titleGuess: album.titleGuess ?? null,
        state: album.state,
      });
      reply.status(200).send(versions);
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
}
