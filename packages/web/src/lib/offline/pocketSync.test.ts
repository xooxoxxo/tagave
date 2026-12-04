import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
  POCKET_BUCKET_COUNT,
  POCKET_MAX_BUCKETS_PER_REQUEST,
  type PocketBucket,
  type PocketBucketsResponse,
  type PocketManifest,
} from '@tagave/shared';
import { connectPocket, openPocket, type PocketDb } from './pocketDb';
import { pocketSession, rememberPocketSession } from './pocketSession';
import { forgetPocket, getPocketStatus, pocketEnabled, pocketFetch, startPocketSync, syncPocket, turnPocketOff, type PocketGet } from './pocketSync';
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
    userId: USER,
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
function server(
  m: PocketManifest,
  opts: {
    failCall?: number;
    /** the snapshot buckets are cut from, at call n (default: m) */
    bucketsFrom?: (call: number) => PocketManifest;
    /** the manifest answered at call n (default: m) */
    manifestAt?: (call: number) => PocketManifest;
    bucketUserId?: string;
  } = {},
) {
  const calls: Array<{ path: string; etag: string | undefined; buckets: number[] | undefined }> = [];
  const get: PocketGet = async <T,>(path: string, init?: { etag?: string }) => {
    const q = path.split('?buckets=')[1];
    const buckets = q ? q.split(',').map((h) => Number.parseInt(h, 16)) : undefined;
    calls.push({ path, etag: init?.etag, buckets });
    if (opts.failCall === calls.length) throw new TypeError('Failed to fetch');
    if (!buckets) {
      const now = opts.manifestAt?.(calls.length) ?? m;
      if (init?.etag === now.version) return { status: 304 };
      return { status: 200, body: now as T, etag: now.version };
    }
    const from = opts.bucketsFrom?.(calls.length) ?? m;
    const body: PocketBucketsResponse = {
      userId: opts.bucketUserId ?? from.userId, version: from.version, buckets: buckets.map((n) => bucket(n, from.buckets[n]!)),
    };
    return { status: 200, body: body as T };
  };
  return { get, calls };
}

let db: PocketDb;
let factory: IDBFactory;
beforeEach(async () => {
  // again each test: unstubAllGlobals (pocketFetch, forgetPocket) takes it away
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  factory = new IDBFactory();
  db = await openPocket(factory);
});

/** localStorage for the module's notes (the last library, the remembered person), and the tab's IndexedDB. */
function browserStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  vi.stubGlobal('indexedDB', factory);
  return store;
}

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
    expect((await db.search(LIB, USER, 'album 7', 1000)).filter((r) => r.title === 'Album 7')).toEqual([]);
    expect((await db.search(LIB, USER, 'album 5', 1000)).filter((r) => r.title === 'Album 5')).toHaveLength(1);
    expect((await db.meta(LIB))!.version).toBe('v2');
  });

  it('keeps what it got when a later chunk fails, and resumes next time', async () => {
    const m = manifest('v1', (n) => (n < 130 ? `h${n}` : ''));
    const failing = server(m, { failCall: 3 }); // manifest, chunk 1, chunk 2 throws
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: failing.get, db })).resolves.toBe('partial');
    expect(failing.calls).toHaveLength(3);
    expect((await db.search(LIB, USER, 'album 10')).length).toBe(1);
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

  it('writes nothing from a manifest computed for another account', async () => {
    const s = server({ ...manifest('v1', (n) => (n < 2 ? `h${n}` : '')), userId: 'user-2' });
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).rejects.toThrow(/another account/);
    expect(s.calls).toHaveLength(1);
    expect(await db.meta(LIB)).toBeNull();
  });

  it('writes nothing from buckets computed for another account', async () => {
    const s = server(manifest('v1', (n) => (n < 2 ? `h${n}` : '')), { bucketUserId: 'user-2' });
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).rejects.toThrow(/another account/);
    expect(await db.meta(LIB)).toBeNull();
    expect(await db.list(LIB, USER, 'album')).toEqual([]);
  });

  it('stores the copy under the account the server names', async () => {
    const s = server(manifest('v1', (n) => (n < 2 ? `h${n}` : '')));
    await syncPocket({ libraryId: LIB, userId: USER, get: s.get, db });
    expect((await db.meta(LIB))!.userId).toBe(USER);
  });

  it('fetches a fresh manifest when the buckets come from a newer snapshot, and only then says synced', async () => {
    const v1 = manifest('v1', (n) => (n < 2 ? `h${n}` : ''));
    const v2 = manifest('v2', (n) => (n < 2 ? `h${n}b` : ''));
    // a write lands between the manifest and its buckets: they are cut from v2
    const s = server(v1, { bucketsFrom: () => v2, manifestAt: (call) => (call === 1 ? v1 : v2) });
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).resolves.toBe('synced');
    expect(s.calls.map((c) => c.buckets)).toEqual([undefined, [0, 1], undefined, [0, 1]]);
    expect(s.calls[2]!.etag).toBeUndefined();
    expect((await db.meta(LIB))!).toMatchObject({ version: 'v2', complete: true });
  });

  it('says partial when the snapshot keeps moving after two fresh manifests', async () => {
    const v1 = manifest('v1', (n) => (n < 2 ? `h${n}` : ''));
    let k = 0;
    const s = server(v1, {
      manifestAt: () => manifest(`m${++k}`, (n) => (n < 2 ? `h${n}-${k}` : '')),
      bucketsFrom: () => manifest('moving', (n) => (n < 2 ? `x${n}` : '')),
    });
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: s.get, db })).resolves.toBe('partial');
    expect(s.calls.filter((c) => !c.buckets)).toHaveLength(3);
    const meta = await db.meta(LIB);
    expect(meta?.complete ?? false).toBe(false);
  });

  it('asks without an ETag after a partial update, so a server back on the old version still fills the gap', async () => {
    const v1 = manifest('v1', (n) => (n < 130 ? `h${n}` : ''));
    await syncPocket({ libraryId: LIB, userId: USER, get: server(v1).get, db });
    const v2 = manifest('v2', (n) => (n < 130 ? `h${n}b` : ''));
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: server(v2, { failCall: 3 }).get, db })).resolves.toBe('partial');
    // the server reverts to v1: a 304 would keep the mixed rows for good
    const back = server(v1);
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: back.get, db })).resolves.toBe('synced');
    expect(back.calls[0]!.etag).toBeUndefined();
    expect(back.calls.slice(1).flatMap((c) => c.buckets)).toEqual(Array.from({ length: 64 }, (_, n) => n));
    expect((await db.meta(LIB))!).toMatchObject({ version: 'v1', complete: true });
  });

  it('marks a complete copy incomplete as soon as the manifest differs, before any bucket comes, keeping its rows', async () => {
    const v1 = manifest('v1', (n) => (n < 2 ? `h${n}` : ''));
    await syncPocket({ libraryId: LIB, userId: USER, get: server(v1).get, db });
    expect((await db.meta(LIB))!).toMatchObject({ complete: true, version: 'v1' });
    const v2 = manifest('v2', (n) => (n === 0 ? 'h0b' : n < 2 ? `h${n}` : ''));
    // the first bucket request fails: no bucket is applied
    await expect(syncPocket({ libraryId: LIB, userId: USER, get: server(v2, { failCall: 2 }).get, db })).resolves.toBe('partial');
    expect((await db.meta(LIB))!).toMatchObject({ complete: false, version: '' });
    // what is stored still answers a positive match
    expect(await db.search(LIB, USER, 'album 0')).toHaveLength(1);
    expect(await db.search(LIB, USER, 'album 1')).toHaveLength(1);
  });

  it('starts over for another user: their hashes are not trusted', async () => {
    const m = manifest('v1', (n) => (n < 2 ? `h${n}` : ''));
    await syncPocket({ libraryId: LIB, userId: USER, get: server(m).get, db });
    const s = server({ ...m, userId: 'user-2' });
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
      onAccountMismatch?: () => void;
      onTabChange?: (cb: (libraryId: string | undefined) => void) => () => void;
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
      ...(opts.onAccountMismatch ? { onAccountMismatch: opts.onAccountMismatch } : {}),
      onTabChange: opts.onTabChange ?? (() => () => undefined),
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
    h.target.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.advance(15 * 60 * 1000);
    h.target.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.stop();
  });

  it('asks the worker to warm again on online: a warm cut off by the network is finished', async () => {
    const h = harness({ userId: USER, libraryId: LIB });
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }]);
    h.target.dispatchEvent(new Event('online')); // within 15 minutes: no sync, but the warm again
    await settle();
    expect(h.posted).toEqual([{ type: 'pocket-warm' }, { type: 'pocket-warm' }]);
    h.stop();
  });

  it('asks who is signed in again when the server answers for another account', async () => {
    const mismatches: number[] = [];
    const other = server({ ...manifest('v1', (n) => (n < 2 ? `h${n}` : '')), userId: 'user-2' });
    const h = harness({ userId: USER, libraryId: LIB }, { get: other.get, onAccountMismatch: () => mismatches.push(1) });
    await settle();
    expect(mismatches).toEqual([1]);
    expect(await db.meta(LIB)).toBeNull();
    h.stop();
  });

  it('reports a copy cut off part way as incomplete, and complete once whole', async () => {
    const m = manifest('v1', (n) => (n < 130 ? `h${n}` : ''));
    const failing = server(m, { failCall: 3 });
    const h = harness({ userId: USER, libraryId: LIB }, { get: failing.get });
    await settle();
    expect(getPocketStatus()).toMatchObject({ complete: false, userId: USER });
    expect(getPocketStatus().snapshot).toBeTruthy();
    const before = getPocketStatus().snapshot;
    h.stop();
    const whole = server(m);
    const h2 = harness({ userId: USER, libraryId: LIB }, { get: whole.get });
    await settle();
    expect(getPocketStatus()).toMatchObject({ complete: true });
    expect(getPocketStatus().snapshot).not.toBe(before);
    h2.stop();
  });

  it('asks no warm on online before any sync worked', async () => {
    const refusing: PocketGet = async () => { throw Object.assign(new Error('pocket index: 503'), { status: 503 }); };
    const h = harness({ userId: USER, libraryId: LIB }, { get: refusing });
    await settle();
    h.target.dispatchEvent(new Event('online'));
    await settle();
    expect(h.posted).toEqual([]);
    h.stop();
  });

  it('a session change during a download supersedes it: the new person is synced next', async () => {
    let who = USER;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const paths: Array<{ who: string; path: string }> = [];
    // the server answers for whoever the cookie names now
    const get: PocketGet = async <T,>(path: string, init?: { etag?: string }) => {
      const me = who;
      paths.push({ who: me, path });
      const m = { ...manifest(`v-${me}`, (n) => (n < 2 ? `h${n}-${me}` : '')), userId: me };
      if (!path.includes('?buckets=')) {
        if (me === USER) await gate; // the first person's download is slow
        if (init?.etag === m.version) return { status: 304 };
        return { status: 200, body: m as T, etag: m.version };
      }
      const nums = path.split('?buckets=')[1]!.split(',').map((x) => Number.parseInt(x, 16));
      return { status: 200, body: { userId: me, version: m.version, buckets: nums.map((n) => bucket(n, m.buckets[n]!)) } as T };
    };
    const h = harness({ userId: USER, libraryId: LIB }, { get });
    await settle();
    who = 'user-2';
    h.signIn({ userId: 'user-2', libraryId: LIB });
    release();
    await settle();
    await settle();
    expect(paths.some((p) => p.who === 'user-2')).toBe(true);
    expect((await db.meta(LIB))!).toMatchObject({ userId: 'user-2', complete: true });
    expect(getPocketStatus().userId).toBe('user-2');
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

  const coded = (n: number): PocketBucket => ({
    bucket: n, hash: `h${n}`, physical: [], wantlist: [],
    albums: [[`${hex(n)}000000-0000-4000-8000-000000000000`, 'Kid A', 'Radiohead', 2000, null, 'FLAC', '0724384960650']],
  });

  it("another person signed in: the previous person's copy is not read at once, but stays while the server has not confirmed who it is", async () => {
    browserStorage();
    const m = manifest('v1', (n) => (n === 0 ? 'h0' : ''));
    await db.applyBuckets(LIB, USER, [coded(0)], m);
    rememberPocketSession({ id: USER, role: 'owner', displayName: 'A' }, LIB);
    let fail: (err: unknown) => void = () => undefined;
    const hanging: PocketGet = () => new Promise((_, reject) => { fail = reject; });
    const h = harness({ userId: 'user-2', libraryId: LIB }, { get: hanging });
    await settle();
    // reads are blocked at once
    expect(getPocketStatus()).toMatchObject({ syncedAt: null, counts: null, userId: null });
    expect(pocketHasRows(getPocketStatus())).toBe(false);
    // the manifest fails: the copy and its remembered person are still there
    fail(Object.assign(new Error('pocket index: 503'), { status: 503 }));
    await settle();
    expect((await db.meta(LIB))!.userId).toBe(USER);
    expect(await db.findByBarcode(LIB, USER, '0724384960650')).toHaveLength(1);
    expect(pocketSession()?.id).toBe(USER);
    expect(pocketHasRows(getPocketStatus())).toBe(false);
    h.stop();
    vi.unstubAllGlobals();
  });

  it("a stale session (the server says the copy's own person is signed in): the copy stays", async () => {
    browserStorage();
    const m = manifest('v1', (n) => (n === 0 ? 'h0' : ''));
    await db.applyBuckets(LIB, USER, [coded(0)], m);
    const mismatches: number[] = [];
    // this tab still thinks user-2; the cookie is USER's
    const h = harness({ userId: 'user-2', libraryId: LIB }, { get: server(m).get, onAccountMismatch: () => mismatches.push(1) });
    await settle();
    expect(mismatches).toEqual([1]);
    expect((await db.meta(LIB))!.userId).toBe(USER);
    expect(await db.findByBarcode(LIB, USER, '0724384960650')).toHaveLength(1);
    h.stop();
    vi.unstubAllGlobals();
  });

  it("the server confirms the new person: the previous person's copy and remembered session go, then theirs is stored", async () => {
    browserStorage();
    await db.applyBuckets(LIB, USER, [coded(0)], manifest('v1', (n) => (n === 0 ? 'h0' : '')));
    await db.applyBuckets('lib-2', USER, [coded(0)], manifest('v1', (n) => (n === 0 ? 'h0' : '')));
    rememberPocketSession({ id: USER, role: 'owner', displayName: 'A' }, LIB);
    const theirs = server({ ...manifest('v9', (n) => (n < 2 ? `h${n}` : '')), userId: 'user-2' });
    const h = harness({ userId: 'user-2', libraryId: LIB }, { get: theirs.get });
    await settle();
    expect((await db.meta(LIB))!).toMatchObject({ userId: 'user-2', complete: true });
    expect(await db.meta('lib-2')).toBeNull();
    expect(await db.findByBarcode(LIB, 'user-2', '0724384960650')).toEqual([]);
    expect(pocketSession()).toBeNull();
    expect(getPocketStatus().userId).toBe('user-2');
    h.stop();
    vi.unstubAllGlobals();
  });

  it('turned off during a download: nothing more is written after the copy is cleared', async () => {
    browserStorage();
    const m = manifest('v1', (n) => (n < 130 ? `h${n}` : ''));
    const base = server(m);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    let bucketCalls = 0;
    const get: PocketGet = async (path, init) => {
      if (path.includes('?buckets=') && ++bucketCalls === 2) await gate;
      return base.get(path, init);
    };
    const writes: string[] = [];
    let off = false;
    const apply = db.applyBuckets.bind(db);
    db.applyBuckets = async (...args) => { writes.push(off ? 'after' : 'before'); return apply(...args); };
    const h = harness({ userId: USER, libraryId: LIB }, { get });
    await settle();
    expect(writes).toEqual(['before']);
    off = true;
    await turnPocketOff();
    release();
    await settle();
    expect(writes).toEqual(['before']);
    expect(await db.meta(LIB)).toBeNull();
    expect(await db.list(LIB, USER, 'album')).toEqual([]);
    h.stop();
    vi.unstubAllGlobals();
  });

  it("loads the saved status at start even when a sync has already begun and never answers", async () => {
    const store = browserStorage();
    await forgetPocket(); // a clean status (it closes the tab's connection: open it again)
    db = await openPocket(factory);
    await db.applyBuckets(LIB, USER, [coded(0)], manifest('v1', (n) => (n === 0 ? 'h0' : '')));
    store.set('tagave-pocket', JSON.stringify({ libraryId: LIB, checkedAt: null }));
    const never: PocketGet = () => new Promise(() => undefined);
    const h = harness({ userId: USER, libraryId: LIB }, { get: never });
    await settle();
    expect(getPocketStatus()).toMatchObject({ libraryId: LIB, userId: USER, complete: true });
    expect(getPocketStatus().syncedAt).not.toBeNull();
    h.stop();
    vi.unstubAllGlobals();
  });

  it("another tab replaced the copy: this tab's status follows its owner and snapshot", async () => {
    let tabChanged: (libraryId: string | undefined) => void = () => undefined;
    const h = harness({ userId: USER, libraryId: LIB }, { onTabChange: (cb) => { tabChanged = cb; return () => undefined; } });
    await settle();
    expect(getPocketStatus().userId).toBe(USER);
    const before = getPocketStatus().snapshot;
    const other = await connectPocket(factory);
    await other.applyBuckets(LIB, 'user-2', [coded(0)], { ...manifest('v7', (n) => (n === 0 ? 'h0' : '')), userId: 'user-2' });
    tabChanged(LIB);
    await settle();
    expect(getPocketStatus().userId).toBe('user-2');
    expect(getPocketStatus().snapshot).not.toBe(before);
    other.close();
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
    // the warm again on online (idempotent), none on a tab switch
    expect(h.posted).toEqual([{ type: 'pocket-warm' }, { type: 'pocket-warm' }]);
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
