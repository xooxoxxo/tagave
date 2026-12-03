import { z } from 'zod';
import { folderLinkBaseProblem } from './folderLink.js';
import { tagPoliciesSchema } from './tagPlan.js';
import { REACH_VALUES } from './musicFolder.js';

/**
 * Scan root configuration per LIB-1
 * Each root represents a mounted path where audio files are stored
 */
export const scanRootSchema = z.object({
  id: z.string().uuid().describe('Scan root ID (UUIDv7)'),
  libraryId: z.string().uuid(),
  path: z.string().describe('Absolute path inside the container'),
  displayName: z.string().describe('Human-readable name for the scan root'),
  writable: z.boolean().describe('Whether tag writes are permitted on this root (owner intent)'),
  enabled: z.boolean().describe('Whether scans will visit this root'),
  pollIntervalS: z.number().int().positive().describe('Polling interval in seconds (default 6 hours = 21600)'),
  validationStatus: z.enum(['pending', 'ok', 'missing', 'not_directory', 'unreadable']).describe('Validation status from the worker (LIB-1)'),
  validationMessage: z.string().nullable().optional().describe('Details if validation failed or mount is read-only'),
  validatedAt: z.string().datetime().nullable().optional().describe('ISO 8601 timestamp of last validation'),
  probeWritable: z.boolean().nullable().optional().describe('Observed write ability on the worker host'),
  lastScanAt: z.string().datetime().optional().describe('ISO 8601 timestamp of the last completed scan'),
  lastStatus: z.string().nullable().optional().describe('Status of the last scan; null until the first scan'),
  albumsFound: z.number().int().nonnegative().optional().describe('Albums with at least one present file under this root (list only)'),
  tracksFound: z.number().int().nonnegative().optional().describe('Present audio files under this root (list only)'),
  folderLink: z.string().nullable().optional().describe('Base the album page opens folders under this root with, e.g. smb://nas/music/ (null: no link)'),
  reach: z.enum(REACH_VALUES).optional().describe('What the folder watch last saw (0097); unknown until its first reading'),
  reachSince: z.string().datetime().nullable().optional().describe('ISO 8601 timestamp of the last reach change'),
  waiting: z.object({
    scans: z.number().int().nonnegative(),
    tagWrites: z.number().int().nonnegative(),
    other: z.number().int().nonnegative(),
  }).optional().describe('Work that waits for this folder to come back, by kind'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();

export type ScanRoot = z.infer<typeof scanRootSchema>;

/** 202 from POST /libraries/:id/scan-roots/:rootId/scan: the scan job, queued. */
export interface StartScanResponse {
  id: string;
  type: 'scan.root';
  mode: 'full' | 'quick';
  state: 'created';
  createdAt: string;
  /** the folder is offline or not connected: the scan runs once it is back */
  waiting?: true;
}

/** 202 from POST /libraries/:id/albums/:albumId/rescan: a scan.dir per folder of the album's files. */
export interface AlbumRescanResponse {
  queued: Array<{ scanRootId: string; dirPath: string; jobId: string | null; alreadyQueued: boolean }>;
  /** a folder it queued is on a music folder that is offline or not connected: the scans run once it is back */
  waiting?: true;
}

/**
 * validationMessage the worker stores on an 'ok' root that has nothing in it.
 * Docker on macOS mounts a folder it does not share with its VM as an empty
 * directory, with no error; this is how that case reaches the UI.
 */
export const SCAN_ROOT_EMPTY_MESSAGE = 'folder is empty';

/**
 * A scan the music folder's going offline cut short marks and matches nothing
 * (vault "tagave - Offline Library Spec"). The worker writes it as the
 * cancelled job run's error. A queued scan parks, and the Jobs list shows its
 * parked row alone (Waiting, "Music folder offline"). A scan.dir run
 * in-process after a move parks nothing: the folder's return scans the whole
 * root. The Jobs list leaves such runs out either way.
 */
export const SCAN_OFFLINE_SKIP = 'the music folder went offline during the scan, so nothing was marked missing';

/**
 * Validate a scan root path (O-16): must be a non-empty absolute POSIX path
 * up to 1024 chars, with no NUL bytes and no `..` traversal segments.
 */
export function scanRootPathProblem(raw: string): string | null {
  if (raw.length === 0) return 'Path is required';
  if (raw.length > 1024) return 'Path must be at most 1024 characters';
  if (raw.includes('\0')) return 'Path must not contain NUL bytes';
  if (!raw.startsWith('/')) return 'Path must be an absolute path starting with /';
  const segments = raw.split('/');
  if (segments.includes('..')) return 'Path must not contain .. traversal segments';
  return null;
}

/**
 * Create scan root request
 */
export const createScanRootSchema = z.object({
  path: z.string()
    .min(1, 'Path is required')
    .max(1024, 'Path must be at most 1024 characters')
    .refine((v) => !v.includes('\0'), { message: 'Path must not contain NUL bytes' })
    .refine((v) => v.startsWith('/'), { message: 'Path must be an absolute path starting with /' })
    .refine((v) => !v.split('/').includes('..'), { message: 'Path must not contain .. traversal segments' })
    .describe('Absolute path inside the container'),
  displayName: z.string().describe('Human-readable name for the scan root'),
  writable: z.boolean().default(true).describe('Whether tag writes are permitted on this root'),
  enabled: z.boolean().default(true).describe('Whether scans will visit this root'),
  pollIntervalS: z.number().int().min(60, 'At least 60 seconds').default(21600).describe('Polling interval in seconds, at least 60 (default 6 hours)'),
}).strict();

export type CreateScanRootRequest = z.infer<typeof createScanRootSchema>;

/**
 * Patch scan root request
 */
export const patchScanRootSchema = z.object({
  displayName: z.string().optional(),
  writable: z.boolean().optional(),
  enabled: z.boolean().optional(),
  pollIntervalS: z.number().int().min(60, 'At least 60 seconds').optional().describe('Rescan every, in seconds (at least 60)'),
  folderLink: z.string().max(1024).nullable().optional()
    .refine((v) => v == null || folderLinkBaseProblem(v) === null, { message: 'Use a link such as smb://nas/music/ or file:///Volumes/music/' })
    .describe('Open-folder base for albums under this root; empty or null removes it'),
}).strict();

export type PatchScanRootRequest = z.infer<typeof patchScanRootSchema>;

/**
 * Library configuration per Section 11.1
 * In v1, there is one library per owner
 */
export const librarySchema = z.object({
  id: z.string().uuid().describe('Library ID (UUIDv7)'),
  ownerUserId: z.string().uuid(),
  name: z.string().describe('User-friendly library name'),
  settings: z.record(z.string(), z.any()).optional().describe('Settings stored as JSON (see spec Section 12.8)'),
  app: z.string().optional().describe('The app the library is for (music, books); music when absent'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();

export type Library = z.infer<typeof librarySchema>;

/**
 * Scan statistics per LIB-7
 * Reported after each scan completes
 */
export const scanStatsSchema = z.object({
  filesSeen: z.number().int().nonnegative().describe('Total files visited'),
  filesAdded: z.number().int().nonnegative().describe('New files added'),
  filesChanged: z.number().int().nonnegative().describe('Files with changed size or mtime'),
  filesMissing: z.number().int().nonnegative().describe('Previously indexed files no longer found'),
  filesErrored: z.number().int().nonnegative().describe('Files that failed to parse'),
  formats: z.record(z.string(), z.number()).optional().describe('Breakdown by audio format (container type)'),
  elapsedMs: z.number().int().nonnegative().optional().describe('Scan duration in milliseconds'),
  throughputFilesPerSecond: z.number().positive().optional().describe('Average files per second'),
}).strict();

export type ScanStats = z.infer<typeof scanStatsSchema>;

/**
 * Genre map configuration per XO-310
 * Whitelist of canonical genres and aliases for tag normalization
 */
export const genreMapSchema = z.object({
  whitelist: z.array(z.string().min(1)).max(100).describe('List of canonical genre names'),
  aliases: z.record(z.string(), z.string().min(1)).default({}).describe('Mapping of tags to canonical genres (lower-case keys)'),
  maxGenres: z.number().int().min(1).max(10).describe('Maximum number of genres to return'),
}).strict();

export type GenreMap = z.infer<typeof genreMapSchema>;

/**
 * Follow rules configuration per XO-301 GAP-2
 * Determines which MusicBrainz release groups are followed and tracked
 */
export const followRulesSchema = z.object({
  includePrimary: z.array(z.enum(['Album', 'EP', 'Single'])).default(['Album']).describe('Primary release types to include (Album, EP, Single)'),
  excludeSecondary: z.array(z.enum(['Compilation', 'Live', 'Remix', 'DJ-mix', 'Mixtape/Street', 'Demo', 'Soundtrack'])).default(['Compilation', 'Live', 'Remix', 'DJ-mix', 'Mixtape/Street', 'Demo', 'Soundtrack']).describe('Secondary types to exclude'),
  autoFollowMinAlbums: z.number().int().min(1).max(10).default(2).describe('Minimum albums by artist to auto-follow (1–10)'),
}).strict();

export type FollowRules = z.infer<typeof followRulesSchema>;

/**
 * Lint rules configuration per TAG-6
 * Toggle individual quality rules on or off (all true by default)
 */
export const lintRulesSchema = z.object({
  inconsistentAlbumFields: z.boolean().default(true).describe('Flag inconsistent album/albumartist/date/totaltracks'),
  missingMbIds: z.boolean().default(true).describe('Flag tracks missing MusicBrainz recording or release-track IDs'),
  trackNumberIssues: z.boolean().default(true).describe('Flag missing or duplicate track numbers'),
  titleCaseAnomalies: z.boolean().default(true).describe('Flag title case issues (all lowercase or ALL CAPS)'),
  emptyRequiredFields: z.boolean().default(true).describe('Flag empty required fields (title, artist, album, tracknumber)'),
  discNumberGaps: z.boolean().default(true).describe('Flag disc number gaps'),
  noEmbeddedArt: z.boolean().default(true).describe('Flag albums with no embedded art'),
}).strict();

export type LintRules = z.infer<typeof lintRulesSchema>;

/**
 * Library settings view per PLT-4 (token configuration) and XO-310 (genres) and TAG-6 (lint rules) and XO-301 (discography)
 * Returned by GET /libraries/:id/settings
 */
export const librarySettingsViewSchema = z.object({
  contactString: z.string().nullable().describe('Contact info for Discogs requests'),
  discogsTokenSet: z.boolean().describe('Whether a Discogs token is configured'),
  discogsTokenHint: z.string().nullable().describe('Last 4 characters of the Discogs token for hint purposes'),
  acoustidKeySet: z.boolean().describe('Whether an AcoustID key is configured'),
  acoustidKeyHint: z.string().nullable().describe('Last 4 characters of the AcoustID key for hint purposes'),
  onboardingCompletedAt: z.string().datetime().nullable().describe('ISO 8601 timestamp when onboarding was completed'),
  setupChecklistDismissedAt: z.string().datetime().nullable().default(null).describe('ISO 8601 timestamp when the owner dismissed the setup checklist on Home'),
  genreMap: genreMapSchema.describe('Genre canonicalisation configuration (required)'),
  lintRules: lintRulesSchema.describe('Lint rule toggles (TAG-6; defaults all true)'),
  tagPolicy: tagPoliciesSchema.optional().describe('Tag write policy (preset + per-field overrides)'),
  tagWritesEnabled: z.boolean().default(false).describe('Whether tag writes are enabled (default false per spec §12.8)'),
  discographyRefreshEnabled: z.boolean().default(false).describe('Whether weekly discography refreshes are enabled (XO-301; default false)'),
  followRules: followRulesSchema.describe('Rules for following artists and filtering release groups (XO-301 GAP-2; defaults provided)'),
  fingerprintingEnabled: z.boolean().default(false).describe('IDN-5: fingerprint unidentified albums and look them up on AcoustID (needs the key; default false)'),
}).strict();

export type LibrarySettingsView = z.infer<typeof librarySettingsViewSchema>;

/**
 * Library settings patch request per PLT-4, XO-310, TAG-6, and XO-301
 * Body for PATCH /libraries/:id/settings
 */
export const patchLibrarySettingsSchema = z.object({
  contactString: z.string().min(3).optional().describe('Contact info for Discogs requests'),
  discogsToken: z.union([z.string().min(10), z.null()]).optional().describe('Discogs API token (null to clear)'),
  acoustidKey: z.union([z.string().min(8), z.null()]).optional().describe('AcoustID key (null to clear)'),
  onboardingCompletedAt: z.string().datetime().nullable().optional().describe('ISO 8601 timestamp when onboarding was completed'),
  setupChecklistDismissedAt: z.string().datetime().nullable().optional().describe('ISO 8601 timestamp when the owner dismissed the setup checklist on Home'),
  genreMap: genreMapSchema.optional().describe('Genre canonicalisation configuration'),
  lintRules: lintRulesSchema.optional().describe('Lint rule toggles (TAG-6)'),
  tagPolicy: tagPoliciesSchema.refine((p) => p.preset !== 'manual' && p.preset !== 'revert' && p.preset !== 'replaygain' && !p.values && !p.revertOf, { message: 'The manual, revert and ReplayGain presets are for one-off plans, not a library default' }).optional().describe('Tag write policy (preset + per-field overrides)'),
  // No .default() here: Zod 4 applies a default inside .optional(), so a PATCH
  // without this key would switch tag writes off.
  tagWritesEnabled: z.boolean().optional().describe('Whether tag writes are enabled (default false per spec §12.8)'),
  discographyRefreshEnabled: z.boolean().optional().describe('Whether weekly discography refreshes are enabled (XO-301)'),
  followRules: followRulesSchema.optional().describe('Rules for following artists and filtering release groups (XO-301)'),
  fingerprintingEnabled: z.boolean().optional().describe('IDN-5: fingerprint unidentified albums and look them up on AcoustID'),
}).strict();

export type PatchLibrarySettings = z.infer<typeof patchLibrarySettingsSchema>;
