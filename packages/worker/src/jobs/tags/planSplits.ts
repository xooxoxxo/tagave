/**
 * A tag plan that splits first (0089 album_splits.tag_plan_id; vault "tagave
 * - Tag Flow"). An album that is one FLAC holding the whole album is split
 * into its tracks before the plan tags: tags.apply runs each split the API
 * set going ('splitting') with the plan's policy, so the new tracks carry the
 * plan's values; tags.revert undoes them (the source back from the trash, the
 * new tracks into it).
 */
import path from 'node:path';
import type { TagPolicies } from '@tagave/shared';
import type { WorkerContext } from '../../lib/context.js';
import { exists, makeDirs, markLibraryDirty, onDisk, renamePath, restoreWaiting, trashDay, trashOne } from '../../lib/deletions.js';
import { isGateFailure, isOfflineError } from '../../lib/folderOffline.js';
import { relDirname } from '../../lib/helpers.js';
import { finishSplit, runSplit, type SplitDeps, type SplitRow } from '../files/filesSplit.js';

export interface PlanSplitOutcome {
  done: number;
  failed: number;
  /** tracks the done splits wrote */
  tracks: number;
  /** why the last one stopped */
  error: string | null;
}

/** The plan's splits waiting to run ('splitting'), in the order they were asked for. */
async function splittingRows(ctx: WorkerContext, planId: string): Promise<SplitRow[]> {
  return (await ctx.sql`
    select id::text as id, library_id::text as "libraryId", local_album_id::text as "localAlbumId", state, plan, write_checkpoint as "writeCheckpoint",
           created_by::text as "createdBy"
      from album_splits where tag_plan_id = ${planId} and (state = 'splitting' or (state = 'done' and write_checkpoint is not null))
     order by created_at`) as unknown as SplitRow[];
}

/**
 * Runs the plan's splits before its tags are written: each writes its tracks
 * with the plan's values and moves the source into the trash. A split that
 * stops changes nothing (files.split) and is counted as failed.
 */
export async function runPlanSplits(
  ctx: WorkerContext,
  planId: string,
  policy: TagPolicies,
  deps: Omit<SplitDeps, 'policy'>,
): Promise<PlanSplitOutcome> {
  const out: PlanSplitOutcome = { done: 0, failed: 0, tracks: 0, error: null };
  for (const row of await splittingRows(ctx, planId)) {
    if (row.state === 'done' && row.writeCheckpoint) {
      await finishSplit(ctx, row, row.writeCheckpoint);
      continue;
    }
    const r = await runSplit(ctx, row, { ...deps, policy });
    if (r.state === 'interrupted') throw new Error(String(r.error));
    if (r.state === 'failed') out.error = String(r.error);
  }
  const [counts] = await ctx.sql<{ done: number; failed: number; tracks: number }[]>`
    select count(*) filter (where state = 'done')::int as done,
           count(*) filter (where state = 'failed')::int as failed,
           coalesce(sum(cardinality(outputs)) filter (where state = 'done'), 0)::int as tracks
    from album_splits where tag_plan_id = ${planId}
  `;
  if (counts) Object.assign(out, counts);
  if (out.done + out.failed > 0) ctx.logger.info({ planId, ...out }, 'tags.apply: the plan\'s splits ran');
  return out;
}

interface DoneSplit {
  id: string;
  libraryId: string;
  localAlbumId: string | null;
  fileId: string | null;
  outputs: string[] | null;
  createdBy: string | null;
}

/**
 * Undoes the plan's splits: each new track goes into the trash (as Deleting's
 * Trash moves it; Restore and Empty trash see it), then the source comes back
 * from the trash to where it was, and the folder is scanned again. A track
 * already gone is left; a source whose place is taken stays in the trash
 * (Library care › Deleting says why).
 *
 * Through the file gate: an offline music folder throws FolderOfflineError
 * out of here (tags.revert parks and runs again once the folder is back). A
 * source left 'restoring' by a cut-off run is taken up again.
 */
export async function undoSplitsOfPlan(ctx: WorkerContext, planId: string, now = new Date()): Promise<{ tried: number; undone: number }> {
  const rows = (await ctx.sql`
    select id::text as id, library_id::text as "libraryId", local_album_id::text as "localAlbumId",
           file_id::text as "fileId", outputs, created_by::text as "createdBy"
      from album_splits where tag_plan_id = ${planId} and state = 'done'
     order by created_at`) as unknown as DoneSplit[];
  let undone = 0;
  for (const r of rows) {
    if (!r.fileId) continue;
    const [src] = (await ctx.sql`
      select fd.scan_root_id::text as "scanRootId", fd.rel_path as "relPath", fd.trash_rel_path as "trashRelPath", sr.path as root
        from file_deletions fd join scan_roots sr on sr.id = fd.scan_root_id
       where fd.file_id = ${r.fileId} and fd.kind = 'trash' and fd.state in ('trashed', 'restoring')`) as unknown as Array<{ scanRootId: string; relPath: string; trashRelPath: string | null; root: string }>;
    if (!src || !src.trashRelPath || !(await onDisk(src.scanRootId, src.root, src.trashRelPath))) {
      ctx.logger.warn({ splitId: r.id }, 'tags.revert: the split\'s source is no longer in the trash; its tracks stay');
      continue;
    }
    const day = trashDay(now);
    const trashed: Array<{ rel: string; trashRel: string }> = [];
    for (const rel of r.outputs ?? []) {
      const out = await trashOne(src.scanRootId, src.root, rel, day);
      if (out.outcome !== 'trashed') continue;
      trashed.push({ rel, trashRel: out.trashRelPath! });
      // a track the scan already knows becomes a trash row, so Restore and Empty trash see it
      await ctx.sql`
        insert into file_deletions (file_id, library_id, scan_root_id, kind, state, rel_path, trash_rel_path, created_by, trashed_at)
        select f.id, f.library_id, f.scan_root_id, 'trash', 'trashed', f.rel_path, ${out.trashRelPath!}, ${r.createdBy}, now()
          from files f where f.scan_root_id = ${src.scanRootId} and f.rel_path = ${rel}
        on conflict (file_id) do update set kind = 'trash', state = 'trashed', trash_rel_path = excluded.trash_rel_path, trashed_at = now(), error = null`;
    }
    // the source back where it was (restoreWaiting refuses a taken place)
    await ctx.sql`update file_deletions set state = 'restoring', error = null where file_id = ${r.fileId} and state = 'trashed'`;
    await restoreWaiting(ctx, r.libraryId);
    let back: boolean;
    let checkError: string | null = null;
    try {
      back = await exists(src.scanRootId, path.join(src.root, src.relPath));
    } catch (err) {
      // an offline share or a failed gate: out of here, as before (tags.revert parks)
      if (isOfflineError(err) || isGateFailure(err)) throw err;
      // anything else (EACCES): the source's place could not be checked, so it
      // reads as not back and the tracks come out of the trash (R40)
      back = false;
      checkError = `${(err as { code?: string }).code ?? (err as Error).name}: ${(err as Error).message}`;
    }
    if (!back) {
      // the tracks stay where the owner can hear them: put them back
      for (const t of trashed) await untrash(ctx, src.root, src.scanRootId, t.rel, t.trashRel);
      ctx.logger.warn({ splitId: r.id, ...(checkError ? { error: checkError } : {}) }, 'tags.revert: the source could not come back; the split stays');
      continue;
    }
    await ctx.sql.begin(async (tx) => {
      await tx`update album_splits set state = 'undone', updated_at = now() where id = ${r.id}`;
      await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
               values (${r.libraryId}, ${r.createdBy}, 'album.split.undone', 'local_album', ${r.localAlbumId},
                       ${JSON.stringify({ splitId: r.id, planId, source: src.relPath, trashed: trashed.map((t) => t.trashRel) })}::jsonb)`;
    });
    undone++;
    const dirPath = relDirname(src.relPath);
    await ctx.boss.send('scan.dir', { scanRootId: src.scanRootId, dirPath, reason: 'split-undone' }, { singletonKey: `scan.dir:${src.scanRootId}:${dirPath}` });
    await markLibraryDirty(ctx, r.libraryId);
  }
  return { tried: rows.length, undone };
}

/** A track moved into the trash a moment ago, back where it was (its trash row dropped). */
async function untrash(ctx: WorkerContext, root: string, scanRootId: string, rel: string, trashRel: string): Promise<void> {
  const from = await onDisk(scanRootId, root, trashRel);
  const to = path.join(root, rel);
  if (!from || (await exists(scanRootId, to))) return;
  await makeDirs(scanRootId, path.dirname(to));
  await renamePath(scanRootId, from, to);
  await ctx.sql`delete from file_deletions fd using files f
                 where f.id = fd.file_id and f.scan_root_id = ${scanRootId} and f.rel_path = ${rel} and fd.trash_rel_path = ${trashRel}`;
}
