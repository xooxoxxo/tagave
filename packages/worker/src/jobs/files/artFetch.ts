import path from 'node:path';
import type { IAudioMetadata } from 'music-metadata';
import { and, eq, inArray, isNotNull, isNull, like, or, sql as dsql } from 'drizzle-orm';
import {
  files, images, imageSources, localAlbums, localTracks, releases, scanRoots, sidecarFiles, type MaintenanceWork,
} from '@tagave/db';
import { storeThumb, toThumb } from '../../lib/coverThumbs.js';
import type { WorkerContext } from '../../lib/context.js';
import { fileGate } from '../../lib/fileGate.js';
import { FolderOfflineError, isGateFailure } from '../../lib/folderOffline.js';
import { workerCacheRoot, writeCacheFile } from '../../lib/localFiles.js';
import { runMaintenance } from '../../lib/maintenance.js';
import { relDirname } from '../../lib/helpers.js';
import { cached, cacheKey, TTLs, stripDiscogs } from '../../lib/providerCache.js';
import { libraryProviderSettings, getProviders, discogsCall } from '../../lib/providers.js';

export interface ArtFetchJobData {
  localAlbumId: string;
  maintenance?: MaintenanceWork;
  /**
   * The album has its images row but the original is gone from the cache
   * (art.thumbSweep): fetch the art again into the standard path and update
   * that same row (its id, and so every link to it, stays) and its
   * thumbnail. Never deletes.
   */
  refresh?: boolean;
  /**
   * With refresh: the album's match changed (an accept was undone), so the
   * stored provider source may be another release's cover. Resolve again in
   * the usual order; when nothing is found, remove the provider cover. The
   * owner's own cover is never touched (refresh already returns for it).
   */
  reselect?: boolean;
}

/** singletonKey of a refresh, apart from art:<id> (the album page watches that one). */
export const artRefreshKey = (albumId: string) => `artRefresh:${albumId}`;
export interface ArtSweepJobData {
  /** Only this library; every library when left out. */
  libraryId?: string;
  limit?: number;
}

/** Cover Art Archive: no rate limit documented; keep modest concurrency via
 * job settings and be a good citizen with a real UA. */
const CAA_UA = 'tagave/0.1 (+tagave-worker)';
const DISCOGS_IMAGE_LICENSE = 'Discogs user-posted image (Restricted Data): cached for display in this library only; not redistributed';
/** Cap remote cover image downloads at 25 MiB so a hostile/broken server cannot OOM the worker (O-09). */
export const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;

const likeEscape = (s: string) => s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');

/** Stream a Response body into a Buffer with a strict byte cap (O-09). */
export async function readBoundedBuffer(resp: Response, maxBytes = MAX_REMOTE_IMAGE_BYTES): Promise<Buffer> {
  const lenHeader = resp.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await resp.body?.cancel().catch(() => undefined);
      throw new Error(`Remote image exceeds ${maxBytes} bytes (${declared})`);
    }
  }
  if (!resp.body) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Remote image exceeds ${maxBytes} bytes`);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Remote image exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** images.origin='provider' requires an image_sources row (CHECK constraint). */
async function upsertImageSource(ctx: WorkerContext, releaseId: string, provider: string, url: string, license: string): Promise<string> {
  const rows = await ctx.db.insert(imageSources)
    .values({ entityType: 'release', entityId: releaseId, kind: 'front', provider, sourceUrl: url, licenseNote: license, fetchedAt: new Date() })
    .onConflictDoUpdate({
      target: [imageSources.entityType, imageSources.entityId, imageSources.provider, imageSources.kind],
      set: { sourceUrl: url, fetchedAt: new Date() },
    })
    .returning({ id: imageSources.id });
  return rows[0]!.id;
}

/**
 * The spelling (as stored, NFD, NFC) the share has, through the file gate.
 * An offline folder throws FolderOfflineError: it never reads as "not there".
 */
async function openVariant(rootId: string, p: string): Promise<string | null> {
  for (const cand of [p, p.normalize('NFD'), p.normalize('NFC')]) {
    try {
      await fileGate().run(rootId, { op: 'access', path: cand });
      return cand;
    } catch (err) {
      // offline, or a failed helper or a closed gate: nothing is known about the path
      if (err instanceof FolderOfflineError || isGateFailure(err)) throw err;
      /* next */
    }
  }
  return null;
}

/**
 * art.fetch as the worker runs it: a lookup the owner asked for from the
 * album page (a maintenance task) under its claim, any other straight away.
 */
export async function artFetchTask(ctx: WorkerContext, data: ArtFetchJobData): Promise<void> {
  if (!data.maintenance) {
    await artFetchJob(ctx, data);
    return;
  }
  await runMaintenance(ctx, data.maintenance, async (task) => {
    await task.update({ stage: 'Looking for cover art' });
    const result = await artFetchJob(ctx, data, task.current);
    if (result === 'failed') return { state: 'failed', stage: 'Cover art lookup failed', error: 'A cover source could not be read.' };
    return { state: 'done', stage: result === 'found' ? 'Cover art found' : 'No cover art found' };
  });
}

/**
 * ENR-2 resolution order: embedded artwork -> sidecar image in the album
 * folder -> Cover Art Archive (matched albums only). First hit wins.
 */
export async function artFetchJob(ctx: WorkerContext, data: ArtFetchJobData, checkClaim?: () => Promise<unknown>): Promise<'found' | 'none' | 'failed'> {
  const albumRows = await ctx.db
    .select()
    .from(localAlbums)
    .where(eq(localAlbums.id, data.localAlbumId))
    .limit(1);
  const album = albumRows[0];
  if (!album) return 'none';

  const existing = await ctx.db
    .select({ id: images.id, origin: images.origin, imageSourceId: images.imageSourceId, licenseNote: images.licenseNote })
    .from(images)
    .where(and(eq(images.localAlbumId, album.id), eq(images.kind, 'front')))
    .limit(1);
  if (data.refresh && existing[0]?.origin === 'owner') {
    // the owner's own cover: never replaced by one found elsewhere
    ctx.logger.debug({ album: album.titleGuess }, 'art.fetch refresh: the owner\'s cover is left as it is');
    return 'found';
  }
  const refreshId = data.refresh ? existing[0]?.id : undefined;
  if (existing.length > 0 && !refreshId) {
    // the art is already here: a noCover flag left from before it landed is stale
    await settleCoverGap(ctx, album.libraryId, album.id);
    return 'found';
  }

  const tracks = await ctx.db
    .select({ audioFileId: localTracks.audioFileId })
    .from(localTracks)
    .where(eq(localTracks.localAlbumId, album.id));
  if (tracks.length === 0) return 'none';
  const fileRows = await ctx.db
    .select({
      id: files.id,
      relPath: files.relPath,
      scanRootId: files.scanRootId,
      hasArt: files.hasEmbeddedArt,
    })
    .from(files)
    .where(inArray(files.id, tracks.map((t) => t.audioFileId)));
  const rootIds = [...new Set(fileRows.map((f) => f.scanRootId))];
  const roots = await ctx.db
    .select({ id: scanRoots.id, path: scanRoots.path })
    .from(scanRoots)
    .where(inArray(scanRoots.id, rootIds));
  const rootPath = new Map(roots.map((r) => [r.id, r.path]));

  let source: Buffer | null = null;
  let origin = '';
  let license = '';
  let audioFileId: string | null = null;
  let sidecarFileId: string | null = null;
  let imageSourceId: string | null = null;
  let providerFailed = false;

  // 0. a refresh of a provider cover: the same image again, from where it came
  const prior = refreshId ? existing[0] : undefined;
  if (!data.reselect && prior?.origin === 'provider' && prior.imageSourceId) {
    try {
      const [src] = await ctx.db
        .select({ url: imageSources.sourceUrl })
        .from(imageSources)
        .where(eq(imageSources.id, prior.imageSourceId))
        .limit(1);
      if (src?.url) {
        const resp = await fetch(src.url, { headers: { 'User-Agent': CAA_UA }, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
        if (resp.ok) {
          source = await readBoundedBuffer(resp);
          origin = 'provider';
          license = prior.licenseNote;
          imageSourceId = prior.imageSourceId;
        }
      }
    } catch (err) {
      ctx.logger.debug({ album: album.titleGuess, err: (err as Error).message }, 'art.fetch refresh: the stored source failed; trying the usual order');
    }
  }

  // The local sources read the music folder through the file gate. An offline
  // folder skips them for this run (never read as "no local cover") and the
  // online sources go on; with nothing found online the error rethrows, so
  // the lookup parks and runs again when the folder is back.
  let localOffline: FolderOfflineError | null = null;

  // 1. embedded artwork (largest picture of the first art-bearing file)
  const withArt = fileRows.find((f) => f.hasArt);
  if (!source && withArt) {
    try {
      const abs = await openVariant(withArt.scanRootId, path.join(rootPath.get(withArt.scanRootId) ?? '', withArt.relPath));
      if (abs) {
        try {
          const meta = await fileGate().run<IAudioMetadata>(withArt.scanRootId, { op: 'parseAudio', path: abs });
          const pics = meta.common.picture ?? [];
          const best = pics.sort((a, b) => (b.data?.length ?? 0) - (a.data?.length ?? 0))[0];
          if (best?.data?.length) {
            source = Buffer.from(best.data);
            origin = 'embedded';
            license = 'embedded in owned file';
            audioFileId = withArt.id;
          }
        } catch (err) {
          if (err instanceof FolderOfflineError || isGateFailure(err)) throw err;
          /* fall through */
        }
      }
    } catch (err) {
      if (!(err instanceof FolderOfflineError)) throw err;
      localOffline = err;
    }
  }

  // 2. sidecar image in any of the album's directories (SQL prefix/depth filter avoids loading all root sidecars; O-09)
  if (!source && !localOffline) {
    const anyFile = fileRows[0];
    if (anyFile) {
      const dirs = [...new Set(fileRows.map((f) => relDirname(f.relPath)))];
      const dirPredicates = dirs.map((d) => {
        if (d === '') return dsql`strpos(${sidecarFiles.relPath}, '/') = 0`;
        const prefix = d + '/';
        return and(
          like(sidecarFiles.relPath, `${likeEscape(prefix)}%`),
          dsql`strpos(substring(${sidecarFiles.relPath} from length(${prefix}) + 1), '/') = 0`,
        );
      });
      const sidecars = await ctx.db
        .select()
        .from(sidecarFiles)
        .where(and(
          eq(sidecarFiles.scanRootId, anyFile.scanRootId),
          eq(sidecarFiles.kind, 'image'),
          dirPredicates.length === 1 ? dirPredicates[0] : or(...dirPredicates),
        ));
      const preferred = ['cover', 'front', 'folder', 'album'];
      const inDirs = sidecars
        .filter((s) => dirs.includes(relDirname(s.relPath)))
        .sort((a, b) => {
          const an = path.basename(a.relPath).toLowerCase();
          const bn = path.basename(b.relPath).toLowerCase();
          const ap = preferred.findIndex((p2) => an.startsWith(p2));
          const bp = preferred.findIndex((p2) => bn.startsWith(p2));
          return (ap < 0 ? 99 : ap) - (bp < 0 ? 99 : bp) || (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
        });
      const pick = inDirs[0];
      if (pick) {
        try {
          const abs = await openVariant(pick.scanRootId, path.join(rootPath.get(pick.scanRootId) ?? '', pick.relPath));
          if (abs) {
            try {
              source = Buffer.from(await fileGate().run<Uint8Array>(pick.scanRootId, { op: 'readSmall', path: abs }));
              origin = 'sidecar';
              license = 'sidecar file in owned folder';
              sidecarFileId = pick.id;
            } catch (err) {
              if (err instanceof FolderOfflineError || isGateFailure(err)) throw err;
              /* fall through */
            }
          }
        } catch (err) {
          if (!(err instanceof FolderOfflineError)) throw err;
          localOffline = err;
        }
      }
    }
  }

  // 3. Cover Art Archive by release (matched albums only)
  if (!source && album.releaseId) {
    const rel = await ctx.db
      .select({ mbid: releases.mbid })
      .from(releases)
      .where(eq(releases.id, album.releaseId))
      .limit(1);
    const mbid = rel[0]?.mbid;
    if (mbid) {
      try {
        const resp = await fetch(`https://coverartarchive.org/release/${mbid}/front-500`, {
          headers: { 'User-Agent': CAA_UA },
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
        });
        if (resp.ok) {
          source = await readBoundedBuffer(resp);
          origin = 'provider';
          license = 'Cover Art Archive — display only, do not redistribute';
          imageSourceId = await upsertImageSource(ctx, album.releaseId, 'caa',
            `https://coverartarchive.org/release/${mbid}/front-500`, license);
        } else if (resp.status !== 404) providerFailed = true;
      } catch { providerFailed = true; }
    }
  }

  // 4. Discogs primary image (ENR-2 step 4). image_sources rows exist only
  // when the release was fetched with a token (Discogs omits image URLs
  // otherwise); signed CDN URLs expire, so a 403/404 refreshes the release
  // once through the shared pacer.
  if (!source && album.releaseId) {
    try {
      const rows = await ctx.db
        .select({ id: imageSources.id, sourceUrl: imageSources.sourceUrl })
        .from(imageSources)
        .where(and(
          eq(imageSources.entityType, 'release'),
          eq(imageSources.entityId, album.releaseId),
          eq(imageSources.provider, 'discogs'),
          eq(imageSources.kind, 'front'),
        ))
        .limit(1);
      const row = rows[0];
      if (row?.sourceUrl) {
        let url: string | null = row.sourceUrl;
        for (let attempt = 1; attempt <= 2 && url && !source; attempt++) {
          const resp = await fetch(url, { headers: { 'User-Agent': CAA_UA }, signal: AbortSignal.timeout(20_000) });
          if (resp.ok) {
            source = await readBoundedBuffer(resp);
            origin = 'provider';
            license = DISCOGS_IMAGE_LICENSE;
            imageSourceId = row.id;
            break;
          }
          if (resp.status !== 404 && resp.status !== 410) providerFailed = true;
          url = null;
          if (attempt === 1 && [403, 404, 410].includes(resp.status)) {
            const settings = await libraryProviderSettings(ctx, album.libraryId);
            if (!settings.contactString || !settings.discogsToken) break;
            const p = getProviders(settings);
            const relRow = await ctx.db
              .select({ discogsReleaseId: releases.discogsReleaseId })
              .from(releases).where(eq(releases.id, album.releaseId)).limit(1);
            const discogsId = relRow[0]?.discogsReleaseId;
            if (!discogsId) break;
            const fresh = await cached(ctx.sql, 'discogs', cacheKey('release', discogsId), TTLs.discogsEntity,
              () => discogsCall(ctx, p, () => p.discogs.getRelease(String(discogsId), { priority: 'background' })),
              { strip: stripDiscogs, bypass: true });
            const primary = fresh.images?.find((i) => i.primary) ?? fresh.images?.[0];
            if (primary) {
              url = primary.url;
              await ctx.db.update(imageSources)
                .set({ sourceUrl: primary.url, fetchedAt: new Date() })
                .where(eq(imageSources.id, row.id));
            }
          }
        }
      }
    } catch (err) {
      providerFailed = true;
      ctx.logger.debug({ album: album.titleGuess, err: (err as Error).message }, 'discogs image fetch failed');
    }
  }

  if (!source) {
    // the local sources were not read: no answer yet, the lookup waits for the folder
    if (localOffline) throw localOffline;
    if (data.reselect && refreshId && existing[0]?.origin === 'provider') {
      // its thumbnail goes with it (cover_thumbs cascades)
      await ctx.db.delete(images).where(and(eq(images.id, refreshId), eq(images.origin, 'provider')));
      ctx.logger.info({ album: album.titleGuess }, 'art.fetch reselect: the provider cover belonged to another release; removed');
      // the album has no cover now: let the recompute flag it again
      try {
        await ctx.boss.send('gaps.recompute', { libraryId: album.libraryId, albumIds: [album.id] }, {});
      } catch (error) {
        ctx.logger.warn({ libraryId: album.libraryId, albumId: album.id, error: String(error) }, 'art.fetch: could not queue re-lint');
      }
      return 'none';
    }
    ctx.logger.debug({ album: album.titleGuess }, 'no cover art found (quality flag material)');
    return providerFailed ? 'failed' : 'none';
  }

  let thumb: Buffer, width: number, height: number;
  try {
    ({ thumb, width, height } = await toThumb(source));
  } catch (err) {
    ctx.logger.warn({ album: album.titleGuess, err: (err as Error).message }, 'artwork unreadable');
    return 'failed';
  }

  // the cache folder, never a music folder; read now, as writeCacheFile reads it
  // (absolute, so the local_path stored with each image is too)
  const localPath = path.join(workerCacheRoot(), 'covers', album.libraryId, `${album.id}.jpg`);
  await checkClaim?.();
  await writeCacheFile(localPath, source);

  // The image row and its thumbnail land together (thumbnails live in
  // cover_thumbs since 0046; images.thumb_bytes is no longer written).
  if (refreshId) {
    // the same row, updated in place: its id and the album's link to it stay
    await ctx.db.transaction(async (tx) => {
      await tx.update(images).set({
        origin, audioFileId, sidecarFileId, imageSourceId, localPath, width, height, licenseNote: license, fetchedAt: new Date(),
      }).where(eq(images.id, refreshId));
      await storeThumb(tx, refreshId, thumb);
    });
    await settleCoverGap(ctx, album.libraryId, album.id);
    return 'found';
  }
  await ctx.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(images)
      .values({
        libraryId: album.libraryId,
        entityType: 'local_album',
        entityId: album.id,
        localAlbumId: album.id,
        kind: 'front',
        origin,
        audioFileId,
        sidecarFileId,
        imageSourceId,
        localPath,
        width,
        height,
        licenseNote: license,
        fetchedAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: images.id });
    // a concurrent run stored this album's art first: keep that one
    if (inserted[0]) await storeThumb(tx, inserted[0].id, thumb);
  });

  await settleCoverGap(ctx, album.libraryId, album.id);
  await prestageSecondaryScans(ctx, fileRows, sidecarFileId);
  return 'found';
}

const PRESTAGE_SCAN_LIMIT = 8;

/**
 * Optionally pre-stage up to 8 secondary sleeve images (`back`, `inlay`, `disc`, etc.)
 * on `sidecar.stage` so sleeve galleries open instantaneously (Track 4 §3.5).
 */
async function prestageSecondaryScans(
  ctx: WorkerContext,
  fileRows: Array<{ scanRootId: string; relPath: string }>,
  frontSidecarId: string | null,
): Promise<void> {
  const anyFile = fileRows[0];
  if (!anyFile) return;
  try {
    const dirs = [...new Set(fileRows.map((f) => relDirname(f.relPath)))];
    const dirPredicates = dirs.map((d) => {
      if (d === '') return dsql`strpos(${sidecarFiles.relPath}, '/') = 0`;
      const prefix = d + '/';
      return and(
        like(sidecarFiles.relPath, `${likeEscape(prefix)}%`),
        dsql`strpos(substring(${sidecarFiles.relPath} from length(${prefix}) + 1), '/') = 0`,
      );
    });
    const candidates = await ctx.db
      .select({ id: sidecarFiles.id, relPath: sidecarFiles.relPath })
      .from(sidecarFiles)
      .where(and(
        eq(sidecarFiles.scanRootId, anyFile.scanRootId),
        eq(sidecarFiles.kind, 'image'),
        dirPredicates.length === 1 ? dirPredicates[0] : or(...dirPredicates),
      ));
    const extras = candidates
      .filter((s) => s.id !== frontSidecarId && dirs.includes(relDirname(s.relPath)))
      .slice(0, PRESTAGE_SCAN_LIMIT);
    for (const s of extras) {
      await ctx.boss.send('sidecar.stage', { sidecarFileId: s.id }, { singletonKey: `sidecar:${s.id}` });
    }
  } catch (err) {
    ctx.logger.debug({ err: err instanceof Error ? err.message : String(err) }, 'art.fetch: pre-staging secondary scans skipped');
  }
}

/**
 * The album has a front image now, so its "No cover art" flag no longer
 * holds. gaps.recompute would clear it, but that runs after a scan and every
 * night; until then the album page said "No cover art · Fetch art" under the
 * cover it was showing. Resolve the flag at once (as the recompute's sweep
 * would: a hidden flag or a task included, the task keeping accepted_at so
 * it reads as done), then re-lint just this album. (noEmbeddedArt reads the
 * files, not this cover, so a cover found online leaves it as it is.)
 */
export async function settleCoverGap(ctx: WorkerContext, libraryId: string, albumId: string): Promise<void> {
  await ctx.sql`
    update gaps set state = 'resolved', resolved_at = coalesce(resolved_at, now())
    where library_id = ${libraryId} and kind = 'quality' and flag = 'noCover'
      and subject_id = ${albumId} and state != 'resolved'`;
  try {
    await ctx.boss.send('gaps.recompute', { libraryId, albumIds: [albumId] }, {});
  } catch (error) {
    ctx.logger.warn({ libraryId, albumId, error: String(error) }, 'art.fetch: could not queue re-lint');
  }
}

/**
 * Enqueue art.fetch for albums without a front image yet, each once: an album
 * looked up since it last changed (a match, a rescan) is left until it
 * changes again. This is what reads a newly scanned album's embedded art or
 * folder image; it runs every few minutes, so a first scan shows its local
 * covers without anyone pressing Fetch art. pg-boss drops a finished job
 * after its retention, so an album with no art anywhere is tried again then.
 * Without a library: every library. An album in a music folder that is not
 * online (offline or not connected) is skipped until it is back.
 */
export async function artSweepJob(ctx: WorkerContext, data: ArtSweepJobData): Promise<void> {
  const limit = data.limit ?? 2000;
  const libraryId = data.libraryId ?? null;
  const rows = await ctx.db.execute(dsql`
    select la.id from local_albums la
    where (${libraryId}::uuid is null or la.library_id = ${libraryId}::uuid)
      and la.state != 'ignored'
      and not exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front')
      and not exists (
        select 1 from pgboss.job j
        where j.name = 'art.fetch' and j.singleton_key = 'art:' || la.id::text
          and j.created_on >= la.updated_at)
      -- an album with files in a music folder that is not online waits, quietly
      and not exists (
        select 1 from local_tracks lt
          join files f on f.id = lt.audio_file_id
          join scan_roots sr on sr.id = f.scan_root_id
        where lt.local_album_id = la.id and sr.reach in ('offline', 'unmounted'))
    order by la.state = 'matched' desc, la.created_at
    limit ${limit}`) as unknown as { id: string }[];
  for (const r of rows) {
    await ctx.boss.send('art.fetch', { localAlbumId: r.id }, { singletonKey: `art:${r.id}` });
  }
  if (rows.length > 0) ctx.logger.info({ libraryId, enqueued: rows.length }, 'art sweep');
}
