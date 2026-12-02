/**
 * Media Session integration: lock screen, notification, Bluetooth AVRCP,
 * CarPlay and Android Auto metadata & transport handlers.
 */
import { isAppleMobile } from '../platform';
import { get, type QueueEntry } from './store';

export function session(): MediaSession | null {
  try { return typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null; } catch { return null; }
}

export interface MediaSessionActions {
  play: () => void;
  pause: () => void;
  previous: () => void;
  next: () => void;
  stop: () => void;
  seek: (sec: number) => void;
}

/**
 * The lock screen, the notification, headphones, a car's steering-wheel keys
 * (Bluetooth AVRCP) and CarPlay/Android Auto's "now playing" all come here.
 * On iPhone and iPad the ±10 s seek actions are left out: with them iOS
 * shows skip-10-seconds buttons in place of previous/next track, and a car's
 * next key may skip ten seconds instead of a track.
 */
export function setupMediaSession(actions: MediaSessionActions) {
  const ms = session();
  if (!ms) return;
  const apple = isAppleMobile();
  const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
    ['play', () => actions.play()],
    ['pause', () => actions.pause()],
    ['previoustrack', () => actions.previous()],
    ['nexttrack', () => actions.next()],
    ['stop', () => actions.stop()],
    ['seekto', (d) => { if (d.seekTime != null) actions.seek(d.seekTime); }],
    ['seekbackward', apple ? null : (d) => actions.seek(get().position - (d.seekOffset ?? 10))],
    ['seekforward', apple ? null : (d) => actions.seek(get().position + (d.seekOffset ?? 10))],
  ];
  for (const [action, handler] of handlers) {
    try { ms.setActionHandler(action, handler); } catch { /* this browser does not know the action */ }
  }
}

function artworkType(url: string): string | undefined {
  const ext = url.split('?')[0]!.split('.').pop()?.toLowerCase();
  return ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : undefined;
}

/** The app icon, for a track without a cover: a lock screen or car display never shows a blank square. */
const APP_ARTWORK: readonly MediaImage[] = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
];

/**
 * A track's artwork for the Media Session, as absolute URLs. The cover
 * endpoint (/api/v1/images/album/:id) sends one 300 px thumbnail, so it is
 * listed at that size and the platform scales it.
 */
export function artworkFor(coverUrl: string | null | undefined, base: string | undefined = globalThis.location?.href): MediaImage[] {
  const abs = (u: string) => new URL(u, base).href;
  if (!coverUrl) return APP_ARTWORK.map((a) => ({ ...a, src: abs(a.src) }));
  const src = abs(coverUrl);
  const type = artworkType(src);
  return [{ src, sizes: '300x300', ...(type ? { type } : {}) }];
}

export function updateMetadata(track: QueueEntry) {
  const ms = session();
  if (!ms || typeof MediaMetadata === 'undefined') return;
  try {
    ms.metadata = new MediaMetadata({ title: track.title, artist: track.artist || track.albumArtist, album: track.album, artwork: artworkFor(track.coverUrl) });
  } catch { /* metadata is a nicety */ }
}

export function setPlaybackState(state: MediaSessionPlaybackState) {
  const ms = session();
  if (!ms) return;
  try { ms.playbackState = state; } catch { /* ignore */ }
  updatePositionState();
}

export function updatePositionState() {
  const ms = session();
  const { duration, position } = get();
  if (!ms || typeof ms.setPositionState !== 'function') return;
  try {
    if (duration && Number.isFinite(duration) && duration > 0) {
      ms.setPositionState({ duration, playbackRate: 1, position: Math.min(Math.max(0, position), duration) });
    }
  } catch { /* ignore */ }
}

export function clearMediaSession() {
  const ms = session();
  if (!ms) return;
  try { ms.metadata = null; ms.playbackState = 'none'; } catch { /* ignore */ }
}
