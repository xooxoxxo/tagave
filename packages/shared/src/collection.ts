/**
 * Record Store Mode (Track 4 Bet #4, PR 4A): physical copies tagave keeps on
 * its own (collection source provider 'tagave', no Discogs needed), the
 * collector fields every copy can carry (shelf, purchase, matrix / runout,
 * barcode), and the barcode lookup.
 *
 *   POST  /api/v1/libraries/:libraryId/collection/items           library.edit: add (source 'tagave' or 'discogs')
 *   PATCH /api/v1/libraries/:libraryId/collection/items/:itemId   library.edit: change a copy's details
 *   GET   /api/v1/libraries/:libraryId/collection/barcode/:code   catalog.read: owned? and which pressing
 *
 * Collector fields stay in tagave: they are never written to Discogs. Notes
 * and the two condition grades are Discogs fields on a Discogs copy, so
 * changing them there queues collection.push.
 */
import { z } from 'zod';

/** The format picker of a copy tagave keeps on its own. */
export const PHYSICAL_FORMATS = ['Vinyl', 'CD', 'Cassette', 'Other'] as const;
export type PhysicalFormat = (typeof PHYSICAL_FORMATS)[number];

/** Discogs' grading scale, best first: what the condition selects offer. */
export const CONDITION_GRADES = [
  'Mint (M)', 'Near Mint (NM or M-)', 'Very Good Plus (VG+)', 'Very Good (VG)',
  'Good Plus (G+)', 'Good (G)', 'Fair (F)', 'Poor (P)',
] as const;

/**
 * A scanned or typed barcode as tagave stores and compares it: spaces and
 * dashes dropped, letters upper-cased. EAN-8, EAN-13, UPC-A / UPC-E (digits)
 * and Code 128 (letters and digits, up to 48). Null when it is none of these.
 */
export function normalizeBarcode(raw: string): string | null {
  const code = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (/^\d{6,14}$/.test(code)) return code;
  if (/^[0-9A-Z.]{4,48}$/.test(code) && /\d/.test(code)) return code;
  return null;
}

const text = (max: number) => z.string().trim().max(max);
/** An optional text field: '' clears it (null). */
const clearable = (max: number) => text(max).transform((s) => (s === '' ? null : s)).nullable().optional();

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Use a date like 2026-12-03' })
  .refine(isCalendarDate, { message: 'Not a date' });

/** A real day: 2025-02-31 is not one (Date.parse would roll it into March; Postgres refuses it). */
function isCalendarDate(s: string): boolean {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const barcodeField = z.string().max(64).transform((s, ctx) => {
  if (s.trim() === '') return null;
  const code = normalizeBarcode(s);
  if (!code) {
    ctx.addIssue({ code: 'custom', message: 'Not a barcode' });
    return z.NEVER;
  }
  return code;
}).nullable().optional();

/** The fields a copy carries in tagave alone, plus notes and the two grades. */
export const collectorFieldsSchema = z.object({
  shelfLocation: clearable(120),
  purchaseDate: isoDate.or(z.literal('').transform(() => null)).nullable().optional(),
  purchasePriceCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  purchaseCurrency: z.string().trim().regex(/^[A-Za-z]{3}$/, { message: 'Use a three-letter currency code' })
    .transform((s) => s.toUpperCase()).or(z.literal('').transform(() => null)).nullable().optional(),
  purchaseShop: clearable(160),
  matrixRunout: clearable(2000),
  barcode: barcodeField,
  mediaCondition: clearable(50),
  sleeveCondition: clearable(50),
  notes: clearable(2000),
});
export type CollectorFieldsInput = z.input<typeof collectorFieldsSchema>;

/** What a copy tagave keeps on its own says about itself (Discogs copies take theirs from Discogs). */
const identityFields = {
  title: text(300).min(1).optional(),
  artist: text(300).optional(),
  year: z.number().int().min(1800).max(2200).nullable().optional(),
  format: z.enum(PHYSICAL_FORMATS).optional(),
};

/**
 * POST /libraries/:libraryId/collection/items. `source: 'discogs'` (the
 * default, as before) adds by a Discogs release URL or id and pushes it to
 * Discogs; `source: 'tagave'` keeps the copy in tagave alone. A tagave copy
 * needs a title, or a release tagave can name it by (MusicBrainz release or
 * release group, Discogs release).
 */
export const physicalAddSchema = collectorFieldsSchema.extend({
  source: z.enum(['tagave', 'discogs']).optional(),
  input: text(300).optional(),
  discogsReleaseId: z.number().int().positive().optional(),
  releaseMbid: z.string().uuid().optional(),
  releaseGroupMbid: z.string().uuid().optional(),
  ...identityFields,
  anotherCopy: z.boolean().optional(),
  folderId: z.number().int().optional(),
  rating: z.number().int().min(0).max(5).optional(),
}).strict().superRefine((b, ctx) => {
  if ((b.source ?? 'discogs') === 'discogs') {
    if (!b.input && !b.discogsReleaseId) ctx.addIssue({ code: 'custom', path: ['input'], message: 'Paste a Discogs release URL or ID' });
    return;
  }
  if (!b.title && !b.releaseMbid && !b.releaseGroupMbid && !b.discogsReleaseId) {
    ctx.addIssue({ code: 'custom', path: ['title'], message: 'Give the record a title' });
  }
});
export type PhysicalAddRequest = z.input<typeof physicalAddSchema>;

/** PATCH /libraries/:libraryId/collection/items/:itemId: only what is sent changes. */
export const physicalPatchSchema = collectorFieldsSchema.extend(identityFields).strict();
export type PhysicalPatchRequest = z.input<typeof physicalPatchSchema>;

/** The collector fields of a copy, as the collection list answers them. */
export interface CollectorFieldsView {
  shelfLocation: string | null;
  purchaseDate: string | null;
  purchasePriceCents: number | null;
  purchaseCurrency: string | null;
  purchaseShop: string | null;
  matrixRunout: string | null;
  barcode: string | null;
}

/** A copy's album's Lidarr request, on "Shelf without files". */
export interface CollectionLidarrView {
  state: 'wanted' | 'downloading' | 'imported' | 'done' | 'not_found';
  progress: number | null;
}

/* ---------- barcode lookup ---------- */

/** A copy on the shelf with this barcode (or of a release that carries it). */
export interface BarcodeOwnedPhysical {
  itemId: string;
  title: string | null;
  artist: string | null;
  format: string | null;
  shelfLocation: string | null;
}

/** An album on disk of a release with this barcode. */
export interface BarcodeOwnedDigital {
  albumId: string;
  title: string | null;
  artist: string | null;
  /** "FLAC 24/96", "MP3": null when tagave has not read the files yet */
  quality: string | null;
}

/** A pressing MusicBrainz or Discogs knows by this barcode. */
export interface BarcodeCandidate {
  source: 'musicbrainz' | 'discogs';
  releaseMbid: string | null;
  releaseGroupMbid: string | null;
  discogsReleaseId: number | null;
  title: string;
  artist: string;
  year: number | null;
  country: string | null;
  format: string | null;
  label: string | null;
  catalogNumber: string | null;
  ownedDigital: boolean;
  ownedPhysical: boolean;
  inWantlist: boolean;
}

export type BarcodeRemoteState = 'ok' | 'skipped' | 'failed';

export interface BarcodeLookupView {
  code: string;
  physical: BarcodeOwnedPhysical[];
  digital: BarcodeOwnedDigital[];
  candidates: BarcodeCandidate[];
  remote: { musicbrainz: BarcodeRemoteState; discogs: BarcodeRemoteState };
}

/**
 * "Already owned on Vinyl (Shelf B3) · FLAC 24/96": null when nothing with
 * this barcode is owned. Without a local barcode hit, a pressing the library
 * holds by its release (a synced Discogs copy carries no barcode) still counts.
 */
export function barcodeOwnedLine(view: Pick<BarcodeLookupView, 'physical' | 'digital'> & { candidates?: BarcodeCandidate[] }): string | null {
  const copy = view.physical[0];
  const album = view.digital[0];
  if (!copy && !album) {
    const shelf = view.candidates?.some((c) => c.ownedPhysical) ?? false;
    const disk = view.candidates?.some((c) => c.ownedDigital) ?? false;
    if (shelf) return disk ? 'Already on your shelf · On disk' : 'Already on your shelf';
    return disk ? 'Already on disk' : null;
  }
  const parts: string[] = [];
  if (copy) {
    const where = copy.shelfLocation ? ` (Shelf ${copy.shelfLocation})` : '';
    parts.push(`Already owned on ${copy.format ?? 'a physical copy'}${where}`);
  }
  if (album) parts.push(copy ? (album.quality ?? 'On disk') : `Already on disk${album.quality ? ` as ${album.quality}` : ''}`);
  return parts.join(' · ');
}
