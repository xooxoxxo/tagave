import { z } from 'zod';

/**
 * Quiet Personal Listening Ledger (GET /api/v1/me/listening/ledger, `self`).
 *
 * Strict per-user private ledger across `player_plays`, `player_listens`, and
 * manual `listens` (never leaks across household users).
 */

const YEAR_WINDOW_RE = /^(19|20)\d{2}$/;

export const listeningLedgerWindowSchema = z
  .string()
  .trim()
  .refine(
    (v) => v === 'month' || v === 'year' || v === 'all' || YEAR_WINDOW_RE.test(v),
    'window must be month, year, all, or a 4-digit year (YYYY)',
  )
  .default('month');

/**
 * The shape of an IANA zone name: an area, then `/`-separated parts (Europe/Amsterdam,
 * America/Argentina/Buenos_Aires, Etc/GMT+5, UTC). Numeric offsets (+02:00, UTC+2)
 * and POSIX strings (EST5EDT) are refused: Postgres reads them with other signs.
 */
const IANA_NAME_RE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/;

/** An IANA time zone name this runtime knows (Europe/Amsterdam, UTC); never a numeric offset. */
export function isValidTimeZone(tz: string): boolean {
  if (!IANA_NAME_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The zone's canonical IANA name (Asia/Calcutta becomes Asia/Kolkata, utc becomes UTC), the one sent to SQL. */
export function canonicalTimeZone(tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
}

/** The calendar the window and the timeline's days follow; UTC when absent. */
export const listeningLedgerTimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isValidTimeZone, 'tz must be an IANA time zone name (Europe/Amsterdam), not an offset')
  .transform(canonicalTimeZone)
  .default('UTC');

export const listeningLedgerQuerySchema = z.object({
  window: listeningLedgerWindowSchema,
  tz: listeningLedgerTimeZoneSchema,
  libraryId: z.string().uuid().optional(),
  cursor: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type ListeningLedgerQuery = z.infer<typeof listeningLedgerQuerySchema>;

export interface ListeningLedgerSummary {
  totalPlays: number;
  totalMinutes: number;
  uniqueAlbums: number;
  uniqueArtists: number;
  firstTimeAlbums: number;
  rediscoveredAlbums: number;
}

export interface ListeningLedgerTopAlbum {
  id: string;
  title: string;
  artistCredit: string | null;
  year: number | null;
  coverUrl: string | null;
  plays: number;
  minutes: number;
}

export interface ListeningLedgerTopArtist {
  id: string;
  name: string;
  plays: number;
  minutes: number;
}

export interface ListeningLedgerTopLabel {
  id: string;
  name: string;
  plays: number;
  minutes: number;
}

export interface ListeningLedgerYearBucket {
  year: number;
  count: number;
}

export type ListeningLedgerTimelineKind = 'play' | 'album_listen' | 'manual_listen';

export interface ListeningLedgerTimelineItem {
  id: string;
  kind: ListeningLedgerTimelineKind;
  occurredAt: string;
  title: string;
  artist: string | null;
  album: string | null;
  localAlbumId: string | null;
  coverUrl: string | null;
  durationMs: number | null;
  tracksHeard: number | null;
  tracksTotal: number | null;
  format: string | null;
  source: string;
}

export interface ListeningLedgerTimelineDay {
  /** calendar date (YYYY-MM-DD) in the requested time zone (`tz`, UTC by default) */
  date: string;
  items: ListeningLedgerTimelineItem[];
}

export interface ListeningLedgerView {
  window: string;
  /** the time zone the window's bounds and the timeline's days follow (absent from older servers: UTC) */
  tz?: string;
  libraryId: string | null;
  availableYears: number[];
  summary: ListeningLedgerSummary;
  topAlbums: ListeningLedgerTopAlbum[];
  topArtists: ListeningLedgerTopArtist[];
  topLabels: ListeningLedgerTopLabel[];
  releaseYearHistogram: ListeningLedgerYearBucket[];
  timeline: ListeningLedgerTimelineDay[];
  nextCursor: string | null;
}
