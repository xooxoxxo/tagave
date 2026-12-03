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

const open = new Set<IDBDatabase>();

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

export function openPocket(factory: IDBFactory = defaultFactory()): Promise<PocketDb> {
  const req = factory.open(DB_NAME, DB_VERSION);
  req.onupgradeneeded = () => {
    const idb = req.result;
    const rows = idb.createObjectStore(ROWS, { keyPath: 'key' });
    rows.createIndex('byBucket', ['libraryId', 'bucket']);
    rows.createIndex('byBarcode', ['libraryId', 'barcode']);
    idb.createObjectStore(META, { keyPath: 'libraryId' });
  };
  return request(req).then((idb) => {
    open.add(idb);
    // Another tab (or clearPocket) wants the database gone or upgraded: let go of it.
    idb.onversionchange = () => {
      idb.close();
      open.delete(idb);
    };
    return pocket(idb);
  });
}

function pocket(idb: IDBDatabase): PocketDb {
  const cache = new Map<string, PocketRow[]>();

  return {
    async meta(libraryId) {
      const tx = idb.transaction(META, 'readonly');
      const found = await request(tx.objectStore(META).get(libraryId) as IDBRequest<PocketMeta | undefined>);
      return found ?? null;
    },

    async applyBuckets(libraryId, userId, buckets, manifest) {
      cache.delete(libraryId);
      const tx = idb.transaction([ROWS, META], 'readwrite');
      const finished = done(tx);
      const rows = tx.objectStore(ROWS);
      const metaStore = tx.objectStore(META);

      let meta = (await request(metaStore.get(libraryId) as IDBRequest<PocketMeta | undefined>)) ?? null;
      if (meta && meta.userId !== userId) {
        await deleteRows(rows, libraryBuckets(libraryId));
        meta = null;
      }
      const hashes = meta?.hashes.length === POCKET_BUCKET_COUNT ? [...meta.hashes] : emptyHashes();

      for (const b of buckets) {
        await deleteRows(rows, IDBKeyRange.only([libraryId, b.bucket]));
        for (const r of bucketRows(libraryId, b)) rows.put(r);
        hashes[b.bucket] = b.hash;
      }

      const complete = hashes.every((h, n) => h === (manifest.buckets[n] ?? ''));
      const next: PocketMeta = {
        libraryId,
        userId,
        version: complete ? manifest.version : (meta?.version ?? ''),
        hashes,
        syncedAt: new Date().toISOString(),
        counts: manifest.counts,
      };
      metaStore.put(next);
      await finished;
      cache.delete(libraryId);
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
      let rows = cache.get(libraryId);
      if (!rows) {
        const tx = idb.transaction(ROWS, 'readonly');
        const index = tx.objectStore(ROWS).index('byBucket');
        rows = await request(index.getAll(libraryBuckets(libraryId)) as IDBRequest<PocketRow[]>);
        cache.set(libraryId, rows);
      }
      const out: PocketRow[] = [];
      for (const r of rows) {
        if (terms.every((t) => r.search.includes(t))) {
          out.push(r);
          if (out.length >= limit) break;
        }
      }
      return out;
    },

    async clear(libraryId) {
      if (libraryId === undefined) cache.clear();
      else cache.delete(libraryId);
      const tx = idb.transaction([ROWS, META], 'readwrite');
      const finished = done(tx);
      if (libraryId === undefined) {
        tx.objectStore(ROWS).clear();
        tx.objectStore(META).clear();
      } else {
        await deleteRows(tx.objectStore(ROWS), libraryBuckets(libraryId));
        tx.objectStore(META).delete(libraryId);
      }
      await finished;
    },
  };
}

/** Deletes the whole pocket database (sign-out). Closes this tab's connections first. */
export async function clearPocket(factory: IDBFactory = defaultFactory()): Promise<void> {
  for (const idb of open) idb.close();
  open.clear();
  await request(factory.deleteDatabase(DB_NAME));
}
