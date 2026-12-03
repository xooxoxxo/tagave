import { z } from 'zod';

export const labelSummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  country: z.string().nullable(),
  mbid: z.string().nullable(),
  discogsId: z.number().int().nullable(),
  albumCount: z.number().int().nonnegative(),
  yearFrom: z.number().int().nullable(),
  yearTo: z.number().int().nullable(),
}).strict();
export type LabelSummary = z.infer<typeof labelSummarySchema>;

export const labelsListResponseSchema = z.object({
  items: z.array(labelSummarySchema),
  total: z.number().int().nonnegative(),
}).strict();
export type LabelsListResponse = z.infer<typeof labelsListResponseSchema>;

export const labelFormatCountSchema = z.object({
  format: z.string(),
  count: z.number().int().nonnegative(),
}).strict();
export type LabelFormatCount = z.infer<typeof labelFormatCountSchema>;

export const labelAlbumItemSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  artistCredit: z.string(),
  year: z.number().int().nullable(),
  catalogNumber: z.string().nullable(),
  formatSummary: z.string(),
  coverUrl: z.string().nullable(),
  releaseDate: z.string().nullable(),
}).strict();
export type LabelAlbumItem = z.infer<typeof labelAlbumItemSchema>;

export const labelDetailResponseSchema = z.object({
  label: z.object({
    id: z.string().uuid(),
    name: z.string(),
    country: z.string().nullable(),
    mbid: z.string().nullable(),
    discogsId: z.number().int().nullable(),
  }).strict(),
  albumCount: z.number().int().nonnegative(),
  yearFrom: z.number().int().nullable(),
  yearTo: z.number().int().nullable(),
  formats: z.array(labelFormatCountSchema),
  albums: z.array(labelAlbumItemSchema),
}).strict();
export type LabelDetailResponse = z.infer<typeof labelDetailResponseSchema>;
