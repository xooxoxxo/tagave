/**
 * The player bar's markup (what it says and offers in each state) and the
 * track list's play affordances, which exist only with a player.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlayerBarView, offlineSkipToast, takeOfflineSkipToast, type PlayerBarViewProps } from './PlayerBar';
import { usePlayerStore } from './engine';
import { AlbumTracks } from '../albums/detail/AlbumTracks';
import type { DetailTrack } from '../albums/detail/albumDetailTypes';

const noop = () => undefined;
const props: PlayerBarViewProps = {
  title: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', coverUrl: null, status: 'playing', message: null,
  position: 83, duration: 296, volume: 0.8, canPrevious: true, canNext: true,
  onToggle: noop, onPrevious: noop, onNext: noop, onSeek: noop, onVolume: noop, onRetry: noop,
};

describe('PlayerBarView', () => {
  it('names the transport keys and reads the position as "1:23 of 4:56"', () => {
    const html = renderToStaticMarkup(<PlayerBarView {...props} />);
    expect(html).toContain('aria-label="Player"');
    for (const label of ['Previous track', 'Pause', 'Next track', 'Seek', 'Volume']) expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain('aria-valuetext="1:23 of 4:56"');
    expect(html).toContain('title="So What"');
  });

  it('has no close key: the bar stays', () => {
    expect(renderToStaticMarkup(<PlayerBarView {...props} onQueue={noop} />)).not.toContain('Close the player');
  });

  it('empty: the keys, the seek bar and the queue key there but disabled, no track, no times', () => {
    const html = renderToStaticMarkup(<PlayerBarView {...props} title="" artist="" album="" status="idle" position={0} duration={null} canPrevious={false} canNext={false} empty onQueue={noop} />);
    for (const label of ['Previous track', 'Play', 'Next track', 'Seek', 'Queue']) expect(html).toMatch(new RegExp(`<[^>]*aria-label="${label}"[^>]*disabled=""|<[^>]*disabled=""[^>]*aria-label="${label}"`));
    expect(html).toMatch(/<input[^>]*aria-label="Volume"(?![^>]*disabled)[^>]*>/);
    expect(html).not.toContain('<img');
    expect(html).toContain('-:--');
    expect(html).toContain('data-empty=""');
  });

  it('offers Play while paused', () => {
    expect(renderToStaticMarkup(<PlayerBarView {...props} status="paused" />)).toContain('aria-label="Play"');
  });

  it('shows the error in words with Retry instead of the seek bar', () => {
    const html = renderToStaticMarkup(<PlayerBarView {...props} status="error" message="tagave did not answer. Check the connection, then try again." />);
    expect(html).toContain('tagave did not answer.');
    expect(html).toMatch(/<button[^>]*>.*Retry.*<\/button>/);
    expect(html).not.toContain('aria-label="Seek"');
  });
});

describe('the toast for songs skipped because their files are offline', () => {
  it('one toast for a run of skips: the count in words', () => {
    expect(offlineSkipToast({ id: 1, count: 2 }, true)).toBe('Skipped 2 songs: their files are offline');
    expect(offlineSkipToast({ id: 2, count: 1 }, true)).toBe('Skipped 1 song: its files are offline');
  });

  it('nothing skipped, or the player module off: no toast', () => {
    expect(offlineSkipToast(null, true)).toBeNull();
    expect(offlineSkipToast({ id: 1, count: 0 }, true)).toBeNull();
    expect(offlineSkipToast({ id: 1, count: 2 }, false)).toBeNull();
  });

  it('the bar takes the run once: a remount, or the player coming back, never toasts it again', () => {
    usePlayerStore.setState({ offlineSkips: { id: 3, count: 2 } });
    expect(takeOfflineSkipToast(true)).toBe('Skipped 2 songs: their files are offline');
    expect(usePlayerStore.getState().offlineSkips).toBeNull();
    expect(takeOfflineSkipToast(true)).toBeNull();
  });

  it('with the player module off the run is dropped, not kept for later', () => {
    usePlayerStore.setState({ offlineSkips: { id: 4, count: 1 } });
    expect(takeOfflineSkipToast(false)).toBeNull();
    expect(takeOfflineSkipToast(true)).toBeNull();
  });
});

const detail = (id: string, trackNo: number): DetailTrack => ({
  id, discNo: 1, trackNo, title: `Song ${trackNo}`, durationMs: 180_000, origin: 'file', cueStartMs: null, canonicalTitle: null, canonicalDurationMs: null,
  file: { relPath: `${trackNo}.flac`, codec: 'flac', lossless: true, bitrateKbps: null, sampleRate: null, bitDepth: null, sizeBytes: null, status: 'ok' },
});

describe('AlbumTracks with and without a player', () => {
  const base = { tracks: [detail('t1', 1), detail('t2', 2)], missingTracks: [], discCount: 1, albumArtists: ['A'], artistNames: ['A'], maintenance: false };

  it('renders no play affordance without a player', () => {
    const html = renderToStaticMarkup(<AlbumTracks {...base} />);
    expect(html).not.toContain('Play from');
    expect(html).not.toContain('aria-current');
    expect(renderToStaticMarkup(<AlbumTracks {...base} player={null} />)).toBe(html);
  });

  it('offers "Play from here" on each row and marks the track playing now', () => {
    const html = renderToStaticMarkup(<AlbumTracks {...base} player={{ currentTrackId: 't2', onPlay: noop }} />);
    expect(html).toContain('aria-label="Play from Song 1"');
    expect(html).toContain('aria-label="Play from Song 2"');
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toContain('Now playing: </span>Song 2');
  });
});
