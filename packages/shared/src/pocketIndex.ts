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

/**
 * A copy on the shelf, listed as the online collection lists it
 * (collection_item_listed): a linked app's mirror of an own record is not a
 * row of its own; its barcodes join the own record's `barcodes`.
 */
export type PocketPhysicalRow = [
  id: string,
  title: string | null,
  artist: string | null,
  year: number | null,
  formatLabel: string | null,
  shelfLocation: string | null,
  /** The copy's own barcode, else its pressing's: the one to show. Canonical. */
  barcode: string | null,
  releaseGroupId: string | null,
  hasLocal: boolean,
  /**
   * Every canonical barcode that finds this copy, as the online barcode
   * lookup matches it: the copy's own, its linked pressing's, and those of a
   * linked app's mirror folded into it. `barcode` first when set, the rest
   * sorted, no repeats; [] when none. Always sent by the server; optional
   * only for rows stored by an older client (read them as [barcode]).
   */
  barcodes?: string[],
];

export type PocketWantRow = [
  id: string,
  title: string | null,
  artist: string | null,
  releaseGroupId: string | null,
];

export interface PocketManifest {
  /**
   * The account the server computed this for (the session user whose
   * wantlist it chose). A client stores the copy under this id, not its own
   * idea of who is signed in, and drops an answer for someone else.
   */
  userId: string;
  /** Hash of the 256 bucket hashes and userId: never the same for two accounts. */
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
  /** The account these rows were computed for, as PocketManifest.userId. */
  userId: string;
  /**
   * The manifest version the buckets were cut from. A client checks it
   * against the manifest it asked from, and each bucket's `hash` against that
   * manifest's `buckets[bucket]`; a mismatch means the library moved between
   * the two requests.
   */
  version: string;
  buckets: PocketBucket[];
}

/** The bucket of an id: its first two hex characters. */
export function bucketOf(id: string): number {
  return Number.parseInt(id.slice(0, 2), 16);
}

/** Whether the GS1 check digit of an EAN-8, UPC-A, EAN-13 or GTIN-14 is right. */
export function gtinCheckDigitOk(code: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop()!;
  // from the right, the digit next to the check digit weighs 3, then 1, 3, 1…
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** A barcode in one spelling: a 12-digit UPC-A becomes the matching EAN-13. */
export function canonicalBarcode(code: string): string | null {
  const normal = normalizeBarcode(code);
  if (normal === null) return null;
  return /^\d{12}$/.test(normal) ? `0${normal}` : normal;
}

/**
 * A compact UPC-E (8 digits: number system, 6 digits, check) as the UPC-A it
 * stands for; null for what is not one. Only the shape is read here: an EAN-8
 * can have it too (upcEAlias checks the UPC check digit).
 */
export function upcEToUpcA(code: string): string | null {
  if (!/^[01]\d{7}$/.test(code)) return null;
  const ns = code[0]!;
  const d = code.slice(1, 7);
  const check = code[7]!;
  const last = d[5]!;
  let body: string;
  if (last <= '2') body = `${d.slice(0, 2)}${last}0000${d.slice(2, 5)}`;
  else if (last === '3') body = `${d.slice(0, 3)}00000${d.slice(3, 5)}`;
  else if (last === '4') body = `${d.slice(0, 4)}00000${d[4]}`;
  else body = `${d.slice(0, 5)}0000${last}`;
  return `${ns}${body}${check}`;
}

/** A UPC-A (12 digits, number system 0 or 1) as its compact UPC-E, when it has one; else null. */
export function upcAToUpcE(code: string): string | null {
  if (!/^[01]\d{11}$/.test(code)) return null;
  const ns = code[0]!;
  const m = code.slice(1, 6);
  const p = code.slice(6, 11);
  const check = code[11]!;
  let six: string | null = null;
  if (/^\d\d[012]00$/.test(m) && p.startsWith('00')) six = `${m.slice(0, 2)}${p.slice(2, 5)}${m[2]}`;
  else if (m.endsWith('00') && p.startsWith('000')) six = `${m.slice(0, 3)}${p.slice(3, 5)}3`;
  else if (m.endsWith('0') && p.startsWith('0000')) six = `${m.slice(0, 4)}${p[4]}4`;
  else if (p.startsWith('0000') && p[4]! >= '5') six = `${m}${p[4]}`;
  if (six === null) return null;
  const compact = `${ns}${six}${check}`;
  // only the one spelling that expands back to this code
  return upcEToUpcA(compact) === code ? compact : null;
}

/**
 * The UPC-A an 8-digit code stands for when it is a UPC-E: number system 0
 * or 1 and the expanded code's check digit right. An EAN-8 (another number
 * system, or a check digit that only adds up as an EAN-8) is not one.
 */
export function upcEAlias(code: string): string | null {
  const upcA = upcEToUpcA(code);
  return upcA && gtinCheckDigitOk(upcA) ? upcA : null;
}

/**
 * Every canonical spelling a barcode lookup matches: the code
 * (canonicalBarcode) and, for a UPC-E, the other form: a compact UPC-E
 * finds its expanded EAN-13 and the expanded code finds the compact one.
 */
export function barcodeLookupKeys(code: string): string[] {
  const canonical = canonicalBarcode(code);
  if (canonical === null) return [];
  const out = [canonical];
  if (/^\d{8}$/.test(canonical)) {
    const upcA = upcEAlias(canonical);
    if (upcA) out.push(`0${upcA}`);
  } else if (/^0\d{12}$/.test(canonical) && gtinCheckDigitOk(canonical)) {
    const compact = upcAToUpcE(canonical.slice(1));
    if (compact) out.push(compact);
  }
  return out;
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
