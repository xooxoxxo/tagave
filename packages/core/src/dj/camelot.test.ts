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

/** Seeded noise, −1 dBFS peak: white, pink (−3 dB/oct, Kellet), brown (−6 dB/oct, leaky integrator), red (one-pole low-pass). */
function noise(colour: 'white' | 'pink' | 'brown' | 'red', seconds: number, seed: number): Float32Array {
  let s = seed >>> 0 || 1;
  const out = new Float32Array(Math.round(seconds * SR));
  let b0 = 0, b1 = 0, b2 = 0, y = 0;
  let pk = 0;
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const w = ((s >>> 0) / 4294967296) * 2 - 1;
    if (colour === 'white') y = w;
    else if (colour === 'pink') {
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      y = b0 + b1 + b2 + w * 0.1848;
    } else if (colour === 'brown') y = 0.995 * y + 0.1 * w;
    else y = 0.97 * y + 0.03 * w;
    out[i] = y;
    pk = Math.max(pk, Math.abs(y));
  }
  for (let i = 0; i < out.length; i++) out[i]! *= 0.89 / pk;
  return out;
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

  // a DJ track: a long drum intro and outro, the chords for only 8 s of 64
  it('hears the key of a short tonal passage in a long drum track', () => {
    const kit = drums(64);
    const music = synthChords({ chords: [Am, Dm, E, Am], chordS: 2, sampleRate: SR });
    const at = 28 * SR;
    for (let i = 0; i < music.length; i++) kit[at + i]! += 0.4 * music[i]!;
    const r = estimate(kit, 16384);
    expect(r.musicalKey).toBe('A minor');
    expect(r.camelotKey).toBe('8A');
  });

  it('refuses a sample rate too low for B5 and the floor above it', () => {
    expect(() => new KeyEstimator(3000)).toThrow(/too low/);
    expect(() => new KeyEstimator(8000)).not.toThrow();
  });

  // the kick's comb of lines lands on different pitches at each tempo
  it.each([90, 124, 128, 140, 174])('reports nothing for drums alone (%i BPM)', (bpm) => {
    expect(estimate(drums(20, bpm))).toEqual({ musicalKey: null, camelotKey: null, keyConfidence: null });
  });

  it('reports nothing for one held note (no third, no key)', () => {
    expect(estimate(synthChords({ chords: [[57]], chordS: 16, sampleRate: SR }))).toEqual({ musicalKey: null, camelotKey: null, keyConfidence: null });
  });

  // every tonic, both modes: i–iv–V–i and I–IV–V–I moved from A by −6…+5
  const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  it.each(Array.from({ length: 12 }, (_, i) => i - 6))('hears all 24 keys (A moved by %i)', (shift) => {
    const up = (ch: number[]) => ch.map((m) => m + shift);
    const tonic = (9 + shift + 12) % 12;
    const minor = estimate(synthChords({ chords: [Am, Dm, E, Am].map(up), chordS: 2, sampleRate: SR }));
    expect(minor.musicalKey).toBe(`${NAMES[tonic]} minor`);
    expect(minor.camelotKey).toBe(toCamelot(tonic, 'minor'));
    const major = estimate(synthChords({ chords: [A, D, E, A].map(up), chordS: 2, sampleRate: SR }));
    expect(major.musicalKey).toBe(`${NAMES[tonic]} major`);
    expect(major.camelotKey).toBe(toCamelot(tonic, 'major'));
  });

  it('hears a key at 44.1 kHz too', () => {
    const k = new KeyEstimator(44100);
    k.push(synthChords({ chords: [Am, Dm, E, Am], chordS: 2, sampleRate: 44100 }));
    expect(k.finish().camelotKey).toBe('8A');
  });

  it('reports nothing for half a second of silence', () => {
    expect(estimate(new Float32Array(SR / 2))).toEqual(NONE);
  });

  it('chunking does not change the answer', () => {
    const pcm = synthChords({ chords: [Am, Dm, E, Am], chordS: 2, repeat: 2, sampleRate: SR });
    const whole = new KeyEstimator(SR);
    whole.push(pcm);
    expect(estimate(pcm, 777)).toEqual(whole.finish());
  });

  // noise of every colour and length: a key on any seed is a false key.
  // Seeds are spread (k · 2654435761) so they are not neighbours.
  const NONE = { musicalKey: null, camelotKey: null, keyConfidence: null };
  const seeds = (n: number) => Array.from({ length: n }, (_, k) => ((k + 1) * 2654435761) >>> 0);
  const keyed = (make: (seed: number) => Float32Array, n: number) =>
    seeds(n).filter((seed) => estimate(make(seed), 16384).musicalKey != null);

  it.each([2, 10, 20])('reports nothing for white noise, 40 seeds (%i s)', (seconds) => {
    expect(keyed((seed) => noise('white', seconds, seed), 40)).toEqual([]);
  });
  // 60 s is enough to show a floor does not build up into a key with length
  it.each([['pink', 20], ['brown', 20], ['red', 20], ['pink', 60], ['brown', 60], ['red', 60]] as const)(
    'reports nothing for %s noise, 20 seeds (%i s)',
    (colour, seconds) => {
      expect(keyed((seed) => noise(colour, seconds, seed), 20)).toEqual([]);
    },
    30_000,
  );
  it('reports nothing for silence', () => {
    expect(estimate(new Float32Array(20 * SR))).toEqual(NONE);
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
