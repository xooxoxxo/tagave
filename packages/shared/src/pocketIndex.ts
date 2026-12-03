import { normalizeBarcode } from './collection.js';

/** Offline "pocket index": the library split into hash buckets a phone caches for the record shop. */
export const POCKET_BUCKET_COUNT = 256;
export const POCKET_MAX_BUCKETS_PER_REQUEST = 64;

export type PocketAlbumRow = [
  id: string,
  title: string | null,
  artist: string | null,
  year: number | null,
  releaseGroupId: string | null,
  quality: string | null,
  barcode: string | null,
];

export type PocketPhysicalRow = [
  id: string,
  title: string | null,
  artist: string | null,
  year: number | null,
  formatLabel: string | null,
  shelfLocation: string | null,
  barcode: string | null,
  releaseGroupId: string | null,
  hasLocal: boolean,
];

export type PocketWantRow = [
  id: string,
  title: string | null,
  artist: string | null,
  releaseGroupId: string | null,
];

export interface PocketManifest {
  version: string;
  generatedAt: string;
  counts: { albums: number; physical: number; wantlist: number };
  /** Length 256; index = bucket number, value = 16-hex hash, '' for an empty bucket. */
  buckets: string[];
}

export interface PocketBucket {
  bucket: number;
  hash: string;
  albums: PocketAlbumRow[];
  physical: PocketPhysicalRow[];
  wantlist: PocketWantRow[];
}

export interface PocketBucketsResponse {
  version: string;
  buckets: PocketBucket[];
}

/** The bucket of an id: its first two hex characters. */
export function bucketOf(id: string): number {
  return Number.parseInt(id.slice(0, 2), 16);
}

/** A barcode in one spelling: a 12-digit UPC-A becomes the matching EAN-13. */
export function canonicalBarcode(code: string): string | null {
  const normal = normalizeBarcode(code);
  if (normal === null) return null;
  return /^\d{12}$/.test(normal) ? `0${normal}` : normal;
}

/** Search text folded like the web search grammar: accents stripped, lowercase. */
export function pocketSearchText(...parts: Array<string | null>): string {
  return parts
    .filter((p): p is string => p !== null)
    .join(' ')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

/** Reads "0,1,ff": deduped, sorted bucket numbers, or null when the list is not usable. */
export function parseBucketList(raw: string): number[] | null {
  const items = raw.split(',');
  const seen = new Set<number>();
  for (const item of items) {
    if (!/^[0-9a-fA-F]{1,2}$/.test(item)) return null;
    seen.add(Number.parseInt(item, 16));
  }
  if (seen.size === 0 || seen.size > POCKET_MAX_BUCKETS_PER_REQUEST) return null;
  return [...seen].sort((a, b) => a - b);
}
