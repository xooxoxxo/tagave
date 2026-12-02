import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { libraries, scanRoots, jobRuns, waitingCounts } from '@tagave/db';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import {
  createScanRootSchema,
  patchScanRootSchema,
  scanRootSchema,
} from '@tagave/shared/library';
import { ApiError } from '../../middleware/errorHandler.js';
import { cachedScanRootCounts, invalidateScanRootCounts } from '../../lib/scanRootCounts.js';
import { folderLinksOf } from '../../lib/folderLinks.js';
import { sendWaitingPlayerScans } from '../../lib/player.js';
import { normalizeFolderLinkBase, type StartScanResponse } from '@tagave/shared';
import { requireFreshStepUp } from '../core/stepUp.js';

/**
 * A music folder that held the player scans (enabled, offline or not
 * connected) was turned off or removed: it never has a return scan, so the
 * waiting scans go from here once no enabled folder is still not online.
 * Never fails the change itself.
 */
async function afterHoldingRootGone(request: FastifyRequest, root: { enabled: boolean; reach: string }): Promise<void> {
  if (!root.enabled || (root.reach !== 'offline' && root.reach !== 'unmounted')) return;
  try {
    const sent = await sendWaitingPlayerScans(getSql(), await getBoss());
    if (sent > 0) request.log.info({ libraries: sent }, 'player scan sent: the music folder that held it is gone');
  } catch (err) {
    request.log.warn({ err: (err as Error).message }, 'could not send the waiting player scans');
  }
}

/** Optional allowlist of allowed scan-root path prefixes (TAGAVE_ALLOWED_ROOT_PREFIXES, comma-separated). */
export function checkAllowedScanRootPrefix(rootPath: string, env: NodeJS.ProcessEnv = process.env): void {
  const raw = env['TAGAVE_ALLOWED_ROOT_PREFIXES']?.trim();
  if (!raw) return;
  const prefixes = raw
    .split(',')
    .map((p) => p.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (prefixes.length === 0) return;
  const normalized = rootPath.replace(/\/+$/, '') || '/';
  const ok = prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
  if (!ok) {
    throw new ApiError(400, 'Bad Request', 'Scan root path is outside the allowed prefixes configured for this server');
  }
}

export async function createScanRootRoutes(fastify: FastifyInstance) {
  // Adding, editing, removing or rescanning a music folder drops the cached
  // per-folder counts, so the owner sees the change on the next read.
  fastify.addHook('onResponse', async (request) => {
    if (request.method === 'GET' || !request.url.includes('/scan-roots')) return;
    const { libraryId } = (request.params ?? {}) as { libraryId?: string };
    if (libraryId) invalidateScanRootCounts(libraryId);
  });

  // Get scan roots for a library
  fastify.get('/:libraryId/scan-roots', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
    const db = getDb();

    // Verify library ownership
    const lib = await db
      .select()
      .from(libraries)
      .where(
        eq(libraries.id, libraryId)
      );

    if (lib.length === 0) {
      throw new ApiError(404, 'Not Found', 'Library not found');
    }

    const [roots, counts] = await Promise.all([
      db.select().from(scanRoots).where(eq(scanRoots.libraryId, libraryId)),
      cachedScanRootCounts(db, libraryId),
    ]);
    const links = folderLinksOf(lib[0]?.settings);
    // what waits for each folder to come back (parked_jobs, 0097)
    const waiting = await waitingCounts(getSql(), roots.map((sr) => sr.id));

    reply.status(200).send({
      data: roots.map((sr) =>
        scanRootSchema.parse({
          folderLink: links[sr.id] ?? null,
          albumsFound: counts.get(sr.id)?.albumsFound ?? 0,
          tracksFound: counts.get(sr.id)?.tracksFound ?? 0,
          id: sr.id,
          libraryId: sr.libraryId,
          path: sr.path,
          displayName: sr.displayName,
          writable: sr.writable,
          enabled: sr.enabled,
          pollIntervalS: sr.pollIntervalS,
          validationStatus: sr.validationStatus,
          validationMessage: sr.validationMessage,
          validatedAt: sr.validatedAt?.toISOString(),
          probeWritable: sr.probeWritable,
          lastScanAt: sr.lastScanAt?.toISOString(),
          lastStatus: sr.lastStatus,
          reach: sr.reach,
          reachSince: sr.reachSince?.toISOString() ?? null,
          waiting: waiting.get(sr.id),
          createdAt: sr.createdAt.toISOString(),
          updatedAt: sr.createdAt.toISOString(),
        })
      ),
    });
  });

  // Create a new scan root
  fastify.post('/:libraryId/scan-roots', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }
    await requireFreshStepUp(request);

    const { libraryId } = request.params as { libraryId: string };
    const body = createScanRootSchema.parse(request.body);
    checkAllowedScanRootPrefix(body.path);

    const db = getDb();

    // Verify library ownership
    const lib = await db
      .select()
      .from(libraries)
      .where(
        eq(libraries.id, libraryId)
      );

    if (lib.length === 0) {
      throw new ApiError(404, 'Not Found', 'Library not found');
    }

    // LIB-1: validation is the worker's job, not the API host
    const scanRootId = uuidv7();
    const root = {
      id: scanRootId,
      libraryId,
      path: body.path,
      displayName: body.displayName,
      writable: body.writable ?? true, // Owner's intent; worker validates actual ability
      enabled: body.enabled ?? true,
      pollIntervalS: body.pollIntervalS ?? 21600,
      validationStatus: 'pending',
      validationMessage: null,
      validatedAt: null,
      probeWritable: null,
      lastScanAt: null as any,
      lastStatus: null,
      createdAt: new Date(),
    };

    await db.insert(scanRoots).values(root);

    // Enqueue validation job
    const boss = await getBoss();
    await boss.createQueue('roots.validate');
    await boss.send('roots.validate', { scanRootId }, { singletonKey: `roots.validate:${scanRootId}` });

    reply.status(201).send(
      scanRootSchema.parse({
        id: root.id,
        libraryId: root.libraryId,
        path: root.path,
        displayName: root.displayName,
        writable: root.writable,
        enabled: root.enabled,
        pollIntervalS: root.pollIntervalS,
        validationStatus: root.validationStatus,
        validationMessage: root.validationMessage,
        validatedAt: root.validatedAt,
        probeWritable: root.probeWritable,
        createdAt: root.createdAt.toISOString(),
        updatedAt: root.createdAt.toISOString(),
      })
    );
  });

  // Update scan root
  fastify.patch(
    '/:libraryId/scan-roots/:scanRootId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      await requireFreshStepUp(request);

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };
      const body = patchScanRootSchema.parse(request.body);

      const db = getDb();

      // Verify library ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      // Verify scan root exists and belongs to library
      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      // Update
      const updates: Record<string, any> = {};
      if (body.displayName) updates.displayName = body.displayName;
      if (body.enabled !== undefined) updates.enabled = body.enabled;
      if (body.writable !== undefined) updates.writable = body.writable;
      if (body.pollIntervalS) updates.pollIntervalS = body.pollIntervalS;

      // The open-folder base lives in the library settings, keyed by root
      // (no column of its own): atomic jsonb_set update (B-27).
      let links = folderLinksOf(lib[0]?.settings);
      if (body.folderLink !== undefined) {
        const base = normalizeFolderLinkBase(body.folderLink);
        const rawSql = getSql();
        const rows = base
          ? await rawSql<Array<{ folder_links: Record<string, string> | string | null }>>`
              update libraries
                 set settings = jsonb_set(
                   coalesce(settings, '{}'::jsonb),
                   '{folderLinks}',
                   coalesce(settings->'folderLinks', '{}'::jsonb) || ${JSON.stringify({ [scanRootId]: base })}::text::jsonb,
                   true
                 )
               where id = ${libraryId}
              returning settings->'folderLinks' as folder_links`
          : await rawSql<Array<{ folder_links: Record<string, string> | string | null }>>`
              update libraries
                 set settings = jsonb_set(
                   coalesce(settings, '{}'::jsonb),
                   '{folderLinks}',
                   coalesce(settings->'folderLinks', '{}'::jsonb) - ${scanRootId}::text,
                   true
                 )
               where id = ${libraryId}
              returning settings->'folderLinks' as folder_links`;
        const updatedLinks = rows[0]?.folder_links;
        links = folderLinksOf({ folderLinks: typeof updatedLinks === 'string' ? JSON.parse(updatedLinks) : updatedLinks });
      }

      // drizzle throws "No values to set" on an empty set(); an empty patch is a no-op
      if (Object.keys(updates).length > 0) {
        await db.update(scanRoots).set(updates).where(eq(scanRoots.id, scanRootId));
      }
      if (body.enabled === false && root[0]) await afterHoldingRootGone(request, root[0]);

      const updated = await db
        .select()
        .from(scanRoots)
        .where(eq(scanRoots.id, scanRootId));

      const sr = updated[0];
      if (!sr) {
        // Invariant: scan root should exist since we just updated it
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }
      reply.status(200).send(
        scanRootSchema.parse({
          folderLink: links[sr.id] ?? null,
          id: sr.id,
          libraryId: sr.libraryId,
          path: sr.path,
          displayName: sr.displayName,
          writable: sr.writable,
          enabled: sr.enabled,
          pollIntervalS: sr.pollIntervalS,
          validationStatus: sr.validationStatus,
          validationMessage: sr.validationMessage,
          validatedAt: sr.validatedAt?.toISOString(),
          probeWritable: sr.probeWritable,
          lastScanAt: sr.lastScanAt?.toISOString(),
          lastStatus: sr.lastStatus,
          createdAt: sr.createdAt.toISOString(),
          updatedAt: sr.createdAt.toISOString(),
        })
      );
    }
  );

  // Delete scan root
  fastify.delete(
    '/:libraryId/scan-roots/:scanRootId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      await requireFreshStepUp(request);

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };

      const db = getDb();

      // Verify library ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      // Verify scan root exists and belongs to library
      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      await db.delete(scanRoots).where(eq(scanRoots.id, scanRootId));
      if (root[0]) await afterHoldingRootGone(request, root[0]);

      reply.status(204).send();
    }
  );

  // Trigger validation for a scan root (re-check path on worker)
  fastify.post(
    '/:libraryId/scan-roots/:scanRootId/validate',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };

      const db = getDb();

      // Verify ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      // Enqueue validation job
      const boss = await getBoss();
      await boss.createQueue('roots.validate');
      await boss.send('roots.validate', { scanRootId }, { singletonKey: `roots.validate:${scanRootId}` });

      reply.status(202).send({ ok: true });
    }
  );

  // Trigger scan for a root
  fastify.post(
    '/:libraryId/scan-roots/:scanRootId/scan',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };

      const db = getDb();

      // Verify ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      // LIB-1: check validation status before scanning (spec §24)
      if (root[0]!.validationStatus !== 'ok') {
        throw new ApiError(409, 'Conflict', `Scan root has not been validated by the worker yet (status: ${root[0]!.validationStatus})`);
      }

      // "Scan now" is a full walk unless the caller asks for a quick one
      const requested = (request.body as { mode?: unknown } | null)?.mode;
      const mode = requested === 'quick' ? 'quick' : 'full';

      // Enqueue scan job
      const jobId = uuidv7();
      const job = {
        id: jobId,
        libraryId,
        pgbossId: null,
        type: 'scan.root',
        subjectType: 'scan_root',
        subjectId: scanRootId,
        state: 'created',
        progress: { done: 0, total: 0 },
        startedAt: null as any,
        finishedAt: null as any,
        error: null,
        createdAt: new Date(),
      };

      await db.insert(jobRuns).values(job);

      const boss = await getBoss();
      await boss.createQueue('scan.root');
      await boss.send('scan.root', { scanRootId, mode }, { singletonKey: `scan:${scanRootId}` });

      // offline or not connected: the worker parks the scan until the folder is back
      const waiting = root[0]!.reach === 'offline' || root[0]!.reach === 'unmounted';
      const body: StartScanResponse = {
        id: jobId,
        type: 'scan.root',
        mode,
        state: 'created',
        createdAt: job.createdAt.toISOString(),
        ...(waiting ? { waiting: true as const } : {}),
      };
      reply.status(202).send(body);
    }
  );
}
