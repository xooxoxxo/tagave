import path from 'node:path';
import { PAUSED_OFFLINE_STAGE, type MoveJournal, type MoveJournalFile } from '@tagave/shared';
import type { WorkerContext } from './context.js';
import { exists, makeDirs, onDisk, renamePath } from './deletions.js';
import { FolderOfflineError } from './folderOffline.js';
import { folderWatch } from './folderWatch/watch.js';
import { relDirname } from './helpers.js';
import { SafeFileWriter } from './safeFileWriter.js';
import {
  AUDIT_ACTION, MoveStop, leftToPutBack, placeNew, trashEmptyTree, trashEmptyUpTo,
  type MoveDeps, type MoveRow,
} from './moveFs.js';

/**
 * Puts back everything the journal says was done: trashed folders, files,
 * tags; the folders the move made and left empty into the trash. Returns the
 * problems; each entry is marked undone as it goes, so a second run continues.
 *
 * The music folder going offline stops the put-back at once (`offline`):
 * what is left stays in the journal, each file where its row says, for the
 * owner's Undo once the folder is back.
 */
export async function putBack(
  ctx: WorkerContext,
  row: MoveRow,
  deps: MoveDeps,
  root: string,
  journal: MoveJournal,
  day: string,
  writeUndoTags: (rootId: string, fileId: string | null, abs: string, entry: MoveJournalFile) => Promise<void>,
): Promise<{ problems: string[]; offline: FolderOfflineError | null }> {
  const rootId = journal.scanRootId;
  const problems: string[] = [];
  let offline: FolderOfflineError | null = null;
  /** Runs one step; false when the folder is offline (now or before): the step's entry stays as it is. */
  const step = async (fn: () => Promise<void>, problem: (err: unknown) => string): Promise<boolean> => {
    if (offline) return false;
    try {
      await fn();
      return true;
    } catch (err) {
      if (err instanceof FolderOfflineError) offline = err;
      else problems.push(problem(err));
      return false;
    }
  };
  const restore = async (t: { dir: string; trashRelPath: string }) => {
    const back = path.join(root, t.dir);
    const from = path.join(root, t.trashRelPath);
    if (!(await exists(rootId, back)) && (await exists(rootId, from))) {
      await makeDirs(rootId, path.dirname(back));
      await renamePath(rootId, from, back);
    }
  };
  const inTrash = (err: unknown) => `The old folder stays in the trash: ${(err as Error).message}`;
  const said = (err: unknown) => (err as Error).message;
  if (journal.trashedDir) {
    const t = journal.trashedDir;
    if (await step(() => restore(t), inTrash)) journal.trashedDir = null;
  }
  // shallowest first: a parent comes back before what was inside it
  const trashed = [...(journal.trashedDirs ?? [])].sort((a, b) => a.dir.length - b.dir.length);
  journal.trashedDirs = [];
  for (const t of trashed) {
    if (!(await step(() => restore(t), inTrash))) journal.trashedDirs.push(t);
  }
  for (const f of [...journal.files].reverse()) {
    await step(async () => {
      if (f.moved) {
        const at = await onDisk(rootId, root, f.toPath);
        if (!at) throw new MoveStop(`${path.basename(f.toPath)} is not where the move put it`);
        await makeDirs(rootId, path.dirname(path.join(root, f.fromPath)));
        await placeNew(rootId, at, path.join(root, f.fromPath));
        f.moved = false;
        if (f.fileId) await ctx.sql`update files set rel_path = ${f.fromPath} where id = ${f.fileId}`;
      }
      if (f.tagged) {
        const at = await onDisk(rootId, root, f.fromPath);
        if (!at) throw new MoveStop(`${path.basename(f.fromPath)} is gone`);
        // a write cut off by an outage may have left its temp copy beside the file (ruling R9)
        await new SafeFileWriter(rootId).removeStaleTemps(at);
        await writeUndoTags(rootId, f.fileId, at, f);
        f.tagged = false;
      }
    }, said);
  }
  for (const e of [...(journal.extras ?? [])].reverse()) {
    if (!e.moved) continue;
    await step(async () => {
      const at = await onDisk(rootId, root, e.toPath);
      if (!at) throw new MoveStop(`${path.basename(e.toPath)} is not where the move put it`);
      await makeDirs(rootId, path.dirname(path.join(root, e.fromPath)));
      await placeNew(rootId, at, path.join(root, e.fromPath));
      e.moved = false;
    }, said);
  }
  // the folders go only once every file is back
  if (offline) return { problems, offline };
  if (journal.madeDir) {
    const made = journal.madeDir;
    try {
      const dirs = [...new Set([...journal.files.map((f) => relDirname(f.toPath)), ...(journal.extras ?? []).map((e) => relDirname(e.toPath))])]
        .sort((a, b) => b.length - a.length);
      for (const d of dirs) await trashEmptyUpTo(rootId, root, d, made, day);
      await trashEmptyTree(rootId, root, made, day);
      journal.madeDir = null;
    } catch (err) {
      ctx.logger.warn({ moveId: row.id, err: (err as Error).message }, 'files.move: the made folder stays');
    }
  } else if (row.kind !== 'move') {
    // the album folder was there before (an organize into a folder of the same name, other case): only what it left empty goes
    for (const d of [...new Set(journal.files.map((f) => relDirname(f.toPath)))]) {
      try { await trashEmptyTree(rootId, root, d, day); } catch { /* stays */ }
    }
  }
  return { problems, offline };
}

/**
 * A move or an undo cut off by an offline music folder (Decision 2). With
 * nothing left to put back, the move failed with the line and can be planned
 * again. Otherwise it reads 'done' with the line and its journal: each file
 * is where its row says, and the owner's Undo finishes the put-back once the
 * folder is back. Nothing resumes on its own.
 */
export async function pausedOffline(
  ctx: WorkerContext,
  row: MoveRow,
  journal: MoveJournal,
  err: FolderOfflineError,
  from: 'moving' | 'undoing',
  onImportPaused?: () => Promise<void>,
): Promise<Record<string, unknown>> {
  folderWatch()?.suspect(err.scanRootId);
  ctx.logger.warn({ moveId: row.id, scanRootId: err.scanRootId, reason: err.reason }, 'files.move paused: music folder offline');
  // an undo cut off is 'done' again, for another Undo
  const state = from === 'undoing' || leftToPutBack(journal) ? 'done' : 'failed';
  await ctx.sql.begin(async (tx) => {
    await tx`update album_moves set state = ${state}, journal = ${JSON.stringify(journal)}::jsonb, error = ${PAUSED_OFFLINE_STAGE},
                    undo_requested = false, updated_at = now(), finished_at = coalesce(finished_at, now())
              where id = ${row.id} and state = ${from}`;
    await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
             values (${row.libraryId}, ${row.createdBy}, ${`${AUDIT_ACTION[row.kind]}.${from === 'undoing' ? 'undo_failed' : 'failed'}`}, 'local_album', ${row.sourceAlbumId},
                     ${JSON.stringify({ moveId: row.id, kind: row.kind, error: PAUSED_OFFLINE_STAGE, offlineRootId: err.scanRootId })}::jsonb)`;
  });
  if (row.kind === 'import' && from === 'moving' && onImportPaused) await onImportPaused();
  return { state, error: PAUSED_OFFLINE_STAGE, offlineRootId: err.scanRootId };
}
