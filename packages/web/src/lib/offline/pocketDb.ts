import {
  POCKET_BUCKET_COUNT,
  barcodeLookupKeys,
  canonicalBarcode,
  pocketSearchText,
  type PocketBucket,
  type PocketManifest,
} from '@tagave/shared';

/** The pocket index on the phone: one IndexedDB database, rows and per-library sync state. */
const DB_NAME = 'tagave-pocket-v1';
/**
 * 2: rows carry every lookup barcode (byLookup, multiEntry). 3: a UPC-E's
 * other form among them. An older copy is dropped and fetched again.
 */
const DB_VERSION = 3;
const ROWS = 'rows';
const META = 'meta';
/** Another tab's PocketDb wrote or cleared: this tab's rows in memory are stale. */
const CHANNEL = 'tagave-pocket';

export type PocketRowKind = 'album' | 'physical' | 'want';

/** One stored record. Fields a kind does not carry are null (hasLocal: false). */
export interface PocketRow {
  key: string;
  libraryId: string;
  id: string;
  kind: PocketRowKind;
  bucket: number;
  title: string | null;
  artist: string | null;
  year: number | null;
  releaseGroupId: string | null;
  quality: string | null;
  formatLabel: string | null;
  shelfLocation: string | null;
  /** Canonical spelling (canonicalBarcode): the one to show. */
  barcode: string | null;
  /** Every canonical barcode that finds this row, each as `libraryId\ncode` (the byLookup index). */
  lookup: string[];
  hasLocal: boolean;
  search: string;
}

export interface PocketMeta {
  libraryId: string;
  userId: string;
  /**
   * The manifest version this copy fully matches (sent as the ETag); '' while
   * any stored hash differs from the last manifest (a first sync cut off, or a
   * partial update): mixed rows match no snapshot, so no 304 may keep them.
   */
  version: string;
  /** Every stored bucket hash matches the last manifest: a barcode not found is not owned. */
  complete: boolean;
  /** Length POCKET_BUCKET_COUNT; the hash of each stored bucket, '' when not stored. */
  hashes: string[];
  syncedAt: string;
  counts: PocketManifest['counts'];
}

/**
 * The readers take the person the copy is expected to belong to (`owner`):
 * the copy's meta is read in the same transaction as its rows, and a copy of
 * someone else's (another tab synced another account) answers no rows.
 */
export interface PocketDb {
  meta(libraryId: string): Promise<PocketMeta | null>;
  applyBuckets(libraryId: string, userId: string, buckets: PocketBucket[], manifest: PocketManifest): Promise<void>;
  /** Stores a known-stale copy's state: the hashes the manifest no longer matches are known, its rows stay. */
  markIncomplete(libraryId: string, userId: string): Promise<void>;
  findByBarcode(libraryId: string, owner: string, code: string): Promise<PocketRow[]>;
  search(libraryId: string, owner: string, words: string, limit?: number): Promise<PocketRow[]>;
  /** Every row of one kind for a library (the offline Physical collection), in key order. */
  list(libraryId: string, owner: string, kind: PocketRowKind): Promise<PocketRow[]>;
  clear(libraryId?: string): Promise<void>;
  /** Closes this connection (tests; a tab keeps its own open). */
  close(): void;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('pocket transaction aborted'));
  });
}

function defaultFactory(): IDBFactory {
  if (typeof indexedDB === 'undefined') throw new Error('IndexedDB is not available');
  return indexedDB;
}

/** One connection and one PocketDb (so one search cache) per IDBFactory in this tab. */
const shared = new WeakMap<IDBFactory, Promise<PocketDb>>();
const open = new WeakMap<IDBFactory, IDBDatabase>();

/**
 * Runs body in one transaction. If body throws, the transaction is aborted so nothing it queued
 * commits; the completion promise is always observed, so an abort is never an unhandled rejection.
 */
async function inTransaction(
  idb: IDBDatabase,
  stores: string[],
  body: (tx: IDBTransaction) => Promise<void>,
): Promise<void> {
  const tx = idb.transaction(stores, 'readwrite');
  const finished = done(tx);
  finished.catch(() => {});
  try {
    await body(tx);
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Already finished or aborting (a failed request aborts it on its own).
    }
    throw err;
  }
  await finished;
}

/** Checks a bucket's shape and builds its rows, before any transaction opens. */
function prepareBucket(libraryId: string, b: PocketBucket): { bucket: number; hash: string; rows: PocketRow[] } {
  if (!Number.isInteger(b.bucket) || b.bucket < 0 || b.bucket >= POCKET_BUCKET_COUNT) {
    throw new RangeError(`pocket bucket out of range: ${String(b.bucket)}`);
  }
  if (typeof b.hash !== 'string') throw new TypeError(`pocket bucket ${b.bucket} has no hash`);
  if (!Array.isArray(b.albums) || !Array.isArray(b.physical) || !Array.isArray(b.wantlist)) {
    throw new TypeError(`pocket bucket ${b.bucket} is malformed`);
  }
  return { bucket: b.bucket, hash: b.hash, rows: bucketRows(libraryId, b) };
}

function libraryBuckets(libraryId: string): IDBKeyRange {
  return IDBKeyRange.bound([libraryId, 0], [libraryId, POCKET_BUCKET_COUNT - 1]);
}

/**
 * Deletes the rows in a byBucket range. The keys are read before any delete, so puts queued after
 * this call (the bucket's new rows) are never caught by it.
 */
async function deleteRows(rows: IDBObjectStore, range: IDBKeyRange): Promise<void> {
  const keys = await request(rows.index('byBucket').getAllKeys(range));
  for (const key of keys) rows.delete(key);
}

/** The byLookup keys of a row: each canonical barcode once (and a UPC-E's other form), in the row's library. */
function lookupKeys(libraryId: string, codes: Array<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const code of codes) {
    for (const key of code ? barcodeLookupKeys(code) : []) out.add(`${libraryId}\n${key}`);
  }
  return [...out];
}

function row(
  libraryId: string,
  bucket: number,
  kind: PocketRowKind,
  fields: Partial<Omit<PocketRow, 'key' | 'libraryId' | 'kind' | 'bucket' | 'search' | 'barcode' | 'lookup'>> & {
    id: string;
    title: string | null;
    artist: string | null;
    barcode?: string | null;
    /** every barcode that finds it (a copy's own and its pressing's); the one barcode when absent */
    barcodes?: string[] | undefined;
  },
): PocketRow {
  return {
    key: `${libraryId}:${fields.id}`,
    libraryId,
    id: fields.id,
    kind,
    bucket,
    title: fields.title,
    artist: fields.artist,
    year: fields.year ?? null,
    releaseGroupId: fields.releaseGroupId ?? null,
    quality: fields.quality ?? null,
    formatLabel: fields.formatLabel ?? null,
    shelfLocation: fields.shelfLocation ?? null,
    barcode: fields.barcode ? canonicalBarcode(fields.barcode) : null,
    lookup: lookupKeys(libraryId, [fields.barcode, ...(Array.isArray(fields.barcodes) ? fields.barcodes : [])]),
    hasLocal: fields.hasLocal ?? false,
    search: pocketSearchText(fields.title, fields.artist),
  };
}

function bucketRows(libraryId: string, b: PocketBucket): PocketRow[] {
  const out: PocketRow[] = [];
  for (const [id, title, artist, year, releaseGroupId, quality, barcode] of b.albums) {
    out.push(row(libraryId, b.bucket, 'album', { id, title, artist, year, releaseGroupId, quality, barcode }));
  }
  for (const [id, title, artist, year, formatLabel, shelfLocation, barcode, releaseGroupId, hasLocal, barcodes] of b.physical) {
    out.push(row(libraryId, b.bucket, 'physical', {
      id, title, artist, year, formatLabel, shelfLocation, barcode, releaseGroupId, hasLocal, barcodes,
    }));
  }
  for (const [id, title, artist, releaseGroupId] of b.wantlist) {
    out.push(row(libraryId, b.bucket, 'want', { id, title, artist, releaseGroupId }));
  }
  return out;
}

function emptyHashes(): string[] {
  return Array.from({ length: POCKET_BUCKET_COUNT }, () => '');
}

/** The tab's PocketDb for this factory: opened once, then shared by every caller. */
export function openPocket(factory: IDBFactory = defaultFactory()): Promise<PocketDb> {
  let db = shared.get(factory);
  if (!db) {
    db = connect(factory);
    shared.set(factory, db);
    db.catch(() => {
      if (shared.get(factory) === db) shared.delete(factory);
    });
  }
  return db;
}

/** A connection of its own, not shared (what another tab holds; openPocket is the tab's). */
export function connectPocket(factory: IDBFactory = defaultFactory()): Promise<PocketDb> {
  const req = factory.open(DB_NAME, DB_VERSION);
  req.onupgradeneeded = () => {
    const idb = req.result;
    // an older layout (no lookup barcodes): start again, the next sync fetches every bucket
    for (const name of Array.from(idb.objectStoreNames)) idb.deleteObjectStore(name);
    const rows = idb.createObjectStore(ROWS, { keyPath: 'key' });
    rows.createIndex('byBucket', ['libraryId', 'bucket']);
    rows.createIndex('byLookup', 'lookup', { multiEntry: true });
    idb.createObjectStore(META, { keyPath: 'libraryId' });
  };
  return request(req).then((idb) => pocket(idb));
}

function connect(factory: IDBFactory): Promise<PocketDb> {
  return connectPocket(factory).then((db) => {
    const idb = connections.get(db)!;
    open.set(factory, idb);
    // Another tab wants the database gone or upgraded: let go of it, and reopen on the next call.
    idb.onversionchange = () => {
      db.close();
      if (open.get(factory) === idb) {
        open.delete(factory);
        shared.delete(factory);
      }
    };
    return db;
  });
}

const connections = new WeakMap<PocketDb, IDBDatabase>();

/** The tab-to-tab note after a committed write or clear: which library (none: all of them). */
interface PocketNote { type: 'changed'; libraryId?: string }

function channel(onNote: (note: PocketNote) => void): { post: (note: PocketNote) => void; close: () => void } {
  if (typeof BroadcastChannel === 'undefined') return { post: () => undefined, close: () => undefined };
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e: MessageEvent) => {
    const note = e.data as PocketNote | null;
    if (note && note.type === 'changed') onNote(note);
  };
  // never what keeps a process (tests) alive
  (ch as unknown as { unref?: () => void }).unref?.();
  return {
    post: (note) => {
      try { ch.postMessage(note); } catch { /* closed */ }
    },
    close: () => ch.close(),
  };
}

/** Rows of one copy kept in memory, with the meta they were read under. */
interface Cached { userId: string; syncedAt: string; rows: PocketRow[] }

function pocket(idb: IDBDatabase): PocketDb {
  const cache = new Map<string, Cached>();
  const forget = (libraryId?: string) => {
    if (libraryId === undefined) cache.clear();
    else cache.delete(libraryId);
  };
  // another tab's sync or sign-out: read the rows again next time
  const tabs = channel((note) => forget(note.libraryId));

  /**
   * Every row of a library, while the copy is `owner`'s: its meta is read in
   * the same transaction, so a copy another tab replaced is never answered
   * from. Kept in memory while that meta (owner, write time) stays.
   */
  async function allRows(libraryId: string, owner: string): Promise<PocketRow[]> {
    const tx = idb.transaction([ROWS, META], 'readonly');
    const meta = await request(tx.objectStore(META).get(libraryId) as IDBRequest<PocketMeta | undefined>);
    if (!meta || meta.userId !== owner) return [];
    const kept = cache.get(libraryId);
    if (kept && kept.userId === meta.userId && kept.syncedAt === meta.syncedAt) return kept.rows;
    const rows = await request(tx.objectStore(ROWS).index('byBucket').getAll(libraryBuckets(libraryId)) as IDBRequest<PocketRow[]>);
    cache.set(libraryId, { userId: meta.userId, syncedAt: meta.syncedAt, rows });
    return rows;
  }

  const db: PocketDb = {
    async meta(libraryId) {
      const tx = idb.transaction(META, 'readonly');
      const found = await request(tx.objectStore(META).get(libraryId) as IDBRequest<PocketMeta | undefined>);
      return found ?? null;
    },

    async applyBuckets(libraryId, userId, buckets, manifest) {
      // Everything that can throw on bad input runs before the transaction opens.
      if (!Array.isArray(manifest.buckets) || manifest.buckets.length !== POCKET_BUCKET_COUNT) {
        throw new TypeError('pocket manifest must list every bucket');
      }
      const prepared = buckets.map((b) => prepareBucket(libraryId, b));

      cache.delete(libraryId);
      try {
        await inTransaction(idb, [ROWS, META], async (tx) => {
          const rows = tx.objectStore(ROWS);
          const metaStore = tx.objectStore(META);

          let meta = (await request(metaStore.get(libraryId) as IDBRequest<PocketMeta | undefined>)) ?? null;
          if (meta && meta.userId !== userId) {
            await deleteRows(rows, libraryBuckets(libraryId));
            meta = null;
          }
          const hashes = meta?.hashes.length === POCKET_BUCKET_COUNT ? [...meta.hashes] : emptyHashes();

          for (const b of prepared) {
            await deleteRows(rows, IDBKeyRange.only([libraryId, b.bucket]));
            for (const r of b.rows) rows.put(r);
            hashes[b.bucket] = b.hash;
          }

          const complete = hashes.every((h, n) => h === manifest.buckets[n]);
          const next: PocketMeta = {
            libraryId,
            userId,
            version: complete ? manifest.version : '',
            complete,
            hashes,
            syncedAt: new Date().toISOString(),
            counts: manifest.counts,
          };
          metaStore.put(next);
        });
      } finally {
        cache.delete(libraryId);
      }
      tabs.post({ type: 'changed', libraryId });
    },

    async markIncomplete(libraryId, userId) {
      await inTransaction(idb, [META], async (tx) => {
        const store = tx.objectStore(META);
        const meta = await request(store.get(libraryId) as IDBRequest<PocketMeta | undefined>);
        if (!meta || meta.userId !== userId || (!meta.complete && meta.version === '')) return;
        store.put({ ...meta, complete: false, version: '' });
      });
      tabs.post({ type: 'changed', libraryId });
    },

    async findByBarcode(libraryId, owner, code) {
      const keys = barcodeLookupKeys(code);
      if (keys.length === 0) return [];
      const tx = idb.transaction([ROWS, META], 'readonly');
      const meta = await request(tx.objectStore(META).get(libraryId) as IDBRequest<PocketMeta | undefined>);
      if (!meta || meta.userId !== owner) return [];
      const index = tx.objectStore(ROWS).index('byLookup');
      const found = await Promise.all(keys.map((k) => request(index.getAll(`${libraryId}\n${k}`) as IDBRequest<PocketRow[]>)));
      const byKey = new Map<string, PocketRow>();
      for (const r of found.flat()) byKey.set(r.key, r);
      return [...byKey.values()];
    },

    async search(libraryId, owner, words, limit = 30) {
      const terms = pocketSearchText(words).split(/\s+/).filter(Boolean);
      if (terms.length === 0) return [];
      const rows = await allRows(libraryId, owner);
      const out: PocketRow[] = [];
      for (const r of rows) {
        if (terms.every((t) => r.search.includes(t))) {
          out.push(r);
          if (out.length >= limit) break;
        }
      }
      return out;
    },

    async list(libraryId, owner, kind) {
      return (await allRows(libraryId, owner)).filter((r) => r.kind === kind);
    },

    async clear(libraryId) {
      forget(libraryId);
      await inTransaction(idb, [ROWS, META], async (tx) => {
        if (libraryId === undefined) {
          tx.objectStore(ROWS).clear();
          tx.objectStore(META).clear();
        } else {
          await deleteRows(tx.objectStore(ROWS), libraryBuckets(libraryId));
          tx.objectStore(META).delete(libraryId);
        }
      });
      tabs.post(libraryId === undefined ? { type: 'changed' } : { type: 'changed', libraryId });
    },

    close() {
      tabs.close();
      idb.close();
    },
  };
  connections.set(db, idb);
  return db;
}

/**
 * Calls back when another PocketDb (another tab, or another connection in
 * this one) committed a write or a clear: with its library, or undefined for
 * all of them. Returns the stop.
 */
export function onPocketTabChange(cb: (libraryId: string | undefined) => void): () => void {
  const ch = channel((note) => cb(note.libraryId));
  return ch.close;
}

/** Deletes the whole pocket database (sign-out). Closes this tab's connection first; the next openPocket reopens. */
export async function clearPocket(factory: IDBFactory = defaultFactory()): Promise<void> {
  const pending = shared.get(factory);
  shared.delete(factory);
  const db = pending ? await pending.catch(() => null) : null;
  if (db) db.close();
  else open.get(factory)?.close();
  open.delete(factory);
  await request(factory.deleteDatabase(DB_NAME));
  // every other tab's rows in memory go too (their connections close on versionchange)
  const note = channel(() => undefined);
  note.post({ type: 'changed' });
  note.close();
}
