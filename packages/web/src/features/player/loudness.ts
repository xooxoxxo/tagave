/**
 * Loudness matching (Your settings › DJ, On unless turned off): each track
 * brought to the same loudness, from what the analysis measured (GET
 * /me/dj/tracks › lufsIntegrated, truePeakDbtp). The gain goes on the
 * element's level node (audioGraph.ts › setElementLevel), apart from the
 * crossfade gain the fades move.
 *
 *   gain = -14 - LUFS, kept within -12 … +6 dB, and never so loud that the
 *          true peak passes -1 dBTP
 *
 * A track not measured yet plays as it is (0 dB). The analyzer's true peak
 * already carries a safety margin (core › dj/analysis.ts
 * DJ_TRUE_PEAK_MARGIN_DB); the integrity lab's is exact.
 */
import type { DjTrackInfo } from '@tagave/shared';
import { setElementLevel } from './audioGraph';
import { getDjSettings } from './djSettings';

export const LOUDNESS_TARGET_LUFS = -14;
export const LOUDNESS_MAX_BOOST_DB = 6;
export const LOUDNESS_MAX_CUT_DB = -12;
/** the true peak a boost may reach */
const PEAK_CEILING_DBTP = -1;

const known = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** The gain (dB, two decimals) that brings the track to the target; 0 when its loudness is unknown. */
export function loudnessGainDb(lufs: number | null | undefined, truePeakDbtp: number | null | undefined): number {
  if (!known(lufs)) return 0;
  let db = Math.min(LOUDNESS_MAX_BOOST_DB, Math.max(LOUDNESS_MAX_CUT_DB, LOUDNESS_TARGET_LUFS - lufs));
  if (known(truePeakDbtp)) db = Math.min(db, PEAK_CEILING_DBTP - truePeakDbtp);
  const rounded = Math.round(db * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/** Decibels as a gain value (0 dB is 1). */
export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * Sets the element's level for the track it holds (`info`: its analysis),
 * on a short ramp, never a step. Loudness matching Off, or a track not
 * measured: 0 dB. Nothing when the element is not in the graph.
 */
export function applyLevel(el: HTMLMediaElement | null | undefined, info: DjTrackInfo | null | undefined): void {
  if (!el) return;
  const db = getDjSettings().loudnessMatch && info ? loudnessGainDb(info.lufsIntegrated, info.truePeakDbtp) : 0;
  setElementLevel(el, db);
}
