/**
 * The filesystem walk behind scan.root and scan.dir (spec LIB-3/LIB-5/LIB-7).
 *
 * One code path, three shapes:
 * - full:  every directory, one stat per file a handler claims and per sidecar (the
 *          original behaviour, now with a bounded number of directories in
 *          flight — NFS is latency-bound, so parallel readdir/stat is where
 *          the time goes).
 * - quick: a directory whose mtime matches scan_dirs is not entered for
 *          files: its indexed files count as seen and its sidecars carry
 *          over. Adding, removing or renaming an entry bumps the directory
 *          mtime; an in-place edit does not, which the weekly full scan
 *          still catches (and tagave's own tag writes are journaled).
 * - subtree: only the given directory and what is below it (the album
 *          page's "Rescan this folder"); missing detection is confined to
 *          that subtree.
 *
 * Nothing is marked missing unless the walk completed; a root that yields no
 * files while the index has some is reported as unmounted, not emptied.
 *
 * Every file call goes through the file gate (`root.id`), so a dead share
 * holds a helper, never this process. A call that meets an offline folder
 * (a gate deadline or an offline error code) stops the whole walk: the rows
 * it saw unchanged get their last_seen_at, nothing else is written, and the
 * FolderOfflineError is rethrown (WalkOfflineError) for the job to park; the
 * root's calls still queued in the gate are dropped at once. A failure of
 * the gate itself (EHELPER, EGATECLOSED) stops the walk the same way, writes
 * nothing and fails the scan: it says nothing about the path, so it never
 * reads as an unreadable folder, let alone a gone one. Only ENOENT and its
 * kin (isAbsent) mean a spelling is not there. The
 * walk also never indexes the copy a cut-off tag write left beside its file
 * (`.tagave-tmp-*`, writeSteps.ts).
 * Database writes are batched: one statement per few hundred files instead
 * of one per file.
 */
import { insideAny, poolDirsOfRoot } from './naming.js';
import path from 'node:path';
import { and, eq, like, lt, or, sql as dsql } from 'drizzle-orm';
import { files, scanDirs, sidecarFiles } from '@tagave/db';
import { fileTypeHandler, handlerForName } from '@tagave/core/files';
import type { WorkerContext } from './context.js';
import { sidecarKind, storagePath, extOf, relDirname, escapeLike, skipDir } from './helpers.js';
import { finishWalk, type FinishOptions, type FinishResult } from './scanFinish.js';
import { walkedHandlers } from './appFiles.js';
import { fileGate, gateLimits } from './fileGate.js';
import type { DirPage } from './fileHelper.js';
import { FolderOfflineError, isAbsent, isGateFailure } from './folderOffline.js';

export type WalkMode = 'full' | 'quick';

export interface WalkRoot {
  id: string;
  libraryId: string;
  path: string;
}

export interface WalkOptions {
  mode: WalkMode;
  /** NFC rel dir; undefined or '' walks the whole root */
  subtree?: string;
  /** directories in flight at once (default: 4 per file helper, so the gate's queue stays full) */
  concurrency?: number;
  /** re-parse files whose last parse failed even though size/mtime match */
  reparseErrors?: boolean;
  /** called every ~5000 files with the running count and the current directory */
  onProgress?: (filesSeen: number, dir: string) => void | Promise<void>;
  /** handler ids to index; default: those the library's app claims while it is on (walkedHandlers) */
  handlers?: ReadonlySet<string>;
}

export interface WalkResult {
  filesSeen: number;
  added: number;
  changed: number;
  missing: number;
  errored: number;
  sidecars: number;
  dirsSeen: number;
  /** quick mode: directories whose mtime matched and whose files were not stat'ed */
  dirsSkipped: number;
  formats: Record<string, number>;
  /** files ids to hand to scan.parse */
  changedIds: string[];
  /** rel dirs that lost files (nothing re-parses there, so the caller re-clusters them) */
  dirsWithMissing: string[];
  /** the walk saw no files although the index has some: treat as unmounted, nothing was marked */
  looksUnmounted: boolean;
  /** subtree mode: the directory itself is gone */
  subtreeGone: boolean;
  /**
   * The folder went offline during the walk: nothing may be marked missing.
   * walkTree throws (WalkOfflineError) instead of returning such a walk;
   * finishWalk still checks it, so no caller can mark from one.
   */
  offline: boolean;
}

export interface UnseenRow { id: string; relPath: string; sizeBytes: number | null }
export interface WalkTreeResult extends WalkResult {
  walkStart: Date;            // select now() before the walk
  unseen: UnseenRow[];        // present/error rows in scope the walk did not see (finishWalk drops those under failedPaths)
  insertedIds: string[];      // rows this walk created (not conflict-updated)
  failedPaths: string[];      // rel dirs whose opendir failed + rel files whose stat failed
  presentInRoot: number;      // present+error rows of the whole root before the walk
  subtree: string;            // the normalized subtree, '' for a whole root
}

/**
 * Entries per listing call. The helper reads the whole folder for each page
 * (name order, so a cursor survives deletes) and asks the type only of
 * entries the share did not type; a page of 1 000 keeps a call on a large
 * folder on a slow share well inside the gate's 15 s wait deadline.
 */
export const WALK_PAGE = 1_000;
/** The name a tag write gives its temp copy (writeSteps.ts): a cut-off write can leave one. */
const TAG_WRITE_TEMP = '.tagave-tmp-';

/**
 * A walk stopped by an offline folder. `changedIds`: rows a batch already
 * wrote as new or changed before the walk stopped; the caller hands them to
 * scan.parse (which waits for the folder), or the next walk would take them
 * as parsed.
 */
export class WalkOfflineError extends FolderOfflineError {
  readonly changedIds: string[];
  constructor(err: FolderOfflineError, changedIds: string[]) {
    super(err.scanRootId, err.reason, err.code);
    this.changedIds = changedIds;
  }
}

const INSERT_BATCH = 500;
const UPDATE_BATCH = 2000;
const PROGRESS_EVERY = 5000;

export { skipDir };

/**
 * Stored paths are NFC; the bytes on disk may be NFD. Find the spelling that
 * opens. Only an absent spelling (isAbsent) tries the next: anything else (an
 * offline folder, a failed helper, a closed gate, EACCES) throws, so a folder
 * is never taken for gone on doubt.
 */
async function openableDir(rootId: string, rootPath: string, relDir: string): Promise<string | null> {
  if (!relDir) return rootPath;
  for (const cand of [relDir, relDir.normalize('NFD'), relDir.normalize('NFC')]) {
    const abs = path.join(rootPath, cand);
    try {
      await fileGate().run(rootId, { op: 'access', path: abs });
      return abs;
    } catch (err) {
      if (!isAbsent(err)) throw err;
      /* try next spelling */
    }
  }
  return null;
}

/** What the gate's stat answers (bigint: true). */
interface GateStat { size: bigint; mtimeMs: bigint; ino: bigint; dev: bigint }

class Semaphore {
  private queue: Array<() => void> = [];
  private active = 0;
  constructor(private readonly limit: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
  }
  release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
}

/**
 * The filesystem half of a scan: walks, writes what it saw (last_seen_at by
 * the database's clock, dev:ino on every stat) and reports what it did not
 * see. Nothing is marked missing here; finishWalk does that.
 */
export async function walkTree(ctx: WorkerContext, root: WalkRoot, opts: WalkOptions): Promise<WalkTreeResult> {
  const subtree = storagePath(opts.subtree ?? '').replace(/^\/+|\/+$/g, '');
  const prefix = subtree ? subtree + '/' : '';
  const concurrency = Math.max(1, opts.concurrency ?? gateLimits().helpers * 4);
  const gate = fileGate();
  // The database's clock, never the worker's: every last_seen_at below is now().
  // The shared client returns timestamptz as text; ms truncation only rounds down.
  const [clock] = (await ctx.sql`select now() as now`) as unknown as Array<{ now: string | Date }>;
  const walkStart = new Date(clock!.now);
  // What the library's app claims while it is on (one app per library; music
  // always): a music library walks audio and keeps a .pdf as a sidecar, a
  // books library walks epub, pdf and cbz. Rows of any other handler are not
  // this walk's to judge: never seen, never missing.
  const walked = opts.handlers ?? (await walkedHandlers(ctx, root.libraryId));
  // The drop pool (0081) is a folder of the root the scan never walks: its
  // files reach the library only when they are imported.
  const poolDirs = await poolDirsOfRoot(ctx, root.id);
  const [present] = (await ctx.sql`select count(*)::int as n from files
                                   where scan_root_id = ${root.id} and status in ('present', 'error')`) as unknown as Array<{ n: number }>;

  const scopeLike = prefix ? like(files.relPath, escapeLike(prefix) + '%') : undefined;
  const existing = await ctx.db
    .select({
      id: files.id,
      relPath: files.relPath,
      sizeBytes: files.sizeBytes,
      mtime: files.mtime,
      status: files.status,
      handler: files.handler,
      mediaType: files.mediaType,
    })
    .from(files)
    .where(and(eq(files.scanRootId, root.id), scopeLike));
  const byRelPath = new Map(existing.map((r) => [r.relPath, r]));
  const byDir = new Map<string, typeof existing>();
  for (const r of existing) {
    const dir = relDirname(r.relPath);
    const arr = byDir.get(dir);
    if (arr) arr.push(r);
    else byDir.set(dir, [r]);
  }

  // Sidecars of skipped directories carry over; the inventory is rebuilt per scope.
  const sidecarScope = prefix ? like(sidecarFiles.relPath, escapeLike(prefix) + '%') : undefined;
  const existingSidecars = opts.mode === 'quick'
    ? await ctx.db
        .select({ relPath: sidecarFiles.relPath, kind: sidecarFiles.kind, sizeBytes: sidecarFiles.sizeBytes, mtime: sidecarFiles.mtime })
        .from(sidecarFiles)
        .where(and(eq(sidecarFiles.scanRootId, root.id), sidecarScope))
    : [];
  const sidecarsByDir = new Map<string, typeof existingSidecars>();
  for (const s of existingSidecars) {
    const dir = relDirname(s.relPath);
    const arr = sidecarsByDir.get(dir);
    if (arr) arr.push(s);
    else sidecarsByDir.set(dir, [s]);
  }

  // scan_dirs rows in scope: the subtree directory itself and everything below it.
  const dirScope = prefix
    ? or(eq(scanDirs.relPath, subtree), like(scanDirs.relPath, escapeLike(prefix) + '%'))
    : undefined;
  const knownDirs = new Map<string, number>();
  if (opts.mode === 'quick') {
    const rows = await ctx.db
      .select({ relPath: scanDirs.relPath, mtime: scanDirs.mtime })
      .from(scanDirs)
      .where(and(eq(scanDirs.scanRootId, root.id), dirScope));
    for (const r of rows) knownDirs.set(r.relPath, r.mtime);
  }

  const result: WalkResult = {
    filesSeen: 0, added: 0, changed: 0, missing: 0, errored: 0, sidecars: 0,
    dirsSeen: 0, dirsSkipped: 0, formats: {}, changedIds: [], dirsWithMissing: [],
    looksUnmounted: false, subtreeGone: false, offline: false,
  };
  // The first answer that stops the walk (offline, or the gate failed): every directory worker stops at its next file call.
  let stopped = null as Error | null;
  const stop = (err: Error) => {
    if (stopped) return;
    stopped = err;
    // the root's calls still waiting for a helper need not wait for one
    if (err instanceof FolderOfflineError) gate.dropQueued(root.id, err);
  };
  const run = <T>(op: Parameters<typeof gate.run>[1]): Promise<T> => {
    if (stopped) return Promise.reject(stopped);
    return gate.run<T>(root.id, op);
  };
  /** An answer that stops the walk, not one about this path. */
  const stops = (err: unknown) => err instanceof FolderOfflineError || isGateFailure(err) || (stopped !== null && err === stopped);
  const seen = new Set<string>();
  const seenSidecars: Array<{ relPath: string; kind: string; sizeBytes: number | null; mtime: number | null }> = [];
  const dirRows: Array<{ relPath: string; mtime: number }> = [];
  const insertedIds: string[] = [];
  const failedPaths: string[] = [];

  // Batched writes. Arrays are shared by the concurrent directory workers;
  // each flush takes a snapshot and the flushes themselves run in order.
  // mediaType: the row's handler's MIME type, sent only where the row has none
  // yet (rows from before 0058 fill in on the first walk that sees them).
  const pendingInserts: Array<{ relPath: string; sizeBytes: number; mtime: number; inode: string; handler: string; mediaType: string | null }> = [];
  const pendingChanged: Array<{ id: string; sizeBytes: number; mtime: number; inode: string; mediaType: string | null }> = [];
  const pendingUnchanged: Array<{ id: string; inode: string | null; mediaType: string | null }> = [];
  const missingMediaType = (r: { relPath: string; handler: string; mediaType: string | null }) =>
    r.mediaType === null ? fileTypeHandler(r.handler)?.mediaType(extOf(r.relPath)) ?? null : null;
  let chain: Promise<void> = Promise.resolve();
  let flushErr: Error | null = null;
  const enqueue = (work: () => Promise<void>) => {
    chain = chain.then(async () => {
      if (flushErr) return;
      try {
        await work();
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        flushErr ??= error;
        stop(error);
      }
    });
    return chain;
  };
  const flushInserts = () => {
    if (pendingInserts.length === 0) return chain;
    const batch = pendingInserts.splice(0);
    return enqueue(async () => {
      const rows = (await ctx.sql`
        insert into files (library_id, scan_root_id, rel_path, size_bytes, mtime, inode, handler, media_type, status)
        select ${root.libraryId}, ${root.id}, u.rel_path, u.size_bytes, u.mtime, u.inode, u.handler, u.media_type, 'present'
          from unnest(${batch.map((f) => f.relPath)}::text[], ${batch.map((f) => f.sizeBytes)}::bigint[],
                      ${batch.map((f) => f.mtime)}::bigint[], ${batch.map((f) => f.inode)}::text[],
                      ${batch.map((f) => f.handler)}::text[], ${batch.map((f) => f.mediaType)}::text[])
               as u(rel_path, size_bytes, mtime, inode, handler, media_type)
        on conflict (scan_root_id, rel_path) do update
          set status = 'present', last_seen_at = now(), inode = coalesce(excluded.inode, files.inode),
              media_type = coalesce(files.media_type, excluded.media_type)
        returning id, (xmax = 0) as inserted`) as unknown as Array<{ id: string; inserted: boolean }>;
      result.changedIds.push(...rows.map((r) => r.id));
      insertedIds.push(...rows.filter((r) => r.inserted).map((r) => r.id));
    });
  };
  const flushChanged = () => {
    if (pendingChanged.length === 0) return chain;
    const batch = pendingChanged.splice(0);
    return enqueue(async () => {
      await ctx.sql`
        update files af
           set size_bytes = c.size_bytes, mtime = c.mtime, inode = c.inode, status = 'present', last_seen_at = now(),
               media_type = coalesce(af.media_type, c.media_type)
          from unnest(${batch.map((b) => b.id)}::uuid[], ${batch.map((b) => b.sizeBytes)}::bigint[], ${batch.map((b) => b.mtime)}::bigint[],
                      ${batch.map((b) => b.inode)}::text[], ${batch.map((b) => b.mediaType)}::text[])
               as c(id, size_bytes, mtime, inode, media_type)
         where af.id = c.id`;
      result.changedIds.push(...batch.map((b) => b.id));
    });
  };
  const flushUnchanged = () => {
    if (pendingUnchanged.length === 0) return chain;
    const batch = pendingUnchanged.splice(0);
    return enqueue(async () => {
      await ctx.sql`
        update files af set last_seen_at = now(), inode = coalesce(c.inode, af.inode), media_type = coalesce(af.media_type, c.media_type)
          from unnest(${batch.map((b) => b.id)}::uuid[], ${batch.map((b) => b.inode)}::text[], ${batch.map((b) => b.mediaType)}::text[])
               as c(id, inode, media_type)
         where af.id = c.id`;
    });
  };

  let sinceProgress = 0;
  const progress = async (dir: string) => {
    sinceProgress = 0;
    if (opts.onProgress) await opts.onProgress(result.filesSeen, dir);
  };

  const countFile = (name: string) => {
    result.filesSeen += 1;
    const fmt = extOf(name).slice(1);
    result.formats[fmt] = (result.formats[fmt] ?? 0) + 1;
  };

  const sem = new Semaphore(concurrency);

  const processDir = async (dirAbs: string): Promise<string[]> => {
    const relDir = storagePath(path.relative(root.path, dirAbs));
    let dirMtime: number | null = null;
    try {
      dirMtime = Math.floor(Number((await run<GateStat>({ op: 'stat', path: dirAbs, bigint: true })).mtimeMs) / 1000);
    } catch (err) {
      if (stops(err)) throw err;
      /* mtime unknown: the directory is walked in full */
    }
    const subdirs: string[] = [];
    const files: string[] = [];
    try {
      let cursor: string | null = null;
      do {
        const page: DirPage = await run<DirPage>({ op: 'readdirPage', path: dirAbs, cursor, limit: WALK_PAGE });
        for (const ent of page.entries) {
          if (ent.type === 'dir') {
            if (!skipDir(ent.name) && !insideAny(storagePath(relDir ? `${relDir}/${ent.name}` : ent.name), poolDirs)) subdirs.push(path.join(dirAbs, ent.name));
          } else if (ent.type === 'file' && !ent.name.startsWith(TAG_WRITE_TEMP)) {
            files.push(ent.name);
          }
        }
        cursor = page.cursor;
      } while (cursor !== null);
    } catch (err) {
      if (stops(err)) throw err;
      ctx.logger.warn({ dir: dirAbs, err: (err as Error).message }, 'unreadable directory, skipping');
      result.errored += 1;
      failedPaths.push(relDir);
      return [];
    }
    result.dirsSeen += 1;

    const known = knownDirs.get(relDir);
    if (opts.mode === 'quick' && dirMtime !== null && known !== undefined && known === dirMtime) {
      // Unchanged directory: its index rows stand in for a stat of each file.
      result.dirsSkipped += 1;
      for (const r of byDir.get(relDir) ?? []) {
        if (r.status === 'missing' || r.status === 'archived' || !walked.has(r.handler)) continue;
        seen.add(r.relPath);
        countFile(r.relPath);
        pendingUnchanged.push({ id: r.id, inode: null, mediaType: missingMediaType(r) });
      }
      for (const s of sidecarsByDir.get(relDir) ?? []) {
        seenSidecars.push(s);
        result.sidecars += 1;
      }
    } else {
      for (const name of files) {
        const absPath = path.join(dirAbs, name);
        const relPath = storagePath(path.relative(root.path, absPath));
        // Only names a handler of the library's app claims are indexed (music: audio).
        const handler = handlerForName(name, walked);
        if (handler) {
          let st;
          try {
            // bigint: 64-bit inode numbers (SMB/CIFS, btrfs, XFS) lose precision as a JS number
            st = await run<GateStat>({ op: 'stat', path: absPath, bigint: true });
          } catch (err) {
            if (stops(err)) throw err;
            ctx.logger.warn({ file: absPath, err: (err as Error).message }, 'stat failed');
            result.errored += 1;
            failedPaths.push(relPath);
            continue;
          }
          countFile(name);
          seen.add(relPath);
          const prior = byRelPath.get(relPath);
          const mtimeS = Math.floor(Number(st.mtimeMs) / 1000);
          const sizeBytes = Number(st.size);
          const inode = `${st.dev}:${st.ino}`;
          if (!prior) {
            result.added += 1;
            pendingInserts.push({ relPath, sizeBytes, mtime: mtimeS, inode, handler: handler.id, mediaType: handler.mediaType(extOf(name)) });
          } else if (
            prior.sizeBytes !== sizeBytes || prior.mtime !== mtimeS
            || prior.status === 'missing' || prior.status === 'archived'
            || (opts.reparseErrors === true && prior.status === 'error')
          ) {
            result.changed += 1;
            pendingChanged.push({ id: prior.id, sizeBytes, mtime: mtimeS, inode, mediaType: missingMediaType(prior) });
          } else {
            pendingUnchanged.push({ id: prior.id, inode, mediaType: missingMediaType(prior) });
          }
        } else {
          const kind = sidecarKind(name);
          if (kind) {
            try {
              const st = await run<GateStat>({ op: 'stat', path: absPath, bigint: true });
              seenSidecars.push({ relPath, kind, sizeBytes: Number(st.size), mtime: Math.floor(Number(st.mtimeMs) / 1000) });
              result.sidecars += 1;
            } catch (err) {
              if (stops(err)) throw err;
              // Not worth aborting anything, but an unread sidecar has not left:
              // finishWalk keeps its row (and its cover) when it is on failedPaths.
              failedPaths.push(relPath);
            }
          }
        }
      }
    }
    if (dirMtime !== null) dirRows.push({ relPath: relDir, mtime: dirMtime });

    if (pendingInserts.length >= INSERT_BATCH) void flushInserts();
    if (pendingChanged.length >= UPDATE_BATCH) void flushChanged();
    if (pendingUnchanged.length >= UPDATE_BATCH) void flushUnchanged();
    sinceProgress += files.length;
    if (sinceProgress >= PROGRESS_EVERY) await progress(relDir);
    return subdirs;
  };

  // A stopping answer is kept, not thrown: every worker ends before the walk stops, so no flush runs after it.
  const walkDir = async (dirAbs: string): Promise<void> => {
    if (stopped) return;
    await sem.acquire();
    let subdirs: string[];
    try {
      if (stopped) return;
      subdirs = await processDir(dirAbs);
    } catch (err) {
      if (!stops(err)) throw err;
      stop(err as Error);
      return;
    } finally {
      sem.release();
    }
    await Promise.all(subdirs.map(walkDir));
  };

  let startAbs: string | null;
  try {
    startAbs = await openableDir(root.id, root.path, subtree);
  } catch (err) {
    if (!(err instanceof FolderOfflineError)) throw err;
    throw new WalkOfflineError(err, []);
  }
  if (startAbs === null) {
    // The folder itself is gone. Everything indexed under it is missing —
    // but only when the root is still there (the caller probed it).
    result.subtreeGone = true;
  } else if (!insideAny(subtree, poolDirs)) {
    // a folder of the drop pool is not walked even when asked for (Lidarr's
    // import into the pool sends a scan of it): the pool imports it
    await walkDir(startAbs);
  }
  if (stopped && !(stopped instanceof FolderOfflineError)) {
    // The gate failed or a DB batch flush rejected: abort before finishWalk can mark live files missing.
    await chain;
    throw flushErr ?? stopped;
  }
  const offline = stopped as FolderOfflineError | null;
  if (offline) {
    // Offline: the rows seen unchanged so far get their last_seen_at, nothing else (no new
    // or changed rows, sidecars or folder mtimes, and finishWalk never runs).
    pendingInserts.length = 0;
    pendingChanged.length = 0;
    await flushUnchanged();
    await chain;
    if (flushErr) throw flushErr;
    result.offline = true;
    throw new WalkOfflineError(offline, result.changedIds);
  }
  await flushInserts();
  await flushChanged();
  await flushUnchanged();
  await chain;
  if (flushErr) throw flushErr;

  // Only files the index expects to find count as evidence of a mount;
  // rows already missing or archived would trip the guard on a root that
  // was legitimately emptied.
  const expected = existing.some((r) => (r.status === 'present' || r.status === 'error') && walked.has(r.handler));
  const tail = { walkStart, insertedIds, failedPaths, presentInRoot: present!.n, subtree };
  if (!prefix && result.filesSeen === 0 && expected) {
    result.looksUnmounted = true;
    return { ...result, ...tail, unseen: [] };
  }

  // Sidecars: upsert what the walk saw (rows keep their ids, so the images
  // that came from them stay valid). Rows in scope it did not see are
  // dropped by finishWalk.
  for (let i = 0; i < seenSidecars.length; i += INSERT_BATCH) {
    const chunk = seenSidecars.slice(i, i + INSERT_BATCH).map((s) => ({
      libraryId: root.libraryId, scanRootId: root.id, relPath: s.relPath, kind: s.kind,
      sizeBytes: s.sizeBytes, mtime: s.mtime, lastSeenAt: dsql`now()`,
    }));
    if (chunk.length > 0) {
      await ctx.db.insert(sidecarFiles).values(chunk).onConflictDoUpdate({
        target: [sidecarFiles.scanRootId, sidecarFiles.relPath],
        set: {
          kind: dsql`excluded.kind`,
          sizeBytes: dsql`excluded.size_bytes`,
          mtime: dsql`excluded.mtime`,
          lastSeenAt: dsql`now()`,
        },
      });
    }
  }
  // Directory mtimes for the next quick scan; directories that vanished drop out.
  for (let i = 0; i < dirRows.length; i += INSERT_BATCH) {
    const chunk = dirRows.slice(i, i + INSERT_BATCH);
    await ctx.db.insert(scanDirs)
      .values(chunk.map((d) => ({ scanRootId: root.id, relPath: d.relPath, mtime: d.mtime, lastSeenAt: dsql`now()` })))
      .onConflictDoUpdate({
        target: [scanDirs.scanRootId, scanDirs.relPath],
        set: { mtime: dsql`excluded.mtime`, lastSeenAt: dsql`now()` },
      });
  }
  await ctx.db.delete(scanDirs).where(and(
    eq(scanDirs.scanRootId, root.id),
    lt(scanDirs.lastSeenAt, walkStart),
    dirScope,
  ));

  const unseen: UnseenRow[] = existing
    .filter((r) => !seen.has(r.relPath) && (r.status === 'present' || r.status === 'error') && walked.has(r.handler))
    .map((r) => ({ id: r.id, relPath: r.relPath, sizeBytes: r.sizeBytes }));
  return { ...result, ...tail, unseen };
}

/** walkTree + finishWalk: what scan.root, scan.dir and the tests call. */
export async function walkRoot(ctx: WorkerContext, root: WalkRoot, opts: WalkOptions & FinishOptions): Promise<WalkResult & FinishResult & { walkStart: Date }> {
  const walk = await walkTree(ctx, root, opts);
  const finish = await finishWalk(ctx, root, walk, opts);
  // finishWalk drops merged fresh rows from insertedIds: a moved file is not an addition.
  return { ...walk, ...finish, added: walk.insertedIds.length };
}
