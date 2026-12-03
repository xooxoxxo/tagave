import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeDb } from '@tagave/db';
import type { WorkerContext } from '../../lib/context.js';
import { fileGate } from '../../lib/fileGate.js';
import { nspSyncJob, nspSyncRootOf } from './nspSync.js';

describe.skipIf(!process.env.TEST_DATABASE_URL)('nsp.sync worker job (db)', () => {
  let ctx: WorkerContext;
  let client: any;
  let rootDir: string;
  const userId = randomUUID();
  const libraryId = randomUUID();
  const scanRootId = randomUUID();
  const sendSpy = vi.fn().mockResolvedValue('job-1');

  beforeAll(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'tagave-nsp-sync-'));
    const made = await makeDb(process.env.TEST_DATABASE_URL!);
    client = made.client;
    ctx = {
      db: made.db,
      sql: made.client,
      boss: { send: sendSpy } as any,
      logger: pino({ level: 'silent' }),
    };

    await client`insert into users (id, email, password_hash) values (${userId}, ${`nsp-${userId}@test.local`}, 'x')`;
    await client`insert into libraries (id, owner_user_id, name, settings) values (
      ${libraryId},
      ${userId},
      'NSP Sync Test',
      ${JSON.stringify({ player: { nspSync: { enabled: true, scanRootId, relDir: '_Playlists' } } })}::text::jsonb
    )`;
    await client`insert into scan_roots (id, library_id, path, display_name, writable, reach) values (
      ${scanRootId}, ${libraryId}, ${rootDir}, 'Temp Music', true, 'online'
    )`;
  });

  afterAll(async () => {
    await fileGate().close().catch(() => undefined);
    await client`delete from libraries where id = ${libraryId}`;
    await client`delete from users where id = ${userId}`;
    await client.end({ timeout: 5 });
    await rm(rootDir, { recursive: true, force: true });
  });

  it('resolves configured scan root for offline parking', async () => {
    expect(await nspSyncRootOf(ctx, { libraryId, action: 'sync_all' })).toBe(scanRootId);
  });

  it('writes atomic .nsp file, updates saved_views, handles rename and delete cleanup', async () => {
    const viewId = randomUUID();
    await client`insert into saved_views (id, library_id, user_id, name, query, nsp_sync) values (
      ${viewId},
      ${libraryId},
      ${userId},
      'Late Night Jazz',
      ${JSON.stringify({ genre: ['Jazz'], not_genre: ['Holiday'], resolution: ['hi_res'] })}::text::jsonb,
      true
    )`;

    const upRes = await nspSyncJob(ctx, { libraryId, viewId, action: 'upsert' });
    expect(upRes).toEqual({ written: 1, deleted: 0 });

    const [row1] = await client`select nsp_filename, nsp_synced_at, nsp_error from saved_views where id = ${viewId}`;
    expect(row1.nsp_filename).toMatch(/^late-night-jazz-[a-f0-9]{8}\.nsp$/);
    expect(row1.nsp_synced_at).toBeTruthy();
    expect(row1.nsp_error).toBeNull();

    const file1 = path.join(rootDir, '_Playlists', row1.nsp_filename);
    expect(existsSync(file1)).toBe(true);
    const json1 = JSON.parse(await readFile(file1, 'utf8'));
    expect(json1.name).toBe('Late Night Jazz');
    expect(json1.all).toEqual([
      { is: { genre: 'Jazz' } },
      { isNot: { genre: 'Holiday' } },
      { any: [{ gt: { bitDepth: 16 } }, { gt: { sampleRate: 48000 } }] },
    ]);
    expect(sendSpy).toHaveBeenCalledWith('player.scan', { libraryId }, expect.any(Object));

    // Rename view: writes new filename and unlinks previous filename
    await client`update saved_views set name = 'Midnight Jazz' where id = ${viewId}`;
    const renameRes = await nspSyncJob(ctx, {
      libraryId,
      viewId,
      action: 'upsert',
      previousFilename: row1.nsp_filename,
    });
    expect(renameRes).toEqual({ written: 1, deleted: 0 });
    const [row2] = await client`select nsp_filename from saved_views where id = ${viewId}`;
    expect(row2.nsp_filename).toMatch(/^midnight-jazz-[a-f0-9]{8}\.nsp$/);
    const file2 = path.join(rootDir, '_Playlists', row2.nsp_filename);
    expect(existsSync(file2)).toBe(true);
    expect(existsSync(file1)).toBe(false);

    // Turning off nsp_sync / delete action removes file on disk and clears columns
    await client`update saved_views set nsp_sync = false where id = ${viewId}`;
    const delRes = await nspSyncJob(ctx, {
      libraryId,
      viewId,
      action: 'delete',
      previousFilename: row2.nsp_filename,
    });
    expect(delRes).toEqual({ written: 0, deleted: 1 });
    expect(existsSync(file2)).toBe(false);
    const [row3] = await client`select nsp_filename, nsp_synced_at, nsp_error from saved_views where id = ${viewId}`;
    expect(row3.nsp_filename).toBeNull();
    expect(row3.nsp_synced_at).toBeNull();
    expect(row3.nsp_error).toBeNull();
  });
});
