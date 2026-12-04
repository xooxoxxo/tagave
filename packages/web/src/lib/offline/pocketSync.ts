/**
 * The pocket index sync: keeps this device's copy of the library (pocketDb.ts)
 * in step with the server, so a phone in a record shop answers "do I own
 * this?" with no signal. The manifest lists a hash per bucket; only buckets
 * whose hash changed are fetched, at most POCKET_MAX_BUCKETS_PER_REQUEST a
 * request, each chunk stored as it arrives, so a sync cut off half way keeps
 * what it got and the next one fetches only the rest.
 *
 * startPocketSync() runs it app-wide: once signed in with a library, then on
 * `online` and on the tab coming back, at most once per 15 minutes, and at
 * once after a change made here (pocketChanged).
 * usePocketStatus() is what the offline status line reads.
 */
import { useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  POCKET_BUCKET_COUNT,
  POCKET_MAX_BUCKETS_PER_REQUEST,
  type Library,
  type PocketBucketsResponse,
  type PocketManifest,
  type SessionUser,
} from '@tagave/shared';
import { clearPocket, onPocketTabChange, openPocket, type PocketDb } from './pocketDb';
import { forgetPocketSession, rememberPocketSession } from './pocketSession';
import { onPocketChanged } from './pocketChanged';
import { nativeReadsEan13 } from './barcodeSupport';
import { readDisplayPrefs, subscribeDisplayPrefs, type PocketIndexPref } from '../prefs/displayPrefs';
import { queryClient } from '../api/query-client';
import { AUTH_QUERY_KEY } from '../auth/useAuth';
import { LIBRARIES_QUERY_KEY } from '../hooks/useLibrary';
import { musicLibraryId } from '../hooks/useCurrentLibrary';

/** A GET under /api/v1: the status, the JSON body (none on 304), the ETag without its quotes. */
export type PocketGet = <T>(path: string, init?: { etag?: string }) => Promise<{ status: number; body?: T; etag?: string }>;

export type PocketSyncResult = 'unchanged' | 'synced' | 'partial';

/** Fifteen minutes between syncs set off by `online` or the tab coming back. */
export const POCKET_SYNC_INTERVAL_MS = 15 * 60 * 1000;

/** 'auto' is on for an installed app (standalone) or a touch screen (coarse pointer). */
export function pocketEnabled(pref: PocketIndexPref, env: { standalone: boolean; coarse: boolean }): boolean {
  if (pref === 'auto') return env.standalone || env.coarse;
  return pref === 'on';
}

/** This device, for pocketEnabled. */
export function pocketEnv(): { standalone: boolean; coarse: boolean } {
  const matches = (q: string) => globalThis.matchMedia?.(q).matches ?? false;
  const iosStandalone = (globalThis.navigator as { standalone?: boolean } | undefined)?.standalone === true;
  return { standalone: matches('(display-mode: standalone)') || iosStandalone, coarse: matches('(pointer: coarse)') };
}

function bucketHex(n: number): string {
  return n.toString(16).padStart(2, '0');
}

/** A manifest or bucket answer computed for someone other than the session: nothing of it is stored. */
export class PocketAccountMismatch extends Error {
  constructor() {
    super('pocket index: an answer for another account');
    this.name = 'PocketAccountMismatch';
  }
}

/** How many fresh manifests one sync asks for when the snapshot moves under it. */
export const POCKET_MANIFEST_RETRIES = 2;

/**
 * One sync of one library. The stored version goes as If-None-Match (304:
 * 'unchanged'); a copy that matches no snapshot whole (a sync cut off) has
 * no version and sends none. Every bucket whose hash differs from the stored
 * one is fetched (an emptied bucket too: that is how its rows go) and applied
 * a chunk at a time. A chunk that throws ends the run as 'partial'; the
 * chunks before it stay. A failed manifest request throws.
 *
 * Every answer must name `userId` (the server's session): one for another
 * account throws PocketAccountMismatch before anything is written. Buckets
 * cut from another snapshot than the manifest asked from (a write landed
 * between the two requests) are not applied: a fresh manifest is asked, at
 * most POCKET_MANIFEST_RETRIES times, before the run says 'partial'.
 * `current` false (the session moved on, or the index was turned off) stops
 * it before the next write.
 *
 * A stored copy of someone else's is replaced only once a manifest has
 * confirmed this account (`replaceOther` runs then, before the first write):
 * a failed request leaves it as it is. A stored copy of this person's that
 * the manifest no longer matches is marked incomplete before any bucket is
 * asked, so a request that fails does not leave it claiming to be whole.
 */
export async function syncPocket(deps: {
  libraryId: string;
  userId: string;
  get: PocketGet;
  db: PocketDb;
  current?: () => boolean;
  replaceOther?: () => Promise<void>;
}): Promise<PocketSyncResult> {
  const { libraryId, userId, get, db } = deps;
  const current = deps.current ?? (() => true);
  const base = `/libraries/${encodeURIComponent(libraryId)}/pocket-index`;
  /** what is stored for this person (another's copy is not ours to trust: applyBuckets wipes it) */
  const stored = async () => {
    const meta = await db.meta(libraryId);
    return meta && meta.userId === userId ? meta : null;
  };

  const fetchManifest = async (etag: string | undefined): Promise<PocketManifest | 'unchanged'> => {
    const res = await get<PocketManifest>(base, etag ? { etag } : undefined);
    if (res.status === 304) return 'unchanged';
    const manifest = res.body;
    if (res.status !== 200 || !manifest || !Array.isArray(manifest.buckets) || manifest.buckets.length !== POCKET_BUCKET_COUNT) {
      throw new Error(`pocket manifest: unexpected answer ${res.status}`);
    }
    if (manifest.userId !== userId) throw new PocketAccountMismatch();
    return manifest;
  };

  const first = await fetchManifest((await stored())?.version || undefined);
  if (first === 'unchanged') return 'unchanged';
  let manifest = first;

  // the server confirmed who this is: another person's copy may go now
  const before = await db.meta(libraryId);
  if (before && before.userId !== userId) {
    if (!current()) return 'partial';
    await deps.replaceOther?.();
  }

  for (let attempt = 0; ; attempt += 1) {
    if (!current()) return 'partial';
    const hashes = (await stored())?.hashes ?? [];
    const changed: number[] = [];
    manifest.buckets.forEach((hash, n) => {
      if ((hashes[n] ?? '') !== hash) changed.push(n);
    });

    // nothing to fetch (an empty library, or only the version moved): record the manifest
    if (changed.length === 0) {
      if (!current()) return 'partial';
      await db.applyBuckets(libraryId, manifest.userId, [], manifest);
      return 'synced';
    }

    // known out of date: no longer whole (its rows still answer what they hold)
    if (!current()) return 'partial';
    await db.markIncomplete(libraryId, userId);

    let moved = false;
    for (let i = 0; i < changed.length && !moved; i += POCKET_MAX_BUCKETS_PER_REQUEST) {
      const chunk = changed.slice(i, i + POCKET_MAX_BUCKETS_PER_REQUEST);
      let body: PocketBucketsResponse;
      try {
        const part = await get<PocketBucketsResponse>(`${base}?buckets=${chunk.map(bucketHex).join(',')}`);
        if (part.status !== 200 || !part.body || !Array.isArray(part.body.buckets)) {
          throw new Error(`pocket buckets: unexpected answer ${part.status}`);
        }
        body = part.body;
      } catch {
        return 'partial';
      }
      if (body.userId !== userId) throw new PocketAccountMismatch();
      const m = manifest;
      if (body.version !== m.version || body.buckets.some((b) => b.hash !== m.buckets[b.bucket])) {
        moved = true;
        break;
      }
      if (!current()) return 'partial';
      try {
        await db.applyBuckets(libraryId, m.userId, body.buckets, m);
      } catch {
        return 'partial';
      }
    }
    if (!moved) return 'synced';

    // the library moved between the manifest and its buckets: start from a fresh manifest
    if (attempt >= POCKET_MANIFEST_RETRIES) return 'partial';
    let fresh: PocketManifest | 'unchanged';
    try {
      fresh = await fetchManifest(undefined);
    } catch (err) {
      if (err instanceof PocketAccountMismatch) throw err;
      return 'partial';
    }
    if (fresh === 'unchanged') return 'partial';
    manifest = fresh;
  }
}

/**
 * The GET syncPocket takes, on fetch: the api client's base and cookies, but
 * with the status and ETag it hides. Never the app-down screen: a failed sync
 * in a shop with no signal is expected.
 */
export const pocketFetch: PocketGet = async <T,>(path: string, init?: { etag?: string }) => {
  const headers = new Headers({ Accept: 'application/json' });
  if (init?.etag) headers.set('If-None-Match', `"${init.etag}"`);
  const response = await fetch(`/api/v1${path}`, { method: 'GET', headers, credentials: 'include' });
  const etag = response.headers.get('ETag')?.replace(/^W\//, '').replace(/^"|"$/g, '');
  const tag = etag ? { etag } : {};
  if (response.status === 304) return { status: 304, ...tag };
  if (!response.ok) throw Object.assign(new Error(`pocket index: ${response.status}`), { status: response.status });
  return { status: response.status, body: (await response.json()) as T, ...tag };
};

// ---------------------------------------------------------------------------
// Status: what the offline status line shows.

export interface PocketStatus {
  enabled: boolean;
  online: boolean;
  /** When this device's copy last matched the server (synced or confirmed unchanged); null with no copy. */
  syncedAt: string | null;
  counts: PocketManifest['counts'] | null;
  syncing: boolean;
  /** The library the copy is for (the last one synced while the session is unknown, as offline). */
  libraryId: string | null;
  /** The person the stored copy belongs to (its meta's userId); null with no copy. */
  userId: string | null;
  /**
   * Every stored bucket matches the last manifest. False after a sync cut
   * off: what is stored still answers "owned", but a barcode not found is
   * not "not owned". True with no copy (nothing to be incomplete).
   */
  complete: boolean;
  /** What the stored copy is: changes with every write (a key for answers read from it); null with no copy. */
  snapshot: string | null;
}

/** The library last synced on this device and when it was last confirmed current (a 304 writes no meta). */
const LAST_KEY = 'tagave-pocket';
interface LastSync { libraryId: string; checkedAt: string | null }

function readLast(): LastSync | null {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(LAST_KEY) ?? 'null');
    if (raw && typeof raw === 'object' && typeof (raw as LastSync).libraryId === 'string') {
      const checkedAt = (raw as LastSync).checkedAt;
      return { libraryId: (raw as LastSync).libraryId, checkedAt: typeof checkedAt === 'string' ? checkedAt : null };
    }
  } catch { /* storage blocked or corrupt */ }
  return null;
}

function writeLast(last: LastSync): void {
  try {
    globalThis.localStorage?.setItem(LAST_KEY, JSON.stringify(last));
  } catch { /* storage blocked */ }
}

const isOnline = () => globalThis.navigator?.onLine ?? true;

let status: PocketStatus = {
  enabled: false,
  online: isOnline(),
  syncedAt: null,
  counts: null,
  syncing: false,
  libraryId: readLast()?.libraryId ?? null,
  userId: null,
  complete: true,
  snapshot: null,
};
const statusListeners = new Set<() => void>();

function setStatus(patch: Partial<PocketStatus>): void {
  const keys = Object.keys(patch) as Array<keyof PocketStatus>;
  if (keys.every((k) => Object.is(status[k], patch[k]))) return;
  status = { ...status, ...patch };
  statusListeners.forEach((l) => l());
}

let watchingNetwork = false;
function watchNetwork(): void {
  if (watchingNetwork || typeof globalThis.addEventListener !== 'function') return;
  watchingNetwork = true;
  globalThis.addEventListener('online', () => setStatus({ online: true }));
  globalThis.addEventListener('offline', () => setStatus({ online: false }));
}

function subscribeStatus(listener: () => void): () => void {
  watchNetwork();
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

const getStatus = () => status;
/** The status now, outside React. */
export const getPocketStatus = (): PocketStatus => status;
const SERVER_STATUS: PocketStatus = {
  enabled: false, online: true, syncedAt: null, counts: null, syncing: false, libraryId: null, userId: null, complete: true, snapshot: null,
};
/** The status of no stored copy. */
const NO_COPY = { syncedAt: null, counts: null, userId: null, complete: true, snapshot: null } as const;

export function usePocketStatus(): PocketStatus {
  return useSyncExternalStore(subscribeStatus, getStatus, () => SERVER_STATUS);
}

/** The signed-in person's id, as /auth/me last answered (undefined until it has): for pocketLibraryFor. */
export function usePocketReaderId(): string | undefined {
  const client = useQueryClient();
  return useSyncExternalStore(
    (cb) => client.getQueryCache().subscribe(cb),
    () => client.getQueryData<SessionUser>(AUTH_QUERY_KEY)?.id,
    () => undefined,
  );
}

/** The later of the stored copy's time and the last "unchanged" check, for one library. */
async function refreshStatus(db: PocketDb, libraryId: string, stillWanted: () => boolean = () => true): Promise<void> {
  const meta = await db.meta(libraryId);
  if (!stillWanted()) return;
  const last = readLast();
  const checkedAt = last?.libraryId === libraryId ? last.checkedAt : null;
  const syncedAt = meta ? (checkedAt && checkedAt > meta.syncedAt ? checkedAt : meta.syncedAt) : null;
  setStatus({
    libraryId,
    syncedAt,
    counts: meta?.counts ?? null,
    userId: meta?.userId ?? null,
    complete: meta ? meta.complete !== false : true,
    snapshot: meta ? `${meta.userId}:${meta.syncedAt}:${meta.version}` : null,
  });
}

/**
 * Bumped when the copy is cleared on purpose (turned off, sign-out): a sync
 * that began before checks it before every write and stops, so no row comes
 * back after the clear.
 */
let clearedGeneration = 0;

/** Settings › Appearance turned the pocket index Off: the copy goes from this device. */
export async function turnPocketOff(): Promise<void> {
  clearedGeneration += 1;
  forgetPocketSession();
  setStatus({ enabled: false, ...NO_COPY });
  const db = await openPocket();
  await db.clear();
}

/**
 * Sign-out: nothing of this person's library stays on the device. The status
 * and the last-library note go first (they cannot fail), then the database.
 */
export async function forgetPocket(): Promise<void> {
  clearedGeneration += 1;
  try {
    globalThis.localStorage?.removeItem(LAST_KEY);
  } catch { /* storage blocked */ }
  forgetPocketSession();
  setStatus({ ...NO_COPY, syncing: false, libraryId: null });
  await clearPocket();
}

// ---------------------------------------------------------------------------
// The app-wide sync.

export interface PocketSyncDeps {
  /** Signed in with a current library, or null. */
  session: () => { userId: string; libraryId: string } | null;
  /** The signed-in person, remembered with the copy for an offline /auth/me (pocketSession). */
  user?: () => SessionUser | undefined;
  /** Calls back when the session, the library or the setting may have changed. */
  onSessionChange: (cb: () => void) => () => void;
  enabled: () => boolean;
  online: () => boolean;
  visible: () => boolean;
  get: PocketGet;
  db: () => Promise<PocketDb>;
  worker: () => { postMessage: (message: unknown) => void } | null | undefined;
  /** Where `controllerchange` fires (navigator.serviceWorker): a new worker controls the page. */
  workerEvents: EventTarget | null | undefined;
  /** Calls back after a change made here (pocketChanged). */
  onChanged: (cb: () => void) => () => void;
  now: () => number;
  /** Where `online` (the window) and `visibilitychange` (the document) fire. */
  win: EventTarget;
  doc: EventTarget;
  /** After a sync that worked: load the scanner's barcode reader so it is cached for the shop. */
  warmScanner: () => void;
  /** The server answered for someone else (another tab signed in): ask who is signed in again. */
  onAccountMismatch?: () => void;
  /** Another tab wrote or cleared the copy (pocketDb's BroadcastChannel): its library, undefined for all. */
  onTabChange?: (cb: (libraryId: string | undefined) => void) => () => void;
}

/** Without the browser's own BarcodeDetector the scanner needs ZXing's wasm: fetched now, cached for offline. */
function warmScanner(): void {
  // the same test the scanner makes (createDetector): ZXing only where the browser cannot read EAN-13
  void nativeReadsEan13()
    .then((native) => (native ? undefined : import('./barcodeDetect').then((m) => m.warmZxing())))
    .catch(() => undefined);
}

function defaultDeps(): PocketSyncDeps {
  return {
    session: () => {
      const user = queryClient.getQueryData<SessionUser>(AUTH_QUERY_KEY);
      const libraryId = musicLibraryId(queryClient.getQueryData<Library[]>(LIBRARIES_QUERY_KEY));
      return user?.id && libraryId ? { userId: user.id, libraryId } : null;
    },
    user: () => queryClient.getQueryData<SessionUser>(AUTH_QUERY_KEY),
    onSessionChange: (cb) => {
      const offCache = queryClient.getQueryCache().subscribe(cb);
      const offPrefs = subscribeDisplayPrefs(cb);
      return () => { offCache(); offPrefs(); };
    },
    enabled: () => pocketEnabled(readDisplayPrefs().pocketIndex, pocketEnv()),
    online: isOnline,
    visible: () => globalThis.document?.visibilityState !== 'hidden',
    get: pocketFetch,
    db: () => openPocket(),
    worker: () => globalThis.navigator?.serviceWorker?.controller,
    workerEvents: globalThis.navigator?.serviceWorker,
    onChanged: onPocketChanged,
    now: () => Date.now(),
    win: globalThis as unknown as EventTarget,
    doc: (globalThis.document ?? new EventTarget()) as EventTarget,
    warmScanner,
    onAccountMismatch: () => { void queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY }); },
    onTabChange: onPocketTabChange,
  };
}

/**
 * Starts the sync for the app's lifetime; returns the stop. Does nothing
 * until signed in with a library and the setting is on. After the first
 * successful sync it asks the service worker to cache what the offline pages
 * need ({ type: 'pocket-warm' }), and asks again at once whenever another
 * worker takes control (the first install, an app update: the new worker
 * starts from a new cache).
 */
export function startPocketSync(overrides: Partial<PocketSyncDeps> = {}): () => void {
  const deps = { ...defaultDeps(), ...overrides };
  watchNetwork();
  let stopped = false;
  let running = false;
  let warmed = false;
  /** A sync worked during this load (the copy is current enough to warm for). */
  let syncedThisLoad = false;
  /** A change made here, or another session, while a sync ran: one more runs after it. */
  let again = false;
  /** The session the running sync is for: another one supersedes it. */
  let runningKey: string | null = null;
  let scannerWarmed = false;
  /** The session last seen, and whether the setting was on, so cache chatter is ignored. */
  let seen: string | null | undefined;
  let seenEnabled: boolean | undefined;
  /**
   * The session and time of the last attempt, whatever its end: a failure
   * waits the same 15 minutes as a success, so a server that says no is not
   * asked again on every `online` or tab switch. One that failed for want of a
   * network (the device offline) may try again on the next `online`.
   */
  let lastKey: string | null = null;
  let lastAt = 0;
  let retryOnOnline = false;
  /** Status writes from a run or another tab's note: the startup reading is dropped once one is newer. */
  let statusWrites = 0;
  /** The status for one library, read from its meta now (a newer reading than the startup one). */
  const readStatus = async (db: PocketDb, libraryId: string, stillWanted?: () => boolean) => {
    statusWrites += 1;
    await refreshStatus(db, libraryId, stillWanted);
  };

  const keyOf = (s: { userId: string; libraryId: string } | null) => (s ? `${s.userId}\n${s.libraryId}` : null);

  function warmWorker(): void {
    if (stopped) return;
    const worker = deps.worker();
    if (!worker) return;
    // idempotent: asked again on `online`, since the worker ignores a download that failed
    worker.postMessage({ type: 'pocket-warm' });
    warmed = true;
  }

  async function run(trigger: 'session' | 'online' | 'visible'): Promise<void> {
    const session = deps.session();
    const enabled = deps.enabled();
    setStatus({ enabled });
    if (stopped || running || !session || !enabled || !deps.online()) return;
    const key = keyOf(session);
    const generation = clearedGeneration;
    const recent = key === lastKey && deps.now() - lastAt < POCKET_SYNC_INTERVAL_MS;
    if (recent && !(trigger === 'online' && retryOnOnline)) return;

    running = true;
    runningKey = key;
    lastKey = key;
    lastAt = deps.now();
    retryOnOnline = false;
    /**
     * still the session this run is for (a sign-in as someone else, or another
     * library, supersedes it), and the copy not cleared on purpose since
     * (turned off, signed out): checked before every write
     */
    const superseded = () => stopped || generation !== clearedGeneration || keyOf(deps.session()) !== key;
    const current = () => !superseded() && deps.enabled();
    setStatus({ syncing: true, libraryId: session.libraryId });
    try {
      const db = await deps.db();
      // another person's copy (they were not signed out here): not read from now on, so a slow
      // or failed sync never shows their rows to this person; it is replaced only once the
      // server confirms who is signed in (another tab may have signed them in: theirs stays)
      const stored = await db.meta(session.libraryId);
      if (stored && stored.userId !== session.userId) {
        statusWrites += 1;
        setStatus(NO_COPY);
      }
      const result = await syncPocket({
        ...session, get: deps.get, db, current,
        replaceOther: async () => {
          await db.clear();
          forgetPocketSession();
          writeLast({ libraryId: session.libraryId, checkedAt: null });
        },
      });
      // superseded, or turned off / signed out (that cleared the copy): the next run, if any, reports
      if (superseded()) return;
      if (!deps.enabled()) {
        // the setting went off another way (Auto on a desktop): what this wrote goes too
        await db.clear();
        forgetPocketSession();
        setStatus(NO_COPY);
        return;
      }
      const person = deps.user?.();
      if (person?.id === session.userId) rememberPocketSession(person, session.libraryId);
      const now = new Date(deps.now()).toISOString();
      const last = readLast();
      writeLast({
        libraryId: session.libraryId,
        checkedAt: result === 'unchanged' ? now : last?.libraryId === session.libraryId ? last.checkedAt : null,
      });
      await readStatus(db, session.libraryId);
      if (result !== 'partial' && !scannerWarmed && !stopped) {
        scannerWarmed = true;
        deps.warmScanner();
      }
      if (result === 'partial') {
        retryOnOnline = !deps.online();
      } else {
        syncedThisLoad = true;
        // no controller yet (the first visit): controllerchange or the next successful sync asks
        if (!warmed) warmWorker();
      }
    } catch (err) {
      if (err instanceof PocketAccountMismatch) {
        // nothing was written: the tab's idea of who is signed in is out of date
        lastKey = null;
        deps.onAccountMismatch?.();
        return;
      }
      // fetch rejects with a TypeError when there is no network: that one may retry on `online`
      retryOnOnline = !deps.online() || err instanceof TypeError;
    } finally {
      running = false;
      runningKey = null;
      setStatus({ syncing: false });
      if (again && !stopped) {
        again = false;
        lastKey = null;
        void run('session');
      }
    }
  }

  const onSession = () => {
    const key = keyOf(deps.session());
    const enabled = deps.enabled();
    if (key === seen && enabled === seenEnabled) return;
    seen = key;
    seenEnabled = enabled;
    if (!enabled) lastKey = null; // turning it back on syncs at once
    // a download for another session is running: it stops before its next write, and this one runs after it
    if (running && key !== runningKey) {
      again = true;
      return;
    }
    void run('session');
  };
  const onOnline = () => {
    // a warm the network cut off is finished now (the worker skips what it has)
    if (syncedThisLoad && warmed) warmWorker();
    void run('online');
  };
  const onVisible = () => { if (deps.visible()) void run('visible'); };
  // a new worker controls the page (its cache is new): warm it now if there is a copy to warm for
  const onController = () => {
    warmed = false;
    if (syncedThisLoad || getPocketStatus().syncedAt) warmWorker();
  };
  // a change made here: the throttle does not apply (run still waits for the network)
  const onChange = () => {
    if (running) { again = true; return; }
    lastKey = null;
    void run('session');
  };

  // another tab wrote or cleared the copy (it may be another person's now): read its status again,
  // so the owner and snapshot every pocket answer is keyed by follow it
  const onTab = (libraryId: string | undefined) => {
    const lib = status.libraryId;
    if (stopped || !lib || (libraryId !== undefined && libraryId !== lib)) return;
    void deps.db().then((db) => readStatus(db, lib, () => !stopped)).catch(() => undefined);
  };

  const offSession = deps.onSessionChange(onSession);
  const offChanged = deps.onChanged(onChange);
  const offTab = deps.onTabChange?.(onTab) ?? (() => undefined);
  deps.win.addEventListener('online', onOnline);
  deps.doc.addEventListener('visibilitychange', onVisible);
  deps.workerEvents?.addEventListener('controllerchange', onController);

  // offline at start (the shop): show what is stored for the last library; a sync that has
  // started does not drop it (its manifest may never answer), only a newer reading does
  const last = readLast();
  if (last) {
    const at = statusWrites;
    void deps.db()
      .then((db) => refreshStatus(db, last.libraryId, () => statusWrites === at && !stopped))
      .catch(() => undefined);
  }
  onSession();

  return () => {
    stopped = true;
    offSession();
    offChanged();
    offTab();
    deps.win.removeEventListener('online', onOnline);
    deps.doc.removeEventListener('visibilitychange', onVisible);
    deps.workerEvents?.removeEventListener('controllerchange', onController);
  };
}
