/**
 * Unit tests verifying walk.ts propagates DB batch flush errors instead of
 * swallowing them silently (B-03).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { walkTree } from './walk.js';

describe('walkTree flush error propagation (B-03)', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('rethrows a DB batch flush failure instead of resolving and letting finishWalk mark files missing', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tagave-walk-flush-'));
    await writeFile(path.join(dir, 'track1.flac'), 'fake-audio-1');
    await writeFile(path.join(dir, 'track2.flac'), 'fake-audio-2');

    // Minimal fake WorkerContext where initial SELECTs succeed and batch INSERT into files rejects
    const mockSql = (async (strings: TemplateStringsArray) => {
      const q = strings.join(' ');
      if (q.includes('select now()')) return [{ now: new Date() }];
      if (q.includes('select count(*)::int as n')) return [{ n: 0 }];
      if (q.includes('select l.settings->')) return [];
      if (q.includes('insert into files')) throw new Error('simulated PG deadlock on flush');
      return [];
    }) as any;

    const emptyChain = {
      from: () => ({
        where: async () => [],
      }),
    };
    const mockDb = {
      select: () => emptyChain,
    } as any;

    const ctx = {
      db: mockDb,
      sql: mockSql,
      boss: {} as any,
      logger: pino({ level: 'silent' }),
    };

    await expect(
      walkTree(
        ctx,
        { id: '00000000-0000-0000-0000-000000000001', libraryId: '00000000-0000-0000-0000-000000000002', path: dir },
        { mode: 'full' },
      ),
    ).rejects.toThrow(/simulated PG deadlock on flush/);
  });
});
