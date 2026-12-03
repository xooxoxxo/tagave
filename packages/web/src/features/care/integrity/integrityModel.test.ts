import { describe, expect, it } from 'vitest';
import type { AdvisorCopy } from './integrityModel';
import type { AlbumIntegrityResponse, TrackIntegrityView } from '@tagave/shared';
import {
  accurateRipLabel, advisorCopy, corruptTracks, fileLabel, completenessLabel, drTone, gainDb, hzFromTopPct, khz, recommendCopy, resolutionLabel, spectralLabel,
  spectrogramTopHz, spectrumRows, suspectTracks, trackLabel,
} from './integrityModel';

/** a fully measured, verified lossless 10-track copy; `over` changes it */
const copy = (over: Partial<AdvisorCopy>): AdvisorCopy => {
  const suspect = over.suspectTracks ?? 0;
  return {
    albumId: over.letter ?? 'A', letter: 'A', folder: null, format: 'FLAC', lossless: true, bitDepth: 16, sampleRate: 44_100, mixedFormat: false,
    tracks: 10, expectedTracks: 10, drScore: 10, spectralChecked: 10, losslessVerdicts: 10 - suspect, suspectTracks: suspect,
    decodeOk: 10 - (over.corruptTracks ?? 0), corruptTracks: 0,
    accurateRip: null, accurateRipConfidence: null, embeddedArt: true, playCount: 0, ...over,
  };
};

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

  it('lists a cue-sheet file once, however many tracks share it', () => {
    const cue = { fileId: 'img', transcodeVerdict: 'suspect' as const, integrityStatus: 'corrupt' as const, hasSpectrogram: true, relPath: 'Album/CDImage.flac', discNo: 1, title: null };
    const tracks = [{ ...cue, trackNo: 1 }, { ...cue, trackNo: 2 }, { ...cue, trackNo: 3 }] as unknown as Parameters<typeof suspectTracks>[0];
    expect(suspectTracks(tracks)).toHaveLength(1);
    expect(corruptTracks(tracks)).toHaveLength(1);
    expect(fileLabel(suspectTracks(tracks)[0]!)).toBe('CDImage.flac · 3 tracks');
  });

  it('describes a copy for the advisor', () => {
    expect(resolutionLabel(copy({ bitDepth: 24, sampleRate: 96_000 }))).toBe('FLAC 24/96');
    expect(resolutionLabel(copy({ format: 'MP3', lossless: false }))).toBe('MP3');
    expect(completenessLabel(copy({ tracks: 9 }))).toBe('9 of 10');
    expect(spectralLabel(copy({ suspectTracks: 2 }))).toBe('2 likely transcodes');
    expect(spectralLabel(copy({}))).toBe('Verified lossless');
    expect(spectralLabel(copy({ spectralChecked: 0, losslessVerdicts: 0 }))).toBe('Not measured');
    // one inconclusive measurement and nine unmeasured tracks are not "verified"
    expect(spectralLabel(copy({ spectralChecked: 1, losslessVerdicts: 0 }))).toBe('1 of 10 measured');
    expect(spectralLabel(copy({ losslessVerdicts: 9 }))).toBe('Inconclusive');
    expect(resolutionLabel(copy({ mixedFormat: true, bitDepth: null, sampleRate: null }))).toBe('FLAC, mixed resolution');
  });

  it('reads a copy from its tracks: verdicts per track, formats per file', () => {
    const t = (over: Partial<TrackIntegrityView>): TrackIntegrityView => ({
      fileId: 'f1', localTrackId: 'l', discNo: 1, trackNo: 1, title: null, relPath: 'x', container: 'FLAC', codec: 'FLAC', lossless: true,
      sampleRate: 44_100, bitDepth: 24, integrityStatus: null, integrityError: null, integrityCheckedAt: null, lufsIntegrated: -10,
      truePeakDbtp: null, rgTrackGainDb: null, rgTrackPeak: null, rgAlbumGainDb: null, rgAlbumPeak: null, drScore: 9, albumDrScore: 9,
      spectralCutoffHz: null, spectralConfidence: null, transcodeVerdict: null, hasSpectrogram: false, spectrogramUrl: null, analyzedAt: null, ...over,
    });
    const resp = (tracks: TrackIntegrityView[]): AlbumIntegrityResponse => ({
      albumId: 'a', tracks, ripLogs: [],
      summary: { totalTracks: tracks.length, analyzedTracks: tracks.length, verifiedTracks: 0, corruptTracks: 0, suspectTranscodeTracks: 0, albumDrScore: 9, rgAlbumGainDb: null, rgAlbumPeak: null, avgLufsIntegrated: null, maxTruePeakDbtp: null, accurateRipStatus: null, accurateRipConfidence: null },
    });
    // loudness measured, one inconclusive verdict: nothing verified, not fully measured
    const partial = advisorCopy('A', resp([t({ transcodeVerdict: 'inconclusive' }), ...Array.from({ length: 9 }, (_, i) => t({ fileId: `f${i + 2}` }))]));
    expect(partial).toMatchObject({ spectralChecked: 1, losslessVerdicts: 0, decodeOk: 0 });
    expect(spectralLabel(partial)).toBe('1 of 10 measured');
    // 24/44.1 and 16/96 files: no invented 24/96
    const mixed = advisorCopy('A', resp([t({}), t({ fileId: 'f2', bitDepth: 16, sampleRate: 96_000 })]));
    expect(mixed).toMatchObject({ mixedFormat: true, bitDepth: null, sampleRate: null });
    expect(resolutionLabel(mixed)).toBe('FLAC, mixed resolution');
  });
});

describe('recommendCopy', () => {
  it('keeps the copy with more dynamic range and says why', () => {
    const a = copy({ letter: 'A', albumId: 'a', drScore: 6, suspectTracks: 3 });
    const b = copy({ letter: 'B', albumId: 'b', drScore: 12, accurateRip: 'verified' });
    const rec = recommendCopy(a, b);
    expect(rec.keep?.albumId).toBe('b');
    expect(rec.other?.albumId).toBe('a');
    // A has no rip log: AccurateRip only counts against a copy whose log did not verify
    expect(rec.reasons).toEqual(['Verified lossless', 'Higher dynamic range · DR12 vs DR6']);
    expect(recommendCopy(copy({ albumId: 'a', accurateRip: 'mismatch' }), copy({ albumId: 'b', accurateRip: 'verified' })).reasons).toEqual(['AccurateRip verified']);
  });

  it('puts a clean decode and a complete album before anything else', () => {
    expect(recommendCopy(copy({ albumId: 'a', corruptTracks: 1, drScore: 14 }), copy({ albumId: 'b', drScore: 6 })).keep?.albumId).toBe('b');
    const short = copy({ albumId: 'a', tracks: 8, spectralChecked: 8, losslessVerdicts: 8, decodeOk: 8, drScore: 14 });
    expect(recommendCopy(short, copy({ albumId: 'b' })).keep?.albumId).toBe('b');
  });

  it('never recommends from partial or unknown evidence', () => {
    // nine tracks without a spectral verdict
    const partial = copy({ albumId: 'a', spectralChecked: 1, losslessVerdicts: 0, drScore: 14 });
    expect(recommendCopy(partial, copy({ albumId: 'b', drScore: 6 }))).toEqual({ keep: null, other: null, reasons: [], unmeasured: true });
    // never decode-checked
    expect(recommendCopy(copy({ albumId: 'a', decodeOk: 0 }), copy({ albumId: 'b', corruptTracks: 1 })).unmeasured).toBe(true);
    // a one-track copy with no known track count does not win "Complete"
    const one = copy({ albumId: 'a', tracks: 1, expectedTracks: null, spectralChecked: 1, losslessVerdicts: 1, decodeOk: 1 });
    const nine = copy({ albumId: 'b', tracks: 9, spectralChecked: 9, losslessVerdicts: 9, decodeOk: 9 });
    expect(recommendCopy(one, nine).reasons.some((r) => r.startsWith('Complete'))).toBe(false);
    // mixed resolutions are not ranked
    const mixed = copy({ albumId: 'a', mixedFormat: true, bitDepth: null, sampleRate: null });
    expect(recommendCopy(mixed, copy({ albumId: 'b', bitDepth: 24, sampleRate: 48_000 })).keep).toBeNull();
    expect(recommendCopy(copy({ albumId: 'a', bitDepth: 24, sampleRate: 44_100 }), copy({ albumId: 'b', bitDepth: 16, sampleRate: 96_000 })).keep).toBeNull();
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
