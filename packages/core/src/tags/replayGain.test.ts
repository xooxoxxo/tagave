import { describe, expect, it } from 'vitest';
import { formatReplayGainDb, formatReplayGainPeak, r128GainQ78, replayGainDbFromR128, replayGainTagValue } from './replayGain.js';
import { resolveFields } from './resolveFields.js';
import { currentFieldsFrom } from '../naming/currentFields.js';

describe('ReplayGain 2.0 tag values', () => {
  it('formats gains with two decimals and a dB unit', () => {
    expect(formatReplayGainDb(-6.5432)).toBe('-6.54 dB');
    expect(formatReplayGainDb(3.1)).toBe('3.10 dB');
    expect(formatReplayGainDb(-0.001)).toBe('0.00 dB');
  });

  it('formats peaks as a linear ratio with six decimals', () => {
    expect(formatReplayGainPeak(0.98854712)).toBe('0.988547');
    expect(formatReplayGainPeak(1.0234)).toBe('1.023400');
    expect(formatReplayGainPeak(-1)).toBe('0.000000');
  });

  it('gives each field its measurement, nothing when unmeasured', () => {
    const m = { trackGainDb: -7.21, trackPeak: 0.99, albumGainDb: -6.8, albumPeak: 1 };
    expect(replayGainTagValue('replaygain_track_gain', m)).toBe('-7.21 dB');
    expect(replayGainTagValue('replaygain_album_peak', m)).toBe('1.000000');
    expect(replayGainTagValue('replaygain_album_gain', { ...m, albumGainDb: null })).toBeUndefined();
    expect(replayGainTagValue('replaygain_track_gain', null)).toBeUndefined();
  });

  it('converts to Opus R128 Q7.8 against -23 LUFS and back within the tag precision', () => {
    expect(r128GainQ78(-6.54)).toBe(Math.round((-6.54 - 5) * 256));
    expect(r128GainQ78(500)).toBe(32767);
    for (const db of [-12.37, -6.54, 0, 2.5]) {
      expect(formatReplayGainDb(replayGainDbFromR128(r128GainQ78(db)))).toBe(formatReplayGainDb(db));
    }
  });

  it('resolves the ReplayGain fields from loudness only, never from a provider', () => {
    const resolved = resolveFields({ loudness: { trackGainDb: -4.2, trackPeak: 0.5, albumGainDb: -5, albumPeak: 0.75 } });
    expect(resolved.replaygain_track_gain).toEqual({ value: '-4.20 dB', source: 'canonical', reason: 'from loudness analysis' });
    expect(resolved.replaygain_album_peak.value).toBe('0.750000');
    expect(resolveFields({}).replaygain_track_gain.value).toBeUndefined();
  });

  it('reads the current ReplayGain tags in the same text shape it writes', () => {
    const fields = currentFieldsFrom({ common: { replaygain_track_gain: { dB: -6.54, ratio: 0.47 }, replaygain_track_peak: { dB: -0.1, ratio: 0.988547 } } });
    expect(fields.replaygain_track_gain).toBe('-6.54 dB');
    expect(fields.replaygain_track_peak).toBe('0.988547');
    expect(fields.replaygain_album_gain).toBeNull();
  });

  it('reads an Opus R128 gain as the ReplayGain 2.0 value it stands for', () => {
    const fields = currentFieldsFrom({ common: {}, native: { vorbis: [{ id: 'R128_TRACK_GAIN', value: String(r128GainQ78(-6.54)) }] } });
    expect(fields.replaygain_track_gain).toBe('-6.54 dB');
    expect(fields.replaygain_album_gain).toBeNull();
  });

  it('keeps the exact native value for Undo', () => {
    // an R128 gain two decimals cannot carry: written back, it must give the same integer
    const opus = currentFieldsFrom({ common: {}, native: { vorbis: [{ id: 'R128_TRACK_GAIN', value: '1' }] } });
    expect(opus.replaygain_track_gain).toBe('5.00390625 dB');
    expect(r128GainQ78(Number.parseFloat(opus.replaygain_track_gain as string))).toBe(1);
    // a text tag with more digits than tagave writes, in any casing
    const mp3 = currentFieldsFrom({
      common: { replaygain_track_gain: { dB: -6.5432, ratio: 0.47 }, replaygain_track_peak: { dB: -0.1, ratio: 0.98854712 } },
      native: { 'ID3v2.4': [{ id: 'TXXX:replaygain_track_gain', value: '-6.5432 dB' }, { id: 'TXXX:REPLAYGAIN_TRACK_PEAK', value: '0.98854712' }] },
    });
    expect(mp3.replaygain_track_gain).toBe('-6.5432 dB');
    expect(mp3.replaygain_track_peak).toBe('0.98854712');
  });

  it('on an Opus file reads the R128 gain alone (present or absent), not a legacy REPLAYGAIN comment', () => {
    const legacy = { id: 'REPLAYGAIN_TRACK_GAIN', value: '-2.00 dB' };
    const withR128 = { common: { replaygain_track_gain: { dB: -2, ratio: 0.63 } }, native: { vorbis: [legacy, { id: 'R128_TRACK_GAIN', value: '1' }] } };
    expect(currentFieldsFrom(withR128, { opus: true })['replaygain_track_gain']).toBe('5.00390625 dB');
    const without = { common: { replaygain_track_gain: { dB: -2, ratio: 0.63 } }, native: { vorbis: [legacy] } };
    expect(currentFieldsFrom(without, { opus: true })['replaygain_track_gain'] ?? null).toBeNull();
    // a Vorbis file keeps its REPLAYGAIN comment
    expect(currentFieldsFrom(without)['replaygain_track_gain']).toBe('-2.00 dB');
  });
});
