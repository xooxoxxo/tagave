/** Loudness matching's gain (loudness.ts). */
import { describe, expect, it } from 'vitest';
import { LOUDNESS_MAX_BOOST_DB, LOUDNESS_MAX_CUT_DB, LOUDNESS_TARGET_LUFS, dbToLinear, loudnessGainDb } from './loudness';

describe('loudnessGainDb', () => {
  it('brings the track to -14 LUFS, within -12 and +6 dB', () => {
    expect(LOUDNESS_TARGET_LUFS).toBe(-14);
    expect(LOUDNESS_MAX_BOOST_DB).toBe(6);
    expect(LOUDNESS_MAX_CUT_DB).toBe(-12);
    expect(loudnessGainDb(-8, -0.5)).toBe(-6);
    expect(loudnessGainDb(-24, -9)).toBe(6);
    expect(loudnessGainDb(-30, null)).toBe(6);
    expect(loudnessGainDb(0, 0)).toBe(-12);
  });

  it('keeps the true peak under -1 dBTP', () => {
    expect(loudnessGainDb(-20, -3)).toBe(2);
    expect(loudnessGainDb(-20, 0.5)).toBe(-1.5);
  });

  it('leaves a track it knows nothing of alone', () => {
    expect(loudnessGainDb(null, -1)).toBe(0);
    expect(loudnessGainDb(undefined, undefined)).toBe(0);
    expect(loudnessGainDb(Number.NaN, -1)).toBe(0);
  });

  it('rounds to two decimals', () => {
    expect(loudnessGainDb(-13.12345, null)).toBe(-0.88);
  });
});

describe('dbToLinear', () => {
  it('turns decibels into a gain', () => {
    expect(dbToLinear(0)).toBe(1);
    expect(dbToLinear(-6)).toBeCloseTo(0.501, 3);
    expect(dbToLinear(6)).toBeCloseTo(1.995, 3);
    expect(dbToLinear(-20)).toBeCloseTo(0.1, 6);
  });
});
