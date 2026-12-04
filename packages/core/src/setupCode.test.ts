import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SETUP_CODE_FILE,
  clearSetupCode,
  ensureSetupCode,
  ensureSetupCodeUnserialized,
  formatSetupCode,
  readSetupCode,
  setupCodeMatches,
} from './setupCode.js';

describe('setup code file', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tagave-setup-code-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is 8 characters from the unambiguous alphabet, stored with mode 600', async () => {
    const code = await ensureSetupCode(dir);
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    expect((await readFile(join(dir, SETUP_CODE_FILE), 'utf8')).trim()).toBe(code);
    expect((await stat(join(dir, SETUP_CODE_FILE))).mode & 0o777).toBe(0o600);
  });

  it('keeps the same code across calls', async () => {
    const code = await ensureSetupCode(dir);
    expect(await ensureSetupCode(dir)).toBe(code);
    expect(await readSetupCode(dir)).toBe(code);
  });

  it('keeps a valid code already in the file', async () => {
    await writeFile(join(dir, SETUP_CODE_FILE), 'abcd-efgh\n', { mode: 0o600 });
    expect(await ensureSetupCode(dir)).toBe('ABCDEFGH');
    expect(await readFile(join(dir, SETUP_CODE_FILE), 'utf8')).toBe('abcd-efgh\n');
  });

  it('replaces a file that holds something other than a code', async () => {
    await writeFile(join(dir, SETUP_CODE_FILE), 'not a code\n', { mode: 0o644 });
    const code = await ensureSetupCode(dir);
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    expect(await readSetupCode(dir)).toBe(code);
    expect((await stat(join(dir, SETUP_CODE_FILE))).mode & 0o777).toBe(0o600);
  });

  it('concurrent calls that all find no code agree on one code and keep it in the file', async () => {
    const codes = await Promise.all(Array.from({ length: 20 }, () => ensureSetupCode(dir)));
    expect(new Set(codes).size).toBe(1);
    expect(await readSetupCode(dir)).toBe(codes[0]);
  });

  it('without the in-process queue, concurrent callers still never remove the winner', async () => {
    for (let round = 0; round < 10; round++) {
      await clearSetupCode(dir);
      const codes = await Promise.all(Array.from({ length: 12 }, () => ensureSetupCodeUnserialized(dir)));
      expect(new Set(codes).size, `round ${round}`).toBe(1);
      expect(await readSetupCode(dir)).toBe(codes[0]);
    }
    // the same, starting from a file that holds something else
    for (let round = 0; round < 10; round++) {
      await writeFile(join(dir, SETUP_CODE_FILE), 'junk\n', { mode: 0o600 });
      const codes = await Promise.all(Array.from({ length: 12 }, () => ensureSetupCodeUnserialized(dir)));
      expect(new Set(codes).size, `junk round ${round}`).toBe(1);
      expect(await readSetupCode(dir)).toBe(codes[0]);
    }
    // no temp files left behind
    expect(await readdir(dir)).toEqual([SETUP_CODE_FILE]);
  });

  it('creates the cache folder when missing', async () => {
    const nested = join(dir, 'a', 'b');
    const code = await ensureSetupCode(nested);
    expect(await readSetupCode(nested)).toBe(code);
  });

  it('reads null when there is no code, and after clearing', async () => {
    expect(await readSetupCode(dir)).toBeNull();
    await ensureSetupCode(dir);
    await clearSetupCode(dir);
    expect(await readSetupCode(dir)).toBeNull();
    await clearSetupCode(dir); // no file: no error
  });

  it('accepts abcd-efgh for a stored ABCDEFGH', async () => {
    await writeFile(join(dir, SETUP_CODE_FILE), 'ABCDEFGH\n', { mode: 0o600 });
    expect(await setupCodeMatches(dir, 'abcd-efgh')).toBe(true);
    expect(await setupCodeMatches(dir, ' ABCD EFGH ')).toBe(true);
  });

  it('rejects a wrong code, an empty one, and any code when none is pending', async () => {
    await writeFile(join(dir, SETUP_CODE_FILE), 'ABCDEFGH\n', { mode: 0o600 });
    expect(await setupCodeMatches(dir, 'ABCDEFGJ')).toBe(false);
    expect(await setupCodeMatches(dir, 'ABCDEFG')).toBe(false);
    expect(await setupCodeMatches(dir, '')).toBe(false);
    await clearSetupCode(dir);
    expect(await setupCodeMatches(dir, 'ABCDEFGH')).toBe(false);
  });

  it('formats as XXXX-XXXX', () => {
    expect(formatSetupCode('ABCDEFGH')).toBe('ABCD-EFGH');
  });
});
