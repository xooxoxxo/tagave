import { create } from 'zustand';
import type {
  DjTrackInfo,
  PlayerCommandAction,
  PlayerQueueView,
  PlayerScanStatus,
  QueueContext,
  QueueOrigin,
  QueueTrack,
  StreamFormat,
} from '@tagave/shared';
import type { CanPlay } from '../logic';
import type { DjTransition } from '../djPlan';

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error';

/** One entry of the queue: a track with its album, where it came from, and an id of its own (a track may be queued twice). */
export interface QueueEntry extends QueueTrack {
  uid: string;
  origin: QueueOrigin;
}

export interface PlayerQueue {
  /** the album or playlist that was started, if any */
  context: QueueContext | null;
  /** in play order (availability updated as streams answer) */
  tracks: QueueEntry[];
  /** the album's tracks were not all on the player server, so tagave asked it to scan */
  scanRequested: boolean;
  scan?: PlayerScanStatus | null;
}

export interface PlayerState {
  queue: PlayerQueue | null;
  queueId: string | null;
  index: number;
  status: PlayerStatus;
  /** the plain sentence shown with the error state */
  message: string | null;
  /** what Retry does: reload this track's stream, or ask for the album's queue again */
  retry: 'stream' | 'queue' | null;
  /** an album whose queue is being fetched (its Play button shows that) */
  loadingAlbumId: string | null;
  /** seconds into the current track, and its length when known */
  position: number;
  duration: number | null;
  volume: number;
  /** playback was handed here and the browser would not start it without a tap */
  needsTap: boolean;
  /** another of the person's devices plays: this one shows it, and its keys control it */
  remoteDeviceId: string | null;
  /** the DJ module mixes the last track into this one now (the bar's Mix chip): the fade's length */
  mix: { lengthMs: number; at: number } | null;
  /**
   * The last run of songs skipped because their music folder is offline
   * (and those the album's queue left out for it), set once when the run
   * ends: the bar shows one toast per `id`.
   */
  offlineSkips: { id: number; count: number } | null;
}

/** What the album page passes to Play, so the bar has a title before the queue arrives. */
export interface AlbumRef {
  albumId: string;
  title: string;
  artist: string;
  coverUrl: string | null;
}

/** What Play next and Add to queue take: tracks by id, or an album. */
export type QueueSource = { trackIds: string[] } | { albumId: string };

/** A cast receiver that plays instead of the elements (the Google Cast SDK). */
export interface RemoteSink {
  /** what the receiver plays as the original file (else a transcode it plays) */
  canPlay: CanPlay;
  load(track: QueueEntry, opts: { format: StreamFormat; offset: number; autoplay: boolean }): void;
  play(): void;
  pause(): void;
  /** within the loaded media (the original file; a transcode is loaded again from the second) */
  seek(sec: number): void;
  setVolume(volume: number): void;
  stop(): void;
}

/** Sends a key press to the device that plays (POST /me/player/command). */
export interface RemoteControl {
  send(action: PlayerCommandAction, opts?: { value?: number; index?: number }): void;
}

/** What the device that plays says it is doing. */
export interface RemoteState {
  index: number;
  trackId: string | null;
  /** seconds, now (interpolated by the caller) */
  position: number;
  playing: boolean;
  volume: number;
  durationMs: number | null;
}

export type DeckEventType =
  | 'playing'
  | 'pause'
  | 'waiting'
  | 'timeupdate'
  | 'durationchange'
  | 'loadedmetadata'
  | 'seeking'
  | 'seeked'
  | 'ended'
  | 'error';

/** What a deck holds, as the engine's own record of the playing track. */
export interface DeckSession {
  uid: string;
  trackId: string;
  format: StreamFormat;
  /** the second a transcode was loaded from (0 for the original) */
  base: number;
  started: boolean;
  heardSec: number;
}

export interface DeckOwner {
  event(a: HTMLAudioElement, type: DeckEventType): void;
  /** play, next and previous: whether something plays here for it */
  play(): boolean;
  pause(): void;
  next(): boolean;
  previous(): boolean;
  seek(sec: number): void;
  /** a queue row: that track onto the free deck, where it waits */
  playAt(index: number): void;
  /** a play action elsewhere (an album, ⌘K, a hand-over): onto the heard deck */
  load(index: number, opts: { offset?: number; autoplay?: boolean }): void;
  queueChanged(): void;
  /** the browser stopped the audio context */
  trouble(): void;
  /** the engine takes playback back (casting, another device, Stop); handBack: the heard deck plays on */
  leave(handBack: boolean): void;
}

export interface DeckStart {
  elements: readonly [HTMLAudioElement, HTMLAudioElement];
  /** the element that played */
  active: 0 | 1;
  /** what it held, from where */
  current: (DeckSession & { position: number; playing: boolean }) | null;
  /** the other element already holds this entry, loaded from `base` */
  standby: { uid: string; trackId: string; format: StreamFormat; base: number } | null;
}

export type FadePlan = Extract<DjTransition, { kind: 'fade' }>;

export interface Mix {
  /** armed: the next one waits; preroll: it plays, silent; fading: it is the current track */
  phase: 'armed' | 'preroll' | 'fading';
  from: HTMLAudioElement;
  to: HTMLAudioElement;
  fromBase: number;
  toBase: number;
  plan: FadePlan;
  nextIndex: number;
  trackId: string;
  format: StreamFormat;
  /** the audio-clock second the fade ends */
  fadeEndCtx: number;
}

export interface CurrentPlayback {
  trackId: string;
  index: number;
  format: StreamFormat;
  base: number;
  triedFallback: boolean;
  started: boolean;
  completed: boolean;
  heardSec: number;
  lastTime: number | null;
  /** the second an original file starts at once its metadata is in (a seek before that moves it) */
  startAt?: number;
}

export interface PreloadedTrack {
  index: number;
  trackId: string;
  format: StreamFormat;
  base: number;
  seeked: boolean;
}

export type LastPlayRequest =
  | { kind: 'album'; album: AlbumRef; startTrackId: string | null; shuffle: boolean }
  | { kind: 'tracks'; ids: string[]; context: QueueContext; startTrackId: string | null; shuffle: boolean };

export interface TempoRamp {
  el: HTMLAudioElement;
  fromRate: number;
  startPos: number;
  lengthSec: number;
}

export const initial: PlayerState = {
  queue: null,
  queueId: null,
  index: -1,
  status: 'idle',
  message: null,
  retry: null,
  loadingAlbumId: null,
  position: 0,
  duration: null,
  volume: 1,
  needsTap: false,
  remoteDeviceId: null,
  mix: null,
  offlineSkips: null,
};

export const usePlayerStore = create<PlayerState>()(() => ({ ...initial }));
export const get = () => usePlayerStore.getState();
export const set = (patch: Partial<PlayerState>) => usePlayerStore.setState(patch);

/** The track the bar shows, or null. */
export function currentTrack(s: PlayerState = get()): QueueEntry | null {
  return s.queue?.tracks[s.index] ?? null;
}

let uidSeq = 0;
export const entry = (t: QueueTrack, origin: QueueOrigin): QueueEntry => ({ ...t, origin, uid: `q${++uidSeq}` });

/** An album's queue view as entries of the queue. */
export function albumEntries(view: PlayerQueueView, origin: QueueOrigin, fallbackCover: string | null = null): QueueEntry[] {
  return view.tracks.map((t) =>
    entry({ ...t, albumId: view.albumId, coverUrl: view.coverUrl ?? fallbackCover, artists: view.artists ?? [], year: view.year ?? null }, origin),
  );
}

export const POSITION_SAVE_MS = 10_000;

/** Shared mutable runtime state for the player engine modules. */
export const rt = {
  elements: null as [HTMLAudioElement, HTMLAudioElement] | null,
  active: 0,
  cur: null as CurrentPlayback | null,
  preloaded: null as PreloadedTrack | null,
  lastRequest: null as LastPlayRequest | null,
  generation: 0,
  /** plays started on this device (a button that played something here, or a claim sent): a handoff being read gives way to a newer one */
  plays: 0,
  /** handoffs received: only the newest one loads its queue */
  handoffs: 0,
  lastPositionState: 0,
  handoffTimer: null as ReturnType<typeof setTimeout> | null,
  deckOwner: null as DeckOwner | null,
  elementWatchers: new Set<(els: readonly HTMLAudioElement[]) => void>(),

  // casting
  sink: null as RemoteSink | null,
  routed: false,
  armed: false,

  // DJ simple mode
  djInfo: new Map<string, DjTrackInfo | null>(),
  djAskedAt: new Map<string, number>(),
  djServerOff: false,
  djFadeAhead: false,
  mix: null as Mix | null,
  ramp: null as TempoRamp | null,
  djTimer: null as ReturnType<typeof setInterval> | null,

  // offline skips
  offlinePending: 0,
  offlineRunSeq: 0,

  // server queue persistence
  lastPositionSave: 0,
  persistTimer: null as ReturnType<typeof setTimeout> | null,
  claimed: false,
  revision: 0,
  claiming: null as Promise<void> | null,

  // multi-device remote control
  remoteCtl: null as RemoteControl | null,
  localVolume: null as number | null,
  held: { status: 0, position: 0, volume: 0 },
};

export const el = () => rt.elements?.[rt.active] ?? null;
export const standby = () => rt.elements?.[1 - rt.active] ?? null;
export const useLinks = () => rt.routed || rt.armed;
export const canPlayOf = (a: HTMLAudioElement | null): CanPlay => (type) => {
  try { return a?.canPlayType(type) ?? ''; } catch { return ''; }
};

export function release(a: HTMLAudioElement | null) {
  if (!a) return;
  try {
    a.pause();
    a.removeAttribute('src');
    a.load();
  } catch { /* nothing to release */ }
}
