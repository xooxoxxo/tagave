import { describe, expect, it } from 'vitest';
import { Dr14Analyzer, analyzeDr14, computeAlbumDrScore } from './dr14.js';

function makeSineBlock(sampleRate: number, channels: number, seconds: number, amp: number, freqHz = 440): Float32Array {
  const frames = Math.round(sampleRate * seconds);
  const out = new Float32Array(frames * channels);
  for (let f = 0; f < frames; f++) {
    const v = amp * Math.sin((2 * Math.PI * freqHz * f) / sampleRate);
    for (let c = 0; c < channels; c++) out[f * channels + c] = v;
  }
  return out;
}

describe('Pleasurize Music DR14 dynamic range estimator', () => {
  it('scores a constant full-scale sine wave as DR0 (sine-normalized RMS == peak)', () => {
    const pcm = makeSineBlock(44_100, 2, 15, 0.8);
    const res = analyzeDr14(pcm, 44_100, 2);
    expect(res.blocksAnalyzed).toBe(5);
    expect(res.drScore).toBe(0);
    expect(res.drFloat!).toBeLessThan(0.1);
  });

  it('scores dynamic material with sharp transient peaks much higher than heavily brickwalled audio', () => {
    const sr = 44_100;
    const channels = 2;
    const blocks = 10; // 30 seconds
    const framesPerBlock = sr * 3;

    // Dynamic track: steady -15 dB bed with brief 15 ms full-scale transients in each block
    const dynamicPcm = new Float32Array(blocks * framesPerBlock * channels);
    const bedAmp = 0.18;
    for (let b = 0; b < blocks; b++) {
      const startFrame = b * framesPerBlock;
      for (let f = 0; f < framesPerBlock; f++) {
        const isTransient = f >= 1000 && f < 1660;
        const amp = isTransient ? 0.95 : bedAmp;
        const v = amp * Math.sin((2 * Math.PI * 440 * (startFrame + f)) / sr);
        dynamicPcm[(startFrame + f) * channels] = v;
        dynamicPcm[(startFrame + f) * channels + 1] = v;
      }
    }

    // Brickwalled track: hard-clipped signal near full scale
    const squashedPcm = new Float32Array(blocks * framesPerBlock * channels);
    for (let i = 0; i < blocks * framesPerBlock; i++) {
      const v = Math.max(-0.95, Math.min(0.95, 4.0 * Math.sin((2 * Math.PI * 440 * i) / sr)));
      squashedPcm[i * channels] = v;
      squashedPcm[i * channels + 1] = v;
    }

    const dynRes = analyzeDr14(dynamicPcm, sr, channels);
    const sqRes = analyzeDr14(squashedPcm, sr, channels);

    expect(dynRes.blocksAnalyzed).toBe(10);
    expect(dynRes.drScore!).toBeGreaterThanOrEqual(12);
    expect(sqRes.drScore!).toBeLessThanOrEqual(2);
    expect(dynRes.drScore!).toBeGreaterThan(sqRes.drScore! + 10);
  });

  it('uses the second-highest block peak (ignoring a single outlier click)', () => {
    const sr = 44_100;
    const blocks = 5;
    const framesPerBlock = sr * 3;
    const pcm = new Float32Array(blocks * framesPerBlock);
    for (let f = 0; f < blocks * framesPerBlock; f++) {
      pcm[f] = 0.25 * Math.sin((2 * Math.PI * 500 * f) / sr);
    }
    // Single isolated full-scale glitch in block 0 only -> 2nd-highest peak is still 0.25!
    pcm[100] = 1.0;

    const res = analyzeDr14(pcm, sr, 1);
    expect(res.drScore).toBe(0);
  });

  it('produces identical results when fed incrementally in arbitrary chunks', () => {
    const pcm = makeSineBlock(44_100, 2, 12, 0.5);
    pcm[200] = 0.99;
    pcm[44_100 * 6 + 200] = 0.99;

    const whole = analyzeDr14(pcm, 44_100, 2);
    const stream = new Dr14Analyzer(44_100, 2);
    for (let off = 0; off < pcm.length; off += 2048) {
      stream.push(pcm.subarray(off, Math.min(pcm.length, off + 2048)));
    }
    expect(stream.finish()).toEqual(whole);
  });

  it('returns null for digital silence and computes rounded album DR mean', () => {
    const silence = new Float32Array(44_100 * 6);
    expect(analyzeDr14(silence, 44_100, 1).drScore).toBeNull();

    expect(computeAlbumDrScore([11, 12, 10, 13])).toBe(12);
    expect(computeAlbumDrScore([7, null, 8, undefined])).toBe(8);
    expect(computeAlbumDrScore([null, undefined])).toBeNull();
  });
});
