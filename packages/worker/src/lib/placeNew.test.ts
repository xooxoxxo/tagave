/**
 * Tests for shared placeNewFile & linkOrCopyNew SMB/cross-device fallbacks (B-14).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as fileGateMod from './fileGate.js';
import { DestinationExistsError, linkOrCopyNew, placeNewFile } from './placeNew.js';

describe('placeNewFile and linkOrCopyNew (B-14)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tagave-placenew-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('falls back to rename when link(2) fails with EOPNOTSUPP (SMB/exFAT)', async () => {
    const src = path.join(dir, 'src.flac');
    const dst = path.join(dir, 'dst.flac');
    await writeFile(src, 'audio-bytes');

    const realGate = fileGateMod.fileGate();
    const realRun = realGate.run.bind(realGate);
    vi.spyOn(realGate, 'run').mockImplementation(async (rootId: string, op: any) => {
      if (op.op === 'link') {
        throw Object.assign(new Error('Operation not supported'), { code: 'EOPNOTSUPP' });
      }
      return realRun(rootId, op);
    });

    await placeNewFile('root-1', src, dst);
    expect(await readFile(dst, 'utf8')).toBe('audio-bytes');
    await expect(readFile(src)).rejects.toThrow();
  });

  it('falls back to exclusive copyFile + unlink when both link and rename hit EXDEV', async () => {
    const src = path.join(dir, 'src.flac');
    const dst = path.join(dir, 'dst.flac');
    await writeFile(src, 'cross-device-bytes');

    const realGate = fileGateMod.fileGate();
    const realRun = realGate.run.bind(realGate);
    vi.spyOn(realGate, 'run').mockImplementation(async (rootId: string, op: any) => {
      if (op.op === 'link' || op.op === 'rename') {
        throw Object.assign(new Error('Cross-device link'), { code: 'EXDEV' });
      }
      return realRun(rootId, op);
    });

    await placeNewFile('root-1', src, dst);
    expect(await readFile(dst, 'utf8')).toBe('cross-device-bytes');
    await expect(readFile(src)).rejects.toThrow();
  });

  it('refuses to overwrite an existing destination file', async () => {
    const src = path.join(dir, 'src.flac');
    const dst = path.join(dir, 'dst.flac');
    await writeFile(src, 'new');
    await writeFile(dst, 'existing');

    await expect(placeNewFile('root-1', src, dst)).rejects.toBeInstanceOf(DestinationExistsError);
    expect(await readFile(dst, 'utf8')).toBe('existing');
  });

  it('linkOrCopyNew falls back to exclusive copyFile keeping source intact, and resumes cleanly by digest', async () => {
    const src = path.join(dir, 'staged.flac');
    const dst = path.join(dir, 'final.flac');
    const payload = Buffer.from('verified-flac-bytes');
    const digest = createHash('sha256').update(payload).digest('hex');
    await writeFile(src, payload);

    const realGate = fileGateMod.fileGate();
    const realRun = realGate.run.bind(realGate);
    vi.spyOn(realGate, 'run').mockImplementation(async (rootId: string, op: any) => {
      if (op.op === 'link') {
        throw Object.assign(new Error('Operation not supported'), { code: 'EOPNOTSUPP' });
      }
      return realRun(rootId, op);
    });

    await linkOrCopyNew('root-1', src, dst, digest);
    expect(await readFile(src)).toEqual(payload);
    expect(await readFile(dst)).toEqual(payload);

    // Resuming when dst already exists with matching digest succeeds (even though different inode)
    await expect(linkOrCopyNew('root-1', src, dst, digest)).resolves.toBeUndefined();

    // Existing dst with DIFFERENT content is refused
    await writeFile(dst, 'other-album-track');
    await expect(linkOrCopyNew('root-1', src, dst, digest)).rejects.toBeInstanceOf(DestinationExistsError);
  });
});
