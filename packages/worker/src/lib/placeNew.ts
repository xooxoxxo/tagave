/**
 * Shared non-overwriting file placement helpers for music shares (B-14).
 *
 * POSIX filesystems support hard links (`link(2)`), which atomically refuse an
 * existing destination (`EEXIST`). SMB/CIFS shares without Unix extensions,
 * exFAT, and some FUSE mounts reject `link(2)` with `EOPNOTSUPP`, `EPERM`,
 * `EXDEV`, `ENOSYS`, or `EINVAL`. These helpers try `link(2)` first and fall
 * back safely without overwriting an existing destination.
 */
import path from 'node:path';
import { exists, renamePath, unanswered } from './deletions.js';
import { fileGate } from './fileGate.js';
import { fileDigest, fileStat, sameFile } from './fileRecovery.js';

export class DestinationExistsError extends Error {
  constructor(readonly targetPath: string) {
    super(`${path.basename(targetPath)} is already in the folder`);
    this.name = 'DestinationExistsError';
  }
}

const LINK_UNSUPPORTED_CODES = new Set(['EOPNOTSUPP', 'ENOTSUP', 'EPERM', 'EXDEV', 'ENOSYS', 'EINVAL', 'EACCES']);

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

async function targetExists(rootId: string, to: string): Promise<boolean> {
  for (const cand of new Set([to, to.normalize('NFD'), to.normalize('NFC')])) {
    if (await exists(rootId, cand)) return true;
  }
  return false;
}

/**
 * Moves `from` to `to` without overwriting an existing file at `to`.
 * - Tries `link(from, to)` + `unlink(from)` first (atomic no-clobber on POSIX).
 * - If `link` is unsupported (SMB/exFAT/FUSE/cross-device), verifies `to` does
 *   not exist across NFC/NFD spellings, then falls back to `rename(from, to)`,
 *   and if `rename` hits `EXDEV`, falls back to exclusive `copyFile` + `unlink`.
 */
export async function placeNewFile(rootId: string, from: string, to: string): Promise<void> {
  const gate = fileGate();
  try {
    await gate.run(rootId, { op: 'link', from, to });
  } catch (err) {
    if (unanswered(err)) throw err;
    const code = errnoOf(err);
    if (code === 'EEXIST') throw new DestinationExistsError(to);
    if (await targetExists(rootId, to)) throw new DestinationExistsError(to);
    try {
      await renamePath(rootId, from, to);
      return;
    } catch (renameErr) {
      if (unanswered(renameErr)) throw renameErr;
      if (errnoOf(renameErr) !== 'EXDEV') throw renameErr;
      try {
        await gate.run(rootId, { op: 'copyFile', from, to, exclusive: true });
      } catch (copyErr) {
        if (unanswered(copyErr)) throw copyErr;
        if (errnoOf(copyErr) === 'EEXIST') throw new DestinationExistsError(to);
        throw copyErr;
      }
      await gate.run(rootId, { op: 'unlink', path: from });
      return;
    }
  }
  // cut off here: the file is at both names, never at neither
  await gate.run(rootId, { op: 'unlink', path: from });
}

/**
 * Publishes `from` at `to` while keeping `from` intact (used by files.split and
 * files.upgrade where staging/holding files stay recoverable until commit).
 * - If `to` already exists: succeeds when it is the same inode OR (for SMB copy
 *   fallback resume) has the same SHA-256 digest as `expectedDigest ?? from`.
 * - Otherwise tries `link(from, to)`; on SMB/exFAT/FUSE link-unsupported errors,
 *   falls back to exclusive `copyFile(from, to, { exclusive: true })`.
 */
export async function linkOrCopyNew(
  rootId: string,
  from: string,
  to: string,
  expectedDigest?: string,
): Promise<void> {
  const gate = fileGate();
  const existing = await fileStat(rootId, to);
  if (existing) {
    const srcStat = await fileStat(rootId, from);
    if (sameFile(existing, srcStat)) return;
    const want = expectedDigest ?? (srcStat ? await fileDigest(rootId, from) : null);
    if (want && (await fileDigest(rootId, to)) === want) return;
    throw new DestinationExistsError(to);
  }
  try {
    await gate.run(rootId, { op: 'link', from, to });
  } catch (err) {
    if (unanswered(err)) throw err;
    const code = errnoOf(err);
    if (code === 'EEXIST') throw new DestinationExistsError(to);
    if (!code || !LINK_UNSUPPORTED_CODES.has(code)) throw err;
    if (await targetExists(rootId, to)) throw new DestinationExistsError(to);
    try {
      await gate.run(rootId, { op: 'copyFile', from, to, exclusive: true });
    } catch (copyErr) {
      if (unanswered(copyErr)) throw copyErr;
      if (errnoOf(copyErr) === 'EEXIST') throw new DestinationExistsError(to);
      throw copyErr;
    }
  }
}
