/**
 * DJ (the dj module; api › routes/dj.ts, vault "tagave - DJ Module"): what
 * the player's DJ engine reads about the tracks it mixes, and the module's
 * Settings › Modules page. While the module is off every /me/dj route
 * answers 404.
 */
import { z } from 'zod';
import type { QueueTrack } from './playQueue.js';

/** At most this many ids per GET /me/dj/tracks and POST /me/dj/analyze. */
export const DJ_TRACKS_MAX = 50;

/**
 * GET /api/v1/me/dj/tracks?ids=a,b,c (player.use): one per id asked for that
 * exists, in the order asked. The analysis fields are null until dj.analyze
 * has measured the track (the request queues it); bpm and firstBeatMs are
 * also null when the track has no steady pulse, the trim points when it is
 * silent throughout.
 */
export interface DjTrackInfo {
  localTrackId: string;
  /** beats per minute (80–180, three decimals) */
  bpm: number | null;
  /** 0–1 */
  bpmConfidence: number | null;
  /** the beat grid: firstBeatMs + k · 60000 / bpm */
  firstBeatMs: number | null;
  /** where the sound starts and ends (−45 dBFS RMS, 20 ms windows), from the track's start */
  trimStartMs: number | null;
  trimEndMs: number | null;
  durationMs: number;
  /** a stable id of the track's album (the local album): gapless detection */
  albumKey: string | null;
  trackNo: number | null;
  discNo: number | null;
  /** integrated loudness (LUFS): the integrity lab's for a whole file it measured as it is now, else the analysis' own */
  lufsIntegrated: number | null;
  /** true peak (dBTP), from the same measurement as lufsIntegrated */
  truePeakDbtp: number | null;
  /** the key on the Camelot wheel ('8A'); null when the key is unclear */
  camelotKey: string | null;
  /** the same key by name ('A minor') */
  musicalKey: string | null;
  /**
   * dj.analyze will (re)measure this track: no analysis yet, its file changed,
   * or analysed before key and loudness (migration 0105), so the fields above
   * may still fill in; ask again later. False once measured (a track with no
   * key or tempo stays that way), for a failure within the week, or a file
   * that is gone.
   */
  analysisPending: boolean;
}

/** GET /api/v1/me/dj/peaks/:localTrackId (player.use): the Advanced decks' waveform. */
export interface DjPeaks {
  /** 0–1, ~900 bins over the whole track */
  peaks: number[];
}

/** POST /api/v1/me/dj/analyze (player.use): measure these tracks next (the queue's next few). */
export const djAnalyzeSchema = z.object({
  localTrackIds: z.array(z.string().uuid()).min(1).max(DJ_TRACKS_MAX),
}).strict();

export interface DjAnalyzeResult {
  /** tracks sent to the analysis queue (the others are measured or already on their way) */
  queued: number;
}

/**
 * The module's settings (crossfade, beat-aligned, …): placeholder, filled
 * by the player engine's part of the module.
 */
export type DjSettings = Record<string, unknown>;

/** GET/PUT /api/v1/settings/dj (system.manage): Settings › Modules › DJ. */
export interface DjModuleView {
  enabled: boolean;
  /** tracks measured (without an error) */
  analyzed: number;
  /** tracks in the library */
  tracks: number;
  settings: DjSettings;
}

export const djModuleSchema = z.object({ enabled: z.boolean() }).strict();

/**
 * Simple mode, each person's own (Settings › Modules › DJ): kept in their
 * user_prefs row (0087, GET/PUT /api/v1/me/prefs { dj }), so it follows them
 * between devices; the device that plays applies them.
 */
export type DjCrossfade = 'off' | 'fixed' | 'auto';

export const DJ_LENGTH_MIN_SEC = 2;
export const DJ_LENGTH_MAX_SEC = 12;

export const djSimpleSettingsSchema = z.object({
  crossfade: z.enum(['off', 'fixed', 'auto']),
  /** seconds, for Fixed */
  lengthSec: z.number().int().min(DJ_LENGTH_MIN_SEC).max(DJ_LENGTH_MAX_SEC),
  beatAligned: z.boolean(),
  /** never fade between consecutive tracks of one album */
  gaplessAlbums: z.boolean(),
  /** every track brought to the same loudness (-14 LUFS); a row stored before it reads as On */
  loudnessMatch: z.boolean().default(true),
}).strict();
export type DjSimpleSettings = z.infer<typeof djSimpleSettingsSchema>;

export const DJ_DEFAULTS: DjSimpleSettings = { crossfade: 'off', lengthSec: 6, beatAligned: false, gaplessAlbums: true, loudnessMatch: true };

/** This browser's copy of the person's Simple mode (read before the server answers). */
export const DJ_SETTINGS_STORAGE_KEY = 'tagave-dj';

/**
 * The Camelot wheel (harmonic mixing): 1–12 round the circle of fifths, A
 * for the minor key, B for its relative major ('8A' is A minor, '8B' C
 * major). The api's mixes-well and the player's next-track pick both read
 * these.
 */
export type CamelotKey = string;
export const CAMELOT_RE = /^(1[0-2]|[1-9])[AB]$/;

function parseCamelot(key: string): { n: number; letter: 'A' | 'B' } | null {
  if (!CAMELOT_RE.test(key)) return null;
  return { n: Number(key.slice(0, -1)), letter: key.slice(-1) as 'A' | 'B' };
}

/** One step round the wheel, 12 and 1 next to each other. */
function wheelStep(n: number, by: number): number {
  return ((n - 1 + by + 12) % 12) + 1;
}

/**
 * How two keys mix: the same key, one step round the wheel in the same
 * letter, or the relative major/minor (same number, other letter); null
 * for anything else, or a key that is not a Camelot code.
 */
export function camelotCompatible(a: string, b: string): 'same' | 'adjacent' | 'relative' | null {
  const x = parseCamelot(a);
  const y = parseCamelot(b);
  if (!x || !y) return null;
  if (x.letter === y.letter) {
    if (x.n === y.n) return 'same';
    if (wheelStep(x.n, 1) === y.n || wheelStep(x.n, -1) === y.n) return 'adjacent';
    return null;
  }
  return x.n === y.n ? 'relative' : null;
}

/** The keys that mix with this one (itself first): four, or none for a key that is not a Camelot code. */
export function camelotNeighbours(key: string): string[] {
  const k = parseCamelot(key);
  if (!k) return [];
  const other = k.letter === 'A' ? 'B' : 'A';
  return [`${k.n}${k.letter}`, `${wheelStep(k.n, -1)}${k.letter}`, `${wheelStep(k.n, 1)}${k.letter}`, `${k.n}${other}`];
}

/** At most this many suggestions per GET /me/dj/mixes-well (12 unless asked). */
export const MIXES_WELL_MAX = 20;

/** One suggestion: a track of the same library that mixes with the source. */
export interface DjMixesWellItem {
  track: QueueTrack;
  /** one decimal */
  bpm: number;
  camelotKey: string | null;
  /** how the keys mix; null when the source has no key */
  keyMatch: 'same' | 'adjacent' | 'relative' | null;
  /** the track's BPM against the source's: within 6%, or within 6% of half or double it */
  tempo: 'same' | 'half' | 'double';
}

/**
 * GET /api/v1/me/dj/mixes-well/:localTrackId?limit= (player.use): tracks of
 * the source's library that mix with it, best first, without the caller's
 * queue. No items while the source has no BPM yet.
 */
export interface DjMixesWellView {
  source: { localTrackId: string; bpm: number | null; camelotKey: string | null };
  items: DjMixesWellItem[];
}
