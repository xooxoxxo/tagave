import { z } from 'zod';

/**
 * Canonical field names per Spec Appendix A.
 * These fields are format-independent and mapped to provider-specific tag names.
 */
export const CanonicalField = {
  // Basic metadata
  title: 'title',
  artist: 'artist',
  artistsort: 'artistsort',
  album: 'album',
  albumartist: 'albumartist',
  albumartistsort: 'albumartistsort',

  // Dates
  date: 'date',
  originaldate: 'originaldate',

  // Track and disc positioning
  tracknumber: 'tracknumber',
  totaltracks: 'totaltracks',
  discnumber: 'discnumber',
  totaldiscs: 'totaldiscs',
  discsubtitle: 'discsubtitle',

  // Classification
  genre: 'genre',
  compilation: 'compilation',

  // Release metadata
  label: 'label',
  catalognumber: 'catalognumber',
  barcode: 'barcode',
  media: 'media',
  releasecountry: 'releasecountry',
  releasestatus: 'releasestatus',
  releasetype: 'releasetype',

  // Recording identifiers
  isrc: 'isrc',
  musicbrainz_albumid: 'musicbrainz_albumid',
  musicbrainz_releasegroupid: 'musicbrainz_releasegroupid',
  musicbrainz_albumartistid: 'musicbrainz_albumartistid',
  musicbrainz_artistid: 'musicbrainz_artistid',
  musicbrainz_recordingid: 'musicbrainz_recordingid',
  musicbrainz_releasetrackid: 'musicbrainz_releasetrackid',

  // External identifiers
  acoustid_id: 'acoustid_id',
  discogs_release_id: 'discogs_release_id',
  discogs_master_id: 'discogs_master_id',

  // ReplayGain 2.0 (Track 4 §4.1): written only by the opt-in `replaygain`
  // plan preset from file_audio_analysis; every other preset leaves them alone
  replaygain_track_gain: 'replaygain_track_gain',
  replaygain_track_peak: 'replaygain_track_peak',
  replaygain_album_gain: 'replaygain_album_gain',
  replaygain_album_peak: 'replaygain_album_peak',
} as const;

export type CanonicalField = typeof CanonicalField[keyof typeof CanonicalField];

export const canonicalFieldSchema = z.enum([
  'title',
  'artist',
  'artistsort',
  'album',
  'albumartist',
  'albumartistsort',
  'date',
  'originaldate',
  'tracknumber',
  'totaltracks',
  'discnumber',
  'totaldiscs',
  'discsubtitle',
  'genre',
  'compilation',
  'label',
  'catalognumber',
  'barcode',
  'media',
  'releasecountry',
  'releasestatus',
  'releasetype',
  'isrc',
  'musicbrainz_albumid',
  'musicbrainz_releasegroupid',
  'musicbrainz_albumartistid',
  'musicbrainz_artistid',
  'musicbrainz_recordingid',
  'musicbrainz_releasetrackid',
  'acoustid_id',
  'discogs_release_id',
  'discogs_master_id',
  'replaygain_track_gain',
  'replaygain_track_peak',
  'replaygain_album_gain',
  'replaygain_album_peak',
]);

/** The ReplayGain 2.0 fields: only the `replaygain` plan preset writes them. */
export const REPLAYGAIN_FIELDS = [
  'replaygain_track_gain',
  'replaygain_track_peak',
  'replaygain_album_gain',
  'replaygain_album_peak',
] as const;
export type ReplayGainField = typeof REPLAYGAIN_FIELDS[number];

export function isReplayGainField(field: string): field is ReplayGainField {
  return (REPLAYGAIN_FIELDS as readonly string[]).includes(field);
}

/**
 * A set of tags with values as strings (which may be repeated as arrays).
 */
export type TagSet = Record<CanonicalField | string, string | string[] | undefined>;

export const tagSetSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]).optional());
