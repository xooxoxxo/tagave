import { camelotCompatible, camelotNeighbours, CAMELOT_RE } from '@tagave/shared';
import { describe, expect, it } from 'vitest';
import { KEY_MIN_CONFIDENCE, KeyEstimator, toCamelot, type KeyResult } from './camelot.js';
import { synthChords, synthTrack } from './testSignals.js';

const SR = 11025;

function estimate(pcm: Float32Array, chunk = 3000): KeyResult {
  const k = new KeyEstimator(SR);
  // odd chunk sizes, so frames straddle chunk boundaries
  for (let i = 0; i < pcm.length; i += chunk) k.push(pcm.subarray(i, i + chunk));
  return k.finish();
}

// MIDI notes: A3 = 57
const Am = [57, 60, 64];
const Dm = [50, 53, 57];
const E = [52, 56, 59];
const G = [55, 59, 62];
const C = [48, 52, 55];
const D = [50, 54, 57];
const A = [57, 61, 64];

/** A kick on every beat, a snare on 2 and 4, eighth-note hats (−1 dBFS peak). */
function drums(seconds: number, bpm = 124): Float32Array {
  const four = synthTrack({ bpm, seconds, hats: 0.3, seed: 3 }).pcm;
  const back = synthTrack({ bpm, seconds, pattern: 'backbeat', seed: 5 }).pcm;
  return four.map((x, i) => (x + 0.6 * back[i]!) / 1.6);
}

describe('toCamelot', () => {
  it('maps tonics and modes onto the wheel', () => {
    expect(toCamelot(0, 'major')).toBe('8B');
    expect(toCamelot(9, 'minor')).toBe('8A');
    expect(toCamelot(11, 'major')).toBe('1B');
    expect(toCamelot(8, 'minor')).toBe('1A');
    expect(toCamelot(1, 'minor')).toBe('12A');
    expect(toCamelot(4, 'major')).toBe('12B');
  });
  it('gives every key a valid, distinct code', () => {
    const all = new Set<string>();
    for (let pc = 0; pc < 12; pc++) for (const m of ['major', 'minor'] as const) all.add(toCamelot(pc, m));
    expect(all.size).toBe(24);
    for (const c of all) expect(c).toMatch(CAMELOT_RE);
  });
});

describe('camelot wheel (shared)', () => {
  it('classifies pairs', () => {
    expect(camelotCompatible('8A', '8A')).toBe('same');
    expect(camelotCompatible('8A', '9A')).toBe('adjacent');
    expect(camelotCompatible('12B', '1B')).toBe('adjacent');
    expect(camelotCompatible('8A', '8B')).toBe('relative');
    expect(camelotCompatible('8A', '10A')).toBeNull();
    expect(camelotCompatible('8A', '9B')).toBeNull();
    expect(camelotCompatible('8A', 'x')).toBeNull();
  });
  it('lists the neighbours', () => {
    expect(new Set(camelotNeighbours('1A'))).toEqual(new Set(['1A', '12A', '2A', '1B']));
    expect(camelotNeighbours('1A')).toHaveLength(4);
    expect(new Set(camelotNeighbours('12B'))).toEqual(new Set(['12B', '11B', '1B', '12A']));
    expect(camelotNeighbours('13A')).toEqual([]);
  });
});

describe('KeyEstimator', () => {
  it('hears A minor', () => {
    const pcm = synthChords({ chords: [Am, Dm, E, Am], chordS: 2, repeat: 2, sampleRate: SR });
    expect(pcm.length).toBe(16 * SR);
    const r = estimate(pcm);
    expect(r.musicalKey).toBe('A minor');
    expect(r.camelotKey).toBe('8A');
    expect(r.keyConfidence).toBeGreaterThanOrEqual(KEY_MIN_CONFIDENCE);
  });

  it('hears G major', () => {
    const pcm = synthChords({ chords: [G, C, D, G], chordS: 2, repeat: 2, sampleRate: SR });
    const r = estimate(pcm, 4096);
    expect(r.musicalKey).toBe('G major');
    expect(r.camelotKey).toBe('9B');
    expect(r.keyConfidence).toBeGreaterThanOrEqual(KEY_MIN_CONFIDENCE);
  });

  it('hears A major under a drum kit', () => {
    const music = synthChords({ chords: [A, D, E, A], chordS: 2, repeat: 2, sampleRate: SR });
    const kit = drums(16);
    // the chords about 20 dB under the kit, as a pad under DJ drums
    const pcm = music.map((x, i) => 0.1 * x + kit[i]!);
    const r = estimate(pcm);
    expect(r.musicalKey).toBe('A major');
    expect(r.camelotKey).toBe('11B');
    expect(r.keyConfidence).toBeGreaterThanOrEqual(KEY_MIN_CONFIDENCE);
  });

  // the kick's comb of lines lands on different pitches at each tempo
  it.each([90, 124, 128, 140, 174])('reports nothing for drums alone (%i BPM)', (bpm) => {
    expect(estimate(drums(20, bpm))).toEqual({ musicalKey: null, camelotKey: null, keyConfidence: null });
  });

  it('reports nothing for one held note (no third, no key)', () => {
    expect(estimate(synthChords({ chords: [[57]], chordS: 16, sampleRate: SR }))).toEqual({ musicalKey: null, camelotKey: null, keyConfidence: null });
  });

  it('chunking does not change the answer', () => {
    const pcm = synthChords({ chords: [Am, Dm, E, Am], chordS: 2, repeat: 2, sampleRate: SR });
    const whole = new KeyEstimator(SR);
    whole.push(pcm);
    expect(estimate(pcm, 777)).toEqual(whole.finish());
  });

  // several seeds: a near-flat chroma can still correlate with one profile by chance
  it.each([12345, 1, 7, 42, 2024])('reports nothing for white noise (seed %i)', (seed) => {
    let s = seed;
    const pcm = new Float32Array(20 * SR);
    for (let i = 0; i < pcm.length; i++) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      pcm[i] = ((s >>> 0) / 4294967296 * 2 - 1) * 0.5;
    }
    expect(estimate(pcm)).toEqual({ musicalKey: null, camelotKey: null, keyConfidence: null });
  });

  it('reports nothing for silence', () => {
    expect(estimate(new Float32Array(20 * SR))).toEqual({ musicalKey: null, camelotKey: null, keyConfidence: null });
  });

  it('defaults to the DJ sample rate', () => {
    expect(new KeyEstimator().sampleRate).toBe(SR);
  });

  it('analyses 60 s in well under a second', () => {
    const pcm = synthChords({ chords: [Am, Dm, E, Am], chordS: 15, sampleRate: SR });
    const t0 = performance.now();
    estimate(pcm, 16384);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
