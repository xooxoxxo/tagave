/**
 * Dual-<audio> transport controller: element creation, gapless preloading,
 * handoff timer, track loading, and stream failure recovery.
 */
import type { StreamFormat } from '@tagave/shared';
import { elementGain, setGainNow } from '../audioGraph';
import { cachedCastLink, fetchCastLink } from '../castLinks';
import {
  chooseFormat,
  classifyFailure,
  handoffDelayMs,
  heardDelta,
  nextPlayable,
  nothingPlayableMessage,
  shouldPreload,
  shownDuration,
  shownPosition,
  streamFailureText,
  streamUrl,
  transcodeFormat,
} from '../logic';
import { getPlayerQuality } from '../quality';
import { assignSrc } from './castSink';
import { cancelMix, djGesture, djLevels, djPrepare, djTime, endRamp, finishMix, mixTick, swapToIncoming, tickRamp } from './djMix';
import { endOfflineRun, markUnavailable, probe, sendEvent, showError } from './events';
import { setPlaybackState, setupMediaSession, updateMetadata, updatePositionState, type MediaSessionActions } from './mediaSession';
import { persistNow, persistSoon } from './queueSync';
import { leaveRemote } from './remoteControl';
import { canPlayOf, currentTrack, el, get, POSITION_SAVE_MS, release, rt, set, standby, useLinks, type DeckEventType } from './store';

let mediaActions: MediaSessionActions | null = null;

/** Called once on engine boot so `ensureElements` wires Media Session handlers without a static cycle. */
export function registerMediaSessionActions(actions: MediaSessionActions) {
  mediaActions = actions;
}

export function clearHandoff() {
  if (rt.handoffTimer) clearTimeout(rt.handoffTimer);
  rt.handoffTimer = null;
  // anything that moves playback (a load, a seek, a pause, casting) ends a DJ fade at once
  cancelMix();
}

/** The two elements once playback has created them, for the equalizer glow's analyser (levels.ts). */
export function mediaElements(): readonly HTMLAudioElement[] {
  return rt.elements ?? [];
}

export function ensureElements(): [HTMLAudioElement, HTMLAudioElement] | null {
  if (rt.elements) return rt.elements;
  if (typeof Audio === 'undefined') return null;
  rt.elements = [new Audio(), new Audio()];
  for (const a of rt.elements) {
    a.preload = 'auto';
    a.volume = get().volume;
    // in the DJ view the decks own both elements (djDecks.ts)
    const on = (type: DeckEventType, fn: () => void) => a.addEventListener(type, () => { if (rt.deckOwner) rt.deckOwner.event(a, type); else fn(); });
    on('playing', () => onPlaying(a));
    on('pause', () => onPause(a));
    on('waiting', () => { if (a === el() && get().status === 'playing') set({ status: 'buffering' }); });
    on('timeupdate', () => onTime(a));
    on('durationchange', () => onDuration(a));
    on('loadedmetadata', () => onDuration(a));
    on('seeking', () => { if (a === el() && rt.cur) rt.cur.lastTime = null; });
    on('seeked', () => { if (a === el() && rt.cur) rt.cur.lastTime = a.currentTime; });
    on('ended', () => onEnded(a));
    on('error', () => { void onError(a); });
    // Safari offers AirPlay for an <audio> it may route there
    try { a.setAttribute('x-webkit-airplay', 'allow'); } catch { /* not an element here */ }
  }
  if (mediaActions) setupMediaSession(mediaActions);
  for (const w of rt.elementWatchers) w(rt.elements);
  return rt.elements;
}

/** Calls `watch` with the two elements once they exist (now, if they do): casting listens on them. */
export function watchElements(watch: (els: readonly HTMLAudioElement[]) => void): () => void {
  rt.elementWatchers.add(watch);
  if (rt.elements) watch(rt.elements);
  return () => { rt.elementWatchers.delete(watch); };
}

/** The elements, made now if they were not yet (casting asks before anything played). */
export function ensurePlayerElements(): readonly HTMLAudioElement[] {
  return ensureElements() ?? [];
}

/** The element that plays (the one AirPlay or Remote Playback is asked for). */
export function activeElement(): HTMLAudioElement | null {
  return el();
}

/** `onRefused`: what to do instead when the browser will not start this element without a tap. */
export function startPlayback(a: HTMLAudioElement, onRefused?: () => void) {
  const p = a.play();
  if (p && typeof p.catch === 'function') {
    p.catch((err: unknown) => {
      if (a !== el() || (err as { name?: string })?.name !== 'NotAllowedError') return;
      // AbortError: a newer load replaced this one; a failed load arrives as `error`
      if (onRefused) onRefused();
      // autoplay refused (no gesture yet, or playback handed here): wait for the listener's Play
      else set({ status: 'paused', needsTap: true });
    });
  }
}

/** Ends the wait for a track's metadata (to start it at its second) once another one is loaded. */
let startSeek: AbortController | null = null;

/** Loads the queue's track `index` into the active element. */
export function loadTrack(index: number, opts: { offset?: number; format?: StreamFormat; keepSession?: boolean; autoplay?: boolean } = {}) {
  const els = ensureElements();
  const s = get();
  const track = s.queue?.tracks[index];
  if (!els || !track) return;
  // a play here: this device plays from now on, not the other one
  if (rt.remoteCtl) leaveRemote();
  // the DJ view: the heard deck takes it
  if (rt.deckOwner) { rt.deckOwner.load(index, opts); return; }
  rt.generation++;
  const a = els[rt.active]!;
  const format = opts.format ?? chooseFormat(getPlayerQuality(), track.mime, rt.sink ? rt.sink.canPlay : canPlayOf(a));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const keep = opts.keepSession && rt.cur?.trackId === track.localTrackId;
  rt.cur = {
    trackId: track.localTrackId,
    index,
    format,
    base: format === 'original' ? 0 : offset,
    triedFallback: keep ? rt.cur!.triedFallback || opts.format !== undefined : false,
    started: keep ? rt.cur!.started : false,
    completed: false,
    heardSec: keep ? rt.cur!.heardSec : 0,
    lastTime: null,
    startAt: offset,
  };
  const { cur } = rt;
  startSeek?.abort();
  const wait = startSeek = new AbortController();
  clearHandoff();
  endRamp();
  const nextIdx = nextPlayable(s.queue!.tracks, index);
  if (rt.preloaded && rt.preloaded.trackId !== s.queue!.tracks[nextIdx]?.localTrackId) { release(standby()); rt.preloaded = null; }
  djPrepare(index, true);
  set({ index, status: opts.autoplay === false ? 'paused' : 'loading', message: null, retry: null, needsTap: false, position: offset, duration: shownDuration(format, track.durationMs, Number.NaN) });
  updateMetadata(track);
  persistSoon();
  if (rt.sink) {
    rt.sink.load(track, { format, offset, autoplay: opts.autoplay !== false });
    return;
  }
  // the key armed links for the picker, and no device was chosen: the session URL again
  if (!rt.routed) rt.armed = false;
  a.playbackRate = 1;
  const g = elementGain(a);
  if (g) setGainNow(g, 1);
  // its loudness level (0 dB until the analysis is known)
  djLevels();
  djGesture();
  assignSrc(a, track.localTrackId, format, offset, () => {
    // an element keeps a second set before its metadata for the next file
    try { a.currentTime = 0; } catch { /* nothing to reset */ }
    if (format === 'original' && cur.startAt) {
      a.addEventListener('loadedmetadata', () => { try { a.currentTime = cur.startAt ?? 0; } catch { /* not seekable yet */ } }, { once: true, signal: wait.signal });
    }
    // paused from the start, or while its link was fetched: it stays so
    if (get().status !== 'paused') startPlayback(a);
  });
}

function onPlaying(a: HTMLAudioElement) {
  if (a !== el() || !rt.cur) return;
  rt.cur.lastTime = a.currentTime;
  markPlaying();
}

/** The track sounds (here or on the receiver): the first time, now playing; this device plays now. */
export function markPlaying() {
  if (!rt.cur) return;
  set({ status: 'playing', message: null, retry: null, needsTap: false });
  // a song sounds: a run of offline skips before it has ended
  endOfflineRun();
  if (!rt.cur.started) {
    rt.cur.started = true;
    sendEvent('now_playing');
  }
  // this device plays now: say so at once, so another one pauses
  if (!rt.claimed) { rt.claimed = true; persistNow({ mode: 'play' }); }
  setPlaybackState('playing');
}

function pageHidden(): boolean {
  return globalThis.document?.visibilityState === 'hidden';
}

function onPause(a: HTMLAudioElement) {
  if (a !== el() || a.ended) return;
  clearHandoff();
  const { status } = get();
  // a src change pauses too; that is a load, not the listener pausing
  if (status === 'playing' || status === 'buffering') set({ status: 'paused' });
  if (rt.cur) rt.cur.lastTime = null;
  setPlaybackState('paused');
  // paused from the lock screen or a car: the page may be frozen before a timer runs
  if (rt.claimed) { if (pageHidden()) persistNow(); else persistSoon(); }
}

function onTime(a: HTMLAudioElement) {
  if (a !== el() || !rt.cur) return;
  const now = a.currentTime;
  if (!a.paused && !a.seeking) rt.cur.heardSec += heardDelta(rt.cur.lastTime, now);
  rt.cur.lastTime = a.paused ? null : now;
  const position = shownPosition(rt.cur.base, now);
  const track = currentTrack();
  const duration = shownDuration(rt.cur.format, track?.durationMs ?? null, a.duration);
  set({ position, duration });
  tickRamp();
  // a DJ fade on its way (or the next one planned) takes the place of the handoff below
  if (rt.mix) mixTick();
  else if (!djTime(a, position, duration)) {
    if (!rt.preloaded && shouldPreload(position, duration)) preloadNext();
  }
  if (rt.preloaded && !rt.handoffTimer && !rt.mix && !rt.djFadeAhead) {
    const b = standby();
    const delay = handoffDelayMs(position, duration, !!b && b.readyState >= 3, a.paused);
    if (delay != null) {
      const from = rt.cur.trackId;
      rt.handoffTimer = setTimeout(() => {
        rt.handoffTimer = null;
        // still the same track, still playing: start the next one now
        if (rt.cur?.trackId === from && !el()?.paused) advance(true);
      }, delay);
    }
  }
  const t = Date.now();
  if (t - rt.lastPositionState > 1000) { rt.lastPositionState = t; updatePositionState(); }
  if (t - rt.lastPositionSave > POSITION_SAVE_MS) { rt.lastPositionSave = t; persistSoon(); }
}

function onDuration(a: HTMLAudioElement) {
  if (a !== el() || !rt.cur) return;
  set({ duration: shownDuration(rt.cur.format, currentTrack()?.durationMs ?? null, a.duration) });
  updatePositionState();
}

function onEnded(a: HTMLAudioElement) {
  if (a !== el() || !rt.cur) return;
  advance(false);
}

/**
 * The current track is done: at its `ended`, or (early) from the handoff
 * timer a moment before it, so the next one is already sounding when this
 * one stops.
 */
export function advance(early: boolean) {
  if (rt.sink && rt.cur) {
    rt.cur.completed = true;
    set({ position: get().duration ?? get().position });
    sendEvent('completed');
    const n = nextPlayable(get().queue?.tracks ?? [], get().index);
    if (n < 0) { set({ status: 'paused' }); setPlaybackState('paused'); return; }
    loadTrack(n);
    return;
  }
  const a = el();
  if (!a || !rt.cur) return;
  // the track ran out while the next one was already starting under it (a late timer): straight into it
  if (rt.mix && rt.mix.phase === 'preroll' && rt.mix.from === a && !rt.mix.to.paused) {
    swapToIncoming();
    finishMix();
    return;
  }
  clearHandoff();
  if (early) {
    // only straight into a loaded next track; anything else waits for `ended`
    const tracks = get().queue?.tracks ?? [];
    const n = nextPlayable(tracks, get().index);
    if (n < 0 || !rt.preloaded || rt.preloaded.trackId !== tracks[n]!.localTrackId) return;
  }
  rt.cur.completed = true;
  if (early && a.currentTime > 0) rt.cur.heardSec += heardDelta(rt.cur.lastTime, a.currentTime);
  set({ position: get().duration ?? get().position });
  sendEvent('completed');
  const s = get();
  const tracks = s.queue?.tracks ?? [];
  const next = nextPlayable(tracks, s.index);
  if (next < 0) {
    // the end of the album: rest on the last track; Play starts it over
    set({ status: 'paused' });
    setPlaybackState('paused');
    return;
  }
  // a track a DJ fade had loaded from a later second (a transcode) loads again from its start
  if (rt.preloaded && rt.preloaded.base > 0) { release(standby()); rt.preloaded = null; }
  if (rt.preloaded && rt.preloaded.trackId === tracks[next]!.localTrackId && rt.elements) {
    const p = rt.preloaded;
    rt.preloaded = null;
    const old = a;
    rt.active = 1 - rt.active;
    const b = rt.elements[rt.active]!;
    if (p.seeked) { try { b.currentTime = 0; } catch { /* plays from where it is */ } }
    b.playbackRate = 1;
    const gb = elementGain(b);
    if (gb) setGainNow(gb, 1);
    rt.generation++;
    rt.cur = { trackId: p.trackId, index: next, format: p.format, base: 0, triedFallback: false, started: false, completed: false, heardSec: 0, lastTime: null };
    const track = tracks[next]!;
    set({ index: next, status: 'loading', message: null, retry: null, position: 0, duration: shownDuration(p.format, track.durationMs, b.duration) });
    updateMetadata(track);
    persistSoon();
    djLevels();
    djPrepare(next, true);
    startPlayback(b, () => {
      // The preloaded element may not start without a tap (iOS allows play()
      // only on an element a tap started once; with the screen locked there
      // is no tap): the track loads into the element that just played.
      if (el() !== b || rt.cur?.trackId !== p.trackId) return;
      release(b);
      rt.active = 1 - rt.active;
      loadTrack(get().index);
    });
    if (early) {
      // the old track's last few milliseconds play out under the new one's start
      const src = old.getAttribute('src');
      setTimeout(() => { if (old !== el() && old.getAttribute('src') === src) release(old); }, 150);
    } else {
      release(old);
    }
    return;
  }
  loadTrack(next);
}

/** Loads the next track into the other element; `startAt` (a DJ fade): from near where it comes in. */
export function preloadNext(startAt = 0) {
  const s = get();
  const b = standby();
  if (!s.queue || !b) return;
  const next = nextPlayable(s.queue.tracks, s.index);
  if (next < 0) return;
  const track = s.queue.tracks[next]!;
  const format = chooseFormat(getPlayerQuality(), track.mime, canPlayOf(b));
  if (useLinks()) {
    // one element plays to the device: only the next track's link is made ready (once)
    if (cachedCastLink(track.localTrackId, format, getPlayerQuality().bitrate)) return;
    void fetchCastLink(track.localTrackId, format, getPlayerQuality().bitrate).catch(() => undefined);
    return;
  }
  const from = Math.max(0, startAt);
  const base = format === 'original' ? 0 : Math.floor(from);
  const p = { index: next, trackId: track.localTrackId, format, base, seeked: false };
  rt.preloaded = p;
  b.preload = 'auto';
  b.src = streamUrl(track.localTrackId, format, getPlayerQuality().bitrate, base);
  try { b.load(); } catch { /* loads on play */ }
  b.playbackRate = 1;
  // its loudness level, before any fade brings it in
  djLevels();
  if (format === 'original' && from > 0) {
    b.addEventListener('loadedmetadata', () => {
      if (rt.preloaded !== p || standby() !== b) return;
      try { b.currentTime = from; p.seeked = true; } catch { /* not seekable yet: the fade seeks */ }
    }, { once: true });
  }
}

async function onError(a: HTMLAudioElement) {
  if (a !== el()) {
    // the preload failed: drop it, the track loads normally when its turn comes
    if (a === standby()) { if (rt.mix?.to === a) cancelMix(); rt.preloaded = null; release(a); }
    return;
  }
  if (!rt.cur || !a.getAttribute('src')) return;
  const gen = rt.generation;
  const failing = rt.cur;
  const { status, problem } = await probe(a.currentSrc || a.src);
  if (gen !== rt.generation || rt.cur !== failing) return;
  const kind = classifyFailure({ probe: status, problemType: problem?.type, format: failing.format, triedFallback: failing.triedFallback });
  const s = get();
  if (kind === 'offline_skip') {
    // its music folder is offline: go on, and say once, when the run ends, how many were skipped
    markUnavailable(failing.index, 'offline');
    rt.offlinePending++;
    const tracks = get().queue?.tracks ?? [];
    const next = nextPlayable(tracks, failing.index);
    if (next >= 0) { loadTrack(next); return; }
    showError(nothingPlayableMessage({ scanRequested: false, tracks }, failing.index), 'queue');
    return;
  }
  if (kind === 'skip') {
    markUnavailable(failing.index);
    const tracks = get().queue?.tracks ?? [];
    const next = nextPlayable(tracks, failing.index);
    if (next >= 0) { loadTrack(next); return; }
    showError(nothingPlayableMessage({ scanRequested: true, tracks, scan: get().queue?.scan ?? null }), 'queue');
    return;
  }
  if (kind === 'fallback') {
    loadTrack(failing.index, { format: transcodeFormat(canPlayOf(a)), offset: s.position, keepSession: true });
    return;
  }
  showError(streamFailureText(kind, status, problem), 'stream');
}
