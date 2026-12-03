import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, sql } from 'drizzle-orm';
import {
  albumDeletedSql, libraries, localAlbums, notOnlineRoots,
  scanRoots as scanRootRows, files as audioFileRows, localTracks as localTrackRows,
} from '@tagave/db';
import type { AlbumRescanResponse } from '@tagave/shared';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import { IDENTIFY_PRIORITY, IDENTIFY_SINGLETON, cancelQueuedIdentifyFor } from '../../lib/identifyRequests.js';
import { markFilterCountsDirty } from '../../lib/filterCounts.js';
import { splitAlbumByFormat, mergeSplitAlbum, SplitError } from '../../lib/splitByFormat.js';
import { mergeAlbums, unmergeAlbum, MergeError, MERGE_MAX_ALBUMS } from '../../lib/mergeAlbums.js';
import { albumsChanged } from '../../lib/albumCare.js';
import { loadOwnedVersions } from '../../lib/albumVersions.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { bustFilterCountsCache } from './albumsBrowse.js';

export async function createAlbumMutationRoutes(fastify: FastifyInstance) {
  // --- Folder maintenance (XO-364) ------------------------------------------

  const ownedAlbum = async (userId: string, libraryId: string, albumId: string) => {
    const db = getDb();
    const lib = await db.select({ id: libraries.id }).from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
    const [album] = await db.select({ id: localAlbums.id, dirPaths: localAlbums.dirPaths, clusterKey: localAlbums.clusterKey })
      .from(localAlbums)
      .where(and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId)));
    if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
    return album;
  };
  const relDirOf = (relPath: string) => {
    const i = relPath.lastIndexOf('/');
    return i < 0 ? '' : relPath.slice(0, i);
  };
  const recluster = async (libraryId: string, dirs: Array<{ scanRootId: string; dirPath: string }>) => {
    const boss = await getBoss();
    for (const d of dirs) {
      await boss.send('cluster.dir', { libraryId, scanRootId: d.scanRootId, dirPath: d.dirPath },
        { singletonKey: `cluster:${d.scanRootId}:${d.dirPath}`, singletonSeconds: 30, startAfter: 5 });
    }
  };
  const splitFailure = (err: unknown): never => {
    if (err instanceof SplitError) throw new ApiError(err.status, err.status === 404 ? 'Not Found' : 'Conflict', err.message);
    throw err;
  };
  const mergeFailure = (err: unknown): never => {
    if (err instanceof MergeError) {
      throw new ApiError(err.status, err.status === 404 ? 'Not Found' : err.status === 400 ? 'Bad Request' : 'Conflict', err.message);
    }
    throw err;
  };

  /**
   * Mark an album as the preferred digital version among siblings sharing its
   * release_group_id (or fallback artist+title key when unmatched) (Track 4 §3.6).
   */
  fastify.patch('/libraries/:libraryId/albums/:albumId/prefer', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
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

    // Clear siblings FIRST inside one transaction so idx_local_albums_one_preferred holds atomically
    await db.transaction(async (tx) => {
      if (album.releaseGroupId) {
        await tx.execute(sql`
          update local_albums
             set preferred = false, updated_at = now()
           where library_id = ${libraryId}::uuid
             and release_group_id = ${album.releaseGroupId}::uuid
             and id <> ${albumId}::uuid
             and preferred = true
        `);
      } else if (album.titleGuess?.trim()) {
        await tx.execute(sql`
          update local_albums
             set preferred = false, updated_at = now()
           where library_id = ${libraryId}::uuid
             and release_group_id is null
             and id <> ${albumId}::uuid
             and preferred = true
             and tagave_display_artist(coalesce(artist_guess, '')) = tagave_display_artist(${album.artistGuess ?? ''}::text)
             and lower(trim(coalesce(title_guess, ''))) = lower(trim(${album.titleGuess}::text))
        `);
      }
      await tx.execute(sql`
        update local_albums
           set preferred = true, updated_at = now()
         where id = ${albumId}::uuid and library_id = ${libraryId}::uuid
      `);
    });

    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);

    const versions = await loadOwnedVersions(db, {
      id: album.id,
      libraryId: album.libraryId,
      releaseGroupId: album.releaseGroupId ?? null,
      artistGuess: album.artistGuess ?? null,
      titleGuess: album.titleGuess ?? null,
      state: album.state,
    });

    reply.send({
      albumId: album.id,
      preferred: true,
      versions,
    });
  });

  /**
   * Rescan the album's folder(s): one scan.dir per (root, directory) holding
   * its files — new files indexed, vanished ones dropped, changed and
   * previously failed ones re-parsed, the folder re-clustered. Seconds.
   */
  fastify.post('/libraries/:libraryId/albums/:albumId/rescan', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    const album = await ownedAlbum(request.user.id, libraryId, albumId);
    const db = getDb();

    const fileRows = await db
      .select({ scanRootId: audioFileRows.scanRootId, relPath: audioFileRows.relPath })
      .from(localTrackRows)
      .innerJoin(audioFileRows, eq(audioFileRows.id, localTrackRows.audioFileId))
      .where(eq(localTrackRows.localAlbumId, albumId));
    const targets = new Map<string, { scanRootId: string; dirPath: string }>();
    for (const f of fileRows) {
      const dirPath = relDirOf(f.relPath);
      targets.set(`${f.scanRootId}\n${dirPath}`, { scanRootId: f.scanRootId, dirPath });
    }
    if (targets.size === 0) {
      // Every track row is gone (folder already re-clustered away): fall back
      // to the recorded folders — only when the library has a single root, so
      // a same-named folder on another root cannot be marked missing by mistake.
      const roots = await db.select({ id: scanRootRows.id }).from(scanRootRows).where(eq(scanRootRows.libraryId, libraryId));
      if (roots.length === 1) {
        for (const dirPath of album.dirPaths ?? []) targets.set(`${roots[0]!.id}\n${dirPath}`, { scanRootId: roots[0]!.id, dirPath });
      }
    }
    if (targets.size === 0) throw new ApiError(409, 'Conflict', 'This album has no folder to rescan');

    const boss = await getBoss();
    // pg-boss returns null when the same folder is already queued (singleton key)
    const queued: AlbumRescanResponse['queued'] = [];
    for (const t of targets.values()) {
      const jobId = await boss.send('scan.dir', { ...t, reason: `album:${albumId}` }, { singletonKey: `scan.dir:${t.scanRootId}:${t.dirPath}` });
      queued.push({ ...t, jobId: jobId ?? null, alreadyQueued: jobId === null });
    }
    // a folder it queued is on an offline music folder: the scan still queues, and waits for it (spec §5)
    const away = await notOnlineRoots(getSql());
    const body: AlbumRescanResponse = queued.some((q) => away.has(q.scanRootId)) ? { queued, waiting: true } : { queued };
    reply.status(202).send(body);
  });

  /** Split a lossless+lossy album; the other copies get their own album, pinned by cluster overrides. */
  fastify.post('/libraries/:libraryId/albums/:albumId/split-by-format', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    await ownedAlbum(request.user.id, libraryId, albumId);
    const keep = (request.body as { keep?: unknown } | null)?.keep === 'lossy' ? 'lossy' : 'lossless';
    const db = getDb();

    const result = await splitAlbumByFormat(db, { libraryId, albumId, userId: request.user.id, keep }).catch(splitFailure);
    await recluster(libraryId, result.dirs);
    await albumsChanged(libraryId, [albumId, result.newAlbumId], request.log);
    // the new album is pending; identify it now rather than at the sweep's pace
    const boss = await getBoss();
    await boss.send('identify.album', { localAlbumId: result.newAlbumId },
      { singletonKey: IDENTIFY_SINGLETON(result.newAlbumId), priority: IDENTIFY_PRIORITY.manual });
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ newAlbumId: result.newAlbumId, moved: result.movedFileIds.length, kept: result.keptFileIds.length });
  });

  /** Undo a split: the split-off album's files return to the original; the folder re-clusters. */
  fastify.post('/libraries/:libraryId/albums/:albumId/merge-back', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    await ownedAlbum(request.user.id, libraryId, albumId);
    const db = getDb();

    const result = await mergeSplitAlbum(db, { libraryId, albumId }).catch(splitFailure);
    // The split-off album is gone: its queued identify jobs go too.
    await cancelQueuedIdentifyFor(await getBoss(), [albumId]).catch((err: Error) =>
      request.log.warn({ err: err.message }, 'could not cancel identify jobs of the merged-back album'));
    await recluster(libraryId, result.dirs);
    await albumsChanged(libraryId, [result.originalAlbumId, albumId], request.log);
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ originalAlbumId: result.originalAlbumId, moved: result.fileIds.length });
  });

  /**
   * "Treat as one album": the selected albums become one without moving a
   * file. Every file is pinned to the kept album (targetId, else the one with
   * the most tracks) so rescans keep the merge; the others are removed. An
   * album that was not identified is queued for identification with all its
   * tracks in view.
   */
  fastify.post('/libraries/:libraryId/albums/merge', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    const db = getDb();
    const lib = await db.select({ id: libraries.id }).from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
    const body = (request.body ?? {}) as { albumIds?: unknown; targetId?: unknown };
    const uuid = /^[0-9a-f-]{36}$/i;
    const albumIds = Array.isArray(body.albumIds) ? body.albumIds.filter((x): x is string => typeof x === 'string' && uuid.test(x)) : [];
    const targetId = typeof body.targetId === 'string' && uuid.test(body.targetId) ? body.targetId : undefined;
    if (albumIds.length > MERGE_MAX_ALBUMS) throw new ApiError(400, 'Bad Request', `At most ${MERGE_MAX_ALBUMS} albums can be merged at once`);

    const result = await mergeAlbums(db, { libraryId, albumIds, userId: request.user.id, ...(targetId ? { targetId } : {}) }).catch(mergeFailure);
    const boss = await getBoss();
    // The merged-away albums are gone: their queued identify jobs go too.
    await cancelQueuedIdentifyFor(boss, result.mergedAlbumIds).catch((err: Error) =>
      request.log.warn({ err: err.message }, 'could not cancel identify jobs of merged albums'));
    if (result.needsIdentify) {
      await boss.send('identify.album', { localAlbumId: result.albumId },
        { singletonKey: IDENTIFY_SINGLETON(result.albumId), priority: IDENTIFY_PRIORITY.manual });
    }
    await albumsChanged(libraryId, [result.albumId, ...result.mergedAlbumIds], request.log);
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ albumId: result.albumId, mergedAlbumIds: result.mergedAlbumIds, files: result.fileIds.length, identifyQueued: result.needsIdentify });
  });

  /** Undo "Treat as one album": the files are unpinned and their folders re-cluster by the usual rules. */
  fastify.post('/libraries/:libraryId/albums/:albumId/unmerge', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId, albumId } = request.params as { libraryId: string; albumId: string };
    await ownedAlbum(request.user.id, libraryId, albumId);
    const db = getDb();
    const result = await unmergeAlbum(db, { libraryId, albumId }).catch(mergeFailure);
    await recluster(libraryId, result.dirs);
    await albumsChanged(libraryId, [result.albumId, ...result.restoredAlbumIds], request.log);
    bustFilterCountsCache(libraryId);
    await markFilterCountsDirty(db, libraryId);
    reply.send({ albumId: result.albumId, files: result.fileIds.length, folders: result.dirs.length, restoredAlbumIds: result.restoredAlbumIds });
  });
}
