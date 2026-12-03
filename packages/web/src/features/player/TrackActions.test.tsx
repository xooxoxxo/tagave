/**
 * TrackActions OpenSubsonic `sonicSimilarity` menu wiring:
 *   - Shows "Start sonic radio" ONLY when `capabilities.sonicSimilarity` is true
 *   - Renders zero dead controls when `sonicSimilarity` is false
 *   - Calls `GET /api/v1/player/tracks/:id/sonic-similar` and feeds `playResolvedTracks`
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueueTrack, SonicTracksView } from '@tagave/shared';

const apiGet = vi.fn();
const playResolvedTracks = vi.fn();
const showToast = vi.fn();
let mockCapabilities: { player: { installed: boolean }; sonicSimilarity: boolean } = {
  player: { installed: true },
  sonicSimilarity: false,
};

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => () => undefined }));
vi.mock('../../lib/api/api', () => ({ api: { get: (...args: unknown[]) => apiGet(...args) } }));
vi.mock('./engine', () => ({
  enqueue: vi.fn(),
  playResolvedTracks: (...args: unknown[]) => playResolvedTracks(...args),
}));
vi.mock('./usePlayer', () => ({
  useCapabilities: () => ({ data: mockCapabilities }),
}));
vi.mock('../playlists/usePlaylists', () => ({ usePlaylistsOn: () => false }));
vi.mock('./useLikes', () => ({
  useLiked: () => false,
  useLikesOn: () => false,
  useToggleLike: () => ({ mutate: vi.fn() }),
}));
vi.mock('../../lib/hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('../../ui/primitives', async (orig) => {
  const actual = await orig<typeof import('../../ui/primitives')>();
  return { ...actual, showToast: (...args: unknown[]) => showToast(...args) };
});
vi.mock('../../ui/primitives/Sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: import('react').ReactNode }) => (open ? <div data-testid="sheet">{children}</div> : null),
}));

const { TrackActions, trackMenuKeys, startSonicRadioWithToast } = await import('./TrackActions');
const { TrackDrawer } = await import('./TrackDrawer');

const SAMPLE_TRACK: QueueTrack = {
  localTrackId: '11111111-1111-4111-8111-111111111111',
  albumId: '22222222-2222-4222-8222-222222222222',
  discNo: 1,
  trackNo: 1,
  title: 'Olson',
  artist: 'Boards of Canada',
  album: 'Music Has the Right to Children',
  albumArtist: 'Boards of Canada',
  artists: [{ id: '33333333-3333-4333-8333-333333333333', name: 'Boards of Canada' }],
  coverUrl: null,
  year: 1998,
  durationMs: 91000,
  container: 'flac',
  codec: 'FLAC',
  lossless: true,
  mime: 'audio/flac',
  available: true,
  reason: null,
};

describe('TrackActions sonic radio wiring', () => {
  beforeEach(() => {
    apiGet.mockReset();
    playResolvedTracks.mockReset();
    showToast.mockReset();
    mockCapabilities = { player: { installed: true }, sonicSimilarity: false };
  });

  it('includes sonicRadio in trackMenuKeys ONLY when enabled', () => {
    const base = { queue: true, playlists: true, like: true, album: true, artist: true };
    expect(trackMenuKeys(base).map((k) => k.key)).toEqual(['next', 'queue', 'playlist', 'like', 'album', 'artist']);
    expect(trackMenuKeys({ ...base, sonicRadio: false }).map((k) => k.key)).not.toContain('sonicRadio');
    expect(trackMenuKeys({ ...base, sonicRadio: true }).map((k) => k.key)).toEqual([
      'next',
      'queue',
      'sonicRadio',
      'playlist',
      'like',
      'album',
      'artist',
    ]);
  });

  it('calls GET /player/tracks/:id/sonic-similar and starts playback with resolved tracks', async () => {
    const res: SonicTracksView = { supported: true, tracks: [SAMPLE_TRACK] };
    apiGet.mockResolvedValueOnce(res);

    const ok = await startSonicRadioWithToast('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Roygbiv');
    expect(ok).toBe(true);
    expect(apiGet).toHaveBeenCalledWith('/player/tracks/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/sonic-similar?count=20');
    expect(playResolvedTracks).toHaveBeenCalledWith([SAMPLE_TRACK], {
      kind: 'view',
      id: 'sonic:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: 'Sonic radio: Roygbiv',
    });
    expect(showToast).toHaveBeenCalledWith({ message: 'Sonic radio started' });
  });

  it('handles unsupported servers, empty matches, and request errors cleanly', async () => {
    apiGet.mockResolvedValueOnce({ supported: false, tracks: [] } satisfies SonicTracksView);
    expect(await startSonicRadioWithToast('track-1', 'Song')).toBe(false);
    expect(playResolvedTracks).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenLastCalledWith({ message: 'Sonic radio is not available on this player server.' });

    apiGet.mockResolvedValueOnce({ supported: true, tracks: [] } satisfies SonicTracksView);
    expect(await startSonicRadioWithToast('track-1', 'Song')).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith({ message: 'No similar tracks found yet.' });

    apiGet.mockRejectedValueOnce(new Error('network'));
    expect(await startSonicRadioWithToast('track-1', 'Song')).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith({ message: 'Could not start sonic radio. Try again.', tone: 'danger' });
  });

  it('renders TrackDrawer row cleanly when sonicRadio row is provided and hides TrackActions when no actions apply', () => {
    const html = renderToStaticMarkup(
      <TrackDrawer
        open
        onOpenChange={() => undefined}
        returnFocus={{ current: null }}
        summary={{ title: 'Roygbiv', subtitle: 'Boards of Canada', coverUrl: null }}
        rows={[{ key: 'sonicRadio', label: 'Start sonic radio', icon: <span />, tile: false, onSelect: () => undefined }]}
        step="actions"
        onStep={() => undefined}
        source={{ trackIds: ['track-1'] }}
      />,
    );
    expect(html).toContain('Roygbiv');
    expect(html).toContain('Start sonic radio');

    // When player is not installed and sonicSimilarity is false, no dead trigger renders
    mockCapabilities = { player: { installed: false }, sonicSimilarity: false };
    const hidden = renderToStaticMarkup(
      <TrackActions
        label="More for Roygbiv"
        summary={{ title: 'Roygbiv', subtitle: 'Boards of Canada', coverUrl: null }}
        source={{ trackIds: ['track-1'] }}
        drawer={false}
      />,
    );
    expect(hidden).toBe('');
  });
});
