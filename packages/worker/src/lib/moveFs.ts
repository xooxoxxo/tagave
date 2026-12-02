import path from 'node:path';
import type { ReleaseCandidate, ReleaseQuery } from '@tagave/core';
import {
  TRASH_DIR,
  type AlbumMoveKind, type MoveJournal, type MovePlan, type TagSet,
} from '@tagave/shared';
import type { WorkerContext } from './context.js';
import { exists, ensureTrashDir, makeDirs, onDisk, renamePath } from './deletions.js';
import { DestinationExistsError, placeNewFile } from './placeNew.js';
import { gateDirEmpty } from './gatedPaths.js';
import { emptyTree } from './naming.js';
import { relDirname } from './helpers.js';
import type { WriteResult } from './safeFileWriter.js';

export interface MoveDeps {
  /**
   * Writes tags safely (the audio hash unchanged). Default: a SafeFileWriter
   * with the move's root, so the write runs in the file gate's helper.
   * Tests pass their own.
   */
  writer?: { sidecarRootId?: string | undefined; write(filePath: string, tags: TagSet, opts?: { id3Version?: '2.3' | '2.4'; multiValueSeparator?: string }): Promise<WriteResult> };
  /** MusicBrainz release search; defaults to identify's (cached, paced) */
  search?: (q: ReleaseQuery) => Promise<ReleaseCandidate[]>;
  /** fetches and stores a MusicBrainz release; defaults to identify's */
  fetchRelease?: (mbid: string) => Promise<{ releaseId: string }>;
  now?: () => Date;
}

export interface MoveRow {
  id: string; kind: AlbumMoveKind; tagPlanId: string | null;
  libraryId: string; sourceAlbumId: string | null; targetAlbumId: string | null;
  releaseId: string | null; releaseMbid: string | null; trackIds: string[]; state: string;
  query: {
    artist?: string; title?: string; fileIds?: string[]; poolItemId?: string; releaseId?: string; releaseMbid?: string; existing?: 'replace' | 'keepBoth';
  } | null;
  plan: MovePlan | null; journal: MoveJournal | null;
  createdBy: string | null; undoRequested: boolean;
}

export class MoveStop extends Error {}

export async function loadMoveRow(ctx: WorkerContext, moveId: string): Promise<MoveRow | null> {
  const [r] = (await ctx.sql`
    select id::text as id, kind, tag_plan_id::text as "tagPlanId", library_id::text as "libraryId", source_album_id::text as "sourceAlbumId",
           target_album_id::text as "targetAlbumId", release_id::text as "releaseId", release_mbid::text as "releaseMbid",
           source_track_ids::text[] as "trackIds", state, query, plan, journal, created_by::text as "createdBy",
           undo_requested as "undoRequested"
      from album_moves where id = ${moveId}`) as unknown as MoveRow[];
  return r ?? null;
}

export async function failMove(ctx: WorkerContext, row: MoveRow, err: unknown, from: string): Promise<{ state: 'failed'; error: string }> {
  const error = err instanceof Error ? err.message : String(err);
  await ctx.sql`update album_moves set state = 'failed', error = ${error}, updated_at = now(), finished_at = now()
                 where id = ${row.id} and state = ${from}`;
  return { state: 'failed', error };
}

/** The audit actions of a kind: album.move, album.organize, pool.import (and their .failed, .undone). */
export const AUDIT_ACTION: Record<AlbumMoveKind, string> = { move: 'album.move', organize: 'album.organize', import: 'pool.import' };

export async function auditMove(ctx: Pick<WorkerContext, 'sql'>, row: MoveRow, action: string, payload: Record<string, unknown>): Promise<void> {
  await ctx.sql`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
                values (${row.libraryId}, ${row.createdBy}, ${action}, 'local_album', ${row.sourceAlbumId}, ${JSON.stringify(payload)}::jsonb)`;
}

/** Puts `from` at `to` only if nothing is there: a hard link refuses a taken name; where links are not possible, look first and rename/copy (B-14). */
export async function placeNew(rootId: string, from: string, to: string): Promise<void> {
  try {
    await placeNewFile(rootId, from, to);
  } catch (err) {
    if (err instanceof DestinationExistsError) throw new MoveStop(err.message);
    throw err;
  }
}

/** An empty folder into the root's trash (never rmdir): `.tagave-trash/<day>/<dir>`. Null when it holds anything. */
export async function trashEmptyDir(rootId: string, root: string, dir: string, day: string): Promise<string | null> {
  if (dir === '') return null;
  const abs = await onDisk(rootId, root, dir);
  if (!abs) return null;
  if (!(await gateDirEmpty(rootId, abs))) return null;
  return trashTree(rootId, root, abs, dir, day);
}

/** A folder that holds only empty folders into the trash, as one rename. */
export async function trashEmptyTree(rootId: string, root: string, dir: string, day: string): Promise<string | null> {
  if (dir === '') return null;
  const abs = await onDisk(rootId, root, dir);
  if (!abs || !(await emptyTree(rootId, abs))) return null;
  return trashTree(rootId, root, abs, dir, day);
}

export async function trashTree(rootId: string, root: string, abs: string, dir: string, day: string): Promise<string> {
  await ensureTrashDir(rootId, root);
  let rel = `${TRASH_DIR}/${day}/${dir}`;
  for (let n = 2; await exists(rootId, path.join(root, rel)); n++) rel = `${TRASH_DIR}/${day}-${n}/${dir}`;
  await makeDirs(rootId, path.dirname(path.join(root, rel)));
  await renamePath(rootId, abs, path.join(root, rel));
  return rel;
}

/** Empty folders from `dir` up to (and with) `top` go into the trash, deepest first. */
export async function trashEmptyUpTo(rootId: string, root: string, dir: string, top: string, day: string): Promise<void> {
  for (let d = dir; d !== '' && (d === top || d.startsWith(`${top}/`)); d = relDirname(d)) {
    if (!(await trashEmptyDir(rootId, root, d, day))) return;
  }
}

export interface Done {
  dirs: Array<{ rootId: string; dir: string }>;
  /** each moved file at its old and its new path (the player re-reads both folders) */
  paths: Array<{ fileId: string | null; rootId: string; relPath: string }>;
}

export const pathsOf = (j: MoveJournal): Done['paths'] => j.files.flatMap((f) => [
  { fileId: f.fileId, rootId: j.scanRootId, relPath: f.fromPath },
  { fileId: f.fileId, rootId: j.scanRootId, relPath: f.toPath },
]);

export async function saveMoveJournal(ctx: WorkerContext, row: MoveRow, journal: MoveJournal): Promise<void> {
  await ctx.sql`update album_moves set journal = ${JSON.stringify(journal)}::jsonb, updated_at = now() where id = ${row.id}`;
}

/** Anything a stopped move still has to put back. */
export const leftToPutBack = (j: MoveJournal): boolean =>
  j.files.some((f) => f.moved || f.tagged) || (j.extras ?? []).some((e) => e.moved) || !!j.trashedDir || (j.trashedDirs ?? []).length > 0;

