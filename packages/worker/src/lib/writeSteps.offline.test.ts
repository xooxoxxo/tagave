/**
 * Tests that writeSteps skips temp-file cleanup when storage fails offline (B-33),
 * avoiding wedging the helper thread on a dead NFS/SMB mount.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FileTypeHandler } from '@tagave/core/files';
import { FolderOfflineError } from './folderOffline.js';
import { prepareTaggedSteps, tempPrefixFor } from './writeSteps.js';

describe('writeSteps offline cleanup guard (B-33)', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('skips temp-file unlink when write fails with FolderOfflineError or EIO', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tagave-writesteps-offline-'));
    const audioPath = path.join(dir, 'track.flac');
    await writeFile(audioPath, 'fake-flac-bytes');

    const handler: FileTypeHandler = {
      id: 'audio',
      version: '1',
      extensions: new Set(['.flac']),
      mediaType: () => 'audio/flac',
      identityDigest: () => 'x',
      parse: async () => ({} as any),
      contentHash: async () => 'deadbeef',
      write: async () => {
        throw new FolderOfflineError('root-1', 'timeout');
      },
    };

    const res = await prepareTaggedSteps(audioPath, handler, { title: 'X' }, {} as any);
    expect(res.code).toBe('write_error');

    // Temp copy remains on disk because cleanup() was skipped on offline error
    const entries = await readdir(dir);
    expect(entries.some((e) => e.startsWith(tempPrefixFor(audioPath)))).toBe(true);
  });

  it('still cleans up temp file on normal non-offline write errors', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tagave-writesteps-normal-'));
    const audioPath = path.join(dir, 'track.flac');
    await writeFile(audioPath, 'fake-flac-bytes');

    const handler: FileTypeHandler = {
      id: 'audio',
      version: '1',
      extensions: new Set(['.flac']),
      mediaType: () => 'audio/flac',
      identityDigest: () => 'x',
      parse: async () => ({} as any),
      contentHash: async () => 'deadbeef',
      write: async () => {
        throw new Error('corrupt tag frame');
      },
    };

    const res = await prepareTaggedSteps(audioPath, handler, { title: 'X' }, {} as any);
    expect(res.code).toBe('write_error');

    const entries = await readdir(dir);
    expect(entries.some((e) => e.startsWith(tempPrefixFor(audioPath)))).toBe(false);
  });
});
