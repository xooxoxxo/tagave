import { describe, expect, it } from 'vitest';
import {
  EbuR128Analyzer,
  REPLAYGAIN_REFERENCE_LUFS,
  aggregateAlbumReplayGain,
  analyzeEbuR128,
} from './ebur128.js';

function makeSine(
  sampleRate: number,
  channels: number,
  durationS: number,
  freqHz: number,
  amplitude: number,
  phaseRad = 0,
): Float32Array {
  const frames = Math.round(sampleRate * durationS);
  const out = new Float32Array(frames * channels);
  for (let f = 0; f < frames; f++) {
    const v = amplitude * Math.sin((2 * Math.PI * freqHz * f) / sampleRate + phaseRad);
    for (let c = 0; c < channels; c++) {
      out[f * channels + c] = v;
    }
  }
  return out;
}

describe('EBU R128 / BS.1770-4 & ReplayGain 2.0', () => {
  it('measures stereo 997 Hz sine at -20 dBFS peak close to -20.0 LUFS (BS.1770-4 reference)', () => {
    const sr = 48_000;
    const amp = Math.pow(10, -20 / 20); // 0.1 (-20 dBFS peak)
    const pcm = makeSine(sr, 2, 3, 997, amp);
    const res = analyzeEbuR128(pcm, sr, 2);

    expect(res.lufsIntegrated).not.toBeNull();
    expect(res.lufsIntegrated!).toBeCloseTo(-20.0, 0);
    expect(Math.abs(res.lufsIntegrated! - -20.0)).toBeLessThan(0.25);
    expect(res.rgTrackGainDb).toBeCloseTo(REPLAYGAIN_REFERENCE_LUFS - res.lufsIntegrated!, 2);
    expect(res.truePeakLinear).toBeCloseTo(amp, 2);
    expect(res.truePeakDbtp!).toBeCloseTo(-20.0, 0);
    expect(res.gatedBlocks).toBeGreaterThan(20);
  });

  it('measures mono 997 Hz sine 3.01 LU quieter than identical stereo signal and works at 44.1 kHz & 96 kHz', () => {
    const amp = 0.25;
    const stereo44 = analyzeEbuR128(makeSine(44_100, 2, 2.5, 997, amp), 44_100, 2);
    const mono44 = analyzeEbuR128(makeSine(44_100, 1, 2.5, 997, amp), 44_100, 1);
    const stereo96 = analyzeEbuR128(makeSine(96_000, 2, 2.5, 997, amp), 96_000, 2);

    expect(stereo44.lufsIntegrated! - mono44.lufsIntegrated!).toBeCloseTo(3.01, 1);
    expect(Math.abs(stereo44.lufsIntegrated! - stereo96.lufsIntegrated!)).toBeLessThan(0.2);
  });

  it('detects inter-sample true peaks via 4x oversampling on a fs/4 45-degree sine wave', () => {
    const sr = 48_000;
    // Sample values hit +/- 0.7071 (-3.01 dBFS), while continuous inter-sample peak is 1.0 (0.00 dBTP)
    const pcm = makeSine(sr, 2, 1, sr / 4, 1.0, Math.PI / 4);
    let samplePeak = 0;
    for (let i = 0; i < pcm.length; i++) samplePeak = Math.max(samplePeak, Math.abs(pcm[i]!));
    expect(samplePeak).toBeCloseTo(Math.SQRT1_2, 3);

    const res = analyzeEbuR128(pcm, sr, 2);
    expect(res.truePeakLinear).toBeGreaterThan(0.97);
    expect(res.truePeakDbtp!).toBeGreaterThan(-0.3);
  });

  it('applies BS.1770 relative gating so quiet passages do not drag down integrated loudness', () => {
    const sr = 44_100;
    const loud = makeSine(sr, 2, 2, 1000, 0.25);
    const quiet = makeSine(sr, 2, 4, 1000, 0.01); // 28 dB quieter -> excluded by -10 LU relative gate
    const combined = new Float32Array(loud.length + quiet.length);
    combined.set(loud, 0);
    combined.set(quiet, loud.length);

    const loudOnly = analyzeEbuR128(loud, sr, 2);
    const withQuiet = analyzeEbuR128(combined, sr, 2);

    // Gating keeps the integrated loudness within ~0.5 LU of the loud section alone
    expect(Math.abs(withQuiet.lufsIntegrated! - loudOnly.lufsIntegrated!)).toBeLessThan(0.6);
  });

  it('streaming chunked push matches single-buffer analysis identically', () => {
    const sr = 44_100;
    const pcm = makeSine(sr, 2, 2, 997, 0.3);
    const whole = analyzeEbuR128(pcm, sr, 2);

    const stream = new EbuR128Analyzer(sr, 2);
    const chunkFloats = 1024; // 512 stereo frames per push
    for (let off = 0; off < pcm.length; off += chunkFloats) {
      stream.push(pcm.subarray(off, Math.min(pcm.length, off + chunkFloats)));
    }
    const streamed = stream.finish();

    expect(streamed).toEqual(whole);
  });

  it('returns null loudness/gain on digital silence', () => {
    const silence = new Float32Array(44_100 * 2 * 2);
    const res = analyzeEbuR128(silence, 44_100, 2);
    expect(res.lufsIntegrated).toBeNull();
    expect(res.truePeakDbtp).toBeNull();
    expect(res.rgTrackGainDb).toBeNull();
    expect(res.rgTrackPeak).toBe(0);
  });

  it('aggregates album ReplayGain 2.0 gain and peak across tracks', () => {
    const album = aggregateAlbumReplayGain([
      { lufsIntegrated: -14.0, rgTrackPeak: 0.92, durationMs: 240_000 },
      { lufsIntegrated: -10.0, rgTrackPeak: 0.99, durationMs: 240_000 },
      { lufsIntegrated: null, rgTrackPeak: 0, durationMs: 10_000 },
    ]);
    // Energy average of -14 and -10 LUFS is ~-11.55 LUFS -> RG gain ~ -6.45 dB
    expect(album.albumLufs!).toBeCloseTo(-11.55, 1);
    expect(album.rgAlbumGainDb!).toBeCloseTo(REPLAYGAIN_REFERENCE_LUFS - album.albumLufs!, 2);
    expect(album.rgAlbumPeak).toBe(0.99);
  });
});
