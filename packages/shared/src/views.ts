import { z } from 'zod';
import type { QueueTrack } from './playQueue.js';

/**
 * A filter that takes one value or several. The wire form is a repeated query
 * parameter (`?genre=Rock&genre=Jazz`); a single string still parses, so saved
 * views written before multi-select keep working.
 */
function multi<T extends z.ZodTypeAny>(inner: T, max = 20) {
  return z
    .preprocess(
      (v) => (v === undefined || v === null || v === '' ? undefined : Array.isArray(v) ? v : [v]),
      z.array(inner).min(1).max(max),
    )
    .optional();
}

const isoCountrySchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
  z.string().regex(/^[A-Z]{2}$/),
);

export const albumStateFilterSchema = z.enum(['matched', 'needs_review', 'unidentified', 'pending', 'as_is', 'ignored']);
export const albumGapFilterSchema = z.enum(['incomplete_album', 'duplicate', 'quality', 'none']);
export const albumResolutionSchema = z.enum(['hi_res', 'cd', 'dsd', 'lossy']);
export type AlbumResolution = z.infer<typeof albumResolutionSchema>;

export const albumReleaseTypeSchema = z.enum([
  'Album',
  'EP',
  'Single',
  'Live',
  'Compilation',
  'Soundtrack',
  'Remix',
  'Bootleg',
]);
export type AlbumReleaseType = z.infer<typeof albumReleaseTypeSchema>;

export const albumPlayedFilterSchema = z.enum(['unplayed', 'played', 'played_90d', 'stale_1y']);
export type AlbumPlayedFilter = z.infer<typeof albumPlayedFilterSchema>;

export const albumVersionsFilterSchema = z.enum(['all', 'preferred']);
export type AlbumVersionsFilter = z.infer<typeof albumVersionsFilterSchema>;

/**
 * Album grid query (spec BRW-1 + Focus 2.0): every filter and sort is
 * URL-encoded so a view is bookmarkable, and a saved view stores exactly this object.
 */
export const albumsQuerySchema = z.object({
  q: z.string().max(200).optional().describe('Title/artist substring'),
  artist: z.string().max(255).optional(),
  artistId: z.string().uuid().optional().describe('Artist id: albums whose release group credits that artist, in any position'),
  folder: z.string().max(2048).optional().describe('Folder relative to its scan root: albums in it or below it'),
  root: z.string().uuid().optional().describe('Scan root id: only albums with files under that root (pairs with folder)'),
  sort: z.enum(['artist', 'title', 'year', 'added_date', 'rating', 'listened']).optional(),
  state: multi(albumStateFilterSchema, 6),
  not_state: multi(albumStateFilterSchema, 6),
  decided: z.enum(['auto_strong', 'chip_rule', 'first_candidate', 'by_me', 'manual_mbid', 'model']).optional(),
  review: z.enum(['reviewed', 'unreviewed', 'rated', 'listened', 'unplayed']).optional(),
  genre: multi(z.string().max(100), 30).describe('Discogs genre/style or MB genre tag'),
  not_genre: multi(z.string().max(100), 30),
  decade: multi(z.coerce.number().int().min(1900).max(2100), 15).describe('First year of each decade, e.g. 1990'),
  not_decade: multi(z.coerce.number().int().min(1900).max(2100), 15),
  format: multi(z.string().max(20), 12).describe("'lossless' | 'lossy' | 'mixed' | containers such as 'flac'"),
  not_format: multi(z.string().max(20), 12),
  label: multi(z.string().max(255), 20),
  not_label: multi(z.string().max(255), 20),
  owned: z.enum(['both', 'digital']).optional().describe("'both' = also in the physical collection"),
  gap: multi(albumGapFilterSchema, 4),
  not_gap: multi(albumGapFilterSchema, 4),
  resolution: multi(albumResolutionSchema, 4),
  not_resolution: multi(albumResolutionSchema, 4),
  release_type: multi(albumReleaseTypeSchema, 8),
  not_release_type: multi(albumReleaseTypeSchema, 8),
  country: multi(isoCountrySchema, 20),
  not_country: multi(isoCountrySchema, 20),
  min_bit_depth: z.coerce.number().int().min(8).max(64).optional(),
  min_sample_rate: z.coerce.number().int().min(8000).max(768000).optional(),
  year_from: z.coerce.number().int().min(1900).max(2100).optional(),
  year_to: z.coerce.number().int().min(1900).max(2100).optional(),
  played: albumPlayedFilterSchema.optional(),
  min_plays: z.coerce.number().int().min(0).max(10000).optional(),
  max_plays: z.coerce.number().int().min(0).max(10000).optional(),
  liked: z.enum(['yes']).optional().describe("'yes' = only the albums the person liked"),
  versions: albumVersionsFilterSchema.optional().describe("'preferred' collapses sibling digital versions to one per release group"),
  view: z.enum(['grid', 'list']).optional(),
}).strict();

export type AlbumsQuery = z.infer<typeof albumsQuerySchema>;

export function validateAlbumsYearRange(q: Pick<AlbumsQuery, 'year_from' | 'year_to'>): string | null {
  if (q.year_from !== undefined && q.year_to !== undefined && q.year_from > q.year_to) {
    return 'year_from must be less than or equal to year_to';
  }
  return null;
}

export {
  MULTI_FILTER_KEYS,
  INCLUDE_MULTI_FILTER_KEYS,
  EXCLUDE_MULTI_FILTER_KEYS,
  EXCLUDE_KEY_FOR,
  INCLUDE_KEY_FOR,
  isExcludeFilterKey,
  type MultiFilterKey,
  type IncludeMultiFilterKey,
  type ExcludeMultiFilterKey,
} from './viewKeys.js';

export const facetCountSchema = z.object({ value: z.string(), label: z.string().optional(), count: z.number().int() }).strict();

export const yearBoundsSchema = z.object({
  min: z.number().int().nullable(),
  max: z.number().int().nullable(),
}).strict();

export const albumFilterCountsSchema = z.object({
  total: z.number().int(),
  states: z.array(facetCountSchema),
  formats: z.array(facetCountSchema).describe('lossless / lossy / mixed'),
  containers: z.array(facetCountSchema),
  decades: z.array(facetCountSchema),
  genres: z.array(facetCountSchema),
  labels: z.array(facetCountSchema),
  review: z.array(facetCountSchema),
  gaps: z.array(facetCountSchema),
  owned: z.array(facetCountSchema),
  decided: z.array(facetCountSchema),
  /** the person's liked albums among these ('yes') */
  liked: z.array(facetCountSchema).optional(),
  /** Focus 2.0 facets */
  resolutions: z.array(facetCountSchema).optional(),
  releaseTypes: z.array(facetCountSchema).optional(),
  countries: z.array(facetCountSchema).optional(),
  played: z.array(facetCountSchema).optional(),
  yearBounds: yearBoundsSchema.optional(),
}).strict();

export type AlbumFilterCounts = z.infer<typeof albumFilterCountsSchema>;

export const savedViewSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  query: albumsQuerySchema,
  nspSync: z.boolean().default(false),
  nspFilename: z.string().nullable().default(null),
  nspSyncedAt: z.string().datetime().nullable().default(null),
  nspError: z.string().nullable().default(null),
  createdAt: z.string().datetime(),
}).strict();

export type SavedView = z.infer<typeof savedViewSchema>;

export const createSavedViewSchema = z.object({
  name: z.string().min(1).max(80),
  query: albumsQuerySchema,
}).strict();

export type CreateSavedView = z.infer<typeof createSavedViewSchema>;

export const patchSavedViewSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  query: albumsQuerySchema.optional(),
  nspSync: z.boolean().optional(),
}).strict();

export type PatchSavedView = z.infer<typeof patchSavedViewSchema>;

export const queryQueueModeSchema = z.enum(['order', 'shuffle']);
export type QueryQueueMode = z.infer<typeof queryQueueModeSchema>;

export const albumsQueueRequestSchema = z.object({
  query: albumsQuerySchema.default({}),
  mode: queryQueueModeSchema.default('order'),
  maxTracks: z.number().int().min(1).max(300).default(150),
}).strict();

export type AlbumsQueueRequest = z.infer<typeof albumsQueueRequestSchema>;

export const savedViewQueueRequestSchema = z.object({
  mode: queryQueueModeSchema.default('order'),
  maxTracks: z.number().int().min(1).max(300).default(150),
}).strict();

export type SavedViewQueueRequest = z.infer<typeof savedViewQueueRequestSchema>;

export interface QueryQueueResponse {
  tracks: QueueTrack[];
  totalMatchingAlbums: number;
  truncated: boolean;
}

export interface NspPreviewResponse {
  filename: string;
  content: Record<string, unknown>;
  warnings: string[];
}

/**
 * Bulk actions on a grid selection (spec §14.2 "multi-select … for bulk
 * actions"). Either an explicit id list or "everything matching the current
 * filters"; jobs are capped so one click cannot flood the provider budget.
 */
export const bulkAlbumActionSchema = z.enum(['ignore', 'unignore', 'as_is', 'identify', 'fetch_art', 'prefer']);
export type BulkAlbumAction = z.infer<typeof bulkAlbumActionSchema>;

export const BULK_JOB_CAP = 2000;
export const BULK_UPDATE_CAP = 20000;

export const bulkAlbumsRequestSchema = z.object({
  action: bulkAlbumActionSchema,
  albumIds: z.array(z.string().uuid()).min(1).max(1000).optional(),
  allMatching: z.boolean().optional().describe('Apply to every album matching `query` instead of `albumIds`'),
  query: albumsQuerySchema.optional(),
}).strict().refine((d) => !!d.albumIds?.length || d.allMatching === true, {
  message: 'albumIds or allMatching required',
});

export type BulkAlbumsRequest = z.infer<typeof bulkAlbumsRequestSchema>;

export const bulkAlbumsResultSchema = z.object({
  action: bulkAlbumActionSchema,
  matched: z.number().int().describe('Albums the selection resolved to'),
  updated: z.number().int(),
  queued: z.number().int(),
  skippedAlreadyQueued: z.number().int().default(0).describe('Albums that already had a job waiting; their job was lifted to bulk priority instead'),
  capped: z.boolean().describe('The selection was larger than the cap for this action'),
}).strict();

export type BulkAlbumsResult = z.infer<typeof bulkAlbumsResultSchema>;
