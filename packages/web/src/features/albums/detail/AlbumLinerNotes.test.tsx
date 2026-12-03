import { describe, expect, it } from 'vitest';
import type { AlbumCreditGroup, AlbumCreditsResponse, AlbumSidecarsResponse, OwnedVersionsResponse } from '@tagave/shared';
import {
  bookletTileLabel,
  buildSleeveSlides,
  formatFileSize,
  formatTrackPositions,
  groupCreditsForDisplay,
  hasLinerNotesContent,
} from './AlbumLinerNotes';
import {
  currentEditionSummary,
  digitalEditionMeta,
  digitalEditionTitle,
  digitalFormatBadge,
  physicalEditionMeta,
} from './AlbumVersionsMenu';
import { downloadUrlFor } from './BookletViewerModal';

describe('AlbumLinerNotes helpers', () => {
  it('formats recording-level track positions into quiet tabular badges', () => {
    expect(formatTrackPositions([])).toBeNull();
    expect(formatTrackPositions([3], 8)).toBe('Track 3');
    expect(formatTrackPositions([1, 4, 7], 8)).toBe('Tracks 1, 4, 7');
    expect(formatTrackPositions([1, 2, 3, 4, 5, 6], 6)).toBe('All tracks');
    expect(formatTrackPositions([1, 2, 3, 4, 5, 6], 12)).toBe('Tracks 1, 2, 3, 4 +2');
  });

  it('formats booklet byte sizes cleanly', () => {
    expect(formatFileSize(null)).toBeNull();
    expect(formatFileSize(0)).toBeNull();
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(860_160)).toBe('840 KB');
    expect(formatFileSize(4_404_019)).toBe('4.2 MB');
  });

  it('simplifies booklet captions without .pdf suffix noise', () => {
    expect(bookletTileLabel({ id: '1', filename: 'Booklet.pdf', sizeBytes: 100, ready: true, contentUrl: '/x' })).toBe('Booklet PDF');
    expect(bookletTileLabel({ id: '2', filename: '16p Liner Notes.PDF', sizeBytes: 100, ready: true, contentUrl: '/x' })).toBe('16p Liner Notes');
  });

  it('merges mixing, mastering, and engineer groups under Engineering & Mastering in canonical order', () => {
    const groups: AlbumCreditGroup[] = [
      {
        roleGroup: 'musician',
        label: 'Performers',
        entries: [{ id: 'm1', artistId: 'a3', name: 'Mark Hollis', role: 'vocals', attributes: ['vocals'], placeName: null, trackPositions: [], source: 'musicbrainz' }],
      },
      {
        roleGroup: 'mastering',
        label: 'Mastering',
        entries: [{ id: 'e2', artistId: 'a2', name: 'Bob Ludwig', role: 'mastering', attributes: [], placeName: null, trackPositions: [], source: 'musicbrainz' }],
      },
      {
        roleGroup: 'producer',
        label: 'Production',
        entries: [{ id: 'p1', artistId: 'a1', name: 'Tim Friese-Greene', role: 'producer', attributes: [], placeName: null, trackPositions: [], source: 'musicbrainz' }],
      },
      {
        roleGroup: 'engineer',
        label: 'Engineering',
        entries: [{ id: 'e1', artistId: 'a4', name: 'Phill Brown', role: 'engineer', attributes: [], placeName: null, trackPositions: [], source: 'musicbrainz' }],
      },
    ];

    const display = groupCreditsForDisplay(groups);
    expect(display.map((d) => d.label)).toEqual(['Production', 'Engineering & Mastering', 'Performers']);
    expect(display[1]!.entries.map((e) => e.name)).toEqual(['Bob Ludwig', 'Phill Brown']);
  });

  it('prepends front cover when extra scans exist and numbers repeated scan kinds', () => {
    const slides = buildSleeveSlides(
      [
        { id: 's1', filename: 'back.jpg', scanKind: 'back', sizeBytes: 100, ready: true, contentUrl: '/api/s1' },
        { id: 's2', filename: 'page1.jpg', scanKind: 'booklet', sizeBytes: 100, ready: true, contentUrl: '/api/s2' },
        { id: 's3', filename: 'page2.jpg', scanKind: 'booklet', sizeBytes: 100, ready: true, contentUrl: '/api/s3' },
      ],
      '/api/front.jpg',
    );
    expect(slides.map((s) => s.label)).toEqual(['Front', 'Back', 'Inner sleeve', 'Inner sleeve 2']);
  });

  it('detects liner notes content accurately', () => {
    const emptyCredits: AlbumCreditsResponse = { groups: [], highlights: [] };
    const emptySidecars: AlbumSidecarsResponse = { booklets: [], scans: [], logs: [], cues: [] };
    expect(hasLinerNotesContent(emptyCredits, emptySidecars)).toBe(false);
    expect(
      hasLinerNotesContent(emptyCredits, {
        ...emptySidecars,
        booklets: [{ id: 'b1', filename: 'booklet.pdf', sizeBytes: 4200, ready: true, contentUrl: '/b' }],
      }),
    ).toBe(true);
  });
});

describe('AlbumVersionsMenu helpers', () => {
  const versions: OwnedVersionsResponse = {
    totalCount: 3,
    digital: [
      {
        id: 'alb-1',
        title: 'Laughing Stock',
        artistCredit: 'Talk Talk',
        year: 2012,
        country: 'GB',
        formats: ['flac'],
        bitDepth: 24,
        sampleRate: 96000,
        isLossless: true,
        isMixed: false,
        trackCount: 6,
        preferred: true,
        state: 'matched',
        label: 'Verve Records',
        catalogNumber: '847 717-2',
        coverUrl: null,
        isCurrent: true,
      },
      {
        id: 'alb-2',
        title: 'Laughing Stock',
        artistCredit: 'Talk Talk',
        year: 1991,
        country: 'JP',
        formats: ['flac'],
        bitDepth: 16,
        sampleRate: 44100,
        isLossless: true,
        isMixed: false,
        trackCount: 6,
        preferred: false,
        state: 'matched',
        label: 'Polydor',
        catalogNumber: 'PHCR-1122',
        coverUrl: null,
        isCurrent: false,
      },
    ],
    physical: [
      {
        id: 'phy-1',
        folder: 'Shelf A2',
        format: 'LP',
        mediaCondition: 'NM',
        sleeveCondition: 'VG+',
        rating: 5,
        discogsReleaseId: 12345,
        label: 'Verve Records',
        catalogNumber: '847 717-1',
      },
    ],
  };

  it('formats digital edition summary, badge, title, and metadata', () => {
    expect(digitalFormatBadge(versions.digital[0]!)).toBe('FLAC 24/96');
    expect(digitalFormatBadge(versions.digital[1]!)).toBe('FLAC 16/44.1');
    expect(currentEditionSummary(versions)).toBe('2012 GB FLAC 24/96');
    expect(digitalEditionTitle(versions.digital[0]!)).toBe('2012 GB Hi-Res');
    expect(digitalEditionMeta(versions.digital[0]!)).toBe('FLAC 24/96 · Verve Records · 847 717-2 · 6 tracks');
    expect(physicalEditionMeta(versions.physical[0]!)).toBe('Verve Records · 847 717-1 · NM/VG+ · Shelf A2');
  });
});

describe('BookletViewerModal helpers', () => {
  it('appends download=1 cleanly to content URLs', () => {
    expect(downloadUrlFor('/api/v1/libraries/l/sidecars/s/content')).toBe('/api/v1/libraries/l/sidecars/s/content?download=1');
    expect(downloadUrlFor('/api/v1/libraries/l/sidecars/s/content?v=2')).toBe('/api/v1/libraries/l/sidecars/s/content?v=2&download=1');
  });
});
