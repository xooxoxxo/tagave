/**
 * ITU-R BS.1770-4 / EBU R128 integrated loudness + 4x oversampled true peak
 * and ReplayGain 2.0 gain/peak calculator (pure TypeScript, zero native deps).
 *
 * Operates on streamed interleaved `f32le` PCM frames (1..8 channels, any
 * sample rate >= 8000 Hz) with bounded memory.
 */

/** ReplayGain 2.0 reference loudness in LUFS. */
export const REPLAYGAIN_REFERENCE_LUFS = -18;

const ABSOLUTE_GATE_LUFS = -70;
const ABSOLUTE_GATE_ENERGY = Math.pow(10, (ABSOLUTE_GATE_LUFS + 0.691) / 10);
const SILENCE_FLOOR = 1e-10;

/** BS.1770-4 channel weighting factors G_i. */
function channelWeights(channels: number): Float64Array {
  const w = new Float64Array(channels);
  w.fill(1.0);
  if (channels >= 4) {
    // 5.1 layout: L, R, C, LFE (0.0), Ls (1.41), Rs (1.41)
    w[3] = 0.0;
    for (let c = 4; c < channels; c++) w[c] = 1.41;
  }
  return w;
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * BS.1770-4 Stage 1 (pre-filter high-shelf) + Stage 2 (RLB high-pass)
 * computed via bilinear transform for any sample rate. Reproduces the
 * BS.1770-4 Table 1 & 2 coefficients at 48 kHz to ~1e-10.
 */
function kWeightingCoeffs(sampleRate: number): { pre: BiquadCoeffs; rlb: BiquadCoeffs } {
  // Stage 1: acoustic head high-shelf (~+4 dB above 1682 Hz)
  const f0Pre = 1681.974450955533;
  const G = 3.999843853973347;
  const qPre = 0.7071752369554196;
  const vh = Math.pow(10, G / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const kPre = Math.tan((Math.PI * f0Pre) / sampleRate);
  const a0Pre = 1 + kPre / qPre + kPre * kPre;
  const pre: BiquadCoeffs = {
    b0: (vh + (vb * kPre) / qPre + kPre * kPre) / a0Pre,
    b1: (2 * (kPre * kPre - vh)) / a0Pre,
    b2: (vh - (vb * kPre) / qPre + kPre * kPre) / a0Pre,
    a1: (2 * (kPre * kPre - 1)) / a0Pre,
    a2: (1 - kPre / qPre + kPre * kPre) / a0Pre,
  };

  // Stage 2: RLB high-pass (~38.14 Hz)
  const f0Rlb = 38.13547087602444;
  const qRlb = 0.5003270373238773;
  const kRlb = Math.tan((Math.PI * f0Rlb) / sampleRate);
  const a0Rlb = 1 + kRlb / qRlb + kRlb * kRlb;
  const rlb: BiquadCoeffs = {
    b0: 1.0,
    b1: -2.0,
    b2: 1.0,
    a1: (2 * (kRlb * kRlb - 1)) / a0Rlb,
    a2: (1 - kRlb / qRlb + kRlb * kRlb) / a0Rlb,
  };

  return { pre, rlb };
}

/** Modified Bessel function I0(x) for Kaiser window generation. */
function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const halfX = x / 2;
  for (let k = 1; k <= 20; k++) {
    term *= (halfX * halfX) / (k * k);
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

const TP_TAPS = 12;
const TP_HALF = 5; // taps cover offsets -5..+6 around current sample

/**
 * 3 polyphase 12-tap Kaiser-windowed sinc filters for 4x true-peak oversampling
 * (phases +0.25, +0.50, +0.75; phase 0.00 is the exact input sample).
 */
function buildTruePeakPhases(): [Float64Array, Float64Array, Float64Array] {
  const beta = 5.0;
  const denom = besselI0(beta);
  const makePhase = (frac: number): Float64Array => {
    const taps = new Float64Array(TP_TAPS);
    const center = (TP_TAPS - 1) / 2;
    let sum = 0;
    for (let i = 0; i < TP_TAPS; i++) {
      // Sample index relative to interpolation point: (i - TP_HALF) - frac
      const x = i - TP_HALF - frac;
      const sinc = Math.abs(x) < 1e-12 ? 1.0 : Math.sin(Math.PI * x) / (Math.PI * x);
      const u = (i - center) / center;
      const w = u * u >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - u * u)) / denom;
      const v = sinc * w;
      taps[i] = v;
      sum += v;
    }
    for (let i = 0; i < TP_TAPS; i++) taps[i] = taps[i]! / sum;
    return taps;
  };
  return [makePhase(0.25), makePhase(0.5), makePhase(0.75)];
}

const TP_PHASES = buildTruePeakPhases();

export interface EbuR128Result {
  /** BS.1770-4 gated integrated loudness in LUFS, or null for digital silence. */
  lufsIntegrated: number | null;
  /** 4x oversampled true peak in dBTP, or null for digital silence. */
  truePeakDbtp: number | null;
  /** Linear 4x oversampled true peak (0..N, where 1.0 = 0 dBTP). */
  truePeakLinear: number;
  /** ReplayGain 2.0 track gain (`-18 - lufsIntegrated`), or null for silence. */
  rgTrackGainDb: number | null;
  /** ReplayGain 2.0 track peak (linear, 0..N). */
  rgTrackPeak: number;
  /** Number of 400 ms gating blocks above the -70 LUFS absolute gate. */
  gatedBlocks: number;
}

export interface AlbumReplayGainInput {
  lufsIntegrated: number | null;
  rgTrackPeak: number | null;
  /** Optional track duration in ms used to weight integrated loudness across tracks. */
  durationMs?: number | null;
}

export interface AlbumReplayGainResult {
  /** Energy-weighted album integrated loudness in LUFS, or null if no tracks measured. */
  albumLufs: number | null;
  /** ReplayGain 2.0 album gain (`-18 - albumLufs`), or null if no tracks measured. */
  rgAlbumGainDb: number | null;
  /** ReplayGain 2.0 album peak (max of track peaks), or null if no tracks measured. */
  rgAlbumPeak: number | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/**
 * Streaming ITU-R BS.1770-4 integrated loudness and 4x oversampled true peak analyzer.
 */
export class EbuR128Analyzer {
  readonly sampleRate: number;
  readonly channels: number;

  private readonly weights: Float64Array;
  private readonly pre: BiquadCoeffs;
  private readonly rlb: BiquadCoeffs;

  // Direct Form II Transposed state per channel (2 stages × 2 state vars)
  private readonly preZ1: Float64Array;
  private readonly preZ2: Float64Array;
  private readonly rlbZ1: Float64Array;
  private readonly rlbZ2: Float64Array;

  // 4x true-peak ring buffer per channel (TP_TAPS samples each)
  private readonly tpRing: Float64Array[];
  private tpPos = 0;
  private tpFilled = 0;
  private truePeakLinear = 0;

  // 100 ms sub-block accumulators (4 sub-blocks = 400 ms BS.1770 gating block)
  private readonly hopSamples: number;
  private readonly hopSumSq: Float64Array;
  private hopCount = 0;
  private readonly ringHop: Float64Array[]; // 4 slots × channels
  private ringHopCount = 0;
  private ringHopIdx = 0;

  // All 400 ms block energies above absolute gate (-70 LUFS)
  private readonly absBlockEnergies: number[] = [];

  // Whole-track fallback accumulator for clips shorter than 400 ms
  private readonly totalSumSq: Float64Array;
  private totalFrames = 0;

  constructor(sampleRate: number, channels: number) {
    if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
      throw new Error(`Invalid sample rate for EBU R128: ${sampleRate}`);
    }
    if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
      throw new Error(`Invalid channel count for EBU R128: ${channels}`);
    }
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.weights = channelWeights(channels);
    const { pre, rlb } = kWeightingCoeffs(sampleRate);
    this.pre = pre;
    this.rlb = rlb;

    this.preZ1 = new Float64Array(channels);
    this.preZ2 = new Float64Array(channels);
    this.rlbZ1 = new Float64Array(channels);
    this.rlbZ2 = new Float64Array(channels);

    this.tpRing = Array.from({ length: channels }, () => new Float64Array(TP_TAPS));

    this.hopSamples = Math.max(1, Math.round(sampleRate * 0.1));
    this.hopSumSq = new Float64Array(channels);
    this.ringHop = Array.from({ length: 4 }, () => new Float64Array(channels));
    this.totalSumSq = new Float64Array(channels);
  }

  /** Feed interleaved `f32le` PCM frames (length must be a multiple of `channels`). */
  push(interleaved: Float32Array): void {
    const ch = this.channels;
    const frames = Math.floor(interleaved.length / ch);
    if (frames === 0) return;

    const { pre, rlb, preZ1, preZ2, rlbZ1, rlbZ2, tpRing, hopSumSq, totalSumSq } = this;
    const p1 = TP_PHASES[0];
    const p2 = TP_PHASES[1];
    const p3 = TP_PHASES[2];

    for (let f = 0; f < frames; f++) {
      const base = f * ch;
      const writeIdx = this.tpPos;
      const nextPos = (writeIdx + 1) % TP_TAPS;
      const canInterp = this.tpFilled >= TP_TAPS - 1;

      for (let c = 0; c < ch; c++) {
        const raw = interleaved[base + c]!;
        const x = Number.isFinite(raw) ? raw : 0;

        // Track sample peak + 4x oversampled true peak
        const absX = Math.abs(x);
        if (absX > this.truePeakLinear) this.truePeakLinear = absX;

        const ring = tpRing[c]!;
        ring[writeIdx] = x;

        if (canInterp) {
          // Oldest sample is at nextPos; iterate k=0..TP_TAPS-1 chronologically
          let y1 = 0;
          let y2 = 0;
          let y3 = 0;
          let r = nextPos;
          for (let k = 0; k < TP_TAPS; k++) {
            const s = ring[r]!;
            y1 += s * p1[k]!;
            y2 += s * p2[k]!;
            y3 += s * p3[k]!;
            r++;
            if (r === TP_TAPS) r = 0;
          }
          const a1 = Math.abs(y1);
          const a2 = Math.abs(y2);
          const a3 = Math.abs(y3);
          if (a1 > this.truePeakLinear) this.truePeakLinear = a1;
          if (a2 > this.truePeakLinear) this.truePeakLinear = a2;
          if (a3 > this.truePeakLinear) this.truePeakLinear = a3;
        }

        // K-weighting stage 1 (high-shelf)
        const s1 = pre.b0 * x + preZ1[c]!;
        preZ1[c] = pre.b1 * x - pre.a1 * s1 + preZ2[c]!;
        preZ2[c] = pre.b2 * x - pre.a2 * s1;

        // K-weighting stage 2 (RLB high-pass)
        const s2 = rlb.b0 * s1 + rlbZ1[c]!;
        rlbZ1[c] = rlb.b1 * s1 - rlb.a1 * s2 + rlbZ2[c]!;
        rlbZ2[c] = rlb.b2 * s1 - rlb.a2 * s2;

        const sq = s2 * s2;
        hopSumSq[c] = hopSumSq[c]! + sq;
        totalSumSq[c] = totalSumSq[c]! + sq;
      }

      this.tpPos = nextPos;
      if (this.tpFilled < TP_TAPS) this.tpFilled++;

      this.totalFrames++;
      this.hopCount++;

      if (this.hopCount === this.hopSamples) {
        const slot = this.ringHop[this.ringHopIdx]!;
        const inv = 1 / this.hopSamples;
        for (let c = 0; c < ch; c++) {
          slot[c] = hopSumSq[c]! * inv;
          hopSumSq[c] = 0;
        }
        this.hopCount = 0;
        this.ringHopIdx = (this.ringHopIdx + 1) & 3;
        if (this.ringHopCount < 4) this.ringHopCount++;

        if (this.ringHopCount === 4) {
          let z = 0;
          for (let c = 0; c < ch; c++) {
            const meanSq =
              (this.ringHop[0]![c]! +
                this.ringHop[1]![c]! +
                this.ringHop[2]![c]! +
                this.ringHop[3]![c]!) *
              0.25;
            z += this.weights[c]! * meanSq;
          }
          if (z > ABSOLUTE_GATE_ENERGY) {
            this.absBlockEnergies.push(z);
          }
        }
      }
    }
  }

  /** Finalize gated integrated loudness, true peak, and ReplayGain 2.0 values. */
  finish(): EbuR128Result {
    // Flush trailing zeros through true-peak FIR so peaks near EOF are caught
    if (this.tpFilled > 0) {
      const zeros = new Float32Array(TP_HALF * this.channels);
      const savedTotal = this.totalFrames;
      const savedHop = this.hopCount;
      // Only run true-peak flush without polluting loudness accumulators
      const ch = this.channels;
      const p1 = TP_PHASES[0];
      const p2 = TP_PHASES[1];
      const p3 = TP_PHASES[2];
      for (let f = 0; f < TP_HALF; f++) {
        const writeIdx = this.tpPos;
        const nextPos = (writeIdx + 1) % TP_TAPS;
        const canInterp = this.tpFilled >= TP_TAPS - 1;
        for (let c = 0; c < ch; c++) {
          const ring = this.tpRing[c]!;
          ring[writeIdx] = zeros[f * ch + c]!;
          if (canInterp) {
            let y1 = 0;
            let y2 = 0;
            let y3 = 0;
            let r = nextPos;
            for (let k = 0; k < TP_TAPS; k++) {
              const s = ring[r]!;
              y1 += s * p1[k]!;
              y2 += s * p2[k]!;
              y3 += s * p3[k]!;
              r++;
              if (r === TP_TAPS) r = 0;
            }
            const m = Math.max(Math.abs(y1), Math.abs(y2), Math.abs(y3));
            if (m > this.truePeakLinear) this.truePeakLinear = m;
          }
        }
        this.tpPos = nextPos;
        if (this.tpFilled < TP_TAPS) this.tpFilled++;
      }
      this.totalFrames = savedTotal;
      this.hopCount = savedHop;
    }

    const peakLinear = this.truePeakLinear > SILENCE_FLOOR ? round6(this.truePeakLinear) : 0;
    const truePeakDbtp = peakLinear > 0 ? round2(20 * Math.log10(peakLinear)) : null;

    let lufsIntegrated: number | null = null;
    const nAbs = this.absBlockEnergies.length;

    if (nAbs > 0) {
      let absSum = 0;
      for (let i = 0; i < nAbs; i++) absSum += this.absBlockEnergies[i]!;
      const meanAbs = absSum / nAbs;
      // Relative gate: -10 LU below ungated (absolute-gated) average
      const relGateEnergy = meanAbs * 0.1;
      let relSum = 0;
      let relCount = 0;
      for (let i = 0; i < nAbs; i++) {
        const z = this.absBlockEnergies[i]!;
        if (z > relGateEnergy) {
          relSum += z;
          relCount++;
        }
      }
      const finalEnergy = relCount > 0 ? relSum / relCount : meanAbs;
      if (finalEnergy > 0) {
        lufsIntegrated = round2(-0.691 + 10 * Math.log10(finalEnergy));
      }
    } else if (this.totalFrames > 0) {
      // Short clip (< 400 ms): fall back to whole-clip weighted energy if above absolute gate
      let z = 0;
      for (let c = 0; c < this.channels; c++) {
        z += this.weights[c]! * (this.totalSumSq[c]! / this.totalFrames);
      }
      if (z > ABSOLUTE_GATE_ENERGY) {
        lufsIntegrated = round2(-0.691 + 10 * Math.log10(z));
      }
    }

    const rgTrackGainDb = lufsIntegrated != null ? round2(REPLAYGAIN_REFERENCE_LUFS - lufsIntegrated) : null;

    return {
      lufsIntegrated,
      truePeakDbtp,
      truePeakLinear: peakLinear,
      rgTrackGainDb,
      rgTrackPeak: peakLinear,
      gatedBlocks: nAbs,
    };
  }
}

/** Convenience helper for analyzing an in-memory interleaved `Float32Array` buffer. */
export function analyzeEbuR128(interleaved: Float32Array, sampleRate: number, channels: number): EbuR128Result {
  const analyzer = new EbuR128Analyzer(sampleRate, channels);
  analyzer.push(interleaved);
  return analyzer.finish();
}

/**
 * Aggregate per-track EBU R128 loudness & peak measurements into album-level
 * ReplayGain 2.0 gain (`-18 - albumLufs`) and album peak (`max(trackPeak)`).
 */
export function aggregateAlbumReplayGain(tracks: readonly AlbumReplayGainInput[]): AlbumReplayGainResult {
  let weightedEnergy = 0;
  let totalWeight = 0;
  let maxPeak: number | null = null;

  for (const t of tracks) {
    if (t.rgTrackPeak != null && Number.isFinite(t.rgTrackPeak) && t.rgTrackPeak >= 0) {
      maxPeak = maxPeak == null ? t.rgTrackPeak : Math.max(maxPeak, t.rgTrackPeak);
    }
    if (t.lufsIntegrated != null && Number.isFinite(t.lufsIntegrated)) {
      const w = t.durationMs != null && Number.isFinite(t.durationMs) && t.durationMs > 0 ? t.durationMs : 1;
      const energy = Math.pow(10, (t.lufsIntegrated + 0.691) / 10);
      weightedEnergy += energy * w;
      totalWeight += w;
    }
  }

  if (totalWeight <= 0 || weightedEnergy <= 0) {
    return {
      albumLufs: null,
      rgAlbumGainDb: null,
      rgAlbumPeak: maxPeak != null ? round6(maxPeak) : null,
    };
  }

  const albumLufs = round2(-0.691 + 10 * Math.log10(weightedEnergy / totalWeight));
  const rgAlbumGainDb = round2(REPLAYGAIN_REFERENCE_LUFS - albumLufs);
  return {
    albumLufs,
    rgAlbumGainDb,
    rgAlbumPeak: maxPeak != null ? round6(maxPeak) : null,
  };
}
