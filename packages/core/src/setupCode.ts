/**
 * The setup code: a one-time code in CACHE_DIR that a fresh install asks for
 * before it creates the owner from a public address or through a proxy, so a
 * stranger who finds the install first cannot claim it. The api writes it at
 * start while there is no owner and logs it once; `tagave-doctor setup-code`
 * prints it; the api removes it once the owner exists.
 *
 * Stored uppercase without the dash (mode 600), shown as XXXX-XXXX. The
 * alphabet leaves out I, L, O, 0 and 1, which read alike.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const SETUP_CODE_FILE = 'setup-code';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LENGTH = 8;
const VALID = new RegExp(`^[${ALPHABET}]{${LENGTH}}$`);

/** Uppercase, without spaces or dashes: the form the file stores. */
function normalize(code: string): string {
  return code.replace(/[\s-]+/g, '').toUpperCase();
}

function newCode(): string {
  let code = '';
  for (let i = 0; i < LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** `ABCDEFGH` → `ABCD-EFGH`. */
export function formatSetupCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The pending code, or null when there is none (or the file holds something else). */
export async function readSetupCode(cacheDir: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(join(cacheDir, SETUP_CODE_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const code = normalize(raw);
  return VALID.test(code) ? code : null;
}

const running = new Map<string, Promise<string>>();

/**
 * Creates the code if none is pending and returns it. A valid code already
 * there is kept. Calls in this process for the same folder share one run, and
 * the file is published whole (written aside, then hard-linked into place), so
 * a concurrent caller never sees a half-written file or removes a code another
 * caller just wrote.
 */
export function ensureSetupCode(cacheDir: string): Promise<string> {
  const key = resolve(cacheDir);
  const current = running.get(key);
  if (current) return current;
  const run = ensureSetupCodeUnserialized(cacheDir).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}

/** @internal The cross-process part of ensureSetupCode, without the in-process queue (exported for tests). */
export async function ensureSetupCodeUnserialized(cacheDir: string): Promise<string> {
  const path = join(cacheDir, SETUP_CODE_FILE);
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await readSetupCode(cacheDir);
    if (existing) return existing;
    await mkdir(cacheDir, { recursive: true });
    const published = await publish(cacheDir, path, `${newCode()}\n`);
    // Whether this call or another one won, the file now holds the code to use.
    const now = await readSetupCode(cacheDir);
    if (now) return now;
    // The file holds something other than a code: set it aside and try again.
    if (!published) await removeUnlessCode(cacheDir, path);
  }
  throw new Error(`Could not write the setup code to ${path}`);
}

/** Puts the complete file in place unless one is there. False when a file was already there. */
async function publish(cacheDir: string, path: string, text: string): Promise<boolean> {
  const tmp = join(cacheDir, `.${SETUP_CODE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}`);
  await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
  try {
    await link(tmp, path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // A filesystem without hard links: create the file exclusively instead.
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw err;
    try {
      await writeFile(path, text, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (inner) {
      if ((inner as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw inner;
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Removes a file that does not hold a code. It is moved aside first and read
 * there, so a valid code another caller published meanwhile is put back
 * instead of being lost.
 */
async function removeUnlessCode(cacheDir: string, path: string): Promise<void> {
  const aside = join(cacheDir, `.${SETUP_CODE_FILE}.old.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    await rename(path, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  try {
    const raw = await readFile(aside, 'utf8').catch(() => '');
    if (VALID.test(normalize(raw))) {
      await link(aside, path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    }
  } finally {
    await rm(aside, { force: true });
  }
}

export async function clearSetupCode(cacheDir: string): Promise<void> {
  await rm(join(cacheDir, SETUP_CODE_FILE), { force: true });
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant time; ignores case, spaces and dashes. False when no code is pending. */
export async function setupCodeMatches(cacheDir: string, given: string): Promise<boolean> {
  const stored = await readSetupCode(cacheDir);
  const typed = normalize(given);
  // Compare digests so the time does not depend on where (or whether) the lengths differ.
  const same = timingSafeEqual(digest(typed), digest(stored ?? ''));
  return stored !== null && typed.length > 0 && same;
}
