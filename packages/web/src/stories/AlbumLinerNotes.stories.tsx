/**
 * Living Liner Album Detail stories (Direction A):
 * - DesktopTwoColumn: barless shell, hero with clickable label + inline editions dropdown pill + Booklet pill, 2-col Tracklist + Liner notes & credits + Sleeve & booklet
 * - DesktopEditionsOpen: inline editions dropdown popover open comparing digital & physical copies
 * - DesktopExpandedCredits: expanded grouped credits with tabular track badges
 * - DesktopLinerNotesOff: showAlbumLinerNotes = false (clean full-width tracklist, Booklet/Scans pills still in hero)
 * - PhoneStacked: mobile 390px with Liner notes & credits + Sleeve & booklet stacked cleanly below tracklist
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useMemo } from 'react';
import type { AlbumCreditsResponse, AlbumSidecarsResponse, OwnedVersionsResponse } from '@tagave/shared';
import { Link } from '@tanstack/react-router';
import { DEFAULT_ALBUM_WIDGETS } from '../lib/prefs/albumWidgets';
import { AlbumHero } from '../features/albums/detail/AlbumHero';
import { AlbumLinerNotes, buildSleeveSlides } from '../features/albums/detail/AlbumLinerNotes';
import { AlbumTracks } from '../features/albums/detail/AlbumTracks';
import { AlbumVersionsMenu } from '../features/albums/detail/AlbumVersionsMenu';
import type { AlbumDetail, DetailTrack } from '../features/albums/detail/albumDetailTypes';
import albumStyles from '../features/albums/detail/AlbumDetailPage.module.css';
import { PlayerBarView } from '../features/player/PlayerBar';
import { COVERS } from './adaptiveCovers';
import { DesktopFrame, OWNER } from './DesktopFrame';

const noop = () => undefined;

const TRACKS: DetailTrack[] = [
  { id: 't1', discNo: 1, trackNo: 1, title: 'Myrrhman', artist: null, durationMs: 333000, origin: 'file', cueStartMs: null, canonicalTitle: 'Myrrhman', canonicalDurationMs: 333000, file: { relPath: '01 Myrrhman.flac', codec: 'FLAC', lossless: true, bitrateKbps: 2800, sampleRate: 96000, bitDepth: 24, sizeBytes: 112000000, status: 'present' } },
  { id: 't2', discNo: 1, trackNo: 2, title: 'Ascension Day', artist: null, durationMs: 360000, origin: 'file', cueStartMs: null, canonicalTitle: 'Ascension Day', canonicalDurationMs: 360000, file: { relPath: '02 Ascension Day.flac', codec: 'FLAC', lossless: true, bitrateKbps: 2840, sampleRate: 96000, bitDepth: 24, sizeBytes: 120000000, status: 'present' } },
  { id: 't3', discNo: 1, trackNo: 3, title: 'After the Flood', artist: null, durationMs: 579000, origin: 'file', cueStartMs: null, canonicalTitle: 'After the Flood', canonicalDurationMs: 579000, file: { relPath: '03 After the Flood.flac', codec: 'FLAC', lossless: true, bitrateKbps: 2790, sampleRate: 96000, bitDepth: 24, sizeBytes: 192000000, status: 'present' } },
  { id: 't4', discNo: 1, trackNo: 4, title: 'Taphead', artist: null, durationMs: 450000, origin: 'file', cueStartMs: null, canonicalTitle: 'Taphead', canonicalDurationMs: 450000, file: { relPath: '04 Taphead.flac', codec: 'FLAC', lossless: true, bitrateKbps: 2760, sampleRate: 96000, bitDepth: 24, sizeBytes: 148000000, status: 'present' } },
  { id: 't5', discNo: 1, trackNo: 5, title: 'New Grass', artist: null, durationMs: 580000, origin: 'file', cueStartMs: null, canonicalTitle: 'New Grass', canonicalDurationMs: 580000, file: { relPath: '05 New Grass.flac', codec: 'FLAC', lossless: true, bitrateKbps: 2810, sampleRate: 96000, bitDepth: 24, sizeBytes: 196000000, status: 'present' } },
  { id: 't6', discNo: 1, trackNo: 6, title: 'Runeii', artist: null, durationMs: 298000, origin: 'file', cueStartMs: null, canonicalTitle: 'Runeii', canonicalDurationMs: 298000, file: { relPath: '06 Runeii.flac', codec: 'FLAC', lossless: true, bitrateKbps: 2720, sampleRate: 96000, bitDepth: 24, sizeBytes: 98000000, status: 'present' } },
];

const VERSIONS: OwnedVersionsResponse = {
  totalCount: 3,
  digital: [
    {
      id: 'alb-vinyl-rip',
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
      coverUrl: COVERS.pastel.src,
      isCurrent: true,
      drScore: 13,
      accurateRipStatus: null,
      suspectTracks: 0,
    },
    {
      id: 'alb-1991-cd',
      title: 'Laughing Stock',
      artistCredit: 'Talk Talk',
      year: 1991,
      country: 'GB',
      formats: ['flac'],
      bitDepth: 16,
      sampleRate: 44100,
      isLossless: true,
      isMixed: false,
      trackCount: 6,
      preferred: false,
      state: 'matched',
      label: 'Verve Records',
      catalogNumber: '847 717-2',
      coverUrl: COVERS.pastel.src,
      isCurrent: false,
      drScore: 11,
      accurateRipStatus: 'verified',
      suspectTracks: 0,
    },
  ],
  physical: [
    {
      id: 'phy-jp-cd',
      folder: 'Shelf B1',
      format: 'LP',
      mediaCondition: 'NM',
      sleeveCondition: 'VG+',
      rating: 5,
      discogsReleaseId: 404212,
      label: 'Polydor',
      catalogNumber: 'PHCR-1122',
    },
  ],
};

const CREDITS: AlbumCreditsResponse = {
  highlights: [
    { roleGroup: 'producer', label: 'Produced by', artistId: 'art-tfg', name: 'Tim Friese-Greene' },
    { roleGroup: 'studio', label: 'Recorded at', artistId: null, name: 'Wessex Sound Studios' },
  ],
  groups: [
    {
      roleGroup: 'producer',
      label: 'Production',
      entries: [
        { id: 'c1', artistId: 'art-tfg', name: 'Tim Friese-Greene', role: 'producer', attributes: [], placeName: null, trackPositions: [], source: 'musicbrainz' },
      ],
    },
    {
      roleGroup: 'engineer',
      label: 'Engineering',
      entries: [
        { id: 'c2', artistId: 'art-pb', name: 'Phill Brown', role: 'engineer', attributes: ['recording'], placeName: null, trackPositions: [1, 2, 3, 4, 5, 6], source: 'musicbrainz' },
      ],
    },
    {
      roleGroup: 'studio',
      label: 'Studios',
      entries: [
        { id: 'c3', artistId: null, name: 'Wessex Sound Studios', role: 'recorded at', attributes: [], placeName: 'Wessex Sound Studios', trackPositions: [], source: 'musicbrainz' },
      ],
    },
    {
      roleGroup: 'musician',
      label: 'Performers',
      entries: [
        { id: 'c4', artistId: 'art-mh', name: 'Mark Hollis', role: 'vocals', attributes: ['vocals', 'guitar', 'piano'], placeName: null, trackPositions: [1, 2, 3, 4, 5, 6], source: 'musicbrainz' },
        { id: 'c5', artistId: 'art-lh', name: 'Lee Harris', role: 'drums', attributes: ['drums'], placeName: null, trackPositions: [1, 2, 3, 4, 5, 6], source: 'musicbrainz' },
        { id: 'c6', artistId: 'art-md', name: 'Martin Ditcham', role: 'percussion', attributes: ['percussion'], placeName: null, trackPositions: [1, 3, 5], source: 'musicbrainz' },
        { id: 'c7', artistId: 'art-ml', name: 'Mark Feltham', role: 'harmonica', attributes: ['harmonica'], placeName: null, trackPositions: [3], source: 'musicbrainz' },
        { id: 'c8', artistId: 'art-hc', name: 'Henry Lowther', role: 'trumpet', attributes: ['trumpet'], placeName: null, trackPositions: [2, 4], source: 'musicbrainz' },
      ],
    },
    {
      roleGroup: 'other',
      label: 'Artwork & Liner notes',
      entries: [
        { id: 'c9', artistId: 'art-jm', name: 'James Marsh', role: 'artwork', attributes: ['cover illustration'], placeName: null, trackPositions: [], source: 'discogs' },
      ],
    },
  ],
};

const SIDECARS: AlbumSidecarsResponse = {
  booklets: [
    { id: 'bk-1', filename: '16p Booklet.pdf', sizeBytes: 4_404_019, ready: true, contentUrl: '#booklet' },
  ],
  scans: [
    { id: 'sc-1', filename: 'back.jpg', scanKind: 'back', sizeBytes: 512000, ready: true, contentUrl: COVERS.moody.src },
    { id: 'sc-2', filename: 'inlay.jpg', scanKind: 'inlay', sizeBytes: 420000, ready: true, contentUrl: COVERS.mono.src },
  ],
  logs: [],
  cues: [],
};

const ALBUM: AlbumDetail = {
  id: 'alb-vinyl-rip',
  releaseGroupId: 'rg-ls',
  title: 'Laughing Stock',
  artistCredit: 'Talk Talk',
  year: 1991,
  state: 'matched',
  dirPaths: ['Talk Talk/1991 - Laughing Stock'],
  formats: ['flac'],
  discCount: 1,
  trackCount: 6,
  totalDurationMs: 2600000,
  coverUrl: COVERS.pastel.src,
  coverOrigin: 'folder',
  isCueImage: false,
  cueRelPath: null,
  mixed: false,
  splitFrom: null,
  artists: [{ id: 'art-tt', name: 'Talk Talk', position: 0 }],
  release: {
    mbid: '00000000-0000-4000-8000-000000000001',
    title: 'Laughing Stock',
    date: '1991-09-16',
    country: 'GB',
    status: 'official',
    labels: [{ name: 'Verve Records', catalogNumber: '847 717-2' }],
    trackCount: 6,
    artistCredit: 'Talk Talk',
    discogsReleaseId: 404212,
    discogsMasterId: 26390,
    sourceOfTruth: 'musicbrainz',
    externalLinks: [],
    fetchedAt: '2026-12-01T00:00:00Z',
  },
  match: null,
  tracks: TRACKS,
  missingTracks: [],
  gaps: [],
  candidates: [],
  duplicates: [],
  preferred: true,
  versions: VERSIONS,
};

interface StoryArgs {
  showAlbumLinerNotes: boolean;
  editionsOpen?: boolean;
  expandedCredits?: boolean;
}

function AlbumLinerStory({ showAlbumLinerNotes, editionsOpen = false, expandedCredits = false }: StoryArgs) {
  const flowRefs = useMemo(() => ({
    hero: { current: null },
    cover: { current: null },
    names: { current: null },
    nameA: { current: null },
    nameB: { current: null },
  }), []);
  const slides = buildSleeveSlides(SIDECARS.scans, ALBUM.coverUrl);

  const dock = (
    <PlayerBarView
      title="After the Flood"
      artist="Talk Talk"
      album="Laughing Stock"
      coverUrl={COVERS.pastel.src}
      status="paused"
      position={222}
      duration={579}
      volume={0.8}
      canPrevious
      canNext
      empty={false}
      onToggle={noop}
      onPrevious={noop}
      onNext={noop}
      onSeek={noop}
      onVolume={noop}
      onRetry={noop}
      onQueue={noop}
    />
  );

  return (
    <DesktopFrame dock={dock} person={OWNER} pathname="/albums">
      <div className={albumStyles.flow} data-album-flow="" data-album-tab="tracks">
        <AlbumHero
          album={ALBUM}
          title="Laughing Stock"
          artistLine="Talk Talk"
          origin={null}
          originMatches={false}
          flowRefs={flowRefs}
          kickerParts={['Post-Rock', '1991']}
          factParts={[
            '6 tracks',
            '43 min',
            'FLAC 24/96',
            <span key="label">
              <Link to="/labels/$labelId" params={{ labelId: 'lbl-verve' }} className={albumStyles.labelLink}>
                Verve Records
              </Link>
              {' · '}
              <span className={albumStyles.catno}>847 717-2</span>
            </span>,
          ]}
          albumWidgets={DEFAULT_ALBUM_WIDGETS}
          ownChip={null}
          versionsControl={
            <AlbumVersionsMenu
              versions={VERSIONS}
              canEdit
              onPrefer={noop}
              onSelectDigital={noop}
              defaultOpen={editionsOpen}
            />
          }
          creditHighlights={CREDITS.highlights}
          mediaPills={
            <>
              <button type="button" className={albumStyles.bookletPill} onClick={noop}>
                Booklet (PDF)
              </button>
              {!showAlbumLinerNotes && (
                <button type="button" className={albumStyles.bookletPill} onClick={noop}>
                  Scans · {slides.length}
                </button>
              )}
            </>
          }
          offline={null}
          excerpt={null}
          onOpenReviewsInfo={noop}
          actionContext={{ player: true, like: true }}
          playState={{
            mode: 'play',
            loading: false,
            disabled: false,
            note: null,
            onPlay: noop,
            onToggle: noop,
            onShuffle: noop,
          }}
          likeControl={null}
          maintenance={false}
          sidebar={false}
          hasStatusNote={false}
          hasUpgradeTask={false}
          manualOpen={false}
          matchRowOpen={false}
          onCloseManual={noop}
          manualMatchForm={null}
          statusSlot={null}
          fixMeter={{ done: 0, total: 0, left: 0 }}
          fixOpen={false}
          onOpenFixSheet={noop}
          items={[]}
          openRows={new Set()}
          onToggleRow={noop}
          onAction={noop}
          rowBody={() => null}
          busy={() => false}
        />

        <div className={albumStyles.tracksArea} data-two-col={showAlbumLinerNotes ? '' : undefined}>
          <div className={albumStyles.tracksColumn}>
            {showAlbumLinerNotes && <h2 className={albumStyles.tracklistHeading}>Tracklist</h2>}
            <AlbumTracks
              tracks={TRACKS}
              missingTracks={[]}
              discCount={1}
              albumArtists={['Talk Talk']}
              artistNames={['Talk Talk']}
              maintenance={false}
              pick={null}
              player={{ currentTrackId: 't3', onPlay: noop }}
              trackLike={null}
              trackMenu={null}
            />
          </div>

          {showAlbumLinerNotes && (
            <AlbumLinerNotes
              credits={CREDITS}
              sidecars={SIDECARS}
              coverUrl={ALBUM.coverUrl}
              albumTitle="Laughing Stock"
              totalTracks={6}
              onOpenBooklet={noop}
              onOpenSleeve={noop}
              defaultExpanded={expandedCredits}
            />
          )}
        </div>
      </div>
    </DesktopFrame>
  );
}

const meta = {
  title: 'Pages/Album › Living Liner',
  component: AlbumLinerStory,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Direction A Living Liner album view: barless shell with faint Search pill, clickable label and inline editions dropdown pill in the hero, two-column Tracklist + Liner notes & credits + Sleeve & booklet on desktop (gated by Settings > Appearance), and stacked flat hairline section on mobile.',
      },
    },
  },
  args: { showAlbumLinerNotes: true },
} satisfies Meta<typeof AlbumLinerStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopTwoColumn: Story = {
  name: 'Desktop · Two-column Liner Notes',
  tags: ['viewport-1280', 'shot-full'],
  args: { showAlbumLinerNotes: true },
};

export const DesktopEditionsOpen: Story = {
  name: 'Desktop · Inline Editions Popover',
  tags: ['viewport-1280', 'shot-full'],
  args: { showAlbumLinerNotes: true, editionsOpen: true },
};

export const DesktopExpandedCredits: Story = {
  name: 'Desktop · Expanded Credits',
  tags: ['viewport-1280', 'shot-full'],
  args: { showAlbumLinerNotes: true, expandedCredits: true },
};

export const DesktopLinerNotesOff: Story = {
  name: 'Desktop · Liner Notes Off',
  tags: ['viewport-1280', 'shot-full'],
  args: { showAlbumLinerNotes: false },
};

export const PhoneStacked: Story = {
  name: 'Phone 390 · Stacked Liner Notes',
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
  args: { showAlbumLinerNotes: true },
};
