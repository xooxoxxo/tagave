/**
 * ReplayGain 2.0 tag values (Track 4 §4.1, PR 3B).
 *
 * quality.audit stores the measurements in file_audio_analysis (gain in dB
 * against the ReplayGain 2.0 reference of -18 LUFS, peak as a linear sample
 * ratio). The opt-in `replaygain` plan preset writes them as text tags in the
 * shape every player reads: `-6.54 dB` and `0.988547`. Opus carries R128
 * gains instead (RFC 7845): a Q7.8 integer against -23 LUFS, so 5 dB lower
 * than the ReplayGain value; the tag writer converts at write time.
 */
import type { ReplayGainField } from '@tagave/shared';

/** The measurements of one file, as file_audio_analysis holds them. */
export interface ReplayGainMeasurement {
  trackGainDb: number | null;
  trackPeak: number | null;
  albumGainDb: number | null;
  albumPeak: number | null;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** `-6.54 dB`; `+0.00 dB` is written as `0.00 dB` so a zero never flips sign between reads. */
export function formatReplayGainDb(db: number): string {
  const rounded = Math.round(db * 100) / 100;
  const text = (Object.is(rounded, -0) ? 0 : rounded).toFixed(2);
  return `${text === '-0.00' ? '0.00' : text} dB`;
}

/** A linear peak with six decimals (`0.988547`); a clipped master keeps its value above 1. */
export function formatReplayGainPeak(peak: number): string {
  return Math.max(0, peak).toFixed(6);
}

/** The tag value per ReplayGain field, or undefined when quality.audit has not measured it. */
export function replayGainTagValue(field: ReplayGainField, m: ReplayGainMeasurement | null | undefined): string | undefined {
  if (!m) return undefined;
  switch (field) {
    case 'replaygain_track_gain': return finite(m.trackGainDb) ? formatReplayGainDb(m.trackGainDb) : undefined;
    case 'replaygain_track_peak': return finite(m.trackPeak) ? formatReplayGainPeak(m.trackPeak) : undefined;
    case 'replaygain_album_gain': return finite(m.albumGainDb) ? formatReplayGainDb(m.albumGainDb) : undefined;
    case 'replaygain_album_peak': return finite(m.albumPeak) ? formatReplayGainPeak(m.albumPeak) : undefined;
  }
}

/** Opus R128 gain (Q7.8, against -23 LUFS) for a ReplayGain 2.0 gain in dB; clamped to int16. */
export function r128GainQ78(replayGainDb: number): number {
  const q = Math.round((replayGainDb - 5) * 256);
  return Math.max(-32768, Math.min(32767, q));
}

/** A ReplayGain 2.0 gain in dB for an Opus R128 Q7.8 value. */
export function replayGainDbFromR128(q78: number): number {
  return q78 / 256 + 5;
}
