/**
 * Rescan one directory (the album page's "Rescan this folder"): the same
 * walk as scan.root confined to a subtree — stat its files, index new ones,
 * mark the vanished ones missing, re-parse what changed (and what failed to
 * parse before), then re-cluster the folder so the album reflects the disk.
 * Seconds, where a root scan is minutes to hours.
 */
import { eq } from 'drizzle-orm';
import { APPS } from '@tagave/core/facets';
import { libraryApp, scanRoots } from '@tagave/db';
import type { WorkerContext } from '../../lib/context.js';
import { walkRoot, type WalkResult } from '../../lib/walk.js';
import { finishNotes, OFFLINE_SKIP, type FinishResult } from '../../lib/scanFinish.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { requireOnline } from '../../lib/parking.js';
import { describeMoves } from '../../lib/reconcile.js';
import { reportProgress } from '../identify/progress.js';
import { probeRoot } from './rootsValidate.js';
import { enqueueGrouping, sendCutShortParse, sendParse } from './scanRoot.js';

export interface ScanDirJobData {
  scanRootId: string;
  /** NFC rel dir under the root */
  dirPath: string;
  /** who asked — for the job_runs message */
  reason?: string;
}

type ScanDirWalk = Pick<WalkResult & FinishResult,
  'subtreeGone' | 'filesSeen' | 'added' | 'changed' | 'missing' | 'merged' | 'moves' | 'possibleMoves'
  | 'failedDirs' | 'heldMissing' | 'reconcileSkipped'> & Partial<Pick<FinishResult, 'confirmedAfterHold'>>;

/** The Activity line for a folder rescan. A gone folder whose files were merged elsewhere says where they went. */
export function scanDirMessage(walk: ScanDirWalk, elapsedS: number): string {
  let head: string;
  if (walk.subtreeGone && walk.merged > 0) {
    const top = walk.moves[0]!;
    const rest = walk.moves.length - 1;
    head = `folder moved: ${walk.merged} file(s) now at ${top.toDir === '' ? '(top folder)' : top.toDir}`
      + (rest > 0 ? ` (and ${rest} more folder${rest === 1 ? '' : 's'})` : '')
      + (walk.missing ? `, ${walk.missing} file(s) marked missing` : '')
      + (walk.possibleMoves ? `, ${walk.possibleMoves} possible move(s) left alone` : '');
  } else if (walk.subtreeGone) {
    head = `folder is gone: ${walk.missing} file(s) marked missing`
      + (walk.possibleMoves ? `, ${walk.possibleMoves} possible move(s) left alone` : '');
  } else {
    head = `${walk.filesSeen} seen, ${walk.added} added, ${walk.changed} changed, ${walk.missing} missing`
      + (walk.merged ? `, ${describeMoves(walk.moves)}` : '')
      + (walk.possibleMoves ? `, ${walk.possibleMoves} possible move(s) left alone` : '')
      + `, ${elapsedS}s`;
  }
  return head + finishNotes(walk);
}

export async function scanDirJob(ctx: WorkerContext, data: ScanDirJobData): Promise<void> {
  const [root] = await ctx.db.select().from(scanRoots).where(eq(scanRoots.id, data.scanRootId)).limit(1);
  if (!root) throw new Error(`scan root ${data.scanRootId} not found`);
  const dirPath = data.dirPath.replace(/^\/+|\/+$/g, '');

  const jobRunId = await reportProgress(ctx, null, {
    libraryId: root.libraryId,
    type: 'scan.dir',
    subjectType: 'scan_root',
    subjectId: root.id,
    state: 'running',
    message: `rescanning ${dirPath || root.displayName}`,
  });

  const started = Date.now();
  let walk;
  try {
    // Not online (offline or not connected): parked at once, the path never touched.
    await requireOnline(ctx, root.id);
    // LIB-5: an unmounted share must not turn the folder's files into "missing".
    const probe = await probeRoot(root.path, root.writable, root.id);
    if (probe.status !== 'ok') {
      await reportProgress(ctx, jobRunId, {
        libraryId: root.libraryId, type: 'scan.dir', state: 'failed',
        error: `root ${probe.status}: ${probe.message ?? probe.status}`,
      });
      return;
    }
    walk = await walkRoot(ctx, root, { mode: 'full', subtree: dirPath, concurrency: 4, reparseErrors: true, reclusterSoon: true });
  } catch (err) {
    // An offline folder: nothing was marked; the job parks for the folder's return.
    const offline = err instanceof FolderOfflineError;
    await reportProgress(ctx, jobRunId, {
      libraryId: root.libraryId, type: 'scan.dir', state: offline ? 'cancelled' : 'failed', error: offline ? OFFLINE_SKIP : (err as Error).message,
    });
    if (offline) await sendCutShortParse(ctx, err);
    throw err;
  }

  await sendParse(ctx, walk.changedIds);
  // The owner asked for this folder: group it again right away (its library's
  // app's job: cluster.dir for music) even when nothing changed on disk, plus
  // any directory that lost files.
  const startAfter = walk.changedIds.length ? 20 : 0;
  const app = await libraryApp(ctx.sql, root.libraryId);
  const own = APPS.find((a) => a.id === app)?.grouping?.queue;
  await enqueueGrouping(ctx, root, [...(own ? [{ queue: own, dirPath }] : []), ...walk.missingGroups], { startAfter });
  // finishWalk already queued the old and new folders of every Tier 1 merge.

  const elapsedS = Math.round((Date.now() - started) / 1000);
  const message = scanDirMessage(walk, elapsedS);
  await reportProgress(ctx, jobRunId, {
    libraryId: root.libraryId, type: 'scan.dir', state: 'completed',
    done: walk.filesSeen, total: walk.filesSeen, message,
  });
  ctx.logger.info({
    scanRootId: root.id, dirPath, reason: data.reason ?? null, ...walk,
    changedIds: walk.changedIds.length,
    merged: walk.merged, possibleMoves: walk.possibleMoves, moves: walk.moves.slice(0, 50),
  }, 'scan.dir complete');
}
