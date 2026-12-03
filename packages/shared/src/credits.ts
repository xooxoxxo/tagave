import { z } from 'zod';

export const creditRoleGroupSchema = z.enum([
  'producer',
  'mixing',
  'mastering',
  'engineer',
  'studio',
  'musician',
  'other',
]);
export type CreditRoleGroupView = z.infer<typeof creditRoleGroupSchema>;

export const albumCreditEntrySchema = z.object({
  id: z.string().uuid(),
  artistId: z.string().uuid().nullable(),
  name: z.string(),
  role: z.string(),
  attributes: z.array(z.string()),
  placeName: z.string().nullable(),
  trackPositions: z.array(z.number().int().positive()),
  source: z.string(),
}).strict();
export type AlbumCreditEntry = z.infer<typeof albumCreditEntrySchema>;

export const albumCreditGroupSchema = z.object({
  roleGroup: creditRoleGroupSchema,
  label: z.string(),
  entries: z.array(albumCreditEntrySchema),
}).strict();
export type AlbumCreditGroup = z.infer<typeof albumCreditGroupSchema>;

export const albumCreditHighlightSchema = z.object({
  roleGroup: creditRoleGroupSchema,
  label: z.string(),
  artistId: z.string().uuid().nullable(),
  name: z.string(),
}).strict();
export type AlbumCreditHighlight = z.infer<typeof albumCreditHighlightSchema>;

export const albumCreditsResponseSchema = z.object({
  groups: z.array(albumCreditGroupSchema),
  highlights: z.array(albumCreditHighlightSchema),
}).strict();
export type AlbumCreditsResponse = z.infer<typeof albumCreditsResponseSchema>;

export const personCreditAlbumSchema = z.object({
  albumId: z.string().uuid(),
  releaseGroupId: z.string().uuid().nullable(),
  title: z.string(),
  artistCredit: z.string(),
  year: z.number().int().nullable(),
  coverUrl: z.string().nullable(),
  roles: z.array(z.string()),
  roleGroups: z.array(creditRoleGroupSchema),
  trackCount: z.number().int().nonnegative(),
}).strict();
export type PersonCreditAlbum = z.infer<typeof personCreditAlbumSchema>;

export const personCreditsResponseSchema = z.object({
  artist: z.object({
    id: z.string().uuid(),
    name: z.string(),
    country: z.string().nullable(),
    type: z.string().nullable(),
  }).strict(),
  countsByRoleGroup: z.record(z.string(), z.number().int().nonnegative()),
  items: z.array(personCreditAlbumSchema),
  total: z.number().int().nonnegative(),
}).strict();
export type PersonCreditsResponse = z.infer<typeof personCreditsResponseSchema>;

export const creditsBrowseItemSchema = z.object({
  kind: z.enum(['person', 'studio']),
  artistId: z.string().uuid().nullable(),
  placeMbid: z.string().nullable(),
  name: z.string(),
  roleGroups: z.array(creditRoleGroupSchema),
  albumCount: z.number().int().nonnegative(),
}).strict();
export type CreditsBrowseItem = z.infer<typeof creditsBrowseItemSchema>;

export const creditsBrowseResponseSchema = z.object({
  items: z.array(creditsBrowseItemSchema),
}).strict();
export type CreditsBrowseResponse = z.infer<typeof creditsBrowseResponseSchema>;
