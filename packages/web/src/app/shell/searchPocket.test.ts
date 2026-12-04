import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, onlineManager } from '@tanstack/react-query';
import type { PocketRow } from '../../lib/offline/pocketDb';
import { evictStalePocketSearches, pocketRowsShown, searchQuery, type SearchQueryArgs } from './searchPocket';

const row = (id: string, kind: PocketRow['kind']): PocketRow => ({
  key: `l1:${id}`, libraryId: 'l1', id, kind, bucket: 0, title: 'Kid A', artist: 'Radiohead', year: null, releaseGroupId: null,
  quality: null, formatLabel: null, shelfLocation: null, barcode: null, lookup: [], hasLocal: false, search: 'kid a radiohead',
});

const ARGS: SearchQueryArgs = {
  libraryId: 'l1', pocketLib: 'l1', words: 'kid a', kind: undefined, hasIndex: true, reachable: false,
  owner: 'u1', snapshot: 'u1:2026-12-03T10:00:00.000Z:v1',
};

describe('pocket search: the query', () => {
  afterEach(() => { onlineManager.setOnline(true); });

  it('runs from the pocket when the open tab went offline in place (no reload)', async () => {
    onlineManager.setOnline(false);
    const client = new QueryClient();
    const rows = [row('p1', 'physical')];
    const get = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const result = await Promise.race([
      client.fetchQuery(searchQuery(client, ARGS, { get, pocket: async () => rows })),
      new Promise<'paused'>((r) => setTimeout(() => r('paused'), 300)),
    ]);
    expect(result).toEqual({ pocket: rows });
    expect(get).not.toHaveBeenCalled();
  });

  it("keys a pocket answer by the copy's owner and snapshot: a new person or a resync reads again", () => {
    const client = new QueryClient();
    const key = searchQuery(client, ARGS).queryKey;
    expect(searchQuery(client, { ...ARGS, owner: 'u2' }).queryKey).not.toEqual(key);
    expect(searchQuery(client, { ...ARGS, snapshot: 'u1:2026-12-03T11:00:00.000Z:v2' }).queryKey).not.toEqual(key);
    expect(searchQuery(client, { ...ARGS }).queryKey).toEqual(key);
  });

  it('drops pocket answers of the previous owner or snapshot from the cache', async () => {
    const client = new QueryClient();
    const rows = [row('p1', 'physical')];
    await client.fetchQuery(searchQuery(client, ARGS, { pocket: async () => rows }));
    expect(client.getQueryData(searchQuery(client, ARGS).queryKey)).toBeTruthy();
    evictStalePocketSearches(client, 'u1', ARGS.snapshot);
    expect(client.getQueryData(searchQuery(client, ARGS).queryKey)).toBeTruthy();
    evictStalePocketSearches(client, 'u2', 'u2:2026-12-03T12:00:00.000Z:v9'); // another person signed in here
    expect(client.getQueryData(searchQuery(client, ARGS).queryKey)).toBeUndefined();
  });
});

describe('pocket search: which rows show', () => {
  const rows = [row('a1', 'album'), row('p1', 'physical'), row('w1', 'want')];

  it('shows records with no chip, or an album chip', () => {
    expect(pocketRowsShown({ act: null, scope: null }, rows)).toHaveLength(3);
    expect(pocketRowsShown({ act: null, scope: 'album' }, rows)).toHaveLength(3);
  });

  it('shows none for a kind records are not (songs, artists, labels)', () => {
    for (const scope of ['song', 'artist', 'label', 'credit'] as const) {
      expect(pocketRowsShown({ act: null, scope }, rows)).toEqual([]);
    }
  });

  it('shows none with an action: a pocket row cannot be played or queued', () => {
    for (const act of ['play', 'queue', 'shuffle'] as const) expect(pocketRowsShown({ act, scope: null }, rows)).toEqual([]);
  });
});
