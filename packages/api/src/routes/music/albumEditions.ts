import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, sql } from 'drizzle-orm';
import {
  albumMatches, libraries, localAlbums, releaseGroups, releases,
  saveMaintenanceTask, restartMaintenanceTask, latestMaintenanceTask,
} from '@tagave/db';
import { IDENTIFY_REQUESTED_BY_OWNER } from '@tagave/shared';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import { IDENTIFY_PRIORITY, IDENTIFY_SINGLETON, pendingIdentifyJob, cancelIdentifyJob, identifyRequestView, identifyRequestStates, recordCancelled } from '../../lib/identifyRequests.js';
import { parseMatchInput, pinnedJobData } from '../../lib/matchInput.js';
import { artFetchState } from '../../lib/artFetchState.js';
import { dispatchMaintenance, liveMaintenanceView } from '../../lib/maintenance.js';
import { ApiError } from '../../middleware/errorHandler.js';

export async function createAlbumEditionRoutes(fastify: FastifyInstance) {
  // Re-fetch cover art for one album
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/fetch-art',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const [album] = await getDb().select({ id: localAlbums.id }).from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId))).limit(1);
      if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
      const task = await saveMaintenanceTask(getSql(), {
        libraryId, kind: 'cover', scope: albumId, subjectId: albumId, queue: 'art.fetch',
        input: { localAlbumId: albumId }, stage: 'Waiting to look for cover art',
      });
      const queued = task.state === 'failed' || task.state === 'interrupted'
        ? await restartMaintenanceTask(getSql(), libraryId, task.id, task.attempt)
        : task;
      await dispatchMaintenance(task.id, request.log);
      reply.status(202).send({ ok: true, jobId: queued?.attempt_id ?? null, artFetch: await artFetchState(albumId, libraryId) });
    }
  );

  const coverEmbedPath = '/libraries/:libraryId/albums/:albumId/embed-cover';
  const coverOwner = { config: { permission: 'system.manage' as const } };
  type CoverParams = { libraryId: string; albumId: string };
  fastify.get<{ Params: CoverParams }>(coverEmbedPath, coverOwner, async ({ params: { libraryId, albumId } }) => {
    const task = await latestMaintenanceTask(getSql(), libraryId, 'embed-cover', albumId);
    return { task: task ? await liveMaintenanceView(task) : null };
  });

  fastify.post<{ Params: CoverParams }>(coverEmbedPath, coverOwner, async (request, reply) => {
    const { libraryId, albumId } = request.params;
    const sql = getSql();
    const [album] = await sql<{ enabled: boolean | null }[]>`
      select libraries.settings->'tagWritesEnabled' = 'true'::jsonb as enabled
        from libraries join local_albums a on a.library_id = libraries.id
       where libraries.id = ${libraryId} and a.id = ${albumId}`;
    if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
    if (!album.enabled) throw new ApiError(403, 'Forbidden', 'Enable tag writes in Tag preferences to embed artwork.');
    const rows = await sql<{ id: string }[]>`
      select distinct f.id from local_tracks t join files f on f.id = t.audio_file_id
       where t.local_album_id = ${albumId} and f.library_id = ${libraryId}
         and not exists (select 1 from file_deletions d where d.file_id = f.id)`;
    if (rows.length === 0) throw new ApiError(409, 'Conflict', 'There are no music files to update.');
    const task = await saveMaintenanceTask(sql, {
      libraryId, kind: 'embed-cover', scope: albumId, subjectId: albumId, queue: 'files.embedCover',
      input: { albumId, fileIds: rows.map(({ id }) => id) }, stage: 'Cover embedding queued',
    });
    await dispatchMaintenance(task.id, request.log);
    return reply.status(202).send({ task: await liveMaintenanceView(task) });
  });

  // IDN-6 manual entry: paste a MusicBrainz release / release-group URL or id,
  // or a Discogs release / master URL or id. A release matches outright; a
  // release group (a bare id may be one) comes back from the worker as a list
  // of its releases to pick from — see identifyRequest on the album detail.
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/match-mbid',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const { input } = (request.body ?? {}) as { input?: string };
      const parsed = parseMatchInput(input);
      if (!parsed.ok) throw new ApiError(400, 'Bad Request', parsed.message);

      const db = getDb();
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const pending = await pendingIdentifyJob(albumId);
      if (pending) {
        reply.status(409).send({ status: 409, title: 'Conflict', detail: 'An identification request is already queued for this album — cancel it before submitting another.', pending });
        return;
      }
      const boss = await getBoss();
      const jobId = await boss.send('identify.album', { localAlbumId: albumId, force: true, requestedBy: IDENTIFY_REQUESTED_BY_OWNER, requestedByUserId: request.user.id, ...pinnedJobData(parsed.target) }, {
        singletonKey: IDENTIFY_SINGLETON(albumId),
        priority: IDENTIFY_PRIORITY.manual,
      });
      // Two requests that both passed the check above (a double click): the
      // singleton key keeps one job, and the second send returns no id. Say
      // so, instead of answering 202 for a request that was not queued.
      if (!jobId) {
        const winner = await pendingIdentifyJob(albumId);
        if (winner) {
          reply.status(409).send({ status: 409, title: 'Conflict', detail: 'An identification request is already queued for this album — cancel it before submitting another.', pending: winner });
          return;
        }
      }
      const t = parsed.target;
      const now = (await identifyRequestStates([albumId])).get(albumId);
      reply.status(202).send({
        ok: true,
        ...(t.source === 'musicbrainz' ? { mbid: t.mbid, entity: t.entity } : { discogs: { kind: t.kind, id: t.id } }),
        jobId,
        pending: now?.pending ?? null,
        identifyRequest: now?.request ?? null,
      });
    }
  );

  // Re-run identification for one album (spec IDN-6)
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/identify',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const pending = await pendingIdentifyJob(albumId);
      if (pending) {
        reply.status(409).send({ status: 409, title: 'Conflict', detail: 'An identification request is already queued for this album — cancel it before submitting another.', pending });
        return;
      }
      const boss = await getBoss();
      const jobId = await boss.send('identify.album', { localAlbumId: albumId, force: true, requestedBy: IDENTIFY_REQUESTED_BY_OWNER }, {
        singletonKey: IDENTIFY_SINGLETON(albumId),
        priority: IDENTIFY_PRIORITY.manual,
      });
      reply.status(202).send({ ok: true, jobId, pending: await pendingIdentifyJob(albumId) });
    }
  );

  // Cancel the queued identification request for an album (manual pin,
  // re-identify or the sweep's own job). An active job cannot be interrupted;
  // it is marked cancelled and finishes on the worker.
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/identify-request/cancel',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();
      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const pending = await pendingIdentifyJob(albumId);
      if (!pending) throw new ApiError(404, 'Not Found', 'No identification request is queued for this album');
      await cancelIdentifyJob(await getBoss(), pending.id);
      // a running job finishes on the worker and records its own outcome
      if (pending.state !== 'active') await recordCancelled(albumId, pending);
      reply.send({ cancelled: pending.id, wasActive: pending.state === 'active', identifyRequest: await identifyRequestView(albumId) });
    }
  );

  // BRW-2: Get editions for an album (on-demand fetch with polling)
  fastify.get(
    '/libraries/:libraryId/albums/:albumId/editions',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');
      const album = albums[0]!;

      if (!album.releaseGroupId) {
        // Unmatched albums simply have no editions yet (the page asks for every album).
        return reply.status(200).send({ fetchedAt: null, releaseGroupMbid: null, editions: [] });
      }

      const rgRows = await db
        .select()
        .from(releaseGroups)
        .where(eq(releaseGroups.id, album.releaseGroupId))
        .limit(1);
      if (!rgRows[0]) throw new ApiError(404, 'Not Found', 'Release group not found');
      const rg = rgRows[0]!;

      if (!rg.mbid) {
        throw new ApiError(400, 'Bad Request', 'Release group has no MusicBrainz ID');
      }

      // Opening the page fetches nothing (owner's rule, 2026-09-08): the Editions
      // tab offers "Fetch editions", which passes ?fetch=1 on first fetch, and
      // POST …/editions/refresh for a re-fetch. `fetching` tells the page whether
      // to poll.
      if ((request.query as Record<string, unknown>)['fetch'] === '1' && !rg.editionsFetchedAt) {
        const boss = await getBoss();
        await boss.send('editions.fetch', { releaseGroupId: album.releaseGroupId }, { singletonKey: `editions:${rg.id}` });
      }
      const editionsInFlight = ((await db.execute(sql`
        select 1 as x from pgboss.job
        where name = 'editions.fetch' and singleton_key = ${'editions:' + rg.id} and state in ('created', 'retry', 'active')
        limit 1`)) as unknown as unknown[]).length > 0;

      const editionRows = await db
        .select({
          id: releases.id,
          mbid: releases.mbid,
          title: releases.title,
          status: releases.status,
          date: releases.date,
          country: releases.country,
          barcode: releases.barcode,
          packaging: releases.packaging,
          labels: releases.labels,
          media: releases.media,
          trackCount: releases.trackCount,
        })
        .from(releases)
        .where(eq(releases.releaseGroupId, album.releaseGroupId))
        .orderBy(releases.date);

      // Count other local_albums with each release
      const otherAlbumCounts = new Map<string, number>();
      if (editionRows.length > 0) {
        const countRows = await db.execute(sql`
          select release_id, count(*)::int as cnt from local_albums
          where release_id in ${sql`(${sql.join(editionRows.map((e) => sql`${e.id}`), sql`, `)})`}
            and library_id = ${libraryId}
            and id != ${albumId}
          group by release_id
        `) as unknown as Array<{ release_id: string; cnt: number }>;
        countRows.forEach((row) => otherAlbumCounts.set(row.release_id, row.cnt));
      }

      reply.status(200).send({
        fetchedAt: rg.editionsFetchedAt?.toISOString() ?? null,
        fetching: editionsInFlight,
        releaseGroupMbid: rg.mbid,
        editions: editionRows.map((e) => ({
          releaseId: e.id,
          mbid: e.mbid,
          title: e.title,
          ...(e.status ? { status: e.status } : {}),
          ...(e.date ? { date: e.date } : {}),
          ...(e.country ? { country: e.country } : {}),
          ...(e.barcode ? { barcode: e.barcode } : {}),
          ...(e.packaging ? { packaging: e.packaging } : {}),
          labels: e.labels || [],
          media: e.media || [],
          trackCount: e.trackCount ?? 0,
          owned: e.id === album.releaseId,
          ownedByOtherAlbums: otherAlbumCounts.get(e.id) ?? 0,
        })),
      });
    }
  );

  // BRW-2: Refresh editions (force re-fetch)
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/editions/refresh',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

      const lib = await db
        .select()
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const albums = await db
        .select()
        .from(localAlbums)
        .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)))
        .limit(1);
      if (albums.length === 0) throw new ApiError(404, 'Not Found', 'Album not found');
      const album = albums[0]!;

      if (!album.releaseGroupId) {
        throw new ApiError(400, 'Bad Request', 'Album has no matched release group');
      }

      const boss = await getBoss();
      await boss.send(
        'editions.fetch',
        { releaseGroupId: album.releaseGroupId, force: true },
        { singletonKey: `editions:${album.releaseGroupId}` }
      );
      reply.status(202).send({ ok: true });
    }
  );

  // IDN-3: Match at release-group level (owner chooses "any edition")
  fastify.post(
    '/libraries/:libraryId/albums/:albumId/match-any-edition',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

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

      const matches = await db
        .select()
        .from(albumMatches)
        .where(
          and(
            eq(albumMatches.localAlbumId, albumId),
            sql`status in ('auto', 'confirmed')`
          )
        )
        .limit(1);
      if (matches.length === 0) throw new ApiError(404, 'Not Found', 'No live match');

      const match = matches[0]!;
      await db
        .update(albumMatches)
        .set({
          releaseGroupOnly: true,
          reason: (match.reason ? `${match.reason}; ` : '') + 'any edition (owner)',
          decidedBy: 'user',
          decidedKind: 'user',
          decidedByUserId: request.user.id,
        })
        .where(eq(albumMatches.id, match.id));

      reply.status(200).send({ ok: true });
    }
  );

  // IDN-3: Clear "any edition" flag
  fastify.delete(
    '/libraries/:libraryId/albums/:albumId/match-any-edition',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
      const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
      const db = getDb();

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

      const matches = await db
        .select()
        .from(albumMatches)
        .where(
          and(
            eq(albumMatches.localAlbumId, albumId),
            sql`status in ('auto', 'confirmed')`
          )
        )
        .limit(1);
      if (matches.length === 0) throw new ApiError(404, 'Not Found', 'No live match');

      const match = matches[0]!;
      const newReason = match.reason
        ? match.reason.replace(/;\s*any edition \(owner\)$/, '')
        : null;
      await db
        .update(albumMatches)
        .set({
          releaseGroupOnly: false,
          reason: newReason,
        })
        .where(eq(albumMatches.id, match.id));

      reply.status(200).send({ ok: true });
    }
  );
}
