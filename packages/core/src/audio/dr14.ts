/**
 * Pleasurize Music DR14 Dynamic Range estimator (pure TypeScript).
 *
 * Algorithm (matching `dr14_tmeter` / TT Dynamic Range Meter):
 * - Partition audio into non-overlapping 3-second blocks.
 * - For each block and channel:
 *     blockRms  = sqrt((2 / N) * sum(x^2))   (sine-normalized so constant full-scale sine = DR0)
 *     blockPeak = max(|x|)
 * - Per channel:
 *     top20Rms  = quadratic mean (RMS) of the loudest 20% of blocks
 *     secondPk  = 2nd-highest block peak (or highest if < 2 blocks)
 *     channelDR = 20 * log10(secondPk / top20Rms)
 * - Track DR is the arithmetic mean across active channels, rounded to an integer (0..30).
 * - Album DR is the arithmetic mean of track DR scores, rounded to an integer.
 */

const BLOCK_SECONDS = 3;
const MIN_TRAILING_SECONDS = 1;
const SILENCE_FLOOR = 1e-10;
const MIN_DR = 0;
const MAX_DR = 30;

export interface Dr14Result {
  /** Integer DR14 score clamped to 0..30, or null for digital silence. */
  drScore: number | null;
  /** Unrounded DR value in dB (average across active channels), or null for silence. */
  drFloat: number | null;
  /** Per-channel unrounded DR values (null for silent channels). */
  channelDrs: Array<number | null>;
  /** Number of 3-second blocks evaluated. */
  blocksAnalyzed: number;
}

/** Streaming DR14 dynamic range analyzer operating on interleaved `f32le` PCM. */
export class Dr14Analyzer {
  readonly sampleRate: number;
  readonly channels: number;

  private readonly blockFrames: number;
  private readonly minTrailingFrames: number;
  private readonly curSumSq: Float64Array;
  private readonly curPeak: Float64Array;
  private curCount = 0;

  private readonly blockRms: number[][];
  private readonly blockPeaks: number[][];

  constructor(sampleRate: number, channels: number) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
      throw new Error(`Invalid sample rate for DR14: ${sampleRate}`);
    }
    if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
      throw new Error(`Invalid channel count for DR14: ${channels}`);
    }
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.blockFrames = Math.max(1, Math.round(sampleRate * BLOCK_SECONDS));
    this.minTrailingFrames = Math.max(1, Math.round(sampleRate * MIN_TRAILING_SECONDS));
    this.curSumSq = new Float64Array(channels);
    this.curPeak = new Float64Array(channels);
    this.blockRms = Array.from({ length: channels }, () => []);
    this.blockPeaks = Array.from({ length: channels }, () => []);
  }

  private commitBlock(): void {
    const n = this.curCount;
    if (n <= 0) return;
    const scale = 2 / n;
    for (let c = 0; c < this.channels; c++) {
      this.blockRms[c]!.push(Math.sqrt(this.curSumSq[c]! * scale));
      this.blockPeaks[c]!.push(this.curPeak[c]!);
      this.curSumSq[c] = 0;
      this.curPeak[c] = 0;
    }
    this.curCount = 0;
  }

  /** Feed interleaved `f32le` PCM frames. */
  push(interleaved: Float32Array): void {
    const ch = this.channels;
    const frames = Math.floor(interleaved.length / ch);
    if (frames === 0) return;

    const { curSumSq, curPeak, blockFrames } = this;
    for (let f = 0; f < frames; f++) {
      const base = f * ch;
      for (let c = 0; c < ch; c++) {
        const raw = interleaved[base + c]!;
        const x = Number.isFinite(raw) ? raw : 0;
        curSumSq[c] = curSumSq[c]! + x * x;
        const a = Math.abs(x);
        if (a > curPeak[c]!) curPeak[c] = a;
      }
      this.curCount++;
      if (this.curCount === blockFrames) {
        this.commitBlock();
      }
    }
  }

  /** Finalize DR14 dynamic range score. */
  finish(): Dr14Result {
    // Keep a trailing partial block if it is >= 1 s or if no full 3 s block exists yet
    if (this.curCount > 0 && (this.blockRms[0]!.length === 0 || this.curCount >= this.minTrailingFrames)) {
      this.commitBlock();
    }

    const blocksAnalyzed = this.blockRms[0]!.length;
    if (blocksAnalyzed === 0) {
      return {
        drScore: null,
        drFloat: null,
        channelDrs: Array.from({ length: this.channels }, () => null),
        blocksAnalyzed: 0,
      };
    }

    const topCount = Math.max(1, Math.round(blocksAnalyzed * 0.2));
    const channelDrs: Array<number | null> = [];
    let drSum = 0;
    let activeChannels = 0;

    for (let c = 0; c < this.channels; c++) {
      const rmsSorted = [...this.blockRms[c]!].sort((a, b) => b - a);
      const peakSorted = [...this.blockPeaks[c]!].sort((a, b) => b - a);

      let topSumSq = 0;
      for (let i = 0; i < topCount; i++) {
        const r = rmsSorted[i]!;
        topSumSq += r * r;
      }
      const topRms = Math.sqrt(topSumSq / topCount);
      const peak2 = peakSorted.length >= 2 ? peakSorted[1]! : peakSorted[0]!;

      if (topRms <= SILENCE_FLOOR || peak2 <= SILENCE_FLOOR) {
        channelDrs.push(null);
        continue;
      }

      const dr = Math.max(MIN_DR, Math.min(MAX_DR, 20 * Math.log10(peak2 / topRms)));
      channelDrs.push(Math.round(dr * 100) / 100);
      drSum += dr;
      activeChannels++;
    }

    if (activeChannels === 0) {
      return {
        drScore: null,
        drFloat: null,
        channelDrs,
        blocksAnalyzed,
      };
    }

    const drFloat = Math.round((drSum / activeChannels) * 100) / 100;
    const drScore = Math.max(MIN_DR, Math.min(MAX_DR, Math.round(drSum / activeChannels)));

    return {
      drScore,
      drFloat,
      channelDrs,
      blocksAnalyzed,
    };
  }
}

/** Convenience helper for analyzing an in-memory interleaved `Float32Array` buffer. */
export function analyzeDr14(interleaved: Float32Array, sampleRate: number, channels: number): Dr14Result {
  const analyzer = new Dr14Analyzer(sampleRate, channels);
  analyzer.push(interleaved);
  return analyzer.finish();
}

/** Compute the Pleasurize Music album DR score (rounded arithmetic mean of valid track DR scores). */
export function computeAlbumDrScore(trackScores: readonly (number | null | undefined)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const s of trackScores) {
    if (s != null && Number.isFinite(s)) {
      sum += s;
      count++;
    }
  }
  if (count === 0) return null;
  return Math.max(MIN_DR, Math.min(MAX_DR, Math.round(sum / count)));
}
