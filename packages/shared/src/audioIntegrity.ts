/**
 * Audiophile Integrity & Mastering Lab shared contracts (Track 4 §4.1).
 *
 * - GET  /api/v1/libraries/:libraryId/albums/:albumId/integrity
 * - GET  /api/v1/libraries/:libraryId/files/:fileId/spectrogram
 * - POST /api/v1/libraries/:libraryId/integrity/audit
 * - POST /api/v1/libraries/:libraryId/integrity/verify
 */
import { z } from 'zod';

export const integrityStatusSchema = z.enum(['ok', 'corrupt', 'truncated', 'error']);
export type IntegrityStatus = z.infer<typeof integrityStatusSchema>;

export const transcodeVerdictSchema = z.enum(['lossless', 'suspect', 'inconclusive', 'not_applicable']);
export type AudioTranscodeVerdict = z.infer<typeof transcodeVerdictSchema>;

export const ripperKindSchema = z.enum(['eac', 'xld', 'whipper', 'unknown']);
export type AudioRipperKind = z.infer<typeof ripperKindSchema>;

export const accurateRipStatusSchema = z.enum(['verified', 'partial', 'mismatch', 'not_in_db', 'none']);
export type AudioAccurateRipStatus = z.infer<typeof accurateRipStatusSchema>;

export const trackIntegritySchema = z.object({
  fileId: z.string().uuid(),
  localTrackId: z.string().uuid(),
  discNo: z.number().int().nullable(),
  trackNo: z.number().int().nullable(),
  title: z.string().nullable(),
  relPath: z.string(),
  container: z.string().nullable(),
  codec: z.string().nullable(),
  lossless: z.boolean().nullable(),
  sampleRate: z.number().int().nullable(),
  bitDepth: z.number().int().nullable(),
  integrityStatus: integrityStatusSchema.nullable(),
  integrityError: z.string().nullable(),
  integrityCheckedAt: z.string().datetime().nullable(),
  lufsIntegrated: z.number().nullable(),
  truePeakDbtp: z.number().nullable(),
  rgTrackGainDb: z.number().nullable(),
  rgTrackPeak: z.number().nullable(),
  rgAlbumGainDb: z.number().nullable(),
  rgAlbumPeak: z.number().nullable(),
  drScore: z.number().int().nullable(),
  albumDrScore: z.number().int().nullable(),
  spectralCutoffHz: z.number().int().nullable(),
  spectralConfidence: z.number().nullable(),
  transcodeVerdict: transcodeVerdictSchema.nullable(),
  hasSpectrogram: z.boolean(),
  spectrogramUrl: z.string().nullable(),
  analyzedAt: z.string().datetime().nullable(),
  /** the measurements describe an older version of the file (its size or mtime changed since) */
  stale: z.boolean().optional(),
});
export type TrackIntegrityView = z.infer<typeof trackIntegritySchema>;

export const ripLogViewSchema = z.object({
  sidecarFileId: z.string().uuid(),
  filename: z.string(),
  ripper: ripperKindSchema.nullable(),
  accurateRipStatus: accurateRipStatusSchema.nullable(),
  accurateRipConfidence: z.number().int().nullable(),
  tracksVerified: z.number().int().nullable(),
  tracksTotal: z.number().int().nullable(),
  checksumValid: z.boolean().nullable(),
  summary: z.record(z.string(), z.unknown()).nullable(),
  parsedAt: z.string().datetime(),
});
export type RipLogView = z.infer<typeof ripLogViewSchema>;

export const albumIntegritySummarySchema = z.object({
  totalTracks: z.number().int().nonnegative(),
  analyzedTracks: z.number().int().nonnegative(),
  verifiedTracks: z.number().int().nonnegative(),
  corruptTracks: z.number().int().nonnegative(),
  suspectTranscodeTracks: z.number().int().nonnegative(),
  albumDrScore: z.number().int().nullable(),
  rgAlbumGainDb: z.number().nullable(),
  rgAlbumPeak: z.number().nullable(),
  avgLufsIntegrated: z.number().nullable(),
  maxTruePeakDbtp: z.number().nullable(),
  accurateRipStatus: accurateRipStatusSchema.nullable(),
  accurateRipConfidence: z.number().int().nullable(),
});
export type AlbumIntegritySummary = z.infer<typeof albumIntegritySummarySchema>;

/** Album facts the Duplicate Quality Advisor compares beside the measurements (PR 3B). */
export const albumIntegrityFactsSchema = z.object({
  title: z.string().nullable(),
  artist: z.string().nullable(),
  releaseGroupId: z.string().uuid().nullable(),
  /** tracks on the matched release; null when the album is not matched */
  expectedTracks: z.number().int().nonnegative().nullable(),
  /** any of the album's files carries a cover picture */
  hasEmbeddedArt: z.boolean(),
  /** plays of this copy in the player, everyone's */
  playCount: z.number().int().nonnegative(),
  /** the first folder, relative to its scan root */
  folder: z.string().nullable(),
  preferred: z.boolean(),
});
export type AlbumIntegrityFacts = z.infer<typeof albumIntegrityFactsSchema>;

export const albumIntegrityResponseSchema = z.object({
  albumId: z.string().uuid(),
  album: albumIntegrityFactsSchema.optional(),
  summary: albumIntegritySummarySchema,
  tracks: z.array(trackIntegritySchema),
  ripLogs: z.array(ripLogViewSchema),
  /** an audit or decode check of this album is queued or running */
  measuring: z.boolean().optional(),
});
export type AlbumIntegrityResponse = z.infer<typeof albumIntegrityResponseSchema>;

export const triggerIntegrityAuditSchema = z.object({
  albumId: z.string().uuid().optional(),
  fileId: z.string().uuid().optional(),
  force: z.boolean().optional(),
}).strict();
export type TriggerIntegrityAudit = z.infer<typeof triggerIntegrityAuditSchema>;

export const triggerIntegrityVerifySchema = z.object({
  albumId: z.string().uuid().optional(),
  fileId: z.string().uuid().optional(),
  force: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).strict();
export type TriggerIntegrityVerify = z.infer<typeof triggerIntegrityVerifySchema>;

export interface TriggerIntegrityResponse {
  queued: boolean;
  scope: 'album' | 'file' | 'library';
  jobId: string | null;
}
