import {
  POCKET_BUCKET_COUNT,
  canonicalBarcode,
  pocketSearchText,
  type PocketBucket,
  type PocketManifest,
} from '@tagave/shared';

/** The pocket index on the phone: one IndexedDB database, rows and per-library sync state. */
const DB_NAME = 'tagave-pocket-v1';
const DB_VERSION = 1;
const ROWS = 'rows';
const META = 'meta';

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
  /** Canonical spelling (canonicalBarcode); null rows stay out of the byBarcode index. */
  barcode: string | null;
  hasLocal: boolean;
  search: string;
}

export interface PocketMeta {
  libraryId: string;
  userId: string;
  /** The manifest version this copy fully matches; '' until a sync first completes. */
  version: string;
  /** Length POCKET_BUCKET_COUNT; the hash of each stored bucket, '' when not stored. */
  hashes: string[];
  syncedAt: string;
  counts: PocketManifest['counts'];
}

export interface PocketDb {
  meta(libraryId: string): Promise<PocketMeta | null>;
  applyBuckets(libraryId: string, userId: string, buckets: PocketBucket[], manifest: PocketManifest): Promise<void>;
  findByBarcode(libraryId: string, code: string): Promise<PocketRow[]>;
  search(libraryId: string, words: string, limit?: number): Promise<PocketRow[]>;
  /** Every row of one kind for a library (the offline Physical collection), in key order. */
  list(libraryId: string, kind: PocketRowKind): Promise<PocketRow[]>;
  clear(libraryId?: string): Promise<void>;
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

function row(
  libraryId: string,
  bucket: number,
  kind: PocketRowKind,
  fields: Partial<Omit<PocketRow, 'key' | 'libraryId' | 'kind' | 'bucket' | 'search' | 'barcode'>> & {
    id: string;
    title: string | null;
    artist: string | null;
    barcode?: string | null;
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
    hasLocal: fields.hasLocal ?? false,
    search: pocketSearchText(fields.title, fields.artist),
  };
}

function bucketRows(libraryId: string, b: PocketBucket): PocketRow[] {
  const out: PocketRow[] = [];
  for (const [id, title, artist, year, releaseGroupId, quality, barcode] of b.albums) {
    out.push(row(libraryId, b.bucket, 'album', { id, title, artist, year, releaseGroupId, quality, barcode }));
  }
  for (const [id, title, artist, year, formatLabel, shelfLocation, barcode, releaseGroupId, hasLocal] of b.physical) {
    out.push(row(libraryId, b.bucket, 'physical', {
      id, title, artist, year, formatLabel, shelfLocation, barcode, releaseGroupId, hasLocal,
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

function connect(factory: IDBFactory): Promise<PocketDb> {
  const req = factory.open(DB_NAME, DB_VERSION);
  req.onupgradeneeded = () => {
    const idb = req.result;
    const rows = idb.createObjectStore(ROWS, { keyPath: 'key' });
    rows.createIndex('byBucket', ['libraryId', 'bucket']);
    rows.createIndex('byBarcode', ['libraryId', 'barcode']);
    idb.createObjectStore(META, { keyPath: 'libraryId' });
  };
  return request(req).then((idb) => {
    open.set(factory, idb);
    // Another tab wants the database gone or upgraded: let go of it, and reopen on the next call.
    idb.onversionchange = () => {
      idb.close();
      if (open.get(factory) === idb) {
        open.delete(factory);
        shared.delete(factory);
      }
    };
    return pocket(idb);
  });
}

function pocket(idb: IDBDatabase): PocketDb {
  const cache = new Map<string, PocketRow[]>();

  /** Every row of a library, read once and kept until its buckets change. */
  async function allRows(libraryId: string): Promise<PocketRow[]> {
    let rows = cache.get(libraryId);
    if (!rows) {
      const tx = idb.transaction(ROWS, 'readonly');
      const index = tx.objectStore(ROWS).index('byBucket');
      rows = await request(index.getAll(libraryBuckets(libraryId)) as IDBRequest<PocketRow[]>);
      cache.set(libraryId, rows);
    }
    return rows;
  }

  return {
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
            version: complete ? manifest.version : (meta?.version ?? ''),
            hashes,
            syncedAt: new Date().toISOString(),
            counts: manifest.counts,
          };
          metaStore.put(next);
        });
      } finally {
        cache.delete(libraryId);
      }
    },

    async findByBarcode(libraryId, code) {
      const canonical = canonicalBarcode(code);
      if (canonical === null) return [];
      const tx = idb.transaction(ROWS, 'readonly');
      const index = tx.objectStore(ROWS).index('byBarcode');
      return request(index.getAll([libraryId, canonical]) as IDBRequest<PocketRow[]>);
    },

    async search(libraryId, words, limit = 30) {
      const terms = pocketSearchText(words).split(/\s+/).filter(Boolean);
      if (terms.length === 0) return [];
      const rows = await allRows(libraryId);
      const out: PocketRow[] = [];
      for (const r of rows) {
        if (terms.every((t) => r.search.includes(t))) {
          out.push(r);
          if (out.length >= limit) break;
        }
      }
      return out;
    },

    async list(libraryId, kind) {
      return (await allRows(libraryId)).filter((r) => r.kind === kind);
    },

    async clear(libraryId) {
      if (libraryId === undefined) cache.clear();
      else cache.delete(libraryId);
      await inTransaction(idb, [ROWS, META], async (tx) => {
        if (libraryId === undefined) {
          tx.objectStore(ROWS).clear();
          tx.objectStore(META).clear();
        } else {
          await deleteRows(tx.objectStore(ROWS), libraryBuckets(libraryId));
          tx.objectStore(META).delete(libraryId);
        }
      });
    },
  };
}

/** Deletes the whole pocket database (sign-out). Closes this tab's connection first; the next openPocket reopens. */
export async function clearPocket(factory: IDBFactory = defaultFactory()): Promise<void> {
  const pending = shared.get(factory);
  shared.delete(factory);
  if (pending) await pending.catch(() => undefined);
  open.get(factory)?.close();
  open.delete(factory);
  await request(factory.deleteDatabase(DB_NAME));
}
