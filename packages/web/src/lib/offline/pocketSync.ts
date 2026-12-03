/**
 * The pocket index sync: keeps this device's copy of the library (pocketDb.ts)
 * in step with the server, so a phone in a record shop answers "do I own
 * this?" with no signal. The manifest lists a hash per bucket; only buckets
 * whose hash changed are fetched, at most POCKET_MAX_BUCKETS_PER_REQUEST a
 * request, each chunk stored as it arrives, so a sync cut off half way keeps
 * what it got and the next one fetches only the rest.
 *
 * startPocketSync() runs it app-wide: once signed in with a library, then on
 * `online` and on the tab coming back, at most once per 15 minutes.
 * usePocketStatus() is what the offline status line reads.
 */
import { useSyncExternalStore } from 'react';
import {
  POCKET_BUCKET_COUNT,
  POCKET_MAX_BUCKETS_PER_REQUEST,
  type Library,
  type PocketBucketsResponse,
  type PocketManifest,
  type SessionUser,
} from '@tagave/shared';
import { clearPocket, openPocket, type PocketDb } from './pocketDb';
import { forgetPocketSession, rememberPocketSession } from './pocketSession';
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

/**
 * One sync of one library. The stored version goes as If-None-Match (304:
 * 'unchanged'); otherwise every bucket whose hash differs from the stored one
 * is fetched (an emptied bucket too: that is how its rows go) and applied a
 * chunk at a time. A chunk that throws ends the run as 'partial'; the chunks
 * before it stay. A failed manifest request throws.
 */
export async function syncPocket(deps: {
  libraryId: string;
  userId: string;
  get: PocketGet;
  db: PocketDb;
}): Promise<PocketSyncResult> {
  const { libraryId, userId, get, db } = deps;
  const meta = await db.meta(libraryId);
  // another user's copy is not ours to trust: applyBuckets wipes it, so start from nothing
  const mine = meta && meta.userId === userId ? meta : null;
  const base = `/libraries/${encodeURIComponent(libraryId)}/pocket-index`;

  const res = await get<PocketManifest>(base, mine?.version ? { etag: mine.version } : undefined);
  if (res.status === 304) return 'unchanged';
  const manifest = res.body;
  if (res.status !== 200 || !manifest || !Array.isArray(manifest.buckets) || manifest.buckets.length !== POCKET_BUCKET_COUNT) {
    throw new Error(`pocket manifest: unexpected answer ${res.status}`);
  }

  const stored = mine?.hashes ?? [];
  const changed: number[] = [];
  manifest.buckets.forEach((hash, n) => {
    if ((stored[n] ?? '') !== hash) changed.push(n);
  });

  // nothing to fetch (an empty library, or only the version moved): record the manifest
  if (changed.length === 0) {
    await db.applyBuckets(libraryId, userId, [], manifest);
    return 'synced';
  }

  for (let i = 0; i < changed.length; i += POCKET_MAX_BUCKETS_PER_REQUEST) {
    const chunk = changed.slice(i, i + POCKET_MAX_BUCKETS_PER_REQUEST);
    try {
      const part = await get<PocketBucketsResponse>(`${base}?buckets=${chunk.map(bucketHex).join(',')}`);
      if (part.status !== 200 || !part.body || !Array.isArray(part.body.buckets)) {
        throw new Error(`pocket buckets: unexpected answer ${part.status}`);
      }
      await db.applyBuckets(libraryId, userId, part.body.buckets, manifest);
    } catch {
      return 'partial';
    }
  }
  return 'synced';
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
const SERVER_STATUS: PocketStatus = { enabled: false, online: true, syncedAt: null, counts: null, syncing: false, libraryId: null };

export function usePocketStatus(): PocketStatus {
  return useSyncExternalStore(subscribeStatus, getStatus, () => SERVER_STATUS);
}

/** The later of the stored copy's time and the last "unchanged" check, for one library. */
async function refreshStatus(db: PocketDb, libraryId: string, stillWanted: () => boolean = () => true): Promise<void> {
  const meta = await db.meta(libraryId);
  if (!stillWanted()) return;
  const last = readLast();
  const checkedAt = last?.libraryId === libraryId ? last.checkedAt : null;
  const syncedAt = meta ? (checkedAt && checkedAt > meta.syncedAt ? checkedAt : meta.syncedAt) : null;
  setStatus({ libraryId, syncedAt, counts: meta?.counts ?? null });
}

/** Settings › Appearance turned the pocket index Off: the copy goes from this device. */
export async function turnPocketOff(): Promise<void> {
  forgetPocketSession();
  setStatus({ enabled: false, syncedAt: null, counts: null });
  const db = await openPocket();
  await db.clear();
}

/**
 * Sign-out: nothing of this person's library stays on the device. The status
 * and the last-library note go first (they cannot fail), then the database.
 */
export async function forgetPocket(): Promise<void> {
  try {
    globalThis.localStorage?.removeItem(LAST_KEY);
  } catch { /* storage blocked */ }
  forgetPocketSession();
  setStatus({ syncedAt: null, counts: null, syncing: false, libraryId: null });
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
  now: () => number;
  /** Where `online` (the window) and `visibilitychange` (the document) fire. */
  win: EventTarget;
  doc: EventTarget;
  /** After a sync that worked: load the scanner's barcode reader so it is cached for the shop. */
  warmScanner: () => void;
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
    now: () => Date.now(),
    win: globalThis as unknown as EventTarget,
    doc: (globalThis.document ?? new EventTarget()) as EventTarget,
    warmScanner,
  };
}

/**
 * Starts the sync for the app's lifetime; returns the stop. Does nothing
 * until signed in with a library and the setting is on. After the first
 * successful sync it asks the service worker to cache what the offline pages
 * need ({ type: 'pocket-warm' }).
 */
export function startPocketSync(overrides: Partial<PocketSyncDeps> = {}): () => void {
  const deps = { ...defaultDeps(), ...overrides };
  watchNetwork();
  let stopped = false;
  let running = false;
  let warmed = false;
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

  const keyOf = (s: { userId: string; libraryId: string } | null) => (s ? `${s.userId}\n${s.libraryId}` : null);

  async function run(trigger: 'session' | 'online' | 'visible'): Promise<void> {
    const session = deps.session();
    const enabled = deps.enabled();
    setStatus({ enabled });
    if (stopped || running || !session || !enabled || !deps.online()) return;
    const key = keyOf(session);
    const recent = key === lastKey && deps.now() - lastAt < POCKET_SYNC_INTERVAL_MS;
    if (recent && !(trigger === 'online' && retryOnOnline)) return;

    running = true;
    lastKey = key;
    lastAt = deps.now();
    retryOnOnline = false;
    setStatus({ syncing: true, libraryId: session.libraryId });
    try {
      const db = await deps.db();
      const result = await syncPocket({ ...session, get: deps.get, db });
      if (!deps.enabled()) {
        // turned Off while this ran: what it wrote goes too
        await db.clear();
        forgetPocketSession();
        setStatus({ syncedAt: null, counts: null });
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
      await refreshStatus(db, session.libraryId);
      if (result !== 'partial' && !scannerWarmed && !stopped) {
        scannerWarmed = true;
        deps.warmScanner();
      }
      if (result === 'partial') {
        retryOnOnline = !deps.online();
      } else if (!warmed && !stopped) {
        // no controller yet (the first visit): the next successful sync asks
        const worker = deps.worker();
        if (worker) {
          worker.postMessage({ type: 'pocket-warm' });
          warmed = true;
        }
      }
    } catch (err) {
      // fetch rejects with a TypeError when there is no network: that one may retry on `online`
      retryOnOnline = !deps.online() || err instanceof TypeError;
    } finally {
      running = false;
      setStatus({ syncing: false });
    }
  }

  const onSession = () => {
    const key = keyOf(deps.session());
    const enabled = deps.enabled();
    if (key === seen && enabled === seenEnabled) return;
    seen = key;
    seenEnabled = enabled;
    if (!enabled) lastKey = null; // turning it back on syncs at once
    void run('session');
  };
  const onOnline = () => { void run('online'); };
  const onVisible = () => { if (deps.visible()) void run('visible'); };

  const offSession = deps.onSessionChange(onSession);
  deps.win.addEventListener('online', onOnline);
  deps.doc.addEventListener('visibilitychange', onVisible);

  // offline at start (the shop): show what is stored for the last library
  const last = readLast();
  // (dropped if a sync started meanwhile: its own reading is the newer one)
  if (last) {
    void deps.db()
      .then((db) => refreshStatus(db, last.libraryId, () => lastKey === null && !stopped))
      .catch(() => undefined);
  }
  onSession();

  return () => {
    stopped = true;
    offSession();
    deps.win.removeEventListener('online', onOnline);
    deps.doc.removeEventListener('visibilitychange', onVisible);
  };
}
