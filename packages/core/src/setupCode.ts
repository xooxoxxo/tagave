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
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

/** Creates the code if none is pending and returns it. A valid code already there is kept. */
export async function ensureSetupCode(cacheDir: string): Promise<string> {
  const path = join(cacheDir, SETUP_CODE_FILE);
  const existing = await readSetupCode(cacheDir);
  if (existing) return existing;
  // A file that holds something other than a code is replaced; a missing one is written.
  if (await fileExists(path)) await rm(path, { force: true });
  await mkdir(cacheDir, { recursive: true });
  try {
    await writeFile(path, `${newCode()}\n`, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    // Another process wrote one first: use that one.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const code = await readSetupCode(cacheDir);
  if (!code) throw new Error(`Could not write the setup code to ${path}`);
  return code;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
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
