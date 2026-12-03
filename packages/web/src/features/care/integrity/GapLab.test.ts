import { describe, expect, it } from 'vitest';
import type { AlbumIntegrityResponse } from '@tagave/shared';
import { currentCopies } from './GapLab';

const resp = (albumId: string, releaseGroupId: string | null): AlbumIntegrityResponse => ({
  albumId, tracks: [], ripLogs: [],
  album: { title: 'X', artist: null, releaseGroupId, expectedTracks: null, hasEmbeddedArt: false, playCount: 0, folder: null, preferred: false },
  summary: { totalTracks: 0, analyzedTracks: 0, verifiedTracks: 0, corruptTracks: 0, suspectTranscodeTracks: 0, albumDrScore: null, rgAlbumGainDb: null, rgAlbumPeak: null, avgLufsIntegrated: null, maxTruePeakDbtp: null, accurateRipStatus: null, accurateRipConfidence: null },
});
const ok = (data: AlbumIntegrityResponse) => ({ isSuccess: true, isError: false, data });

describe('currentCopies', () => {
  it('offers both copies when both loaded and both are on the gap release group', () => {
    const r = currentCopies([ok(resp('a', 'rg')), ok(resp('b', 'rg'))], 'rg');
    expect(r.copies?.map((c) => c.albumId)).toEqual(['a', 'b']);
    expect(r.sameGroup).toBe(true);
  });
  it('drops data React Query kept after a failed refetch', () => {
    // the keeper now 404s: its old data is still there, with isError
    const r = currentCopies([{ isSuccess: false, isError: true, data: resp('a', 'rg') }, ok(resp('b', 'rg'))], 'rg');
    expect(r).toEqual({ copies: null, sameGroup: false });
  });
  it('withholds the keep actions when a copy left the release group', () => {
    expect(currentCopies([ok(resp('a', 'rg')), ok(resp('b', 'other'))], 'rg').sameGroup).toBe(false);
  });
});
