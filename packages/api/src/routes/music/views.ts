/**
 * Saved album-grid views (spec BRW-1 P1 + Track 4 §2.4): a name plus the URL
 * query of the grid, per library and per person (0043): nobody sees, updates,
 * exports, or deletes another person's views.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { and, asc, eq } from 'drizzle-orm';
import { libraries, savedViews } from '@tagave/db';
import { compileAlbumsQueryToNsp } from '@tagave/core/player';
import {
  albumsQuerySchema,
  createSavedViewSchema,
  patchSavedViewSchema,
  validateAlbumsYearRange,
  type NspPreviewResponse,
  type SavedView,
} from '@tagave/shared';
import { getBoss } from '../../boss.js';
import { getDb, getSql } from '../../db.js';
import { libraryById, nspSyncSettingsOf } from '../../lib/player.js';
import { ApiError } from '../../middleware/errorHandler.js';

async function assertLibrary(libraryId: string) {
  const rows = await getDb()
    .select({ id: libraries.id })
    .from(libraries)
    .where(eq(libraries.id, libraryId));
  if (rows.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
}

function toView(row: typeof savedViews.$inferSelect): SavedView {
  const parsed = albumsQuerySchema.safeParse(row.query ?? {});
  return {
    id: row.id,
    name: row.name,
    query: parsed.success ? parsed.data : {},
    nspSync: row.nspSync ?? false,
    nspFilename: row.nspFilename ?? null,
    nspSyncedAt: row.nspSyncedAt ? row.nspSyncedAt.toISOString() : null,
    nspError: row.nspError ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function enqueueNspSync(
  data: { libraryId: string; viewId: string; action: 'upsert' | 'delete'; previousFilename?: string | null },
  log: FastifyRequest['log'],
): Promise<void> {
  try {
    const boss = await getBoss();
    await boss.createQueue('nsp.sync');
    await boss.send('nsp.sync', data, { singletonKey: `nsp.sync:${data.viewId}` });
  } catch (err) {
    log.warn({ err, viewId: data.viewId, action: data.action }, 'could not enqueue nsp.sync');
  }
}

/** Sanitize warning text for an HTTP header value (single-line printable ASCII). */
function headerSafe(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, ' ').trim();
}

export async function createViewRoutes(fastify: FastifyInstance) {
  fastify.get('/libraries/:libraryId/saved-views', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    const rows = await getDb().select().from(savedViews)
      .where(and(eq(savedViews.libraryId, libraryId), eq(savedViews.userId, request.user.id)))
      .orderBy(asc(savedViews.name));
    reply.send({ items: rows.map(toView) });
  });

  fastify.post('/libraries/:libraryId/saved-views', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    const parsed = createSavedViewSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(400, 'Bad Request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid body');
    }
    const yearErr = validateAlbumsYearRange(parsed.data.query);
    if (yearErr) throw new ApiError(400, 'Bad Request', yearErr);
    const inserted = (await getDb()
      .insert(savedViews)
      .values({ libraryId, userId: request.user.id, name: parsed.data.name.trim(), query: parsed.data.query })
      .returning())[0]!;
    reply.status(201).send(toView(inserted));
  });

  fastify.patch('/saved-views/:viewId', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { viewId } = request.params as { viewId: string };
    const parsed = patchSavedViewSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(400, 'Bad Request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid body');
    }
    if (parsed.data.query) {
      const yearErr = validateAlbumsYearRange(parsed.data.query);
      if (yearErr) throw new ApiError(400, 'Bad Request', yearErr);
    }

    const db = getDb();
    const row = (await db.select().from(savedViews).where(eq(savedViews.id, viewId)).limit(1))[0];
    if (!row || row.userId !== request.user.id) throw new ApiError(404, 'Not Found', 'Saved view not found');
    await assertLibrary(row.libraryId);

    const nextNspSync = parsed.data.nspSync ?? row.nspSync;
    if (parsed.data.nspSync === true) {
      const lib = await libraryById(getSql(), row.libraryId);
      const nspSettings = nspSyncSettingsOf(lib?.settings);
      if (!nspSettings.enabled) {
        throw new ApiError(409, 'Conflict', 'Navidrome .nsp sync is not enabled in Settings > Modules > Player');
      }
    }

    const patch: Partial<typeof savedViews.$inferInsert> = {};
    if (parsed.data.name !== undefined) patch.name = parsed.data.name.trim();
    if (parsed.data.query !== undefined) patch.query = parsed.data.query;
    if (parsed.data.nspSync !== undefined) {
      patch.nspSync = parsed.data.nspSync;
      patch.nspError = null;
    }

    const updated = Object.keys(patch).length > 0
      ? (await db.update(savedViews).set(patch).where(eq(savedViews.id, viewId)).returning())[0]!
      : row;

    const shouldSync = parsed.data.nspSync !== undefined
      || (nextNspSync && (parsed.data.name !== undefined || parsed.data.query !== undefined));
    if (shouldSync) {
      await enqueueNspSync({
        libraryId: row.libraryId,
        viewId: row.id,
        action: nextNspSync ? 'upsert' : 'delete',
        previousFilename: row.nspFilename,
      }, request.log);
    }

    reply.send(toView(updated));
  });

  fastify.get('/saved-views/:viewId/nsp', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { viewId } = request.params as { viewId: string };
    const db = getDb();
    const row = (await db.select().from(savedViews).where(eq(savedViews.id, viewId)).limit(1))[0];
    if (!row || row.userId !== request.user.id) throw new ApiError(404, 'Not Found', 'Saved view not found');
    await assertLibrary(row.libraryId);

    const parsed = albumsQuerySchema.safeParse(row.query ?? {});
    const query = parsed.success ? parsed.data : {};
    const compiled = compileAlbumsQueryToNsp(row.name, query);

    if ((request.query as { preview?: string }).preview === '1') {
      const body: NspPreviewResponse = {
        filename: compiled.filename,
        content: compiled.nsp as unknown as Record<string, unknown>,
        warnings: compiled.warnings,
      };
      return reply.send(body);
    }

    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="${compiled.filename}"`);
    if (compiled.warnings.length > 0) {
      reply.header('x-tagave-nsp-warnings', compiled.warnings.map(headerSafe).join(' | '));
    }
    return reply.send(`${JSON.stringify(compiled.nsp, null, 2)}\n`);
  });

  fastify.delete('/saved-views/:viewId', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { viewId } = request.params as { viewId: string };
    const db = getDb();
    const row = (await db.select({
      id: savedViews.id,
      libraryId: savedViews.libraryId,
      userId: savedViews.userId,
      nspSync: savedViews.nspSync,
      nspFilename: savedViews.nspFilename,
    }).from(savedViews).where(eq(savedViews.id, viewId)).limit(1))[0];
    if (!row || row.userId !== request.user.id) throw new ApiError(404, 'Not Found', 'Saved view not found');
    await assertLibrary(row.libraryId);
    await db.delete(savedViews).where(eq(savedViews.id, viewId));
    if (row.nspSync || row.nspFilename) {
      await enqueueNspSync({
        libraryId: row.libraryId,
        viewId: row.id,
        action: 'delete',
        previousFilename: row.nspFilename,
      }, request.log);
    }
    reply.send({ ok: true });
  });
}
