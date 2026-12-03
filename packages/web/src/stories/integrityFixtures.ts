/**
 * Integrity Lab fixtures (Track 4 §4.1, PR 3B): GET …/albums/:id/integrity as
 * quality.audit, quality.integrity and riplog.parse leave it. Static; nothing
 * asks the server.
 */
import type { AlbumIntegrityResponse, TrackIntegrityView } from '@tagave/shared';

let n = 0;
const uuid = (seed: number) => `00000000-0000-4000-8000-${String(seed).padStart(12, '0')}`;

function track(over: Partial<TrackIntegrityView> & { trackNo: number; title: string }): TrackIntegrityView {
  n += 1;
  return {
    fileId: uuid(1000 + n),
    localTrackId: uuid(2000 + n),
    discNo: 1,
    relPath: `Burial/2007 - Untrue/${String(over.trackNo).padStart(2, '0')} - ${over.title}.flac`,
    container: 'FLAC',
    codec: 'FLAC',
    lossless: true,
    sampleRate: 44_100,
    bitDepth: 16,
    integrityStatus: 'ok',
    integrityError: null,
    integrityCheckedAt: '2026-11-30T03:10:00.000Z',
    lufsIntegrated: -11.4,
    truePeakDbtp: -0.3,
    rgTrackGainDb: -6.6,
    rgTrackPeak: 0.966,
    rgAlbumGainDb: -6.9,
    rgAlbumPeak: 0.989,
    drScore: 9,
    albumDrScore: 9,
    spectralCutoffHz: 21_900,
    spectralConfidence: 0.94,
    transcodeVerdict: 'lossless',
    hasSpectrogram: false,
    spectrogramUrl: null,
    analyzedAt: '2026-11-30T03:10:00.000Z',
    ...over,
  };
}

const suspect = (trackNo: number, title: string, cutoff: number, withPicture = true): TrackIntegrityView => {
  const t = track({ trackNo, title, transcodeVerdict: 'suspect', spectralCutoffHz: cutoff, spectralConfidence: 0.92, hasSpectrogram: withPicture, drScore: 7 });
  return { ...t, spectrogramUrl: withPicture ? `/api/v1/libraries/lib/files/${t.fileId}/spectrogram` : null };
};

const summary = (tracks: TrackIntegrityView[], over: Partial<AlbumIntegrityResponse['summary']> = {}): AlbumIntegrityResponse['summary'] => ({
  totalTracks: tracks.length,
  analyzedTracks: tracks.filter((t) => t.analyzedAt).length,
  verifiedTracks: tracks.filter((t) => t.integrityStatus === 'ok').length,
  corruptTracks: tracks.filter((t) => t.integrityStatus === 'corrupt' || t.integrityStatus === 'truncated').length,
  suspectTranscodeTracks: tracks.filter((t) => t.transcodeVerdict === 'suspect').length,
  albumDrScore: 9,
  rgAlbumGainDb: -6.9,
  rgAlbumPeak: 0.989,
  avgLufsIntegrated: -11.4,
  maxTruePeakDbtp: -0.3,
  accurateRipStatus: null,
  accurateRipConfidence: null,
  ...over,
});

const facts = (over: Partial<NonNullable<AlbumIntegrityResponse['album']>> = {}): NonNullable<AlbumIntegrityResponse['album']> => ({
  title: 'Untrue', artist: 'Burial', releaseGroupId: uuid(9), expectedTracks: 13, hasEmbeddedArt: true, playCount: 14,
  folder: 'Burial/2007 - Untrue', preferred: false, ...over,
});

const SUSPECT_TRACKS = [
  track({ trackNo: 1, title: 'Untitled' }),
  suspect(2, 'Archangel', 16_100),
  suspect(3, 'Near Dark', 16_050),
  track({ trackNo: 4, title: 'Ghost Hardware' }),
  suspect(5, 'Endorphin', 16_100, false),
];

/** Untrue (FLAC) where three tracks stop at a 16 kHz shelf: an MP3 128 kbps source. */
export const SUSPECT_ALBUM: AlbumIntegrityResponse = {
  albumId: uuid(1),
  album: facts(),
  summary: summary(SUSPECT_TRACKS, { albumDrScore: 7 }),
  tracks: SUSPECT_TRACKS,
  ripLogs: [],
};

const CORRUPT_TRACKS = [
  track({ trackNo: 1, title: 'Wolves' }),
  track({ trackNo: 2, title: 'Dark Hollow', integrityStatus: 'corrupt', integrityError: 'frame CRC mismatch at 03:12.40 (sample 8,472,576)' }),
  track({ trackNo: 3, title: 'Skull Ring', integrityStatus: 'truncated', integrityError: 'unexpected end of stream after 02:41' }),
];

/** An album where two files fail flac -t. */
export const CORRUPT_ALBUM: AlbumIntegrityResponse = {
  albumId: uuid(2),
  album: facts({ title: 'Wolves', artist: 'Sorrow' }),
  summary: summary(CORRUPT_TRACKS, { albumDrScore: 11, accurateRipStatus: 'verified', accurateRipConfidence: 12 }),
  tracks: CORRUPT_TRACKS,
  ripLogs: [],
};

const tracksOf = (count: number, over: Partial<TrackIntegrityView>) =>
  Array.from({ length: count }, (_, i) => track({ ...over, trackNo: i + 1, title: `Track ${i + 1}` }));

/** Copy A of a duplicate: a 2011 remaster, loud and partly transcoded. */
export const DUPLICATE_A: AlbumIntegrityResponse = (() => {
  const tracks = tracksOf(13, { drScore: 6, albumDrScore: 6 }).map((t, i) => (i < 2 ? { ...t, transcodeVerdict: 'suspect' as const, spectralCutoffHz: 19_800 } : t));
  return {
    albumId: uuid(3),
    album: facts({ folder: 'Burial/2011 - Untrue (Remaster)', hasEmbeddedArt: true, playCount: 41 }),
    summary: summary(tracks, { albumDrScore: 6, accurateRipStatus: null }),
    tracks,
    ripLogs: [],
  };
})();

/** Copy B: the original CD rip with an EAC log, verified. */
export const DUPLICATE_B: AlbumIntegrityResponse = (() => {
  const tracks = tracksOf(13, { drScore: 12, albumDrScore: 12 });
  return {
    albumId: uuid(4),
    album: facts({ folder: 'Burial/2007 - Untrue [EAC]', hasEmbeddedArt: false, playCount: 9 }),
    summary: summary(tracks, { albumDrScore: 12, accurateRipStatus: 'verified', accurateRipConfidence: 24 }),
    tracks,
    ripLogs: [],
  };
})();
