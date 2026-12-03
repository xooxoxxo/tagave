/**
 * Opt-in Navidrome `.nsp` smart playlist sync job (Track 4 §2.4).
 *
 * Runs on `worker-files` (riding with `tags.apply`) so all disk I/O stays
 * isolated from the `app` container and flows through `fileGate()` with atomic
 * temp+rename writes and offline-folder parking.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { compileAlbumsQueryToNsp, nspSyncFilename } from '@tagave/core/player';
import { albumsQuerySchema, nspSyncSettingsSchema, type NspSyncSettings } from '@tagave/shared';
import type { WorkerContext } from '../../lib/context.js';
import { fileGate } from '../../lib/fileGate.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { requireOnline } from '../../lib/parking.js';
import { requestPlayerFolderScan } from '../../lib/playerScan.js';

export interface NspSyncJobData {
  libraryId: string;
  viewId?: string;
  action: 'upsert' | 'delete' | 'sync_all';
  previousFilename?: string | null;
}

interface ScanRootTarget {
  id: string;
  path: string;
  writable: boolean;
  relDir: string;
  targetDir: string;
}

interface SavedViewRow {
  id: string;
  library_id: string;
  name: string;
  query: unknown;
  nsp_sync: boolean;
  nsp_filename: string | null;
}

function parseNspSync(rawSettings: unknown): NspSyncSettings | null {
  const settings = typeof rawSettings === 'string'
    ? (() => { try { return JSON.parse(rawSettings) as Record<string, unknown>; } catch { return {}; } })()
    : (rawSettings as Record<string, unknown> | null);
  const player = settings?.['player'] as Record<string, unknown> | undefined;
  const parsed = nspSyncSettingsSchema.safeParse(player?.['nspSync']);
  return parsed.success ? parsed.data : null;
}

/** Resolves the configured scan root id for offline-folder parking. */
export async function nspSyncRootOf(ctx: WorkerContext, data: NspSyncJobData): Promise<string | null> {
  if (!data?.libraryId) return null;
  const [lib] = await ctx.sql<Array<{ settings: unknown }>>`select settings from libraries where id = ${data.libraryId}::uuid`;
  return parseNspSync(lib?.settings)?.scanRootId ?? null;
}

function resolveContainedDir(rootPath: string, relDir: string): string | null {
  const normalizedRoot = path.resolve(rootPath);
  const resolved = path.resolve(normalizedRoot, relDir);
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
    return null;
  }
  return resolved;
}

function resolveContainedFile(targetDir: string, filename: string): string | null {
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) return null;
  const resolved = path.resolve(targetDir, filename);
  if (!resolved.startsWith(`${path.resolve(targetDir)}${path.sep}`)) return null;
  return resolved;
}

async function resolveTarget(ctx: WorkerContext, libraryId: string, requireEnabled: boolean): Promise<{
  target: ScanRootTarget | null;
  reason?: string;
}> {
  const [lib] = await ctx.sql<Array<{ settings: unknown }>>`
    select settings from libraries where id = ${libraryId}::uuid`;
  if (!lib) return { target: null, reason: 'Library not found' };
  const cfg = parseNspSync(lib.settings);
  if (!cfg || (requireEnabled && !cfg.enabled)) {
    return { target: null, reason: 'Navidrome .nsp sync is disabled' };
  }
  if (!cfg.scanRootId) return { target: null, reason: 'No scan root configured for .nsp sync' };
  const [root] = await ctx.sql<Array<{ id: string; path: string; writable: boolean }>>`
    select id::text as id, path, writable from scan_roots
     where id = ${cfg.scanRootId}::uuid and library_id = ${libraryId}::uuid`;
  if (!root) return { target: null, reason: 'Configured scan root not found' };
  if (!root.writable) return { target: null, reason: 'Configured scan root is read-only' };
  const targetDir = resolveContainedDir(root.path, cfg.relDir);
  if (!targetDir) return { target: null, reason: 'Configured .nsp folder escapes scan root' };
  return {
    target: { id: root.id, path: root.path, writable: root.writable, relDir: cfg.relDir, targetDir },
  };
}

function isEnoent(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'ENOENT';
}

async function unlinkIfPresent(rootId: string, fullPath: string): Promise<boolean> {
  try {
    await fileGate().run(rootId, { op: 'unlink', path: fullPath });
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

async function writeAtomicNsp(rootId: string, targetDir: string, filename: string, content: string): Promise<void> {
  const finalPath = resolveContainedFile(targetDir, filename);
  if (!finalPath) throw new Error(`Invalid .nsp filename: ${filename}`);
  const tmpName = `.tmp-${randomBytes(6).toString('hex')}-${filename}`;
  const tmpPath = path.join(targetDir, tmpName);
  const gate = fileGate();
  await gate.run(rootId, { op: 'mkdir', path: targetDir, recursive: true });
  try {
    await gate.run(rootId, { op: 'writeSmall', path: tmpPath, data: Buffer.from(content, 'utf8') });
    await gate.run(rootId, { op: 'rename', from: tmpPath, to: finalPath });
  } catch (err) {
    await gate.run(rootId, { op: 'unlink', path: tmpPath }).catch(() => undefined);
    throw err;
  }
}

async function syncOneUpsert(ctx: WorkerContext, target: ScanRootTarget, view: SavedViewRow, previousFilename?: string | null): Promise<boolean> {
  const parsed = albumsQuerySchema.safeParse(view.query ?? {});
  const query = parsed.success ? parsed.data : {};
  const compiled = compileAlbumsQueryToNsp(view.name, query);
  const filename = nspSyncFilename(view.name, view.id);
  const payload = `${JSON.stringify(compiled.nsp, null, 2)}\n`;

  try {
    await writeAtomicNsp(target.id, target.targetDir, filename, payload);
    const oldNames = new Set([previousFilename, view.nsp_filename].filter((f): f is string => !!f && f !== filename));
    for (const oldName of oldNames) {
      const oldPath = resolveContainedFile(target.targetDir, oldName);
      if (oldPath) await unlinkIfPresent(target.id, oldPath);
    }
    await ctx.sql`
      update saved_views
         set nsp_filename = ${filename}, nsp_synced_at = now(), nsp_error = null
       where id = ${view.id}::uuid`;
    return true;
  } catch (err) {
    if (err instanceof FolderOfflineError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    ctx.logger.warn({ viewId: view.id, libraryId: view.library_id, err: message }, 'nsp.sync: failed writing .nsp file');
    await ctx.sql`
      update saved_views set nsp_error = ${message.slice(0, 500)} where id = ${view.id}::uuid`;
    return false;
  }
}

async function syncOneDelete(ctx: WorkerContext, target: ScanRootTarget | null, viewId: string, filenames: Array<string | null | undefined>): Promise<boolean> {
  let removed = false;
  if (target) {
    await requireOnline(ctx, target.id);
    const names = new Set(filenames.filter((f): f is string => !!f));
    for (const name of names) {
      const fullPath = resolveContainedFile(target.targetDir, name);
      if (fullPath && (await unlinkIfPresent(target.id, fullPath))) {
        removed = true;
      }
    }
  }
  await ctx.sql`
    update saved_views
       set nsp_filename = null, nsp_synced_at = null, nsp_error = null
     where id = ${viewId}::uuid`;
  return removed;
}

export async function nspSyncJob(ctx: WorkerContext, data: NspSyncJobData): Promise<{ written: number; deleted: number }> {
  const { libraryId, viewId, action, previousFilename } = data;

  if (action === 'delete') {
    if (!viewId) return { written: 0, deleted: 0 };
    const [row] = await ctx.sql<SavedViewRow[]>`
      select id::text as id, library_id::text as library_id, name, query, nsp_sync, nsp_filename
        from saved_views where id = ${viewId}::uuid`;
    const { target } = await resolveTarget(ctx, libraryId, false);
    const removed = await syncOneDelete(ctx, target, viewId, [previousFilename, row?.nsp_filename]);
    if (removed && target) {
      await requestPlayerFolderScan(ctx, libraryId, target.path, target.relDir);
    }
    return { written: 0, deleted: removed ? 1 : 0 };
  }

  const { target, reason } = await resolveTarget(ctx, libraryId, true);
  if (!target) {
    ctx.logger.info({ libraryId, viewId, reason }, 'nsp.sync: skipped');
    if (viewId && reason) {
      await ctx.sql`update saved_views set nsp_error = ${reason} where id = ${viewId}::uuid and nsp_sync = true`;
    }
    return { written: 0, deleted: 0 };
  }

  await requireOnline(ctx, target.id);

  if (action === 'sync_all') {
    const rows = await ctx.sql<SavedViewRow[]>`
      select id::text as id, library_id::text as library_id, name, query, nsp_sync, nsp_filename
        from saved_views
       where library_id = ${libraryId}::uuid and nsp_sync = true`;
    let written = 0;
    for (const row of rows) {
      if (await syncOneUpsert(ctx, target, row)) written++;
    }
    if (written > 0) {
      await requestPlayerFolderScan(ctx, libraryId, target.path, target.relDir);
    }
    return { written, deleted: 0 };
  }

  // action === 'upsert'
  if (!viewId) return { written: 0, deleted: 0 };
  const [row] = await ctx.sql<SavedViewRow[]>`
    select id::text as id, library_id::text as library_id, name, query, nsp_sync, nsp_filename
      from saved_views where id = ${viewId}::uuid`;
  if (!row || !row.nsp_sync) {
    const removed = await syncOneDelete(ctx, target, viewId, [previousFilename, row?.nsp_filename]);
    if (removed) await requestPlayerFolderScan(ctx, libraryId, target.path, target.relDir);
    return { written: 0, deleted: removed ? 1 : 0 };
  }

  const ok = await syncOneUpsert(ctx, target, row, previousFilename);
  if (ok) {
    await requestPlayerFolderScan(ctx, libraryId, target.path, target.relDir);
  }
  return { written: ok ? 1 : 0, deleted: 0 };
}
