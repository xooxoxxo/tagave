import { describe, expect, it } from 'vitest';
import type { AdvisorCopy } from './integrityModel';
import {
  accurateRipLabel, completenessLabel, drTone, gainDb, hzFromTopPct, khz, recommendCopy, resolutionLabel, spectralLabel,
  spectrogramTopHz, spectrumRows, suspectTracks, trackLabel,
} from './integrityModel';

const copy = (over: Partial<AdvisorCopy>): AdvisorCopy => ({
  albumId: over.letter ?? 'A', letter: 'A', folder: null, format: 'FLAC', lossless: true, bitDepth: 16, sampleRate: 44_100,
  tracks: 10, expectedTracks: 10, drScore: 10, suspectTracks: 0, corruptTracks: 0, analyzedTracks: 10,
  accurateRip: null, accurateRipConfidence: null, embeddedArt: true, playCount: 0, ...over,
});

describe('spectrogram scale', () => {
  it('spans 0 Hz to the Nyquist, at most 22.05 kHz', () => {
    expect(spectrogramTopHz(44_100)).toBe(22_050);
    expect(spectrogramTopHz(96_000)).toBe(22_050);
    expect(spectrogramTopHz(32_000)).toBe(16_000);
    expect(spectrogramTopHz(null)).toBe(22_050);
  });

  it('places a frequency from the top edge', () => {
    expect(hzFromTopPct(22_050, 22_050)).toBe(0);
    expect(hzFromTopPct(0, 22_050)).toBe(100);
    expect(hzFromTopPct(16_000, 22_050)).toBeCloseTo(27.44, 1);
    expect(hzFromTopPct(30_000, 22_050)).toBe(0);
  });

  it('writes kHz with one decimal unless the second matters', () => {
    expect(khz(16_100)).toBe('16.1 kHz');
    expect(khz(22_050)).toBe('22.05 kHz');
    expect(khz(null)).toBe('Unknown');
  });

  it('stacks the measured cutoff over lossless and the usual encoder shelves', () => {
    const rows = spectrumRows(16_100, 44_100);
    expect(rows.map((r) => r.key)).toEqual(['measured', 'lossless', '320', '128']);
    expect(rows[0]).toMatchObject({ measured: true, value: '16.1 kHz' });
    expect(spectrumRows(null, 44_100)[0]!.key).toBe('lossless');
  });
});

describe('labels', () => {
  it('says what the measurements mean, never a bare dash', () => {
    expect(gainDb(-6.54)).toBe('-6.5 dB');
    expect(gainDb(2)).toBe('+2.0 dB');
    expect(gainDb(null)).toBe('Not measured');
    expect(accurateRipLabel('verified', 42)).toBe('AccurateRip verified · 42');
    expect(accurateRipLabel(null)).toBe('No rip log');
    expect(drTone(14)).toBe('ok');
    expect(drTone(6)).toBe('warn');
    expect(drTone(null)).toBe('neutral');
  });

  it('names a track by its position and title', () => {
    expect(trackLabel({ discNo: 1, trackNo: 3, title: 'Archangel', relPath: 'x/03.flac' })).toBe('03 · Archangel');
    expect(trackLabel({ discNo: 2, trackNo: 1, title: null, relPath: 'x/CD2/01 Etched.flac' })).toBe('2-01 · 01 Etched.flac');
  });

  it('lists suspect tracks with a stored picture first', () => {
    const base = { transcodeVerdict: 'suspect' as const };
    const tracks = [
      { fileId: '1', hasSpectrogram: false, ...base },
      { fileId: '2', hasSpectrogram: true, ...base },
      { fileId: '3', hasSpectrogram: true, transcodeVerdict: 'lossless' as const },
    ] as unknown as Parameters<typeof suspectTracks>[0];
    expect(suspectTracks(tracks).map((t) => t.fileId)).toEqual(['2', '1']);
  });

  it('describes a copy for the advisor', () => {
    expect(resolutionLabel(copy({ bitDepth: 24, sampleRate: 96_000 }))).toBe('FLAC 24/96');
    expect(resolutionLabel(copy({ format: 'MP3', lossless: false }))).toBe('MP3');
    expect(completenessLabel(copy({ tracks: 9 }))).toBe('9 of 10');
    expect(spectralLabel(copy({ suspectTracks: 2 }))).toBe('2 likely transcodes');
    expect(spectralLabel(copy({}))).toBe('Verified lossless');
    expect(spectralLabel(copy({ analyzedTracks: 0 }))).toBe('Not measured');
  });
});

describe('recommendCopy', () => {
  it('keeps the copy with more dynamic range and says why', () => {
    const a = copy({ letter: 'A', albumId: 'a', drScore: 6, suspectTracks: 3 });
    const b = copy({ letter: 'B', albumId: 'b', drScore: 12, accurateRip: 'verified' });
    const rec = recommendCopy(a, b);
    expect(rec.keep?.albumId).toBe('b');
    expect(rec.other?.albumId).toBe('a');
    expect(rec.reasons).toEqual(['Verified lossless', 'Higher dynamic range · DR12 vs DR6', 'AccurateRip verified']);
  });

  it('puts a clean decode and a complete album before anything else', () => {
    expect(recommendCopy(copy({ albumId: 'a', corruptTracks: 1, drScore: 14 }), copy({ albumId: 'b', drScore: 6 })).keep?.albumId).toBe('b');
    expect(recommendCopy(copy({ albumId: 'a', tracks: 8, drScore: 14 }), copy({ albumId: 'b' })).keep?.albumId).toBe('b');
  });

  it('is deterministic either way round and calls a tie a tie', () => {
    const a = copy({ albumId: 'a', bitDepth: 24, sampleRate: 96_000 });
    const b = copy({ albumId: 'b' });
    expect(recommendCopy(a, b).keep?.albumId).toBe('a');
    expect(recommendCopy(b, a).keep?.albumId).toBe('a');
    expect(recommendCopy(copy({ albumId: 'a' }), copy({ albumId: 'b' }))).toEqual({ keep: null, other: null, reasons: [] });
  });

  it('does not let a one-point DR difference decide', () => {
    expect(recommendCopy(copy({ albumId: 'a', drScore: 11 }), copy({ albumId: 'b', drScore: 10 })).keep).toBeNull();
  });
});
