/**
 * Fake-FLAC / lossy-transcode spectral cutoff detector + compact 320x120
 * monochrome/dew PNG spectrogram renderer (pure TypeScript, zero native deps).
 *
 * Uses a 4096-pt Hann-windowed radix-2 FFT averaged across active non-silent
 * windows (lossless >= 44.1 kHz only). Flags `'suspect'` when energy drops
 * sharply (> 35 dB brickwall shelf near 15.5-16.5 kHz or 19.0-20.5 kHz with a
 * flat noise floor above while low/mid program energy is strong). Emits a
 * compact ~6-15 KB 320x120 indexed PNG spectrogram ONLY for `'suspect'` tracks.
 */
import { deflateSync } from 'node:zlib';

export const SPECTRAL_FFT_SIZE = 4096;
export const SPECTRAL_MIN_SAMPLE_RATE = 44_100;
export const SPECTROGRAM_WIDTH = 320;
export const SPECTROGRAM_HEIGHT = 120;

const NUM_BINS = SPECTRAL_FFT_SIZE / 2 + 1;
const ACTIVE_RMS_THRESHOLD = 1e-3; // -60 dBFS
const MIN_ACTIVE_FRAMES = 3;
const MAX_STORED_COLUMNS = SPECTROGRAM_WIDTH * 2;
const SHELF_DROP_DB = 35;

export type TranscodeVerdict = 'lossless' | 'suspect' | 'inconclusive' | 'not_applicable';

export interface SpectralCutoffResult {
  verdict: TranscodeVerdict;
  cutoffHz: number | null;
  confidence: number | null;
  /** 320x120 PNG bytes ONLY when verdict === 'suspect', otherwise null. */
  spectrogramPng: Buffer | null;
  activeFrames: number;
}

// ----------------------------------------------------------------- Radix-2 FFT

const HANN_WINDOW = new Float64Array(SPECTRAL_FFT_SIZE);
let hannSum = 0;
for (let i = 0; i < SPECTRAL_FFT_SIZE; i++) {
  const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (SPECTRAL_FFT_SIZE - 1)));
  HANN_WINDOW[i] = w;
  hannSum += w;
}
const FFT_NORM_INV = 2 / hannSum; // coherent gain normalization for single-sided spectrum

const BIT_REV = new Uint32Array(SPECTRAL_FFT_SIZE);
{
  const bits = Math.round(Math.log2(SPECTRAL_FFT_SIZE));
  for (let i = 0; i < SPECTRAL_FFT_SIZE; i++) {
    let x = i;
    let rev = 0;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>>= 1;
    }
    BIT_REV[i] = rev;
  }
}

const COS_TABLE = new Float64Array(SPECTRAL_FFT_SIZE / 2);
const SIN_TABLE = new Float64Array(SPECTRAL_FFT_SIZE / 2);
for (let i = 0; i < SPECTRAL_FFT_SIZE / 2; i++) {
  const angle = (-2 * Math.PI * i) / SPECTRAL_FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

/** In-place radix-2 Cooley-Tukey FFT of length SPECTRAL_FFT_SIZE. */
function fft4096(re: Float64Array, im: Float64Array): void {
  const n = SPECTRAL_FFT_SIZE;
  for (let i = 0; i < n; i++) {
    const j = BIT_REV[i]!;
    if (j > i) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >>> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const wr = COS_TABLE[k]!;
        const wi = SIN_TABLE[k]!;
        const idx1 = i + j;
        const idx2 = idx1 + half;
        const vr = re[idx2]! * wr - im[idx2]! * wi;
        const vi = re[idx2]! * wi + im[idx2]! * wr;
        re[idx2] = re[idx1]! - vr;
        im[idx2] = im[idx1]! - vi;
        re[idx1] = re[idx1]! + vr;
        im[idx1] = im[idx1]! + vi;
      }
    }
  }
}

// ------------------------------------------------------------ Pure-TS PNG (8-bit indexed)

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(4 + 4 + data.length + 4);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

/**
 * Build a 256-entry RGB palette:
 * - 0..253: calm dark-slate to porcelain intensity ramp
 * - 254: subtle slate guide hairline (16 kHz / 20 kHz reference)
 * - 255: Dew accent (#5FA896) for the detected spectral cutoff hairline
 */
function buildSpectrogramPalette(): Buffer {
  const plte = Buffer.allocUnsafe(256 * 3);
  for (let i = 0; i < 254; i++) {
    const t = i / 253;
    // Slight gamma curve so quiet floor stays clean dark slate and strong bands pop softly
    const g = Math.pow(t, 0.85);
    const r = Math.round(20 + g * 218); // #14 -> #EE
    const gr = Math.round(24 + g * 220); // #18 -> #F4
    const b = Math.round(28 + g * 215); // #1C -> #F3
    plte[i * 3] = r;
    plte[i * 3 + 1] = gr;
    plte[i * 3 + 2] = b;
  }
  // 254: subtle reference guide line
  plte[254 * 3] = 88;
  plte[254 * 3 + 1] = 104;
  plte[254 * 3 + 2] = 112;
  // 255: Dew accent (#5FA896)
  plte[255 * 3] = 95;
  plte[255 * 3 + 1] = 168;
  plte[255 * 3 + 2] = 150;
  return plte;
}

const SPECTROGRAM_PALETTE = buildSpectrogramPalette();

/**
 * Render a 320x120 monochrome/dew PNG spectrogram from collected frequency-row columns.
 * Y-axis runs bottom (0 Hz) to top (`maxFreqHz`, typically 22,050 Hz).
 */
export function renderSpectrogramPng(
  columns: readonly Float32Array[],
  maxFreqHz: number,
  cutoffHz: number | null,
): Buffer {
  const w = SPECTROGRAM_WIDTH;
  const h = SPECTROGRAM_HEIGHT;
  // Each scanline: 1 filter byte (0 = None) + w palette indices
  const raw = Buffer.alloc(h * (1 + w));

  // Normalize intensity range cleanly: -105 dB -> 0, -15 dB -> 253
  const minDb = -105;
  const spanDb = 90;

  const colCount = columns.length;
  for (let x = 0; x < w; x++) {
    const srcIdx = colCount > 0 ? Math.min(colCount - 1, Math.floor((x * colCount) / w)) : -1;
    const col = srcIdx >= 0 ? columns[srcIdx]! : null;
    for (let y = 0; y < h; y++) {
      // y=0 is top (maxFreqHz), y=h-1 is bottom (0 Hz)
      const rowFromBottom = h - 1 - y;
      const db = col ? col[rowFromBottom]! : minDb;
      const norm = Math.max(0, Math.min(1, (db - minDb) / spanDb));
      const idx = Math.round(norm * 253);
      raw[y * (1 + w) + 1 + x] = idx;
    }
  }

  // Draw dashed reference hairlines at 16 kHz and 20 kHz
  const drawDashedLine = (freqHz: number, colorIdx: number, dashLen: number, gapLen: number) => {
    if (freqHz <= 0 || freqHz >= maxFreqHz) return;
    const y = Math.max(0, Math.min(h - 1, h - 1 - Math.round((freqHz / maxFreqHz) * (h - 1))));
    const period = dashLen + gapLen;
    for (let x = 0; x < w; x++) {
      if (x % period < dashLen) {
        raw[y * (1 + w) + 1 + x] = colorIdx;
      }
    }
  };

  drawDashedLine(16_000, 254, 4, 4);
  drawDashedLine(20_000, 254, 4, 4);
  if (cutoffHz != null && cutoffHz > 0 && cutoffHz < maxFreqHz) {
    drawDashedLine(cutoffHz, 255, 6, 3);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 3; // color type 3 (indexed palette)
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter adaptive
  ihdr[12] = 0; // non-interlaced

  const idat = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('PLTE', SPECTROGRAM_PALETTE),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ------------------------------------------------------ Streaming Analyzer

export interface SpectralCutoffOptions {
  /** Only lossless files >= 44.1 kHz are checked; lossy files yield 'not_applicable'. */
  lossless: boolean;
}

/**
 * Streaming spectral cutoff analyzer for fake-FLAC detection.
 * Feeds interleaved `f32le` PCM frames and evaluates average power spectrum
 * across active non-silent 4096-sample Hann-windowed frames.
 */
export class SpectralCutoffAnalyzer {
  readonly sampleRate: number;
  readonly channels: number;
  readonly applicable: boolean;

  private readonly maxFreqHz: number;
  private readonly binHz: number;
  private readonly frameBuf: Float32Array[]; // up to 2 channels × SPECTRAL_FFT_SIZE
  private framePos = 0;

  private readonly re = new Float64Array(SPECTRAL_FFT_SIZE);
  private readonly im = new Float64Array(SPECTRAL_FFT_SIZE);
  private readonly framePower = new Float64Array(NUM_BINS);
  private readonly avgPower = new Float64Array(NUM_BINS);
  private activeFrames = 0;

  private columns: Float32Array[] = [];

  constructor(sampleRate: number, channels: number, opts: SpectralCutoffOptions) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error(`Invalid sample rate for spectral cutoff: ${sampleRate}`);
    }
    if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
      throw new Error(`Invalid channel count for spectral cutoff: ${channels}`);
    }
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.applicable = opts.lossless === true && sampleRate >= SPECTRAL_MIN_SAMPLE_RATE;
    this.maxFreqHz = Math.min(sampleRate / 2, 22_050);
    this.binHz = sampleRate / SPECTRAL_FFT_SIZE;
    const chUsed = Math.min(channels, 2);
    this.frameBuf = Array.from({ length: chUsed }, () => new Float32Array(SPECTRAL_FFT_SIZE));
  }

  /** Feed interleaved `f32le` PCM frames. */
  push(interleaved: Float32Array): void {
    if (!this.applicable) return;
    const ch = this.channels;
    const chUsed = this.frameBuf.length;
    const frames = Math.floor(interleaved.length / ch);
    if (frames === 0) return;

    for (let f = 0; f < frames; f++) {
      const base = f * ch;
      for (let c = 0; c < chUsed; c++) {
        const raw = interleaved[base + c]!;
        this.frameBuf[c]![this.framePos] = Number.isFinite(raw) ? raw : 0;
      }
      this.framePos++;
      if (this.framePos === SPECTRAL_FFT_SIZE) {
        this.processFrame();
        this.framePos = 0;
      }
    }
  }

  private processFrame(): void {
    const chUsed = this.frameBuf.length;
    let sumSq = 0;
    for (let c = 0; c < chUsed; c++) {
      const buf = this.frameBuf[c]!;
      for (let i = 0; i < SPECTRAL_FFT_SIZE; i++) {
        const x = buf[i]!;
        sumSq += x * x;
      }
    }
    const rms = Math.sqrt(sumSq / (SPECTRAL_FFT_SIZE * chUsed));
    if (rms < ACTIVE_RMS_THRESHOLD) return;

    this.framePower.fill(0);
    const normSq = FFT_NORM_INV * FFT_NORM_INV;
    const chScale = 1 / chUsed;

    for (let c = 0; c < chUsed; c++) {
      const buf = this.frameBuf[c]!;
      for (let i = 0; i < SPECTRAL_FFT_SIZE; i++) {
        this.re[i] = buf[i]! * HANN_WINDOW[i]!;
        this.im[i] = 0;
      }
      fft4096(this.re, this.im);
      for (let k = 0; k < NUM_BINS; k++) {
        const r = this.re[k]!;
        const im = this.im[k]!;
        this.framePower[k] = this.framePower[k]! + (r * r + im * im) * normSq * chScale;
      }
    }

    for (let k = 0; k < NUM_BINS; k++) {
      this.avgPower[k] = this.avgPower[k]! + this.framePower[k]!;
    }
    this.activeFrames++;

    // Downsample frame power into SPECTROGRAM_HEIGHT rows (0 .. maxFreqHz)
    const col = new Float32Array(SPECTROGRAM_HEIGHT);
    const maxBin = Math.min(NUM_BINS - 1, Math.floor(this.maxFreqHz / this.binHz));
    for (let row = 0; row < SPECTROGRAM_HEIGHT; row++) {
      const b0 = Math.floor((row * maxBin) / SPECTROGRAM_HEIGHT);
      const b1 = Math.max(b0, Math.floor(((row + 1) * maxBin) / SPECTROGRAM_HEIGHT) - 1);
      let peakP = 0;
      for (let b = b0; b <= b1; b++) {
        if (this.framePower[b]! > peakP) peakP = this.framePower[b]!;
      }
      col[row] = 10 * Math.log10(peakP + 1e-16);
    }
    this.columns.push(col);

    // Bounded-memory streaming decimation for very long tracks
    if (this.columns.length >= MAX_STORED_COLUMNS) {
      const merged: Float32Array[] = [];
      for (let i = 0; i < this.columns.length; i += 2) {
        const a = this.columns[i]!;
        const b = this.columns[i + 1];
        if (!b) {
          merged.push(a);
          continue;
        }
        const m = new Float32Array(SPECTROGRAM_HEIGHT);
        for (let r = 0; r < SPECTROGRAM_HEIGHT; r++) {
          m[r] = Math.max(a[r]!, b[r]!);
        }
        merged.push(m);
      }
      this.columns = merged;
    }
  }

  /** Finalize spectral cutoff verdict and render PNG spectrogram if `'suspect'`. */
  finish(): SpectralCutoffResult {
    if (!this.applicable) {
      return {
        verdict: 'not_applicable',
        cutoffHz: null,
        confidence: null,
        spectrogramPng: null,
        activeFrames: 0,
      };
    }

    if (this.activeFrames < MIN_ACTIVE_FRAMES) {
      return {
        verdict: 'inconclusive',
        cutoffHz: null,
        confidence: null,
        spectrogramPng: null,
        activeFrames: this.activeFrames,
      };
    }

    const db = new Float64Array(NUM_BINS);
    const invFrames = 1 / this.activeFrames;
    for (let k = 0; k < NUM_BINS; k++) {
      db[k] = 10 * Math.log10(this.avgPower[k]! * invFrames + 1e-18);
    }

    const binOf = (hz: number) => Math.max(1, Math.min(NUM_BINS - 1, Math.round(hz / this.binHz)));

    const bandStats = (fLo: number, fHi: number): { mean: number; std: number; max: number } => {
      const b0 = binOf(fLo);
      const b1 = binOf(fHi);
      const count = Math.max(1, b1 - b0 + 1);
      let sum = 0;
      let max = -Infinity;
      for (let k = b0; k <= b1; k++) {
        const v = db[k]!;
        sum += v;
        if (v > max) max = v;
      }
      const mean = sum / count;
      let varSum = 0;
      for (let k = b0; k <= b1; k++) {
        const d = db[k]! - mean;
        varSum += d * d;
      }
      return { mean, std: Math.sqrt(varSum / count), max };
    };

    const nyquist = this.sampleRate / 2;
    const lowMid = bandStats(500, 8_000);
    const upperMid = bandStats(8_000, 14_500);

    // Quiet track or vintage/low-bandwidth recording that rolls off well below 15 kHz
    if (lowMid.mean < -65 || upperMid.mean < lowMid.mean - 38) {
      return {
        verdict: 'inconclusive',
        cutoffHz: null,
        confidence: null,
        spectrogramPng: null,
        activeFrames: this.activeFrames,
      };
    }

    /** Find steepest negative transition in 200 Hz steps within [loHz, hiHz]. */
    const locateShelfHz = (loHz: number, hiHz: number, thresholdDb: number): number => {
      const stepHz = 200;
      let bestHz = Math.round((loHz + hiHz) / 2);
      let bestSlope = -Infinity;
      let crossedHz: number | null = null;

      for (let hz = loHz; hz <= hiHz; hz += stepHz) {
        const prev = bandStats(hz - 400, hz - 50).mean;
        const next = bandStats(hz + 50, hz + 400).mean;
        const slope = prev - next;
        if (slope > bestSlope) {
          bestSlope = slope;
          bestHz = hz;
        }
        if (crossedHz == null && bandStats(hz, hz + stepHz).mean <= thresholdDb) {
          crossedHz = hz;
        }
      }
      return Math.round(crossedHz != null && Math.abs(crossedHz - bestHz) <= 600 ? (crossedHz + bestHz) / 2 : bestHz);
    };

    // Check 16 kHz brickwall shelf (15.5–16.5 kHz, typical 128–192 kbps MP3/AAC)
    const below16 = bandStats(13_000, 15_000);
    const above16Hi = Math.min(nyquist - 300, 21_000);
    const above16 = bandStats(17_000, above16Hi);
    const drop16 = below16.mean - above16.mean;
    const flat16 = above16.std <= 8.5 || above16.mean < -85;
    const suspect16 = below16.mean > lowMid.mean - 32 && drop16 >= SHELF_DROP_DB && flat16;

    // Check 20 kHz brickwall shelf (19.0–20.5 kHz, typical 320 kbps MP3 / 256 kbps AAC)
    let suspect20 = false;
    let drop20 = 0;
    let below20Mean = -Infinity;
    let above20Mean = -Infinity;
    if (nyquist >= 21_800) {
      const below20 = bandStats(16_500, 18_500);
      const above20Hi = Math.min(nyquist - 150, 22_000);
      const above20 = bandStats(20_700, above20Hi);
      below20Mean = below20.mean;
      above20Mean = above20.mean;
      drop20 = below20.mean - above20.mean;
      const flat20 = above20.std <= 8.5 || above20.mean < -85;
      suspect20 = below20.mean > lowMid.mean - 35 && drop20 >= SHELF_DROP_DB && flat20;
    }

    if (suspect16 || suspect20) {
      const use16 = suspect16;
      const drop = use16 ? drop16 : drop20;
      const midDb = use16 ? (below16.mean + above16.mean) / 2 : (below20Mean + above20Mean) / 2;
      const cutoffHz = use16 ? locateShelfHz(15_300, 16_700, midDb) : locateShelfHz(18_800, 20_600, midDb);
      const confidence = Math.round(Math.min(0.99, Math.max(0.55, 0.55 + (drop - SHELF_DROP_DB) * 0.014)) * 100) / 100;
      const spectrogramPng = renderSpectrogramPng(this.columns, this.maxFreqHz, cutoffHz);
      return {
        verdict: 'suspect',
        cutoffHz,
        confidence,
        spectrogramPng,
        activeFrames: this.activeFrames,
      };
    }

    // Full-band energy check: healthy signal extending above 18.5 kHz -> lossless
    const highBand = bandStats(18_500, Math.min(nyquist - 200, 21_800));
    if (highBand.mean > lowMid.mean - 35) {
      return {
        verdict: 'lossless',
        cutoffHz: Math.round(Math.min(nyquist, 22_050)),
        confidence: 0.9,
        spectrogramPng: null,
        activeFrames: this.activeFrames,
      };
    }

    // Gradual natural roll-off without a brickwall codec shelf -> inconclusive (never false-positive vintage/acoustic!)
    return {
      verdict: 'inconclusive',
      cutoffHz: null,
      confidence: 0.4,
      spectrogramPng: null,
      activeFrames: this.activeFrames,
    };
  }
}

/** Convenience helper for analyzing an in-memory interleaved `Float32Array` buffer. */
export function analyzeSpectralCutoff(
  interleaved: Float32Array,
  sampleRate: number,
  channels: number,
  opts: SpectralCutoffOptions,
): SpectralCutoffResult {
  const analyzer = new SpectralCutoffAnalyzer(sampleRate, channels, opts);
  analyzer.push(interleaved);
  return analyzer.finish();
}
