/**
 * The musical key of one track, for harmonic mixing (the dj module; vault
 * "tagave - DJ Module"): its name ('A minor') and its Camelot code ('8A').
 * Pure and streaming like DjAnalyzer: fed mono float PCM in chunks, it
 * keeps one frame of samples and twelve sums, never the file.
 *
 *   chroma      Hann-windowed frames of 8,192 samples, hop 4,096; Goertzel
 *               power at the 48 equal-tempered pitches C2–B5 (65–988 Hz,
 *               A4 = 440 Hz); log(1 + 1000 · power); frames with no power
 *               (silence) are skipped
 *   drums       each pitch less the median of the octave around it (drums
 *               spread over neighbouring pitches, notes are lone peaks); a
 *               bass-octave pitch counts only as far as its octave above
 *               (the kick has no second harmonic); what is left is summed
 *               into the twelve pitch classes
 *   key         Pearson correlation of the chroma with the Krumhansl-Kessler
 *               profiles turned to all 24 keys; the best one wins
 *   confidence  the best correlation, scaled by how far it beats the best key
 *               on another tonic; below KEY_MIN_CONFIDENCE nothing is reported
 *   no key      nothing is reported for a chroma with almost no contrast
 *               (noise: Pearson ignores scale, so a flat chroma's ripples can
 *               still match a profile), with almost nothing above the floor
 *               (drums), or on fewer than ~3 pitch classes (a snare's tone, a
 *               single note)
 *
 * The Camelot wheel's helpers (which keys mix) are in @tagave/shared's dj.ts:
 * the api and the web read them too.
 */

import { DJ_SAMPLE_RATE } from './analysis.js';

/** Below this the key is not reported (noise, speech, drums only, atonal). */
export const KEY_MIN_CONFIDENCE = 0.25;

export interface KeyResult {
  /** 'A minor', 'F# major'; null: no clear key */
  musicalKey: string | null;
  /** the Camelot code, '8A', '11B'; null with musicalKey */
  camelotKey: string | null;
  /** 0–1, three decimals; null with musicalKey */
  keyConfidence: number | null;
}

/** Sharps, except the flats DJ software shows. */
const PITCH_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const FRAME = 8192;
const HOP = 4096;
/** C2 to B5: the bass line and the chords, under most of the melody's harmonics. */
const MIDI_LO = 36;
const MIDI_HI = 83;
/** The percussive floor under a pitch is the median of this many semitones either side (13: an octave). */
const FLOOR_HALF = 6;
/** A frame quieter than this (normalised power over all 48 pitches) is silence. */
const SILENT_POWER = 1e-8;
/**
 * The margin over the best other tonic that earns full confidence (the
 * plan's value, kept). The synthetic progressions win by 0.11 (G–C–D–G over
 * its neighbours) to 0.36 (Am–Dm–E–Am); noise is stopped by the contrast
 * gate below, not by this.
 */
const MARGIN_FULL = 0.1;
/**
 * The least contrast (standard deviation over mean of the twelve sums) a
 * chroma needs to have a key. Measured: white noise 0.05–0.09 (20 s, any
 * level), drums with no pitch 0.44, held chords 0.9 and up.
 */
const MIN_CHROMA_CONTRAST = 0.2;
/**
 * The least share of the log levels that stands above the percussive
 * floor. Measured on the synthetic kits (kick, snare, hats, 90–180 BPM):
 * 0.0003–0.011, the most at 174 BPM, where the kick's comb of lines lands
 * on both C2 and C3; chords 30 dB under the kit keep 0.019–0.03, chords
 * alone 0.98.
 */
const MIN_TONAL_SHARE = 0.015;
/**
 * The least number of pitch classes the chroma spreads over, (Σc)² / Σc².
 * A key needs several: a snare's body tone gives 2.4–2.5, one held note
 * 1.6, a power chord (no third) 2.3; one triad 3.0–3.7, a progression 5.5–7.
 */
const MIN_PITCH_CLASSES = 2.75;

/** The wheel number of a major tonic pc, from C = 8B: each fifth up is one step. */
function camelotNumber(majorPc: number): number {
  return ((majorPc * 7 + 7) % 12) + 1;
}

/** The Camelot code of a key: tonic pitch class 0–11 (C = 0) and mode. A minor key shares its relative major's number. */
export function toCamelot(tonic: number, mode: 'major' | 'minor'): string {
  const pc = ((Math.round(tonic) % 12) + 12) % 12;
  return mode === 'major' ? `${camelotNumber(pc)}B` : `${camelotNumber((pc + 3) % 12)}A`;
}

/** Pearson correlation of two 12-vectors (0 when either is flat). */
function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < 12; i++) { ma += a[i]!; mb += b[i]!; }
  ma /= 12;
  mb /= 12;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < 12; i++) {
    const x = a[i]! - ma;
    const y = b[i]! - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Streams mono PCM in; finish() gives the key. One per track. */
export class KeyEstimator {
  readonly sampleRate: number;
  private readonly window = new Float32Array(FRAME);
  /** 2·cos(ω) per pitch, for Goertzel */
  private readonly coeff = new Float64Array(MIDI_HI - MIDI_LO + 1);
  /** turns Goertzel power into the squared amplitude of a sine at that pitch */
  private readonly norm: number;

  // the frame being filled
  private readonly frame = new Float32Array(FRAME);
  private fill = 0;
  private frames = 0;
  private readonly chroma = new Float64Array(12);
  /** what of the log levels stood above the floor, and all of them */
  private tonal = 0;
  private mass = 0;
  // scratch, reused every frame
  private readonly windowed = new Float32Array(FRAME);
  private readonly powers = new Float64Array(MIDI_HI - MIDI_LO + 1);
  private readonly levels = new Float64Array(MIDI_HI - MIDI_LO + 1);
  private readonly win = new Float64Array(2 * FLOOR_HALF + 1);
  private readonly above = new Float64Array(MIDI_HI - MIDI_LO + 1);
  private finished = false;

  constructor(sampleRate = DJ_SAMPLE_RATE) {
    if (!(sampleRate >= 2000)) throw new Error(`sample rate ${sampleRate} is too low`);
    this.sampleRate = sampleRate;
    let sum = 0;
    for (let i = 0; i < FRAME; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME);
      sum += this.window[i]!;
    }
    // a windowed sine of amplitude A has |X| = A · Σw / 2
    this.norm = 4 / (sum * sum);
    for (let m = MIDI_LO; m <= MIDI_HI; m++) {
      const f = 440 * 2 ** ((m - 69) / 12);
      this.coeff[m - MIDI_LO] = 2 * Math.cos((2 * Math.PI * f) / sampleRate);
    }
  }

  push(chunk: Float32Array): void {
    if (this.finished) throw new Error('KeyEstimator: push after finish');
    let i = 0;
    while (i < chunk.length) {
      const take = Math.min(FRAME - this.fill, chunk.length - i);
      for (let j = 0; j < take; j++) {
        const x = chunk[i + j]!;
        this.frame[this.fill + j] = x === x ? x : 0; // NaN counts as silence
      }
      this.fill += take;
      i += take;
      if (this.fill === FRAME) {
        this.analyseFrame();
        this.frame.copyWithin(0, HOP);
        this.fill = FRAME - HOP;
      }
    }
  }

  private analyseFrame(): void {
    const x = this.frame;
    const w = this.window;
    const windowed = this.windowed;
    for (let i = 0; i < FRAME; i++) windowed[i] = x[i]! * w[i]!;
    const powers = this.powers;
    const coeff = this.coeff;
    const norm = this.norm;
    let total = 0;
    // Goertzel, four pitches per pass over the frame (48 = 12 passes): a
    // quarter of the memory reads, ~2x faster than one at a time
    for (let k = 0; k < coeff.length; k += 4) {
      const ca = coeff[k]!, cb = coeff[k + 1]!, cc = coeff[k + 2]!, cd = coeff[k + 3]!;
      let a1 = 0, a2 = 0, b1 = 0, b2 = 0, c1 = 0, c2 = 0, d1 = 0, d2 = 0;
      for (let i = 0; i < FRAME; i++) {
        const v = windowed[i]!;
        const a0 = v + ca * a1 - a2; a2 = a1; a1 = a0;
        const b0 = v + cb * b1 - b2; b2 = b1; b1 = b0;
        const c0 = v + cc * c1 - c2; c2 = c1; c1 = c0;
        const d0 = v + cd * d1 - d2; d2 = d1; d1 = d0;
      }
      const pa = (a1 * a1 + a2 * a2 - ca * a1 * a2) * norm;
      const pb = (b1 * b1 + b2 * b2 - cb * b1 * b2) * norm;
      const pc = (c1 * c1 + c2 * c2 - cc * c1 * c2) * norm;
      const pd = (d1 * d1 + d2 * d2 - cd * d1 * d2) * norm;
      powers[k] = pa; powers[k + 1] = pb; powers[k + 2] = pc; powers[k + 3] = pd;
      total += pa + pb + pc + pd;
    }
    if (!(total >= SILENT_POWER)) return;
    // log-compress, then take away the percussive floor: each pitch less
    // the median of the octave around it. Drums spread their energy over
    // neighbouring pitches (a kick is a smooth hump over the bass octave, a
    // hat is level everywhere) and fall below it; a note is a lone peak
    // above it and survives.
    const levels = this.levels;
    const n = levels.length;
    for (let k = 0; k < n; k++) levels[k] = Math.log(1 + 1e3 * powers[k]!);
    const win = this.win;
    const above = this.above;
    for (let k = 0; k < n; k++) {
      // a full octave window, slid inwards at the ends of the range
      const lo = Math.min(Math.max(0, k - FLOOR_HALF), n - win.length);
      for (let j = 0; j < win.length; j++) win[j] = levels[lo + j]!;
      win.sort();
      const v = levels[k]! - win[FLOOR_HALF]!;
      above[k] = v > 0 ? v : 0;
    }
    // the bass octave (C2–B2) is where the kick lives: its pitched sweep and,
    // at a steady tempo, a comb of lines (every bpm/60 Hz) that lands on some
    // pitches and not others. A bass note has its second harmonic an octave
    // up and a kick has next to nothing there, so a bass pitch counts only
    // as far as the pitch an octave above it does.
    for (let k = 0; k < 12; k++) above[k] = Math.min(above[k]!, above[k + 12]!);
    for (let k = 0; k < n; k++) {
      this.chroma[(k + MIDI_LO) % 12]! += above[k]!;
      this.tonal += above[k]!;
      this.mass += levels[k]!;
    }
    this.frames++;
  }

  finish(): KeyResult {
    if (this.finished) throw new Error('KeyEstimator: finish twice');
    this.finished = true;
    // a track shorter than one frame: its samples, zero-padded
    if (this.frames === 0 && this.fill > 0) {
      this.frame.fill(0, this.fill);
      this.analyseFrame();
    }
    const none: KeyResult = { musicalKey: null, camelotKey: null, keyConfidence: null };
    if (this.frames === 0) return none;
    const c = this.chroma;
    let mean = 0;
    for (let i = 0; i < 12; i++) mean += c[i]!;
    mean /= 12;
    let sq = 0;
    for (let i = 0; i < 12; i++) sq += (c[i]! - mean) ** 2;
    if (!(Math.sqrt(sq / 12) >= MIN_CHROMA_CONTRAST * mean)) return none;
    if (!(this.tonal >= MIN_TONAL_SHARE * this.mass)) return none;
    let sum2 = 0;
    for (let i = 0; i < 12; i++) sum2 += c[i]! * c[i]!;
    if (!((mean * 12) ** 2 >= MIN_PITCH_CLASSES * sum2)) return none;

    // score[tonic] for major (0–11) and minor (12–23)
    const scores = new Float64Array(24);
    const rotated = new Float64Array(12);
    for (let t = 0; t < 12; t++) {
      for (const [mode, profile] of [[0, KK_MAJOR], [1, KK_MINOR]] as const) {
        for (let i = 0; i < 12; i++) rotated[(i + t) % 12] = profile[i]!;
        scores[mode * 12 + t] = pearson(this.chroma, rotated);
      }
    }
    let best = 0;
    for (let k = 1; k < 24; k++) if (scores[k]! > scores[best]!) best = k;
    const tonic = best % 12;
    let other = -Infinity;
    for (let k = 0; k < 24; k++) if (k % 12 !== tonic && scores[k]! > other) other = scores[k]!;
    const r = scores[best]!;
    const confidence = Math.round(clamp01(r) * clamp01((r - other) / MARGIN_FULL) * 1000) / 1000;
    if (!(confidence >= KEY_MIN_CONFIDENCE)) return none;
    const mode = best < 12 ? 'major' : 'minor';
    return { musicalKey: `${PITCH_NAMES[tonic]} ${mode}`, camelotKey: toCamelot(tonic, mode), keyConfidence: confidence };
  }
}
