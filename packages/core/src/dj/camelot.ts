/**
 * The musical key of one track, for harmonic mixing (the dj module; vault
 * "tagave - DJ Module"): its name ('A minor') and its Camelot code ('8A').
 * Pure and streaming like DjAnalyzer: fed mono float PCM in chunks, it
 * keeps one frame of samples and twelve sums, never the file.
 *
 *   spectrum    Hann-windowed frames of ~0.74 s (8,192 samples at 11,025 Hz),
 *               half overlapped; Goertzel power at the equal-tempered pitches
 *               (A4 = 440 Hz) C2–B5 (65–988 Hz) and six semitones either side
 *               of that, for the floor; frames with no power (silence) are
 *               skipped
 *   peaks       in log power, each pitch against the median of the 13
 *               semitones centred on it: it counts only when it stands more
 *               than 13 dB above them. Noise of any colour, a kick's hump, a
 *               hat's wash, the spectrum's tilt: none of them stand out from
 *               their neighbours that far; a note does. A peak weighs what
 *               it adds over the floor in log(1 + 1000 · power). A bass-octave peak
 *               (C2–B2) counts only as far as the pitch an octave up does (a
 *               bass note has a second harmonic, a kick's comb of lines does
 *               not). The heights are summed into the twelve pitch classes
 *   key         Pearson correlation of the chroma with the Krumhansl-Kessler
 *               profiles turned to all 24 keys; the best one wins
 *   confidence  the best correlation, scaled by how far it beats the best key
 *               on another tonic; below KEY_MIN_CONFIDENCE nothing is reported
 *   no key      only tonal frames (three peaks or more) are summed; nothing
 *               is reported with under 4 s of them (noise, drums) or with
 *               the peaks on fewer than ~3 pitch classes (a snare's tone,
 *               one note, a power chord)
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

/** Frame and hop at DJ_SAMPLE_RATE; other rates keep the same length in seconds. */
const FRAME_AT_DJ_RATE = 8192;
/** C2 to B5: the bass line and the chords, under most of the melody's harmonics. */
const MIDI_LO = 36;
const MIDI_HI = 83;
/** The floor under a pitch is the median of this many semitones either side (13: an octave), centred. */
const FLOOR_HALF = 6;
/** Goertzel runs on these: the chroma's pitches and FLOOR_HALF either side of them. */
const BAND_LO = MIDI_LO - FLOOR_HALF;
const BAND_N = MIDI_HI - MIDI_LO + 1 + 2 * FLOOR_HALF;
/** A frame quieter than this (normalised power over the band) is silence. */
const SILENT_POWER = 1e-8;
/**
 * How far a pitch must stand above its floor to count (natural log of
 * power: 13 dB). Noise power at one pitch is exponentially distributed, so
 * noise clears this once in about 2^20 pitches, whatever its colour or level.
 */
const PEAK_LOG = 1.3 * Math.LN10;
/** Below this, log power is pinned this far under the frame's loudest pitch (60 dB), so near-silent pitches cannot fake a deep floor. */
const RANGE_LOG = 6 * Math.LN10;
/**
 * The margin over the best other tonic that earns full confidence (the
 * plan's value, kept). The synthetic progressions win by 0.11 (G–C–D–G over
 * its neighbours) to 0.36 (Am–Dm–E–Am).
 */
const MARGIN_FULL = 0.1;
/**
 * A frame is tonal with at least this many peaks; only tonal frames go
 * into the chroma. Measured peaks per frame (100 seeds each): white, pink,
 * brown and red noise 0.006–0.013 on average, so three in one frame is
 * vanishingly rare; the drum kits 0–0.02; one held note 3; chord
 * progressions 6.6–8.6, also 26 dB under a drum kit.
 */
const TONAL_FRAME_PEAKS = 3;
/**
 * The least tonal sound, in seconds of tonal frames, for a key. Counted,
 * not averaged over the track, so a long drum intro and outro do not hide
 * a short passage of chords.
 */
const MIN_TONAL_S = 4;
/** The band's top (MIDI 89, 1,397 Hz) must sit well under Nyquist: below this rate it aliases. */
const MIN_SAMPLE_RATE = 4000;
/*
 * Tuning is A4 = 440 Hz. A recording 20+ cents off moves its notes between
 * the Goertzel pitches and can read a confident wrong key. Estimating the
 * offset needs the frames twice (once to find it, once to measure at it)
 * or three banks at once (3x the work), so it is left out for now.
 */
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
  /** samples per frame and per hop at this rate */
  readonly frameSize: number;
  readonly hop: number;
  private readonly window: Float32Array;
  /** 2·cos(ω) per pitch of the band, for Goertzel */
  private readonly coeff = new Float64Array(BAND_N);
  /** turns Goertzel power into the squared amplitude of a sine at that pitch */
  private readonly norm: number;

  // the frame being filled
  private readonly frame: Float32Array;
  private fill = 0;
  private pushed = 0;
  private tonalFrames = 0;
  private readonly chroma = new Float64Array(12);
  // scratch, reused every frame
  private readonly windowed: Float32Array;
  private readonly powers = new Float64Array(BAND_N);
  private readonly levels = new Float64Array(BAND_N);
  private readonly win = new Float64Array(2 * FLOOR_HALF + 1);
  private readonly above = new Float64Array(MIDI_HI - MIDI_LO + 1);
  private readonly frameChroma = new Float64Array(12);
  private finished = false;

  constructor(sampleRate = DJ_SAMPLE_RATE) {
    if (!(sampleRate >= MIN_SAMPLE_RATE)) throw new Error(`sample rate ${sampleRate} is too low`);
    // the Goertzel loop takes four pitches per pass
    if (BAND_N % 4 !== 0) throw new Error('KeyEstimator: the band must be a multiple of four pitches');
    this.sampleRate = sampleRate;
    // the same ~0.74 s at any rate, so the bass octave keeps its resolution
    this.frameSize = Math.round((FRAME_AT_DJ_RATE * sampleRate) / DJ_SAMPLE_RATE);
    this.hop = this.frameSize >> 1;
    const n = this.frameSize;
    this.window = new Float32Array(n);
    this.frame = new Float32Array(n);
    this.windowed = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
      sum += this.window[i]!;
    }
    // a windowed sine of amplitude A has |X| = A · Σw / 2
    this.norm = 4 / (sum * sum);
    for (let k = 0; k < BAND_N; k++) {
      const f = 440 * 2 ** ((BAND_LO + k - 69) / 12);
      this.coeff[k] = 2 * Math.cos((2 * Math.PI * f) / sampleRate);
    }
  }

  push(chunk: Float32Array): void {
    if (this.finished) throw new Error('KeyEstimator: push after finish');
    const size = this.frameSize;
    this.pushed += chunk.length;
    let i = 0;
    while (i < chunk.length) {
      const take = Math.min(size - this.fill, chunk.length - i);
      for (let j = 0; j < take; j++) {
        const x = chunk[i + j]!;
        this.frame[this.fill + j] = x === x ? x : 0; // NaN counts as silence
      }
      this.fill += take;
      i += take;
      if (this.fill === size) {
        this.analyseFrame();
        this.frame.copyWithin(0, this.hop);
        this.fill = size - this.hop;
      }
    }
  }

  private analyseFrame(): void {
    const size = this.frameSize;
    const x = this.frame;
    const w = this.window;
    const windowed = this.windowed;
    for (let i = 0; i < size; i++) windowed[i] = x[i]! * w[i]!;
    const powers = this.powers;
    const coeff = this.coeff;
    const norm = this.norm;
    let total = 0;
    let loudest = 0;
    // Goertzel, four pitches per pass over the frame: a quarter of the
    // memory reads, ~2x faster than one at a time
    for (let k = 0; k < BAND_N; k += 4) {
      const ca = coeff[k]!, cb = coeff[k + 1]!, cc = coeff[k + 2]!, cd = coeff[k + 3]!;
      let a1 = 0, a2 = 0, b1 = 0, b2 = 0, c1 = 0, c2 = 0, d1 = 0, d2 = 0;
      for (let i = 0; i < size; i++) {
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
      loudest = Math.max(loudest, pa, pb, pc, pd);
    }
    if (!(total >= SILENT_POWER)) return;
    const levels = this.levels;
    const bottom = Math.log(loudest) - RANGE_LOG;
    for (let k = 0; k < BAND_N; k++) levels[k] = Math.max(bottom, Math.log(powers[k]! + 1e-30));
    // each chroma pitch against the median of the 13 centred on it
    const win = this.win;
    const above = this.above;
    const n = above.length;
    for (let k = 0; k < n; k++) {
      for (let j = 0; j < win.length; j++) win[j] = levels[k + j]!;
      win.sort();
      const floor = win[FLOOR_HALF]!;
      const level = levels[k + FLOOR_HALF]!;
      // a peak weighs what it adds over the floor in compressed power
      // (log(1 + 1000 · power)), so a third partial weighs less than a root
      above[k] = level - floor > PEAK_LOG ? Math.log((1 + 1e3 * Math.exp(level)) / (1 + 1e3 * Math.exp(floor))) : 0;
    }
    // the bass octave (C2–B2) is where the kick lives: its pitched sweep and,
    // at a steady tempo, a comb of lines (every bpm/60 Hz) that lands on some
    // pitches and not others. A bass note has its second harmonic an octave
    // up and a kick has next to nothing there, so a bass pitch counts only
    // as far as the pitch an octave above it does.
    for (let k = 0; k < 12; k++) above[k] = Math.min(above[k]!, above[k + 12]!);
    const fc = this.frameChroma;
    fc.fill(0);
    let peaks = 0;
    for (let k = 0; k < n; k++) {
      if (above[k]! > 0) {
        fc[(k + MIDI_LO) % 12]! += above[k]!;
        peaks++;
      }
    }
    if (peaks < TONAL_FRAME_PEAKS) return;
    for (let i = 0; i < 12; i++) this.chroma[i]! += fc[i]!;
    this.tonalFrames++;
  }

  finish(): KeyResult {
    if (this.finished) throw new Error('KeyEstimator: finish twice');
    this.finished = true;
    // a track shorter than one frame: its samples, zero-padded
    if (this.pushed < this.frameSize && this.fill > 0) {
      this.frame.fill(0, this.fill);
      this.analyseFrame();
    }
    const none: KeyResult = { musicalKey: null, camelotKey: null, keyConfidence: null };
    // a track shorter than a frame has one frame: its own length counts
    const tonalS = (this.tonalFrames * Math.min(this.pushed, this.hop)) / this.sampleRate;
    if (!(tonalS >= MIN_TONAL_S)) return none;
    const c = this.chroma;
    let sum = 0;
    let sum2 = 0;
    for (let i = 0; i < 12; i++) { sum += c[i]!; sum2 += c[i]! * c[i]!; }
    if (!(sum * sum >= MIN_PITCH_CLASSES * sum2)) return none;

    // score[tonic] for major (0–11) and minor (12–23)
    const scores = new Float64Array(24);
    const rotated = new Float64Array(12);
    for (let t = 0; t < 12; t++) {
      for (const [mode, profile] of [[0, KK_MAJOR], [1, KK_MINOR]] as const) {
        for (let i = 0; i < 12; i++) rotated[(i + t) % 12] = profile[i]!;
        scores[mode * 12 + t] = pearson(c, rotated);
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
