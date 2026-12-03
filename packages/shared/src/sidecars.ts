import { z } from 'zod';
import { accurateRipStatusSchema } from './audioIntegrity.js';

export const scanKindSchema = z.enum(['back', 'inlay', 'tray', 'disc', 'booklet', 'other']);
export type ScanKind = z.infer<typeof scanKindSchema>;

export const sidecarBookletSchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  ready: z.boolean(),
  contentUrl: z.string(),
}).strict();
export type SidecarBooklet = z.infer<typeof sidecarBookletSchema>;

export const sidecarScanSchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  scanKind: scanKindSchema,
  sizeBytes: z.number().int().nonnegative().nullable(),
  ready: z.boolean(),
  contentUrl: z.string(),
}).strict();
export type SidecarScan = z.infer<typeof sidecarScanSchema>;

export const sidecarFileSummarySchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
}).strict();
export type SidecarFileSummary = z.infer<typeof sidecarFileSummarySchema>;

export const albumSidecarsResponseSchema = z.object({
  booklets: z.array(sidecarBookletSchema),
  scans: z.array(sidecarScanSchema),
  logs: z.array(sidecarFileSummarySchema),
  cues: z.array(sidecarFileSummarySchema),
}).strict();
export type AlbumSidecarsResponse = z.infer<typeof albumSidecarsResponseSchema>;

export const ownedDigitalVersionSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  artistCredit: z.string(),
  year: z.number().int().nullable(),
  country: z.string().nullable(),
  formats: z.array(z.string()),
  bitDepth: z.number().int().nullable(),
  sampleRate: z.number().int().nullable(),
  isLossless: z.boolean(),
  isMixed: z.boolean(),
  trackCount: z.number().int().nonnegative(),
  preferred: z.boolean(),
  state: z.string(),
  label: z.string().nullable(),
  catalogNumber: z.string().nullable(),
  coverUrl: z.string().nullable(),
  isCurrent: z.boolean(),
  /** Track 4 §4.1 quiet badges: album DR14 (0..30) once quality.audit measured it */
  drScore: z.number().int().nullable().optional(),
  /** best AccurateRip verdict among the album's rip logs */
  accurateRipStatus: accurateRipStatusSchema.nullable().optional(),
  /** tracks whose spectrum looks like a lossy transcode */
  suspectTracks: z.number().int().nonnegative().optional(),
}).strict();
export type OwnedDigitalVersion = z.infer<typeof ownedDigitalVersionSchema>;

export const ownedPhysicalVersionSchema = z.object({
  id: z.string().uuid(),
  folder: z.string(),
  format: z.string().nullable(),
  mediaCondition: z.string().nullable(),
  sleeveCondition: z.string().nullable(),
  rating: z.number().int().nullable(),
  discogsReleaseId: z.number().int().nullable(),
  label: z.string().nullable(),
  catalogNumber: z.string().nullable(),
}).strict();
export type OwnedPhysicalVersion = z.infer<typeof ownedPhysicalVersionSchema>;

export const ownedVersionsResponseSchema = z.object({
  digital: z.array(ownedDigitalVersionSchema),
  physical: z.array(ownedPhysicalVersionSchema),
  totalCount: z.number().int().nonnegative(),
}).strict();
export type OwnedVersionsResponse = z.infer<typeof ownedVersionsResponseSchema>;

export const preferAlbumResponseSchema = z.object({
  albumId: z.string().uuid(),
  preferred: z.boolean(),
  versions: ownedVersionsResponseSchema,
}).strict();
export type PreferAlbumResponse = z.infer<typeof preferAlbumResponseSchema>;
