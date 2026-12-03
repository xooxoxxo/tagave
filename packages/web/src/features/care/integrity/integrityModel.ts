/**
 * Integrity Lab (Library care, Track 4 §4.1 · PR 3B): the plain-language
 * labels for quality.audit / quality.integrity / riplog.parse results, the
 * spectrogram's frequency scale, and the Duplicate Quality Advisor's
 * deterministic comparison. Pure functions; the views and tests share them.
 */
import type {
  AlbumIntegrityResponse, AudioAccurateRipStatus, AudioTranscodeVerdict, IntegrityStatus, TrackIntegrityView,
} from '@tagave/shared';

/** The stored spectrogram spans 0 Hz to the file's Nyquist, at most 22.05 kHz (spectralCutoff.ts). */
export function spectrogramTopHz(sampleRate: number | null | undefined): number {
  const nyquist = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate / 2 : 22_050;
  return Math.min(nyquist, 22_050);
}

/** Where a frequency sits on the spectrogram, as a percentage from its top edge (clamped). */
export function hzFromTopPct(hz: number, topHz: number): number {
  if (!(topHz > 0)) return 100;
  return Math.max(0, Math.min(100, (1 - hz / topHz) * 100));
}

/** `16.1 kHz`, `22.05 kHz`; one decimal unless a second one matters. */
export function khz(hz: number | null | undefined): string {
  if (typeof hz !== 'number' || !Number.isFinite(hz)) return 'Unknown';
  const k = hz / 1000;
  const two = Math.round(k * 100) / 100;
  const one = Math.round(k * 10) / 10;
  return `${Math.abs(two - one) < 0.001 ? one.toFixed(1) : two.toFixed(2)} kHz`;
}

export const lufs = (v: number | null | undefined): string => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} LUFS` : 'Not measured');
export const dbtp = (v: number | null | undefined): string => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(1)} dBTP` : 'Not measured');
export const gainDb = (v: number | null | undefined): string => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 'Not measured';
  const r = Math.round(v * 10) / 10;
  return `${r > 0 ? '+' : ''}${(Object.is(r, -0) ? 0 : r).toFixed(1)} dB`;
};
export const drLabel = (v: number | null | undefined): string => (typeof v === 'number' ? `DR${v}` : 'Not measured');
export const percent = (v: number | null | undefined): string => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 100)}%` : 'Unknown');

/** DR14 bands (Pleasurize Music): 14 and up is open, 8 to 13 transitional, 7 and below squashed. */
export function drTone(v: number | null | undefined): 'ok' | 'warn' | 'neutral' {
  if (typeof v !== 'number') return 'neutral';
  if (v >= 14) return 'ok';
  if (v <= 7) return 'warn';
  return 'neutral';
}

export function verdictLabel(v: AudioTranscodeVerdict | null | undefined): string {
  switch (v) {
    case 'lossless': return 'Lossless spectrum';
    case 'suspect': return 'Likely transcode';
    case 'inconclusive': return 'Inconclusive';
    case 'not_applicable': return 'Lossy source';
    default: return 'Not measured';
  }
}

export function integrityLabel(v: IntegrityStatus | null | undefined): string {
  switch (v) {
    case 'ok': return 'Decodes cleanly';
    case 'corrupt': return 'Corrupt';
    case 'truncated': return 'Truncated';
    case 'error': return 'Could not check';
    default: return 'Not checked';
  }
}

export function accurateRipLabel(status: AudioAccurateRipStatus | null | undefined, confidence?: number | null): string {
  switch (status) {
    case 'verified': return typeof confidence === 'number' && confidence > 0 ? `AccurateRip verified · ${confidence}` : 'AccurateRip verified';
    case 'partial': return 'AccurateRip partly verified';
    case 'mismatch': return 'AccurateRip mismatch';
    case 'not_in_db': return 'Not in AccurateRip';
    case 'none': return 'No AccurateRip check';
    default: return 'No rip log';
  }
}

export function accurateRipTone(status: AudioAccurateRipStatus | null | undefined): 'ok' | 'warn' | 'neutral' {
  if (status === 'verified') return 'ok';
  if (status === 'mismatch' || status === 'partial') return 'warn';
  return 'neutral';
}

/** The suspect tracks of an album, in album order; the ones with a stored spectrogram first. */
/**
 * Measurements belong to files, and cue-sheet tracks share one file: one entry
 * per file, its first track standing for it, with how many tracks it holds.
 */
export function perFile(tracks: readonly TrackIntegrityView[]): Array<TrackIntegrityView & { trackCount: number }> {
  const out = new Map<string, TrackIntegrityView & { trackCount: number }>();
  for (const t of tracks) {
    const seen = out.get(t.fileId);
    if (seen) seen.trackCount++;
    else out.set(t.fileId, { ...t, trackCount: 1 });
  }
  return [...out.values()];
}

/** Files judged likely transcodes, those with a stored picture first. */
export function suspectTracks(tracks: readonly TrackIntegrityView[]) {
  return perFile(tracks).filter((t) => t.transcodeVerdict === 'suspect').sort((a, b) => Number(b.hasSpectrogram) - Number(a.hasSpectrogram));
}

/** Files that fail to decode. */
export function corruptTracks(tracks: readonly TrackIntegrityView[]) {
  return perFile(tracks).filter((t) => t.integrityStatus === 'corrupt' || t.integrityStatus === 'truncated');
}

/** A file's name in the lists: its track, or for a whole-album file its file name and track count. */
export function fileLabel(t: Pick<TrackIntegrityView, 'discNo' | 'trackNo' | 'title' | 'relPath'> & { trackCount?: number }): string {
  if ((t.trackCount ?? 1) <= 1) return trackLabel(t);
  return `${t.relPath.slice(t.relPath.lastIndexOf('/') + 1)} · ${t.trackCount} tracks`;
}

export function trackLabel(t: Pick<TrackIntegrityView, 'discNo' | 'trackNo' | 'title' | 'relPath'>): string {
  const no = t.trackNo != null ? String(t.trackNo).padStart(2, '0') : null;
  const pos = no ? (t.discNo && t.discNo > 1 ? `${t.discNo}-${no}` : no) : null;
  const title = t.title?.trim() || t.relPath.slice(t.relPath.lastIndexOf('/') + 1);
  return pos ? `${pos} · ${title}` : title;
}

/** One reference row of the stacked spectrum comparison. */
export interface SpectrumRow {
  key: string;
  label: string;
  hz: number;
  value: string;
  /** the measured row, drawn in dew */
  measured?: boolean;
}

/** Measured cutoff stacked against where a lossless file and the usual lossy encoders stop. */
export function spectrumRows(cutoffHz: number | null, sampleRate: number | null): SpectrumRow[] {
  const top = spectrogramTopHz(sampleRate);
  const rows: SpectrumRow[] = [];
  if (cutoffHz != null) rows.push({ key: 'measured', label: 'This file stops at', hz: cutoffHz, value: khz(cutoffHz), measured: true });
  rows.push({ key: 'lossless', label: 'Lossless reaches', hz: top, value: khz(top) });
  rows.push({ key: '320', label: 'MP3 or AAC 320 kbps', hz: 20_000, value: `about ${khz(20_000)}` });
  rows.push({ key: '128', label: 'MP3 128 kbps', hz: 16_000, value: `about ${khz(16_000)}` });
  return rows;
}

// ---------------------------------------------------------------- Duplicate Quality Advisor

/** One copy of a duplicate, reduced to what the advisor compares. */
export interface AdvisorCopy {
  albumId: string;
  /** "A" or "B" */
  letter: string;
  folder: string | null;
  /** the codec, or "Mixed" when the copy's files use more than one */
  format: string;
  lossless: boolean;
  /** the one bit depth / sample rate every file shares; null when unknown or mixed */
  bitDepth: number | null;
  sampleRate: number | null;
  /** the files differ in codec or resolution: nothing to rank on */
  mixedFormat: boolean;
  tracks: number;
  expectedTracks: number | null;
  drScore: number | null;
  /** tracks with a spectral verdict of any kind, and those judged lossless / suspect */
  spectralChecked: number;
  losslessVerdicts: number;
  suspectTracks: number;
  /** tracks a decode check passed, and those it failed (corrupt or truncated) */
  decodeOk: number;
  corruptTracks: number;
  accurateRip: AudioAccurateRipStatus | null;
  accurateRipConfidence: number | null;
  embeddedArt: boolean;
  playCount: number;
}

const FORMAT_NAMES: Record<string, string> = { flac: 'FLAC', mp3: 'MP3', mpeg: 'MP3', alac: 'ALAC', aac: 'AAC', opus: 'Opus', vorbis: 'Ogg Vorbis', wav: 'WAV', aiff: 'AIFF', wavpack: 'WavPack', dsd: 'DSD' };

function formatName(t: TrackIntegrityView | undefined): string {
  const raw = (t?.codec ?? t?.container ?? '').trim();
  if (!raw) return 'Unknown';
  const key = raw.toLowerCase().split(/\s+/)[0]!;
  return FORMAT_NAMES[key] ?? (raw.length <= 6 ? raw.toUpperCase() : raw);
}

export function advisorCopy(letter: string, r: AlbumIntegrityResponse): AdvisorCopy {
  // cue-sheet tracks share one file: judge files, not tracks, for the format
  const byFile = new Map(r.tracks.map((t) => [t.fileId, t]));
  const files = [...byFile.values()];
  const formats = new Set(files.map(formatName));
  const resolutions = new Set(files.map((t) => `${t.bitDepth ?? '?'}/${t.sampleRate ?? '?'}`));
  const mixedFormat = formats.size > 1 || resolutions.size > 1;
  const one = !mixedFormat ? files[0] : undefined;
  return {
    albumId: r.albumId,
    letter,
    folder: r.album?.folder ?? null,
    format: formats.size > 1 ? 'Mixed' : formatName(files[0]),
    lossless: files.length > 0 && files.every((t) => t.lossless === true),
    bitDepth: one?.bitDepth ?? null,
    sampleRate: one?.sampleRate ?? null,
    mixedFormat,
    tracks: r.summary.totalTracks,
    expectedTracks: r.album?.expectedTracks ?? null,
    drScore: r.summary.albumDrScore,
    spectralChecked: r.tracks.filter((t) => t.transcodeVerdict != null).length,
    losslessVerdicts: r.tracks.filter((t) => t.transcodeVerdict === 'lossless').length,
    suspectTracks: r.tracks.filter((t) => t.transcodeVerdict === 'suspect').length,
    decodeOk: r.tracks.filter((t) => t.integrityStatus === 'ok').length,
    corruptTracks: r.tracks.filter((t) => t.integrityStatus === 'corrupt' || t.integrityStatus === 'truncated').length,
    accurateRip: r.summary.accurateRipStatus,
    accurateRipConfidence: r.summary.accurateRipConfidence,
    embeddedArt: r.album?.hasEmbeddedArt ?? false,
    playCount: r.album?.playCount ?? 0,
  };
}

/** `FLAC 24/96`, `FLAC 16/44.1`, `MP3`, `FLAC, mixed resolution` */
export function resolutionLabel(c: Pick<AdvisorCopy, 'format' | 'bitDepth' | 'sampleRate' | 'lossless' | 'mixedFormat'>): string {
  if (c.mixedFormat) return c.format === 'Mixed' ? 'Mixed formats' : `${c.format}, mixed resolution`;
  if (c.lossless && c.bitDepth && c.sampleRate) return `${c.format} ${c.bitDepth}/${Math.round(c.sampleRate / 100) / 10}`;
  return c.format;
}

export function completenessLabel(c: Pick<AdvisorCopy, 'tracks' | 'expectedTracks'>): string {
  return c.expectedTracks ? `${c.tracks} of ${c.expectedTracks}` : `${c.tracks} ${c.tracks === 1 ? 'track' : 'tracks'}`;
}

export function spectralLabel(c: Pick<AdvisorCopy, 'lossless' | 'tracks' | 'spectralChecked' | 'losslessVerdicts' | 'suspectTracks'>): string {
  if (c.suspectTracks > 0) return `${c.suspectTracks} likely ${c.suspectTracks === 1 ? 'transcode' : 'transcodes'}`;
  if (c.spectralChecked === 0) return 'Not measured';
  if (!c.lossless) return 'Lossy source';
  if (c.tracks > 0 && c.losslessVerdicts === c.tracks) return 'Verified lossless';
  if (c.spectralChecked < c.tracks) return `${c.spectralChecked} of ${c.tracks} measured`;
  return 'Inconclusive';
}

/** Every track measured, decode-checked and given a spectral verdict: enough to recommend deleting the other copy. */
export const fullyMeasured = (c: AdvisorCopy) =>
  c.tracks > 0 && c.spectralChecked === c.tracks && c.decodeOk + c.corruptTracks === c.tracks && c.drScore != null;
/** Lossless files with a positive spectral verdict on every track, all decoding cleanly. */
const verifiedLossless = (c: AdvisorCopy) => c.lossless && c.losslessVerdicts === c.tracks && c.decodeOk === c.tracks;
/** Complete only against a known track count. */
const complete = (c: AdvisorCopy) => c.expectedTracks != null && c.tracks >= c.expectedTracks;
const incomplete = (c: AdvisorCopy) => c.expectedTracks != null && c.tracks < c.expectedTracks;

export interface AdvisorRecommendation {
  /** the copy to keep, or null when the two are too close to call or not measured enough */
  keep: AdvisorCopy | null;
  other: AdvisorCopy | null;
  /** short reasons, most decisive first: "Higher dynamic range · DR12 vs DR6" */
  reasons: string[];
  /** no recommendation because a copy is not fully measured yet */
  unmeasured?: boolean;
}

/**
 * The deterministic recommendation. It never names a keeper from partial or
 * unknown evidence: both copies have to be fully measured first. Then each
 * rule either decides or passes to the next; the first copy that wins a rule
 * is kept, and the reasons that also favour it are listed after the deciding
 * one.
 */
export function recommendCopy(a: AdvisorCopy, b: AdvisorCopy): AdvisorRecommendation {
  if (!fullyMeasured(a) || !fullyMeasured(b)) return { keep: null, other: null, reasons: [], unmeasured: true };
  type Rule = (x: AdvisorCopy, y: AdvisorCopy) => string | null;
  const rules: Rule[] = [
    (x, y) => (x.corruptTracks === 0 && y.corruptTracks > 0 ? 'Decodes cleanly' : null),
    (x, y) => (complete(x) && incomplete(y) ? `Complete · ${completenessLabel(x)} tracks` : null),
    (x, y) => (verifiedLossless(x) && !verifiedLossless(y) ? 'Verified lossless' : null),
    (x, y) => (x.drScore != null && y.drScore != null && x.drScore - y.drScore >= 2 ? `Higher dynamic range · DR${x.drScore} vs DR${y.drScore}` : null),
    (x, y) => (x.accurateRip === 'verified' && y.accurateRip !== 'verified' && y.accurateRip !== null ? 'AccurateRip verified' : null),
    (x, y) => {
      if (x.mixedFormat || y.mixedFormat || !x.lossless || !y.lossless || !x.bitDepth || !x.sampleRate || !y.bitDepth || !y.sampleRate) return null;
      const higher = x.bitDepth > y.bitDepth ? x.sampleRate >= y.sampleRate : x.bitDepth === y.bitDepth && x.sampleRate > y.sampleRate;
      return higher ? `Higher resolution · ${resolutionLabel(x)}` : null;
    },
    (x, y) => (x.embeddedArt && !y.embeddedArt ? 'Cover embedded' : null),
  ];
  for (const rule of rules) {
    const forA = rule(a, b);
    const forB = rule(b, a);
    if (forA && !forB) return { keep: a, other: b, reasons: reasonsFor(a, b, rules) };
    if (forB && !forA) return { keep: b, other: a, reasons: reasonsFor(b, a, rules) };
  }
  return { keep: null, other: null, reasons: [] };
}

function reasonsFor(x: AdvisorCopy, y: AdvisorCopy, rules: Array<(x: AdvisorCopy, y: AdvisorCopy) => string | null>): string[] {
  return rules.map((r) => r(x, y)).filter((v): v is string => !!v).slice(0, 3);
}
