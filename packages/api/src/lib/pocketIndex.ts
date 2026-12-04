/**
 * The pocket index (Record Store Mode, Track 4 PR 4B): the whole library as
 * compact rows a phone caches, so a shop with no reception still answers "do
 * I own this?". Rows fall into 256 buckets by the first byte of their id; each
 * bucket carries a short hash, and the manifest's version is a hash of the
 * 256, so a phone fetches only the buckets that changed.
 *
 * The rows answer what the barcode lookup and the album pages answer: albums
 * on disk (not ignored, not deleted), copies on the shelf (SHELF_COPY) listed
 * as the collection lists them (collection_item_listed), and the wantlist
 * this person sees (WANT_VISIBLE).
 *
 * A copy carries every barcode the online lookup finds it by: its own, its
 * linked pressing's, and those of a linked app's mirror of it (shown but not
 * listed), which is folded into the own record rather than sent as a row.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { albumLiveSql } from '@tagave/db';
import {
  POCKET_BUCKET_COUNT,
  bucketOf,
  canonicalBarcode,
  type PocketAlbumRow,
  type PocketBucket,
  type PocketManifest,
  type PocketPhysicalRow,
  type PocketWantRow,
} from '@tagave/shared';
import type { getDb } from '../db.js';
import { physicalNames, qualityLine, SHELF_COPY, WANT_VISIBLE } from './barcodeLookup.js';
import { HAS_LOCAL } from '../routes/music/collection.js';

type Db = ReturnType<typeof getDb>;

export interface PocketRows {
  albums: PocketAlbumRow[];
  physical: PocketPhysicalRow[];
  wantlist: PocketWantRow[];
}

const LIVE_LA = sql.raw(albumLiveSql('la.id'));

/** The first artist credited on a release group, as the home page names it. */
const rgArtist = (rgRef: string) => sql.raw(`left join lateral (
    select coalesce(rga.credited_name, a.name) as artist
      from release_group_artists rga
      join artists a on a.id = rga.artist_id
     where rga.release_group_id = ${rgRef}
     order by rga.position, rga.artist_id limit 1
  ) rga_a on ${rgRef} is not null`);

const yearOf = (date: string | Date | null | undefined): number | null => {
  if (!date) return null;
  const y = date instanceof Date ? date.getUTCFullYear() : parseInt(String(date).slice(0, 4), 10);
  return Number.isFinite(y) && y > 0 ? y : null;
};

const barcodeOf = (code: string | null): string | null => (code ? canonicalBarcode(code) : null);

export interface PhysicalSourceRow {
  id: string; basic_info: Record<string, unknown> | null; formats: unknown; shelf_location: string | null; year: number | null;
  own_barcode: string | null; release_barcode: string | null; release_group_id: string | null; has_local: boolean;
  listed: boolean; relayed: boolean; discogs_release_id: number | null;
}

/**
 * Shelf copies as rows: the listed ones only (as the collection counts
 * them), each with every barcode that finds it. A copy shown but not listed
 * is a linked app's mirror of an own record of the same Discogs release; its
 * barcodes join that record's (each own copy of the release, when there are
 * several).
 */
export function pocketPhysical(rows: PhysicalSourceRow[]): PocketPhysicalRow[] {
  const codesOf = (r: PhysicalSourceRow) => [r.own_barcode, r.release_barcode].map(barcodeOf).filter((c): c is string => c !== null);
  const mirrored = new Map<number, string[]>();
  for (const r of rows) {
    if (r.listed || r.discogs_release_id === null) continue;
    mirrored.set(r.discogs_release_id, [...(mirrored.get(r.discogs_release_id) ?? []), ...codesOf(r)]);
  }
  return rows.filter((r) => r.listed).map((r): PocketPhysicalRow => {
    const names = physicalNames(r.basic_info, r.formats);
    const primary = barcodeOf(r.own_barcode ?? r.release_barcode);
    const extra = [...codesOf(r), ...(!r.relayed && r.discogs_release_id !== null ? mirrored.get(r.discogs_release_id) ?? [] : [])];
    const rest = [...new Set(extra)].filter((c) => c !== primary).sort();
    return [
      r.id, names.title, names.artist, r.year && r.year > 0 ? r.year : null, names.format, r.shelf_location,
      primary, r.release_group_id, r.has_local === true, primary === null ? rest : [primary, ...rest],
    ];
  });
}

/**
 * Whether gzip may be sent for this Accept-Encoding (RFC 9110 12.5.3): gzip
 * (or x-gzip) named with a q above 0, or, when it is not named, `*` with a q
 * above 0. `gzip;q=0` and `*;q=0` refuse it.
 */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const text = Array.isArray(header) ? header.join(',') : header ?? '';
  let named: number | null = null;
  let star: number | null = null;
  for (const part of text.split(',')) {
    const [coding, ...params] = part.trim().split(';').map((x) => x.trim());
    if (!coding) continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(p);
      if (m) q = Number.parseFloat(m[1]!);
    }
    if (!Number.isFinite(q)) q = 0;
    const name = coding.toLowerCase();
    if (name === 'gzip' || name === 'x-gzip') named = Math.max(named ?? 0, q);
    else if (name === '*') star = Math.max(star ?? 0, q);
  }
  if (named !== null) return named > 0;
  return star !== null && star > 0;
}

export async function readPocketRows(db: Db, libraryId: string, userId: string): Promise<PocketRows> {
  const [albumRows, physicalRows, wantRows] = await Promise.all([
    db.execute(sql`
      select la.id::text as id,
             coalesce(rg.title, la.title_guess) as title,
             coalesce(rga_a.artist, la.artist_guess) as artist,
             rg.first_release_date, la.year_guess,
             la.release_group_id::text as release_group_id,
             la.formats, afc.max_bit_depth, afc.max_sample_rate,
             r.barcode
        from local_albums la
        left join release_groups rg on rg.id = la.release_group_id
        ${rgArtist('la.release_group_id')}
        left join album_filter_counts afc on afc.album_id = la.id
        left join releases r on r.id = la.release_id
       where la.library_id = ${libraryId} and la.state <> 'ignored' and ${LIVE_LA}`) as unknown as Promise<Array<{
        id: string; title: string | null; artist: string | null; first_release_date: string | Date | null; year_guess: number | null;
        release_group_id: string | null; formats: string[] | null; max_bit_depth: number | null; max_sample_rate: number | null; barcode: string | null;
      }>>,
    db.execute(sql`
      select collection_items.id::text as id, collection_items.basic_info, collection_items.formats, collection_items.shelf_location,
             case when collection_items.basic_info->>'year' ~ '^[0-9]+$' then (collection_items.basic_info->>'year')::int end as year,
             collection_items.barcode as own_barcode, r.barcode as release_barcode,
             collection_items.release_group_id::text as release_group_id,
             ${HAS_LOCAL} as has_local,
             collection_item_listed(collection_items) as listed,
             collection_source_relayed(collection_items.collection_source_id) as relayed,
             collection_items.discogs_release_id
        from collection_items
        left join releases r on r.id = collection_items.release_id
       where ${SHELF_COPY(libraryId, 'collection_items')}`) as unknown as Promise<PhysicalSourceRow[]>,
    db.execute(sql`
      select w.id::text as id,
             coalesce(rg.title, w.title) as title,
             coalesce(rga_a.artist, w.artist) as artist,
             rg.id::text as release_group_id
        from wantlist_items w
        -- as /me/wantlist resolves it: by id, else (none stored yet) by MusicBrainz id
        left join release_groups rg on rg.id = w.release_group_id
                                    or (w.release_group_id is null and w.release_group_mbid is not null and rg.mbid = w.release_group_mbid)
        ${rgArtist('rg.id')}
       where w.library_id = ${libraryId} and w.removed_at is null and ${WANT_VISIBLE(userId)}`) as unknown as Promise<Array<{
        id: string; title: string | null; artist: string | null; release_group_id: string | null;
      }>>,
  ]);
  return {
    albums: albumRows.map((r): PocketAlbumRow => [
      r.id, r.title, r.artist, yearOf(r.first_release_date) ?? (r.year_guess && r.year_guess > 0 ? r.year_guess : null),
      r.release_group_id, qualityLine(r.formats, r.max_bit_depth, r.max_sample_rate), barcodeOf(r.barcode),
    ]),
    physical: pocketPhysical(physicalRows),
    wantlist: wantRows.map((r): PocketWantRow => [r.id, r.title, r.artist, r.release_group_id]),
  };
}

const hash16 = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16);
const byId = <T extends [string, ...unknown[]]>(a: T, b: T): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/** All 256 buckets, rows sorted by id inside each; an empty bucket hashes to ''. */
export function pocketBuckets(rows: PocketRows): PocketBucket[] {
  const buckets: PocketBucket[] = Array.from({ length: POCKET_BUCKET_COUNT }, (_, bucket) => ({
    bucket, hash: '', albums: [], physical: [], wantlist: [],
  }));
  for (const r of rows.albums) buckets[bucketOf(r[0])]!.albums.push(r);
  for (const r of rows.physical) buckets[bucketOf(r[0])]!.physical.push(r);
  for (const r of rows.wantlist) buckets[bucketOf(r[0])]!.wantlist.push(r);
  for (const b of buckets) {
    b.albums.sort(byId);
    b.physical.sort(byId);
    b.wantlist.sort(byId);
    if (b.albums.length || b.physical.length || b.wantlist.length) {
      b.hash = hash16(JSON.stringify([b.albums, b.physical, b.wantlist]));
    }
  }
  return buckets;
}

/**
 * The manifest: the account it is for, the 256 hashes, and a version that is
 * a hash of both, so an ETag never matches another account's copy.
 */
export function pocketManifest(buckets: PocketBucket[], counts: PocketManifest['counts'], userId: string): PocketManifest {
  const hashes = buckets.map((b) => b.hash);
  return { userId, version: hash16(`${userId}|${hashes.join(',')}`), generatedAt: new Date().toISOString(), counts, buckets: hashes };
}
