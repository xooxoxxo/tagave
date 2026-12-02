/**
 * Single-flight coalescing tests for providerCache.cached() (O-11).
 */
import { describe, it, expect } from 'vitest';
import { cached } from './providerCache.js';

function makeMockSql() {
  const store = new Map<string, unknown>();
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(' ');
    if (text.includes('select payload from provider_cache')) {
      const key = `${String(values[0])}\0${String(values[1])}`;
      return store.has(key) ? [{ payload: store.get(key) }] : [];
    }
    if (text.includes('insert into provider_cache')) {
      const key = `${String(values[0])}\0${String(values[1])}`;
      store.set(key, JSON.parse(String(values[2])));
      return [];
    }
    return [];
  }) as any;
  return { sql, store };
}

describe('providerCache single-flight coalescing (O-11)', () => {
  it('coalesces concurrent misses onto a single upstream fn() call', async () => {
    const { sql } = makeMockSql();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const fn = async () => {
      calls++;
      await gate;
      return { id: 'rel-1', title: 'Kid A' };
    };

    const p1 = cached(sql, 'musicbrainz', 'v2:release:1', 3600, fn);
    const p2 = cached(sql, 'musicbrainz', 'v2:release:1', 3600, fn);
    const p3 = cached(sql, 'musicbrainz', 'v2:release:1', 3600, fn);

    // Let all three pass the initial SELECT before resolving the upstream call
    await new Promise((r) => setTimeout(r, 10));
    release();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(calls).toBe(1);
    expect(r1).toEqual({ id: 'rel-1', title: 'Kid A' });
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
  });

  it('cleans up inflight entry after failure so a retry runs fresh', async () => {
    const { sql } = makeMockSql();
    let calls = 0;
    const p1 = cached(sql, 'wikidata', 'v2:rg:fail', 3600, async () => {
      calls++;
      throw new Error('upstream 500');
    });
    await expect(p1).rejects.toThrow('upstream 500');

    const r2 = await cached(sql, 'wikidata', 'v2:rg:fail', 3600, async () => {
      calls++;
      return { qid: 'Q1' };
    });
    expect(calls).toBe(2);
    expect(r2).toEqual({ qid: 'Q1' });
  });
});
