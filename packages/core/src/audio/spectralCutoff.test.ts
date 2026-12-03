import { describe, expect, it } from 'vitest';
import {
  SPECTROGRAM_HEIGHT,
  SPECTROGRAM_WIDTH,
  SpectralCutoffAnalyzer,
  analyzeSpectralCutoff,
} from './spectralCutoff.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Deterministic PRNG (Mulberry32) so white-noise fixtures are 100% reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Generate stereo deterministic white noise. */
function makeWhiteNoise(sampleRate: number, durationS: number, amplitude = 0.25, seed = 42): Float32Array {
  const rand = mulberry32(seed);
  const frames = Math.round(sampleRate * durationS);
  const out = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) {
    const l = (rand() * 2 - 1) * amplitude;
    const r = (rand() * 2 - 1) * amplitude;
    out[f * 2] = l;
    out[f * 2 + 1] = r;
  }
  return out;
}

/**
 * Steep zero-phase-style windowed-sinc FIR low-pass filter (255 taps, Blackman window)
 * simulating a brickwall MP3/AAC codec frequency shelf at `cutoffHz`.
 */
function brickwallLowPass(stereo: Float32Array, sampleRate: number, cutoffHz: number): Float32Array {
  const taps = 255;
  const half = (taps - 1) / 2;
  const fc = cutoffHz / sampleRate;
  const kernel = new Float64Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - half;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    // Blackman window gives > 70 dB stopband attenuation
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    kernel[i] = sinc * w;
    sum += kernel[i]!;
  }
  for (let i = 0; i < taps; i++) kernel[i] = kernel[i]! / sum;

  const frames = stereo.length / 2;
  const out = new Float32Array(stereo.length);
  for (let f = 0; f < frames; f++) {
    let accL = 0;
    let accR = 0;
    for (let k = 0; k < taps; k++) {
      const idx = f + k - half;
      if (idx >= 0 && idx < frames) {
        const w = kernel[k]!;
        accL += stereo[idx * 2]! * w;
        accR += stereo[idx * 2 + 1]! * w;
      }
    }
    out[f * 2] = accL;
    out[f * 2 + 1] = accR;
  }
  return out;
}

function parsePngDimensions(png: Buffer): { width: number; height: number } {
  expect(png.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

describe('Fake-FLAC spectral cutoff detector & PNG spectrogram renderer', () => {
  it('marks full-band lossless white noise as lossless with no spectrogram PNG', () => {
    const pcm = makeWhiteNoise(44_100, 1.5, 0.25, 101);
    const res = analyzeSpectralCutoff(pcm, 44_100, 2, { lossless: true });

    expect(res.verdict).toBe('lossless');
    expect(res.cutoffHz).toBeGreaterThanOrEqual(21_000);
    expect(res.spectrogramPng).toBeNull();
    expect(res.activeFrames).toBeGreaterThanOrEqual(10);
  });

  it('flags 16 kHz brickwall-filtered lossless audio as suspect and renders a compact 320x120 PNG', () => {
    const raw = makeWhiteNoise(44_100, 1.5, 0.3, 202);
    const filtered = brickwallLowPass(raw, 44_100, 16_000);
    const res = analyzeSpectralCutoff(filtered, 44_100, 2, { lossless: true });

    expect(res.verdict).toBe('suspect');
    expect(res.cutoffHz).not.toBeNull();
    expect(res.cutoffHz!).toBeGreaterThanOrEqual(15_300);
    expect(res.cutoffHz!).toBeLessThanOrEqual(16_700);
    expect(res.confidence!).toBeGreaterThanOrEqual(0.55);
    expect(res.spectrogramPng).not.toBeNull();

    const png = res.spectrogramPng!;
    const dims = parsePngDimensions(png);
    expect(dims).toEqual({ width: SPECTROGRAM_WIDTH, height: SPECTROGRAM_HEIGHT });
    expect(png.byteLength).toBeGreaterThan(500);
    expect(png.byteLength).toBeLessThan(25_000);
  });

  it('flags 19.8 kHz brickwall-filtered lossless audio (320 kbps MP3 shelf) as suspect', () => {
    const raw = makeWhiteNoise(48_000, 1.5, 0.3, 303);
    const filtered = brickwallLowPass(raw, 48_000, 19_800);
    const res = analyzeSpectralCutoff(filtered, 48_000, 2, { lossless: true });

    expect(res.verdict).toBe('suspect');
    expect(res.cutoffHz!).toBeGreaterThanOrEqual(18_800);
    expect(res.cutoffHz!).toBeLessThanOrEqual(20_600);
    expect(res.spectrogramPng).not.toBeNull();
    expect(parsePngDimensions(res.spectrogramPng!)).toEqual({ width: 320, height: 120 });
  });

  it('marks low-bandwidth / vintage (8 kHz) or near-silent audio as inconclusive without PNG', () => {
    const raw = makeWhiteNoise(44_100, 1.5, 0.25, 404);
    const vintage = brickwallLowPass(raw, 44_100, 8_000);
    const resVintage = analyzeSpectralCutoff(vintage, 44_100, 2, { lossless: true });
    expect(resVintage.verdict).toBe('inconclusive');
    expect(resVintage.spectrogramPng).toBeNull();

    const silence = new Float32Array(44_100 * 2);
    const resSilent = analyzeSpectralCutoff(silence, 44_100, 2, { lossless: true });
    expect(resSilent.verdict).toBe('inconclusive');
    expect(resSilent.spectrogramPng).toBeNull();
  });

  it('returns not_applicable for lossy files or sample rates below 44.1 kHz', () => {
    const pcm = makeWhiteNoise(44_100, 1, 0.3, 505);
    expect(analyzeSpectralCutoff(pcm, 44_100, 2, { lossless: false }).verdict).toBe('not_applicable');
    expect(analyzeSpectralCutoff(pcm, 22_050, 2, { lossless: true }).verdict).toBe('not_applicable');
  });

  it('produces identical verdict when streamed in small chunks', () => {
    const raw = makeWhiteNoise(44_100, 1.2, 0.3, 606);
    const filtered = brickwallLowPass(raw, 44_100, 16_000);
    const whole = analyzeSpectralCutoff(filtered, 44_100, 2, { lossless: true });

    const stream = new SpectralCutoffAnalyzer(44_100, 2, { lossless: true });
    for (let off = 0; off < filtered.length; off += 1000) {
      stream.push(filtered.subarray(off, Math.min(filtered.length, off + 1000)));
    }
    const streamed = stream.finish();
    expect(streamed.verdict).toBe(whole.verdict);
    expect(streamed.cutoffHz).toBe(whole.cutoffHz);
    expect(streamed.spectrogramPng?.equals(whole.spectrogramPng!)).toBe(true);
  });
});
