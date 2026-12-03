/**
 * The scanner stores files.tags_raw as music-metadata's snapshot
 * ({ common, native }); the tag engine, the lint rules and the naming rules
 * speak canonical field names (tracknumber, musicbrainz_recordingid, ...).
 * This is the one place that maps between the two (moved here from the
 * worker so the API can name files too).
 */
import type { CanonicalField } from '@tagave/shared';
import { formatReplayGainDb, formatReplayGainPeak, r128GainQ78, replayGainDbFromR128 } from '../tags/replayGain.js';

export type CanonicalValue = string | string[] | null;

/**
 * The file's current tags as canonical fields, from music-metadata's
 * `common` block (what scan.parse stored in tags_raw).
 */
export function currentFieldsFrom(
  tagsRaw: unknown,
  /** an Opus file: its gains are the R128_*_GAIN tags alone (present or absent), whatever legacy REPLAYGAIN_* comments it carries */
  opts: { opus?: boolean } = {},
): Partial<Record<CanonicalField, CanonicalValue>> {
  const root = (typeof tagsRaw === 'string' ? JSON.parse(tagsRaw) : tagsRaw) as { common?: Record<string, unknown>; native?: Record<string, Array<{ id?: unknown; value?: unknown }>> } | null;
  const c = root?.common ?? {};
  /** the first native value whose id (any case) is one of `ids` */
  const nativeText = (ids: readonly string[]): string | null => {
    for (const frames of Object.values(root?.native ?? {})) {
      for (const f of Array.isArray(frames) ? frames : []) {
        if (typeof f?.id !== 'string' || !ids.includes(f.id.toUpperCase())) continue;
        const v = Array.isArray(f.value) ? f.value[0] : f.value;
        if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
      }
    }
    return null;
  };
  /**
   * Opus keeps its gains as R128_*_GAIN (Q7.8 against -23 LUFS); shown as the
   * ReplayGain 2.0 value they stand for. These values are also what Undo
   * writes back, so a gain that two decimals cannot carry exactly keeps all
   * of its digits (1/256 dB steps): writing it again gives the same integer.
   */
  const r128 = (id: string): string | null => {
    const text = nativeText([id]);
    const q = Number(text);
    if (text === null || text === '' || !Number.isInteger(q)) return null;
    const db = replayGainDbFromR128(q);
    const short = formatReplayGainDb(db);
    return r128GainQ78(Number.parseFloat(short)) === q ? short : `${Number(db.toFixed(8))} dB`;
  };
  /**
   * The ReplayGain text tag as the file has it (`-6.5432 dB`, `0.98854712`),
   * so Undo restores it exactly; music-metadata's parsed value otherwise.
   */
  const rgText = (field: string): string | null => {
    const key = field.toUpperCase();
    const text = nativeText([`TXXX:${key}`, key, `----:COM.APPLE.ITUNES:${key}`]);
    if (text === null) return null;
    const n = Number.parseFloat(text.replace(/\s*db$/i, ''));
    return Number.isFinite(n) ? text : null;
  };
  const str = (k: string): string | null => {
    const v = c[k];
    if (typeof v === 'string') return v.trim() || null;
    if (typeof v === 'number') return String(v);
    if (typeof v === 'boolean') return v ? '1' : null;
    if (Array.isArray(v) && v.length && (typeof v[0] === 'string' || typeof v[0] === 'number')) return String(v[0]).trim() || null;
    return null;
  };
  const arr = (k: string): string[] | null => {
    const v = c[k];
    if (Array.isArray(v)) {
      const out = v.map((x) => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '')).filter(Boolean);
      return out.length ? out : null;
    }
    if (typeof v === 'string' && v.trim()) return [v.trim()];
    return null;
  };
  const no = (k: string, part: 'no' | 'of'): string | null => {
    const v = c[k] as { no?: unknown; of?: unknown } | undefined;
    const n = v?.[part];
    return typeof n === 'number' && n > 0 ? String(n) : typeof n === 'string' && n.trim() ? n.trim() : null;
  };
  /** music-metadata reads ReplayGain as { dB, ratio }; the tag text is `-6.54 dB` / `0.988547` */
  const gain = (k: string): string | null => {
    const v = c[k] as { dB?: unknown } | undefined;
    return typeof v?.dB === 'number' && Number.isFinite(v.dB) ? formatReplayGainDb(v.dB) : null;
  };
  const peak = (k: string): string | null => {
    const v = c[k] as { ratio?: unknown } | undefined;
    return typeof v?.ratio === 'number' && Number.isFinite(v.ratio) ? formatReplayGainPeak(v.ratio) : null;
  };
  const yearOf = (): string | null => (typeof c['year'] === 'number' && c['year'] > 0 ? String(c['year']) : null);

  const out: Partial<Record<CanonicalField, CanonicalValue>> = {
    title: str('title'),
    artist: str('artist'),
    artistsort: str('artistsort'),
    album: str('album'),
    albumartist: str('albumartist'),
    albumartistsort: str('albumartistsort'),
    date: str('date') ?? yearOf(),
    originaldate: str('originaldate') ?? str('originalyear'),
    tracknumber: no('track', 'no'),
    totaltracks: no('track', 'of'),
    discnumber: no('disk', 'no'),
    totaldiscs: no('disk', 'of'),
    discsubtitle: str('discsubtitle'),
    genre: arr('genre'),
    compilation: c['compilation'] === true || c['compilation'] === 1 || c['compilation'] === '1' ? '1' : null,
    label: arr('label') ? arr('label')!.join('; ') : null,
    catalognumber: arr('catalognumber') ? arr('catalognumber')!.join('; ') : null,
    barcode: str('barcode'),
    media: str('media'),
    releasecountry: str('releasecountry'),
    releasestatus: str('releasestatus'),
    releasetype: arr('releasetype') ? arr('releasetype')!.join('; ') : null,
    isrc: arr('isrc'),
    musicbrainz_albumid: str('musicbrainz_albumid'),
    musicbrainz_releasegroupid: str('musicbrainz_releasegroupid'),
    musicbrainz_albumartistid: arr('musicbrainz_albumartistid'),
    musicbrainz_artistid: arr('musicbrainz_artistid'),
    musicbrainz_recordingid: str('musicbrainz_recordingid'),
    musicbrainz_releasetrackid: str('musicbrainz_trackid'),
    acoustid_id: str('acoustid_id'),
    discogs_release_id: str('discogs_release_id'),
    discogs_master_id: str('discogs_master_release_id'),
    replaygain_track_gain: opts.opus ? r128('R128_TRACK_GAIN') : rgText('replaygain_track_gain') ?? gain('replaygain_track_gain') ?? r128('R128_TRACK_GAIN'),
    replaygain_track_peak: rgText('replaygain_track_peak') ?? peak('replaygain_track_peak'),
    replaygain_album_gain: opts.opus ? r128('R128_ALBUM_GAIN') : rgText('replaygain_album_gain') ?? gain('replaygain_album_gain') ?? r128('R128_ALBUM_GAIN'),
    replaygain_album_peak: rgText('replaygain_album_peak') ?? peak('replaygain_album_peak'),
  };
  return out;
}

