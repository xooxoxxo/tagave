import { eq } from 'drizzle-orm';
import { MUSIC_APP } from '@tagave/core/facets';
import { libraryApp, scanRoots, scans } from '@tagave/db';
import type { WorkerContext } from '../../lib/context.js';
import { walkRoot, WalkOfflineError, type WalkMode } from '../../lib/walk.js';
import { finishNotes, OFFLINE_SKIP } from '../../lib/scanFinish.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { requireOnline } from '../../lib/parking.js';
import { afterReturn } from '../../lib/playerScan.js';
import { describeMoves } from '../../lib/reconcile.js';
import { reportProgress } from '../identify/progress.js';
import { hostPathHere, probeRoot } from './rootsValidate.js';
import { sendGrouping, walkedHandlers } from '../../lib/appFiles.js';

export interface ScanRootJobData {
  scanRootId: string;
  /**
   * full (default): stat every file. quick: skip directories whose mtime has
   * not changed since the last scan (scan_dirs); the scheduled poll uses it,
   * the weekly sweep and "Scan now" run full.
   */
  mode?: WalkMode;
  /** set by release B's Missing list › Confirm missing; skips the partly-unmounted hold (always a full walk) */
  confirmMissing?: boolean;
}

const PARSE_BATCH = 50;
/** seconds between a scan that changed files and the gap check it queues */
const GAPS_AFTER_SCAN_S = 15 * 60;

/** Hands files to scan.parse, a batch per job. */
export async function sendParse(ctx: WorkerContext, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += PARSE_BATCH) {
    await ctx.boss.send('scan.parse', { audioFileIds: ids.slice(i, i + PARSE_BATCH) });
  }
}

/**
 * A walk the folder's going offline cut short wrote some rows as new or
 * changed before it stopped: they go to scan.parse (which waits for the
 * folder), or the next walk would take them as parsed.
 */
export async function sendCutShortParse(ctx: WorkerContext, err: FolderOfflineError): Promise<void> {
  if (err instanceof WalkOfflineError) await sendParse(ctx, err.changedIds);
}

/**
 * spec LIB-3/LIB-5/LIB-7. Walks the root, indexes new/changed audio files,
 * records sidecars, marks vanished files missing — but only after a complete
 * walk, and never when the root looks unmounted or is offline. A root that
 * is not online, or goes offline during the scan, aborts the scan with
 * `offline: true` and rethrows the FolderOfflineError for the job to park.
 */
export async function scanRootJob(ctx: WorkerContext, data: ScanRootJobData): Promise<void> {
  // confirmMissing always walks in full: a quick walk counts the rows of an unchanged
  // folder as seen, so it would confirm nothing.
  const mode: WalkMode = data.mode === 'quick' && data.confirmMissing !== true ? 'quick' : 'full';
  const rootRows = await ctx.db
    .select()
    .from(scanRoots)
    .where(eq(scanRoots.id, data.scanRootId))
    .limit(1);
  const root = rootRows[0];
  if (!root) throw new Error(`scan root ${data.scanRootId} not found`);
  if (!root.enabled) {
    ctx.logger.info({ scanRootId: root.id }, 'scan root disabled, skipping');
    return;
  }
  // The library's app is off (books turned off; music never is): its folders
  // are not scanned at all, so nothing of it changes, not even a scans row.
  const handlers = await walkedHandlers(ctx, root.libraryId);
  if (handlers.size === 0) {
    ctx.logger.info({ scanRootId: root.id, libraryId: root.libraryId }, 'the library\u2019s app is off, skipping');
    return;
  }

  const jobRunId = await reportProgress(ctx, null, {
    libraryId: root.libraryId,
    type: 'scan.root',
    subjectType: 'scan_root',
    subjectId: root.id,
    state: 'running',
    message: `${mode} scan of ${root.displayName}`,
  });

  const scanInserted = await ctx.db
    .insert(scans)
    .values({ scanRootId: root.id, status: 'running', stats: { mode } })
    .returning({ id: scans.id });
  const scanRow = scanInserted[0];
  if (!scanRow) throw new Error('scans insert returned no row');
  const scanId = scanRow.id;
  const startedMs = Date.now();

  // unmounted: the LIB-5 guard stopped it (db › musicFolder.ts reads it for the notice and the updater's self-heal);
  // offline: the music folder is offline (the job parks; nothing was marked)
  const fail = async (status: string, message: string, flags: { unmounted?: boolean; offline?: boolean } = {}) => {
    await ctx.db
      .update(scans)
      .set({ status, finishedAt: new Date(), stats: { mode, error: message, ...(flags.unmounted ? { unmounted: true } : {}), ...(flags.offline ? { offline: true } : {}) } })
      .where(eq(scans.id, scanId));
    await ctx.db
      .update(scanRoots)
      .set({ lastScanAt: new Date(), lastStatus: status })
      .where(eq(scanRoots.id, root.id));
    await reportProgress(ctx, jobRunId, {
      libraryId: root.libraryId, type: 'scan.root', state: flags.offline ? 'cancelled' : 'failed', error: message,
    });
  };
  const offline = async (err: FolderOfflineError) => {
    await fail('aborted', OFFLINE_SKIP, { offline: true });
    await sendCutShortParse(ctx, err);
  };

  let walk;
  try {
    // Not online (offline or not connected): parked at once, the path never touched.
    await requireOnline(ctx, root.id);
    // LIB-1/LIB-5: probe the root on this host, stamp the validation columns,
    // and abort before anything is marked missing when it is not readable.
    const { status, message: validationMessage, probeWritable } = await probeRoot(root.path, root.writable, root.id);
    await ctx.db
      .update(scanRoots)
      .set({ validationStatus: status, validationMessage, validatedAt: new Date(), probeWritable, hostPath: await hostPathHere(root.path) })
      .where(eq(scanRoots.id, root.id));
    if (status !== 'ok') {
      await fail('aborted', `root ${status}: ${validationMessage ?? status}`);
      return;
    }
  } catch (err) {
    if (err instanceof FolderOfflineError) await offline(err);
    else await fail('failed', `root probe failed: ${(err as Error).message}`);
    throw err;
  }

  try {
    walk = await walkRoot(ctx, root, {
      mode,
      handlers,
      confirmMissing: data.confirmMissing === true,
      onProgress: async (filesSeen, dir) => {
        await ctx.db.update(scans).set({ cursor: { lastDir: dir, filesSeen } }).where(eq(scans.id, scanId));
        await reportProgress(ctx, jobRunId, {
          libraryId: root.libraryId, type: 'scan.root', state: 'running',
          done: filesSeen, message: `${filesSeen} files seen`,
        });
      },
    });
  } catch (err) {
    if (err instanceof FolderOfflineError) await offline(err);
    else await fail('failed', `walk failed: ${(err as Error).message}`);
    throw err;
  }

  // LIB-5: previously non-empty root that now yields nothing = unmounted share.
  if (walk.looksUnmounted) {
    await fail('aborted', 'root yielded zero files but previously had files: treating as unmounted, nothing marked missing' + finishNotes(walk), { unmounted: true });
    return;
  }

  // Hand changed files to the parser (which sends their directories to their
  // app's grouping job); directories that only lost files are sent directly.
  await sendParse(ctx, walk.changedIds);
  await enqueueGrouping(ctx, root, walk.missingGroups);
  // finishWalk already queued the old and new folders of every Tier 1 merge.
  // Files came or went: check the gaps again once parsing and clustering have
  // had time to settle, so a task like "find the 4 missing tracks" is crossed
  // out by the scan that saw the files arrive, not by the nightly run. One
  // pending run per library (same key as a retry from the Jobs page). Gaps
  // are music's: a books library sends none.
  if (walk.added + walk.changed + walk.missing > 0 && (await libraryApp(ctx.sql, root.libraryId)) === MUSIC_APP.id) {
    await ctx.boss.send('gaps.recompute', { libraryId: root.libraryId }, {
      singletonKey: `gaps:${root.libraryId}`, startAfter: GAPS_AFTER_SCAN_S,
    });
  }

  const elapsedS = Math.round((Date.now() - startedMs) / 1000);
  const stats = {
    mode,
    filesSeen: walk.filesSeen, added: walk.added, changed: walk.changed, missing: walk.missing,
    errored: walk.errored, sidecars: walk.sidecars, dirsSeen: walk.dirsSeen, dirsSkipped: walk.dirsSkipped,
    formats: walk.formats, elapsedS,
    failedDirs: walk.failedDirs.slice(0, 20), heldMissing: walk.heldMissing, confirmedAfterHold: walk.confirmedAfterHold, reconcileSkipped: walk.reconcileSkipped,
    merged: walk.merged, possibleMoves: walk.possibleMoves, moves: walk.moves.slice(0, 50),
  };
  await ctx.db
    .update(scans)
    .set({ status: 'completed', finishedAt: new Date(), stats, cursor: null })
    .where(eq(scans.id, scanId));
  await ctx.db
    .update(scanRoots)
    .set({ lastScanAt: new Date(), lastStatus: 'completed' })
    .where(eq(scanRoots.id, root.id));
  await reportProgress(ctx, jobRunId, {
    libraryId: root.libraryId, type: 'scan.root', state: 'completed',
    done: walk.filesSeen, total: walk.filesSeen,
    message: `${mode}: ${walk.filesSeen} seen, ${walk.added} added, ${walk.changed} changed, ${walk.missing} missing`
      + (walk.merged ? `, ${describeMoves(walk.moves)}` : '')
      + (walk.possibleMoves ? `, ${walk.possibleMoves} possible move(s) left alone` : '')
      + `, ${walk.dirsSkipped}/${walk.dirsSeen} dirs skipped, ${elapsedS}s` + finishNotes(walk),
  });
  ctx.logger.info({ scanRootId: root.id, ...stats }, 'scan complete');
  // a whole scan: the player's scans held while a music folder was not online go now (the return scan's)
  await afterReturn(ctx, root.id).catch((err) =>
    ctx.logger.warn({ scanRootId: root.id, err: (err as Error).message }, 'scan: could not ask the player to scan'),
  );
}

/** One debounced send of each folder's grouping job (its app's queue), same key the parser uses. */
export async function enqueueGrouping(
  ctx: WorkerContext,
  root: { id: string; libraryId: string },
  groups: ReadonlyArray<{ queue: string; dirPath: string }>,
  opts: { startAfter?: number } = {},
): Promise<void> {
  const seen = new Set<string>();
  for (const { queue, dirPath } of groups) {
    const k = `${queue}\n${dirPath}`;
    if (seen.has(k)) continue;
    seen.add(k);
    await sendGrouping(ctx, { libraryId: root.libraryId, scanRootId: root.id, dirPath, queue }, { singletonSeconds: 30, startAfter: opts.startAfter ?? 30 });
  }
}

/** One debounced cluster.dir per directory (music's folders), same key the parser uses. */
export async function enqueueReclusters(
  ctx: WorkerContext,
  root: { id: string; libraryId: string },
  dirs: string[],
  opts: { startAfter?: number } = {},
): Promise<void> {
  await enqueueGrouping(ctx, root, dirs.map((dirPath) => ({ queue: MUSIC_APP.grouping!.queue, dirPath })), opts);
}
