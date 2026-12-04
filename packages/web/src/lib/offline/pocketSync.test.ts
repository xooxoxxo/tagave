import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
  POCKET_BUCKET_COUNT,
  POCKET_MAX_BUCKETS_PER_REQUEST,
  type PocketBucket,
  type PocketBucketsResponse,
  type PocketManifest,
} from '@tagave/shared';
import { openPocket, type PocketDb } from './pocketDb';
import { pocketSession } from './pocketSession';
import { forgetPocket, getPocketStatus, pocketEnabled, pocketFetch, startPocketSync, syncPocket, type PocketGet } from './pocketSync';
import { pocketChanged } from './pocketChanged';
import { pocketHasRows } from './pocketAnswer';

vi.stubGlobal('IDBKeyRange', IDBKeyRange);

const LIB = 'lib-1';
const USER = 'user-1';
const BASE = `/libraries/${LIB}/pocket-index`;

function hex(n: number): string {
  return n.toString(16).padStart(2, '0');
}

function manifest(version: string, hashes: (n: number) => string): PocketManifest {
  return {
    userId: USER, // PocketManifest contract field (r1): fixture value only, no behaviour yet
    version,
    generatedAt: '2026-12-03T10:00:00.000Z',
    counts: { albums: 3, physical: 2, wantlist: 1 },
    buckets: Array.from({ length: POCKET_BUCKET_COUNT }, (_, n) => hashes(n)),
  };
}

function bucket(n: number, hash: string): PocketBucket {
  const id = `${hex(n)}000000-0000-4000-8000-000000000000`;
  return { bucket: n, hash, albums: hash ? [[id, `Album ${n}`, 'Artist', 2000, null, 'FLAC', null]] : [], physical: [], wantlist: [] };
}

/** A fake server: the manifest, its buckets, and every call made. */
function server(m: PocketManifest, opts: { failCall?: number } = {}) {
  const calls: Array<{ path: string; etag: string | undefined; buckets: number[] | undefined }> = [];
  const get: PocketGet = async <T,>(path: string, init?: { etag?: string }) => {
    const q = path.split('?buckets=')[1];
    const buckets = q ? q.split(',').map((h) => Number.parseInt(h, 16)) : undefined;
    calls.push({ path, etag: init?.etag, buckets });
    if (opts.failCall === calls.length) throw new TypeError('Failed to fetch');
    if (!buckets) {
      if (init?.etag === m.version) return { status: 304 };
      return { status: 200, body: m as T, etag: m.version };
    }
    const body: PocketBucketsResponse = { userId: m.userId, version: m.version, buckets: buckets.map((n) => bucket(n, m.buckets[n]!)) };
    return { status: 200, body: body as T };
  };
  return { get, calls };
}

let db: PocketDb;
beforeEach(async () => {
  // again each test: unstubAllGlobals (pocketFetch, forgetPocket) takes it away
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  db = await openPocket(new IDBFactory());
});

describe('syncPocket', () => {
  it('asks nothing more when the manifest is unchanged (304)', async () => {
    const m = manifest('v1', (n) => (n < 3 ? `h${n}` : ''));
    await syncPocket({ libraryId: LIB, userId: USER, get: server(m).get, db });
    const s = server(m);
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).resolves.toBe('unchanged');
    expect(s.calls).toEqual([{ path: BASE, etag: 'v1', buckets: undefined }]);
  });

  it('fetches only buckets whose hash differs, 64 at most per request', async () => {
    const m = manifest('v1', (n) => (n < 130 ? `h${n}` : ''));
    const s = server(m);
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).resolves.toBe('synced');
    expect(s.calls[0]).toEqual({ path: BASE, etag: undefined, buckets: undefined });
    expect(s.calls.slice(1).map((c) => c.buckets!.length)).toEqual([64, 64, 2]);
    expect(Math.max(...s.calls.slice(1).map((c) => c.buckets!.length))).toBeLessThanOrEqual(POCKET_MAX_BUCKETS_PER_REQUEST);
    expect(s.calls.slice(1).flatMap((c) => c.buckets)).toEqual(Array.from({ length: 130 }, (_, n) => n));
    const meta = await db.meta(LIB);
    expect(meta).toMatchObject({ version: 'v1', userId: USER, counts: m.counts });

    // one bucket changes, one empties: both are fetched (the emptied one so its rows go)
    const next = manifest('v2', (n) => (n === 5 ? 'h5b' : n === 7 ? '' : n < 130 ? `h${n}` : ''));
    const s2 = server(next);
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s2.get, db })).resolves.toBe('synced');
    expect(s2.calls.map((c) => c.buckets)).toEqual([undefined, [5, 7]]);
    expect(s2.calls[1]!.path).toBe(`${BASE}?buckets=05,07`);
    expect((await db.search(LIB, 'album 7', 1000)).filter((r) => r.title === 'Album 7')).toEqual([]);
    expect((await db.search(LIB, 'album 5', 1000)).filter((r) => r.title === 'Album 5')).toHaveLength(1);
    expect((await db.meta(LIB))!.version).toBe('v2');
  });

  it('keeps what it got when a later chunk fails, and resumes next time', async () => {
    const m = manifest('v1', (n) => (n < 130 ? `h${n}` : ''));
    const failing = server(m, { failCall: 3 }); // manifest, chunk 1, chunk 2 throws
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: failing.get, db })).resolves.toBe('partial');
    expect(failing.calls).toHaveLength(3);
    expect((await db.search(LIB, 'album 10')).length).toBe(1);
    expect((await db.meta(LIB))!.version).toBe('');

    const s = server(m);
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).resolves.toBe('synced');
    expect(s.calls.slice(1).flatMap((c) => c.buckets)).toEqual(Array.from({ length: 66 }, (_, n) => n + 64));
    expect((await db.meta(LIB))!.version).toBe('v1');
  });

  it('records an empty library as synced, with nothing to fetch', async () => {
    const s = server(manifest('v0', () => ''));
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).resolves.toBe('synced');
    expect(s.calls).toHaveLength(1);
    expect((await db.meta(LIB))!.version).toBe('v0');
  });

  it('starts over for another user: their hashes are not trusted', async () => {
    const m = manifest('v1', (n) => (n < 2 ? `h${n}` : ''));
    await syncPocket({ libraryId: LIB, userId: USER, get: server(m).get, db });
    const s = server(m);
    await expect(syncPocket({ libraryId: LIB, userId: 'user-2', get: s.get, db })).resolves.toBe('synced');
    expect(s.calls.map((c) => c.buckets)).toEqual([undefined, [0, 1]]);
    expect(s.calls[0]!.etag).toBeUndefined();
  });
});

describe('pocketEnabled', () => {
  it('auto means on for an installed app or a touch screen', () => {
    expect(pocketEnabled('auto', { standalone: false, coarse: true })).toBe(true);
    expect(pocketEnabled('auto', { standalone: true, coarse: false })).toBe(true);
    expect(pocketEnabled('auto', { standalone: false, coarse: false })).toBe(false);
    expect(pocketEnabled('off', { standalone: true, coarse: true })).toBe(false);
    expect(pocketEnabled('on', { standalone: false, coarse: false })).toBe(true);
  });
});

describe('startPocketSync', () => {
  function harness(
    session: { userId: string; libraryId: string } | null,
    opts: {
      get?: PocketGet;
      controller?: () => boolean;
      online?: () => boolean;
      worker?: () => { postMessage: (message: unknown) => void } | null;
      workerEvents?: EventTarget;
    } = {},
  ) {
    const target = new EventTarget();
    const posted: unknown[] = [];
    const warmed: number[] = [];
    let current = session;
    const sessionListeners = new Set<() => void>();
    const m = manifest('v1', (n) => (n < 2 ? `h${n}` : ''));
    const s = server(m);
    const get: PocketGet = opts.get ?? s.get;
    let clock = 1_000_000;
    const stop = startPocketSync({
      session: () => current,
      onSessionChange: (cb) => { sessionListeners.add(cb); return () => sessionListeners.delete(cb); },
      enabled: () => true,
      online: opts.online ?? (() => true),
      visible: () => true,
      get,
      db: async () => db,
      worker: opts.worker ?? (() => (opts.controller?.() ?? true ? { postMessage: (msg: unknown) => posted.push(msg) } : null)),
      workerEvents: opts.workerEvents ?? null,
      now: () => clock,
      win: target,
      doc: target,
      warmScanner: () => { warmed.push(1); },
    });
    return {
      s, posted, warmed, target, stop,
      signIn(next: { userId: string; libraryId: string }) { current = next; sessionListeners.forEach((l) => l()); },
      advance(ms: number) { clock += ms; },
    };
  }
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('does nothing until signed in with a library, then syncs and warms the worker once', async () => {
    const h = harness(null);
    await settle();
    expect(h.s.calls).toEqual([]);
    h.signIn({ userId: USER, libraryId: LIB });
    await settle();
    expect(h.s.calls.length).toBeGreaterThan(0);
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.stop();
  });

  it('warms the scanner once, after a sync that worked', async () => {
    const h = harness({ userId: USER, libraryId: LIB });
    await settle();
    expect(h.warmed).toEqual([1]);
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.warmed).toEqual([1]);
    h.stop();
  });

  it('does not warm the scanner when the sync failed', async () => {
    const refusing: PocketGet = async () => { throw Object.assign(new Error('pocket index: 503'), { status: 503 }); };
    const h = harness({ userId: USER, libraryId: LIB }, { get: refusing });
    await settle();
    expect(h.warmed).toEqual([]);
    h.stop();
  });

  it('a server that says no is asked again only after 15 minutes', async () => {
    let calls = 0;
    const refusing: PocketGet = async () => { calls += 1; throw Object.assign(new Error('pocket index: 503'), { status: 503 }); };
    const h = harness({ userId: USER, libraryId: LIB }, { get: refusing });
    await settle();
    expect(calls).toBe(1);
    h.target.dispatchEvent(new Event('online'));
    h.target.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(calls).toBe(1);
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(calls).toBe(2);
    h.stop();
  });

  it('a sync cut off by the network tries again on online, not on a tab switch', async () => {
    let calls = 0;
    let up = true;
    const dropping: PocketGet = async () => { calls += 1; up = false; throw new TypeError('Failed to fetch'); };
    const h = harness({ userId: USER, libraryId: LIB }, { get: dropping, online: () => up });
    await settle();
    expect(calls).toBe(1);
    up = true;
    h.target.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(calls).toBe(1);
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(calls).toBe(2);
    h.stop();
  });

  it('warms the service worker only once one controls the page', async () => {
    let controlled = false;
    const h = harness({ userId: USER, libraryId: LIB }, { controller: () => controlled });
    await settle();
    expect(h.s.calls.length).toBeGreaterThan(0);
    expect(h.posted).toEqual([]);
    controlled = true;
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.stop();
  });

  it('warms the new worker at once after an app update (controllerchange)', async () => {
    const events = new EventTarget();
    const oldPosts: unknown[] = [];
    const newPosts: unknown[] = [];
    let active: unknown[] = oldPosts;
    const h = harness({ userId: USER, libraryId: LIB }, { worker: () => ({ postMessage: (m: unknown) => active.push(m) }), workerEvents: events });
    await settle();
    expect(oldPosts).toEqual([{ type: 'pocket-warm' }]);
    // the new worker takes over (and deletes the old cache): it is asked at once, no 15 minutes
    active = newPosts;
    events.dispatchEvent(new Event('controllerchange'));
    await settle();
    expect(newPosts).toEqual([{ type: 'pocket-warm' }]);
    h.stop();
    events.dispatchEvent(new Event('controllerchange'));
    await settle();
    expect(newPosts).toEqual([{ type: 'pocket-warm' }]);
  });

  it('warms the worker as soon as one first controls the page (first install)', async () => {
    const events = new EventTarget();
    let controlled = false;
    const h = harness({ userId: USER, libraryId: LIB }, { controller: () => controlled, workerEvents: events });
    await settle();
    expect(h.posted).toEqual([]);
    controlled = true;
    events.dispatchEvent(new Event('controllerchange'));
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.stop();
  });

  it('another person signed in: the previous person\'s copy goes before anything else, even when the sync fails', async () => {
    const coded = (n: number): PocketBucket => ({
      bucket: n, hash: `h${n}`, physical: [], wantlist: [],
      albums: [[`${hex(n)}000000-0000-4000-8000-000000000000`, 'Kid A', 'Radiohead', 2000, null, 'FLAC', '0724384960650']],
    });
    const m = manifest('v1', (n) => (n === 0 ? 'h0' : ''));
    await db.applyBuckets(LIB, USER, [coded(0)], m);
    expect(await db.findByBarcode(LIB, '0724384960650')).toHaveLength(1);
    const refusing: PocketGet = async () => { throw Object.assign(new Error('pocket index: 503'), { status: 503 }); };
    const h = harness({ userId: 'user-2', libraryId: LIB }, { get: refusing });
    await settle();
    expect(await db.meta(LIB)).toBeNull();
    expect(await db.search(LIB, 'kid a')).toEqual([]);
    expect(await db.list(LIB, 'album')).toEqual([]);
    expect(await db.findByBarcode(LIB, '0724384960650')).toEqual([]);
    expect(getPocketStatus()).toMatchObject({ syncedAt: null, counts: null, userId: null });
    expect(pocketHasRows(getPocketStatus())).toBe(false);
    h.stop();
  });

  it('a change made here syncs at once, not after 15 minutes', async () => {
    const h = harness({ userId: USER, libraryId: LIB });
    await settle();
    const first = h.s.calls.length;
    pocketChanged();
    await settle();
    expect(h.s.calls.length).toBe(first + 1);
    h.stop();
    pocketChanged();
    await settle();
    expect(h.s.calls.length).toBe(first + 1);
  });

  it('a change made while offline waits for the network', async () => {
    let up = true;
    const h = harness({ userId: USER, libraryId: LIB }, { online: () => up });
    await settle();
    const first = h.s.calls.length;
    up = false;
    pocketChanged();
    await settle();
    expect(h.s.calls.length).toBe(first);
    up = true;
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.s.calls.length).toBe(first + 1);
    h.stop();
  });

  it('syncs again on online or visible at most once per 15 minutes', async () => {
    const h = harness({ userId: USER, libraryId: LIB });
    await settle();
    const first = h.s.calls.length;
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.s.calls.length).toBe(first);
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(h.s.calls.length).toBe(first + 1); // the manifest, answered 304
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.stop();
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.s.calls.length).toBe(first + 1);
  });
});

describe('pocketFetch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the version quoted as If-None-Match and reads a 304 and the ETag back', async () => {
    const seen: Array<{ url: string; inm: string | null; credentials: RequestCredentials | undefined }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, inm: new Headers(init.headers).get('If-None-Match'), credentials: init.credentials });
      return seen.length === 1
        ? new Response(null, { status: 304, headers: { ETag: '"v1"' } })
        : new Response(JSON.stringify({ version: 'v2' }), { status: 200, headers: { ETag: '"v2"', 'content-type': 'application/json' } });
    }));
    await expect(pocketFetch(BASE, { etag: 'v1' })).resolves.toEqual({ status: 304, etag: 'v1' });
    await expect(pocketFetch(BASE)).resolves.toEqual({ status: 200, body: { version: 'v2' }, etag: 'v2' });
    expect(seen).toEqual([
      { url: `/api/v1${BASE}`, inm: '"v1"', credentials: 'include' },
      { url: `/api/v1${BASE}`, inm: null, credentials: 'include' },
    ]);
  });

  it('throws on an error answer, with its status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
    await expect(pocketFetch(BASE)).rejects.toMatchObject({ status: 403 });
  });
});

describe('forgetPocket', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves nothing of the library: the last-library note, the status, the database', async () => {
    const store = new Map<string, string>([['tagave-pocket', JSON.stringify({ libraryId: LIB, checkedAt: null })]]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    const target = new EventTarget();
    const stop = startPocketSync({
      session: () => ({ userId: USER, libraryId: LIB }),
      onSessionChange: () => () => undefined,
      enabled: () => true,
      online: () => true,
      visible: () => true,
      get: server(manifest('v1', (n) => (n < 2 ? `h${n}` : ''))).get,
      user: () => ({ id: USER, email: 'a@example.test', displayName: 'A', role: 'owner', createdAt: '2026-01-01T00:00:00.000Z' }),
      db: () => openPocket(factory),
      worker: () => null,
      now: () => Date.now(),
      win: target,
      doc: target,
    });
    await new Promise((r) => setTimeout(r, 50));
    stop();
    expect(getPocketStatus()).toMatchObject({ libraryId: LIB, counts: { albums: 3, physical: 2, wantlist: 1 } });
    expect(getPocketStatus().syncedAt).not.toBeNull();
    // the person the copy belongs to is remembered for an offline /auth/me
    expect(pocketSession()?.id).toBe(USER);

    await forgetPocket();
    expect(store.has('tagave-pocket')).toBe(false);
    expect(pocketSession()).toBeNull();
    expect(getPocketStatus()).toMatchObject({ libraryId: null, syncedAt: null, counts: null, syncing: false });
    expect(await (await openPocket(factory)).meta(LIB)).toBeNull();
  });
});
