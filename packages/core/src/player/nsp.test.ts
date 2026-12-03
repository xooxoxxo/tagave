import { describe, expect, it } from 'vitest';
import {
  compileAlbumsQueryToNsp,
  nspDownloadFilename,
  nspSlug,
  nspSyncFilename,
} from './nsp.js';

describe('Navidrome .nsp compiler', () => {
  it('slugifies names cleanly for download and disk sync', () => {
    expect(nspSlug('Late Night Jazz — 70s & Café!')).toBe('late-night-jazz-70s-cafe');
    expect(nspSlug('   !!!   ')).toBe('smart-view');
    expect(nspDownloadFilename('Hi-Res Jazz')).toBe('hi-res-jazz.nsp');
    expect(nspSyncFilename('Hi-Res Jazz', '12345678-90ab-cdef-1234-567890abcdef')).toBe('hi-res-jazz-12345678.nsp');
    expect(nspSyncFilename('a'.repeat(200), '12345678-90ab-cdef-1234-567890abcdef').length).toBeLessThanOrEqual(120);
  });

  it('maps include and exclude genres, decades, years, formats, resolutions, liked and played rules losslessly', () => {
    const res = compileAlbumsQueryToNsp('Midnight Hi-Res Jazz', {
      genre: ['Jazz', 'Soul'],
      not_genre: ['Holiday', 'Spoken Word'],
      decade: [1970],
      not_decade: [1980],
      year_from: 1972,
      year_to: 1978,
      format: ['flac'],
      not_format: ['mp3'],
      resolution: ['hi_res'],
      not_resolution: ['lossy'],
      min_bit_depth: 24,
      min_sample_rate: 96000,
      liked: 'yes',
      played: 'unplayed',
      min_plays: 0,
      max_plays: 3,
      sort: 'year',
    });

    expect(res.warnings).toEqual([]);
    expect(res.filename).toBe('midnight-hi-res-jazz.nsp');
    expect(res.nsp.name).toBe('Midnight Hi-Res Jazz');
    expect(res.nsp.sort).toBe('year');
    expect(res.nsp.order).toBe('desc');
    expect(res.nsp.all).toEqual([
      { any: [{ is: { genre: 'Jazz' } }, { is: { genre: 'Soul' } }] },
      { isNot: { genre: 'Holiday' } },
      { isNot: { genre: 'Spoken Word' } },
      { inTheRange: { year: [1970, 1979] } },
      { not: { inTheRange: { year: [1980, 1989] } } },
      { inTheRange: { year: [1972, 1978] } },
      { endsWith: { filePath: '.flac' } },
      { not: { endsWith: { filePath: '.mp3' } } },
      { any: [{ gt: { bitDepth: 16 } }, { gt: { sampleRate: 48000 } }] },
      {
        not: {
          any: [
            { endsWith: { filePath: '.mp3' } },
            { endsWith: { filePath: '.aac' } },
            { endsWith: { filePath: '.ogg' } },
            { endsWith: { filePath: '.opus' } },
            { endsWith: { filePath: '.m4a' } },
            { endsWith: { filePath: '.wma' } },
          ],
        },
      },
      { gt: { bitDepth: 23 } },
      { gt: { sampleRate: 95999 } },
      { is: { loved: true } },
      { is: { playCount: 0 } },
      { gt: { playCount: -1 } },
      { lt: { playCount: 4 } },
    ]);
  });

  it('maps played recency windows and open-ended year bounds', () => {
    const recent = compileAlbumsQueryToNsp('Recent', { played: 'played_90d', year_from: 2020 });
    expect(recent.nsp.all).toEqual([
      { gt: { year: 2019 } },
      { inTheLast: { lastPlayed: 90 } },
    ]);

    const stale = compileAlbumsQueryToNsp('Dusty', { played: 'stale_1y', year_to: 1999 });
    expect(stale.nsp.all).toEqual([
      { lt: { year: 2000 } },
      { notInTheLast: { lastPlayed: 365 } },
    ]);

    const played = compileAlbumsQueryToNsp('Played', { played: 'played' });
    expect(played.nsp.all).toEqual([{ gt: { playCount: 0 } }]);
  });

  it('maps text search, artist, folder, DSD and CD resolutions cleanly', () => {
    const res = compileAlbumsQueryToNsp('Search DSD', {
      q: 'Blue',
      artist: 'Miles Davis',
      folder: 'Jazz/Classic/',
      resolution: ['dsd', 'cd'],
    });
    expect(res.warnings).toEqual([]);
    expect(res.nsp.all).toEqual([
      {
        any: [
          { contains: { title: 'Blue' } },
          { contains: { album: 'Blue' } },
          { contains: { artist: 'Blue' } },
          { contains: { albumArtist: 'Blue' } },
        ],
      },
      { any: [{ is: { albumArtist: 'Miles Davis' } }, { is: { artist: 'Miles Davis' } }] },
      { startsWith: { filePath: 'Jazz/Classic' } },
      {
        any: [
          { any: [{ endsWith: { filePath: '.dsf' } }, { endsWith: { filePath: '.dff' } }] },
          {
            all: [
              { is: { bitDepth: 16 } },
              { lt: { sampleRate: 48001 } },
              {
                any: [
                  { endsWith: { filePath: '.flac' } },
                  { endsWith: { filePath: '.alac' } },
                  { endsWith: { filePath: '.wav' } },
                  { endsWith: { filePath: '.aiff' } },
                  { endsWith: { filePath: '.aif' } },
                  { endsWith: { filePath: '.wv' } },
                  { endsWith: { filePath: '.ape' } },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it('never silently drops tagave-only filters — always emits human-readable warnings', () => {
    const res = compileAlbumsQueryToNsp('Collector Crate', {
      genre: ['Jazz'],
      label: ['Blue Note'],
      not_label: ['WaxTime'],
      release_type: ['Album'],
      not_release_type: ['Compilation'],
      country: ['JP'],
      not_country: ['US'],
      owned: 'both',
      gap: ['incomplete_album'],
      not_gap: ['duplicate'],
      state: ['matched'],
      not_state: ['ignored'],
      decided: 'by_me',
      review: 'rated',
      format: ['mixed'],
      root: '00000000-0000-4000-8000-000000000001',
    });

    expect(res.nsp.all).toEqual([{ is: { genre: 'Jazz' } }]);
    expect(res.warnings.length).toBe(15);
    expect(res.warnings.some((w) => w.includes('Blue Note'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('WaxTime'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Release type'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Compilation'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('JP'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('US'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Physical collection'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Library issue'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Identification state'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Match provenance'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Review filter'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('mixed'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Scan root'))).toBe(true);
  });
});
