/**
 * Casting integration:
 *   - AirPlay / Remote Playback API: single element loading signed cast links
 *   - Google Cast SDK: external `RemoteSink` adapter feeding clock/state back
 */
import type { StreamFormat } from '@tagave/shared';
import { cachedCastLink, castSrc, fetchCastLink } from '../castLinks';
import { heardDelta, shownDuration, shownPosition, streamUrl } from '../logic';
import { getPlayerQuality } from '../quality';
import { showError } from './events';
import { setPlaybackState, updatePositionState } from './mediaSession';
import { persistSoon } from './queueSync';
import { currentTrack, el, get, POSITION_SAVE_MS, release, rt, set, standby, useLinks, type RemoteSink } from './store';
import { advance, clearHandoff, loadTrack, markPlaying, startPlayback } from './transport';

/** Sets `a`'s source for this track: the session URL, or a cast link while casting; `then` runs once it is set (at once, or when the link arrives). */
export function assignSrc(a: HTMLAudioElement, trackId: string, format: StreamFormat, offset: number, then: () => void) {
  const bitrate = getPlayerQuality().bitrate;
  if (!useLinks()) {
    a.src = streamUrl(trackId, format, bitrate, offset);
    then();
    return;
  }
  const cached = cachedCastLink(trackId, format, bitrate);
  const cachedSrc = cached ? castSrc(cached, format, offset) : null;
  if (cachedSrc) {
    a.src = cachedSrc;
    then();
    return;
  }
  const gen = rt.generation;
  void fetchCastLink(trackId, format, bitrate).then((view) => castSrc(view, format, offset), () => null).then((src) => {
    if (gen !== rt.generation || rt.cur?.trackId !== trackId) return;
    // no link (PUBLIC_URL unset, or the request failed): the session URL still plays here
    a.src = src ?? streamUrl(trackId, format, bitrate, offset);
    then();
  });
}

/**
 * AirPlay or a Remote Playback device took the elements' sound (or let it
 * go). While it is routed, one element plays everything, from cast links.
 */
export function setElementRoute(on: boolean) {
  if (rt.routed === on) return;
  if (on) rt.deckOwner?.leave(true);
  rt.routed = on;
  if (!on) rt.armed = false;
  if (on) {
    clearHandoff();
    release(standby());
    rt.preloaded = null;
    void relink();
  }
}

/** The playing track, from where it is, on a cast link; false when there is none ready. */
function moveToLink(): boolean {
  const a = el();
  const track = currentTrack();
  if (!a || !rt.cur || !track || !a.getAttribute('src')) return true;
  const position = get().position;
  const offset = Math.floor(position);
  const view = cachedCastLink(track.localTrackId, rt.cur.format, getPlayerQuality().bitrate);
  const src = view ? castSrc(view, rt.cur.format, offset) : null;
  if (!src) return false;
  if (a.getAttribute('src') === src || (rt.cur.format === 'original' && a.getAttribute('src')?.split('?')[0] === src.split('?')[0])) return true;
  const wasPlaying = !a.paused;
  rt.generation++;
  rt.cur.lastTime = null;
  if (rt.cur.format !== 'original') rt.cur.base = offset;
  a.src = src;
  if (rt.cur.format === 'original' && position > 0) {
    a.addEventListener('loadedmetadata', () => { try { a.currentTime = position; } catch { /* not seekable yet */ } }, { once: true });
  }
  if (wasPlaying) startPlayback(a);
  return true;
}

/** As moveToLink, once a link has been made. */
async function relink() {
  const track = currentTrack();
  if (!rt.cur || !track) return;
  const from = rt.cur;
  await fetchCastLink(track.localTrackId, rt.cur.format, getPlayerQuality().bitrate).catch(() => null);
  if (rt.cur === from && useLinks()) moveToLink();
}

/**
 * The cast key was pressed: the playing track moves to a cast link now (from
 * the cache: the picker must open in the same click), so the device the
 * person picks can fetch it. Without a link ready, one is made and the track
 * moves to it when it arrives.
 */
export function armCastLinks(): boolean {
  rt.deckOwner?.leave(true);
  rt.armed = true;
  if (moveToLink()) return true;
  void relink();
  return false;
}

/** The picker closed without a device: tracks load from the session URL again. */
export function disarmCastLinks() {
  if (!rt.routed) rt.armed = false;
}

/** A receiver plays from now on: the elements go quiet and the track moves there, from where it was. */
export function attachSink(next: RemoteSink) {
  // casting takes the heard deck's track from where it is
  rt.deckOwner?.leave(true);
  const s = get();
  const wasPlaying = s.status === 'playing' || s.status === 'buffering' || s.status === 'loading';
  clearHandoff();
  rt.generation++;
  release(el());
  release(standby());
  rt.preloaded = null;
  rt.sink = next;
  rt.sink.setVolume(s.volume);
  if (s.queue && s.index >= 0) loadTrack(s.index, { offset: s.position, keepSession: true, autoplay: wasPlaying });
}

/** The receiver went away (the session ended): paused here where it was; Play goes on in this browser. */
export function detachSink() {
  if (!rt.sink) return;
  rt.sink = null;
  rt.generation++;
  if (get().status !== 'idle') set({ status: 'paused' });
  setPlaybackState('paused');
}

/** The receiver's clock. */
export function sinkTime(currentTime: number, duration: number | null) {
  if (!rt.sink || !rt.cur) return;
  const playing = get().status === 'playing';
  if (playing) rt.cur.heardSec += heardDelta(rt.cur.lastTime, currentTime);
  rt.cur.lastTime = playing ? currentTime : null;
  const track = currentTrack();
  set({ position: shownPosition(rt.cur.base, currentTime), duration: shownDuration(rt.cur.format, track?.durationMs ?? null, duration ?? Number.NaN) });
  const t = Date.now();
  if (t - rt.lastPositionState > 1000) { rt.lastPositionState = t; updatePositionState(); }
  if (t - rt.lastPositionSave > POSITION_SAVE_MS) { rt.lastPositionSave = t; persistSoon(); }
}

/** The receiver plays, pauses or waits for data. */
export function sinkState(state: 'playing' | 'paused' | 'buffering') {
  if (!rt.sink || !rt.cur) return;
  if (state === 'playing') { markPlaying(); return; }
  if (state === 'buffering') { if (get().status !== 'paused') set({ status: 'buffering' }); return; }
  rt.cur.lastTime = null;
  if (get().status !== 'error') set({ status: 'paused' });
  setPlaybackState('paused');
  if (rt.claimed) persistSoon();
}

/** The receiver played the track to its end: the next one of tagave's queue goes there. */
export function sinkEnded() {
  if (rt.sink && rt.cur && !rt.cur.completed) advance(false);
}

/** The receiver could not play the track. */
export function sinkFailed(message: string) {
  if (rt.sink) showError(message, 'stream');
}

/** The volume changed on the receiver (its own remote, another phone). */
export function sinkVolume(volume: number) {
  if (rt.sink && Number.isFinite(volume)) set({ volume: Math.min(1, Math.max(0, volume)) });
}
