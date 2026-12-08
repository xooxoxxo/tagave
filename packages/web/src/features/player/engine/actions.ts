/**
 * High-level playback & queue actions exposed to UI components and Media Session.
 */
import type { PlayerQueueView, QueueContext, QueueTrack } from '@tagave/shared';
import { api, type ApiError } from '../../../lib/api/api';
import { randomId } from '../deviceIdentity';
import {
  FAILURE_TEXT,
  clearQueued,
  insertQueued,
  moveUpcoming,
  nextPlayable,
  nothingPlayableMessage,
  previousAction,
  queueOrder,
  removeUpcoming,
  seekPlan,
  shuffleTracks,
  startContext,
  startIndex,
} from '../logic';
import { assignSrc } from './castSink';
import { cancelMix, djGesture, endRamp } from './djMix';
import { dropOfflineRun, leaveCurrent, showError } from './events';
import { clearMediaSession, updatePositionState } from './mediaSession';
import { editQueue } from './queueSync';
import { hold } from './remoteControl';
import {
  albumEntries,
  currentTrack,
  el,
  entry,
  get,
  initial,
  release,
  rt,
  set,
  standby,
  type AlbumRef,
  type PlayerQueue,
  type QueueEntry,
  type QueueSource,
} from './store';
import { clearHandoff, ensureElements, loadTrack, startPlayback } from './transport';

/** Stops what is loaded, before a new album or playlist starts. */
function resetForNew(): number {
  rt.plays++;
  ensureElements();
  clearHandoff();
  leaveCurrent();
  rt.generation++;
  release(el());
  release(standby());
  rt.preloaded = null;
  return rt.generation;
}

/** Starts `fresh` at its playable track `start` (or shows why nothing plays), keeping the upcoming tracks added by hand. */
function begin(fresh: QueueEntry[], start: number, context: QueueContext | null, extra: Pick<PlayerQueue, 'scanRequested' | 'scan'>, failure: () => string) {
  const old = get();
  const { tracks, index } = startContext(old.queue?.tracks ?? [], old.index, fresh, start);
  set({ queue: { context, tracks, ...extra }, loadingAlbumId: null, index: index < 0 ? -1 : index });
  if (index < 0) {
    showError(failure(), 'queue');
    return;
  }
  loadTrack(index);
}

/**
 * "Play" (the whole album), "Play from here" (startTrackId) or Shuffle (the
 * album in a random order, drawn once: the queue view shows that order).
 * Listens do not depend on the order: the server counts the album's distinct
 * tracks heard within six hours (playerPlays.ts deriveListens).
 */
export async function playAlbum(album: AlbumRef, startTrackId: string | null = null, opts: { shuffle?: boolean } = {}): Promise<void> {
  const shuffle = !!opts.shuffle && !startTrackId;
  rt.lastRequest = { kind: 'album', album, startTrackId, shuffle };
  const gen = resetForNew();
  const keep = get().queue;
  set({ loadingAlbumId: album.albumId, queueId: randomId(), status: 'loading', message: null, retry: null, position: 0, duration: null });
  let view: PlayerQueueView;
  try {
    view = await api.get<PlayerQueueView>(`/player/albums/${encodeURIComponent(album.albumId)}/queue`);
  } catch (err) {
    if (gen !== rt.generation) return;
    const status = (err as ApiError)?.status;
    set({ loadingAlbumId: null, queue: keep ?? { context: { kind: 'album', id: album.albumId, name: album.title }, tracks: [], scanRequested: false } });
    dropOfflineRun();
    showError(status === 404 ? 'The player is not set up.' : status ? 'tagave could not load this album’s tracks. Try again.' : FAILURE_TEXT.network, 'queue');
    return;
  }
  if (gen !== rt.generation) return;
  // a new album: its run of offline songs starts with the ones its queue left out
  rt.offlinePending = view.skippedOffline ?? 0;
  const fresh = queueOrder(albumEntries(view, 'context', album.coverUrl), { shuffle });
  const start = startIndex(fresh, startTrackId);
  begin(fresh, start, { kind: 'album', id: album.albumId, name: view.album }, { scanRequested: view.scanRequested, scan: view.scan ?? null },
    () => nothingPlayableMessage({ ...view, tracks: fresh }, startTrackId ? fresh.findIndex((t) => t.localTrackId === startTrackId) : 0));
}

/** Tracks by id, as the queue plays them (any albums, in the order asked). */
export async function fetchQueueTracks(ids: readonly string[]): Promise<QueueTrack[]> {
  if (ids.length === 0) return [];
  return (await api.post<{ tracks: QueueTrack[] }>('/player/tracks', { ids })).tracks;
}

/** An album's tracks, as the queue plays them. */
async function albumTracks(albumId: string): Promise<QueueEntry[]> {
  const view = await api.get<PlayerQueueView>(`/player/albums/${encodeURIComponent(albumId)}/queue`);
  return albumEntries(view, 'queued');
}

/** A playlist (or any list of tracks): Play from a track, or Shuffle (its own order is not disc and track order, so only the shuffle applies). */
export async function playTracks(ids: readonly string[], context: QueueContext, opts: { startTrackId?: string | null; shuffle?: boolean } = {}): Promise<void> {
  const shuffle = !!opts.shuffle && !opts.startTrackId;
  rt.lastRequest = { kind: 'tracks', ids: [...ids], context, startTrackId: opts.startTrackId ?? null, shuffle };
  const gen = resetForNew();
  set({ loadingAlbumId: null, queueId: randomId(), status: 'loading', message: null, retry: null, position: 0, duration: null });
  let tracks: QueueTrack[];
  try {
    tracks = await fetchQueueTracks(ids);
  } catch (err) {
    if (gen !== rt.generation) return;
    const status = (err as ApiError)?.status;
    showError(status === 404 ? 'The player is not set up.' : status ? 'tagave could not load these tracks. Try again.' : FAILURE_TEXT.network, 'queue');
    return;
  }
  if (gen !== rt.generation) return;
  rt.offlinePending = 0;
  const listed = tracks.map((t) => entry(t, 'context'));
  const fresh = shuffle ? shuffleTracks(listed) : listed;
  const start = startIndex(fresh, opts.startTrackId ?? null);
  begin(fresh, start, context, { scanRequested: false, scan: null }, () => nothingPlayableMessage({ tracks: fresh, scanRequested: false }));
}

/** Play already-resolved QueueTracks immediately (e.g. from /albums/queue or /saved-views/:id/queue). */
export function playResolvedTracks(tracks: readonly QueueTrack[], context: QueueContext): void {
  rt.lastRequest = { kind: 'tracks', ids: tracks.map((t) => t.localTrackId), context, startTrackId: null, shuffle: false };
  resetForNew();
  set({ loadingAlbumId: null, queueId: randomId(), status: 'loading', message: null, retry: null, position: 0, duration: null });
  rt.offlinePending = 0;
  const fresh = tracks.map((t) => entry(t, 'context'));
  const start = startIndex(fresh, null);
  begin(fresh, start, context, { scanRequested: false, scan: null }, () => nothingPlayableMessage({ tracks: fresh, scanRequested: false }));
}

/** An upcoming entry by its track: at the same place after the playing one, else its first copy after it. */
function anchorIndex(tracks: readonly QueueTrack[], index: number, anchor: { trackId: string; offset: number }): number {
  const same = tracks[index + anchor.offset];
  if (same?.localTrackId === anchor.trackId) return index + anchor.offset;
  return tracks.findIndex((t, i) => i > index && t.localTrackId === anchor.trackId);
}

/**
 * Enqueue already-resolved QueueTracks right after the playing track or at
 * the end of the queue; with `after` (an upcoming entry's uid, the DJ
 * view's deck that plays next), right after that entry. One queue edit.
 * The entry is found again by its track and its place after the playing
 * one, so an edit made again on a synced queue (a 409: new uids) still
 * lands after it.
 */
export function enqueueResolvedTracks(tracks: readonly QueueTrack[], where: 'next' | 'end', after?: string): number {
  const added = tracks.map((t) => entry(t, 'queued'));
  if (added.length === 0) return 0;
  const s = get();
  if (!s.queue || s.queue.tracks.length === 0 || s.index < 0) {
    resetForNew();
    set({ queueId: randomId(), status: 'loading' });
    begin(added, startIndex(added, null), null, { scanRequested: false, scan: null }, () => nothingPlayableMessage({ tracks: added, scanRequested: false }));
    return added.length;
  }
  const ai = after ? s.queue.tracks.findIndex((t) => t.uid === after) : -1;
  const anchor = ai > s.index ? { trackId: s.queue.tracks[ai]!.localTrackId, offset: ai - s.index } : null;
  editQueue((current, index) => {
    const at = anchor ? anchorIndex(current, index, anchor) : -1;
    return at > index ? [...current.slice(0, at + 1), ...added, ...current.slice(at + 1)] : insertQueued(current, index, added, where);
  });
  return added.length;
}

/**
 * Play next (right after the playing track) or Add to queue (after the
 * other tracks added by hand). With nothing playing, they start playing.
 * Resolves to how many tracks went in.
 */
export async function enqueue(source: QueueSource, where: 'next' | 'end'): Promise<number> {
  const added = 'albumId' in source ? await albumTracks(source.albumId) : (await fetchQueueTracks(source.trackIds)).map((t) => entry(t, 'queued'));
  if (added.length === 0) return 0;
  const s = get();
  if (!s.queue || s.queue.tracks.length === 0 || s.index < 0) {
    resetForNew();
    set({ queueId: randomId(), status: 'loading' });
    begin(added, startIndex(added, null), null, { scanRequested: false, scan: null }, () => nothingPlayableMessage({ tracks: added, scanRequested: false }));
    return added.length;
  }
  editQueue((tracks, index) => insertQueued(tracks, index, added, where));
  return added.length;
}

/** Plays the queue's entry `uid` now (a row in the queue view). */
export function playEntry(uid: string) {
  const i = get().queue?.tracks.findIndex((t) => t.uid === uid) ?? -1;
  if (i >= 0) playAt(i);
}

/** Shuffle: the whole album in a random order. */
export function shuffleAlbum(album: AlbumRef): Promise<void> {
  return playAlbum(album, null, { shuffle: true });
}

export function play() {
  const s = get();
  if (rt.remoteCtl) {
    if (!s.queue && !s.remoteDeviceId) return;
    hold('status');
    rt.remoteCtl.send('play');
    set({ status: 'playing' });
    return;
  }
  if (rt.deckOwner) { if (rt.deckOwner.play()) rt.plays++; return; }
  ensureElements();
  const a = el();
  if (!s.queue || !a) return;
  // a play gesture: the DJ graph may start (or resume after a call or the lock screen)
  djGesture();
  if (s.status === 'error') { retry(); return; }
  if (rt.sink) {
    if (!rt.cur) { if (s.index >= 0) { rt.plays++; loadTrack(s.index, { offset: s.position }); } return; }
    if (rt.cur.completed) {
      // the queue played out on the receiver: start it over
      const first = startIndex(s.queue.tracks, null);
      if (first >= 0) { rt.plays++; leaveCurrent(); loadTrack(first); }
      return;
    }
    rt.plays++;
    set({ status: 'buffering' });
    rt.sink.play();
    return;
  }
  // nothing loaded yet (a queue taken over from the server): from where it stopped
  if (!rt.cur || !a.getAttribute('src')) { if (s.index >= 0) { rt.plays++; loadTrack(s.index, { offset: s.position }); } return; }
  if (a.ended) {
    // the album finished: start it over
    const first = startIndex(s.queue.tracks, null);
    if (first >= 0) { rt.plays++; leaveCurrent(); loadTrack(first); }
    return;
  }
  rt.plays++;
  set({ status: a.readyState >= 3 ? 'playing' : 'buffering' });
  startPlayback(a);
}

export function pause() {
  if (rt.remoteCtl) {
    hold('status');
    rt.remoteCtl.send('pause');
    if (get().status !== 'idle') set({ status: 'paused' });
    return;
  }
  if (rt.deckOwner) { rt.deckOwner.pause(); return; }
  if (rt.sink) {
    rt.sink.pause();
    if (get().status !== 'error' && get().status !== 'idle') set({ status: 'paused' });
    return;
  }
  const a = el();
  if (!a) return;
  cancelMix();
  a.pause();
  if (get().status !== 'error' && get().status !== 'idle') set({ status: 'paused' });
}

export function toggle() {
  const { status } = get();
  if (status === 'playing' || status === 'buffering' || status === 'loading') pause();
  else play();
}

export function next() {
  const s = get();
  if (rt.remoteCtl) { rt.remoteCtl.send('next'); return; }
  if (rt.deckOwner) { if (rt.deckOwner.next()) rt.plays++; return; }
  if (!s.queue) return;
  const n = nextPlayable(s.queue.tracks, s.index);
  if (n < 0) return;
  rt.plays++;
  leaveCurrent();
  loadTrack(n);
}

export function previous() {
  const s = get();
  if (rt.remoteCtl) { rt.remoteCtl.send('previous'); return; }
  if (rt.deckOwner) { if (rt.deckOwner.previous()) rt.plays++; return; }
  if (!s.queue || s.index < 0) return;
  const action = previousAction(s.queue.tracks, s.index, s.position);
  if (action.kind === 'restart') {
    if (rt.cur) rt.plays++;
    seek(0);
    if (s.status === 'paused') play();
    return;
  }
  rt.plays++;
  leaveCurrent();
  loadTrack(action.index);
}

/** Jumps to `sec` in the current track (a reload from that second for a transcode). */
export function seek(sec: number) {
  if (rt.remoteCtl) {
    const at = Math.max(0, sec);
    hold('position');
    rt.remoteCtl.send('seek', { value: at });
    set({ position: at });
    return;
  }
  if (rt.deckOwner) { rt.deckOwner.seek(sec); return; }
  const a = el();
  const s = get();
  if (!a || !rt.cur) return;
  const plan = seekPlan(rt.cur.format, sec, s.duration);
  rt.cur.lastTime = null;
  clearHandoff();
  endRamp();
  if (rt.sink) {
    if (plan.kind === 'native') {
      rt.sink.seek(plan.time);
      set({ position: plan.time });
    } else {
      const track = currentTrack();
      if (!track) return;
      rt.cur.base = plan.offset;
      set({ position: plan.offset });
      rt.sink.load(track, { format: rt.cur.format, offset: plan.offset, autoplay: s.status !== 'paused' });
    }
    updatePositionState();
    return;
  }
  if (plan.kind === 'native') {
    rt.cur.startAt = plan.time;
    try { a.currentTime = plan.time; } catch { /* not seekable yet */ }
    set({ position: plan.time });
  } else {
    const track = currentTrack();
    if (!track) return;
    const wasPaused = a.paused && s.status !== 'loading' && s.status !== 'buffering';
    rt.generation++;
    rt.cur.base = plan.offset;
    // still loading: the old track's late `pause` event is not the listener pausing (onPause)
    set({ position: plan.offset, status: wasPaused ? 'paused' : s.status === 'loading' ? 'loading' : 'buffering' });
    assignSrc(a, track.localTrackId, rt.cur.format, plan.offset, () => { if (get().status !== 'paused') startPlayback(a); });
  }
  updatePositionState();
}

export function setVolume(v: number) {
  const volume = Math.min(1, Math.max(0, v));
  set({ volume });
  if (rt.remoteCtl) {
    hold('volume');
    rt.remoteCtl.send('volume', { value: volume });
    return;
  }
  if (rt.sink) { rt.sink.setVolume(volume); return; }
  for (const a of rt.elements ?? []) a.volume = volume;
}

/** Retry after an error: the same track from where it stopped, or the album's queue again. */
export function retry() {
  const s = get();
  if (s.retry === 'queue' && rt.lastRequest) {
    const r = rt.lastRequest;
    if (r.kind === 'album') void playAlbum(r.album, r.startTrackId, { shuffle: r.shuffle });
    else void playTracks(r.ids, r.context, { startTrackId: r.startTrackId, shuffle: r.shuffle });
    return;
  }
  if (!s.queue || s.index < 0) return;
  rt.plays++;
  loadTrack(s.index, { offset: s.position, keepSession: true, ...(rt.cur?.format && rt.cur.triedFallback ? { format: rt.cur.format } : {}) });
}

/** Plays the queue's track `index` now (a row in the queue view). */
export function playAt(index: number) {
  const s = get();
  if (rt.remoteCtl) {
    if (s.queue?.tracks[index]?.available) rt.remoteCtl.send('index', { index });
    return;
  }
  const track = s.queue?.tracks[index];
  if (!track || !track.available || index === s.index) return;
  if (rt.deckOwner) { rt.deckOwner.playAt(index); return; }
  rt.plays++;
  leaveCurrent();
  loadTrack(index);
}

/** Moves an upcoming track to another upcoming place. */
export function moveInQueue(from: number, to: number) {
  editQueue((tracks, index) => moveUpcoming(tracks, index, from, to));
}

/** Takes an upcoming track out of the queue. */
export function removeFromQueue(at: number) {
  editQueue((tracks, index) => removeUpcoming(tracks, index, at));
}

/** Clear: the upcoming tracks added by hand go. */
export function clearQueue() {
  dropOfflineRun();
  editQueue((tracks, index) => clearQueued(tracks, index));
}

/**
 * Stops and clears the queue. `forget` (the bar's close) also forgets it on
 * the server; Stop from a media key, signing out or the player going away
 * leave the person's queue there for their next visit.
 */
export function stop(opts: { forget?: boolean } = {}) {
  rt.deckOwner?.leave(false);
  dropOfflineRun();
  // the receiver stops too; the cast session stays, for the next Play
  try { rt.sink?.stop(); } catch { /* the session is gone already */ }
  clearHandoff();
  leaveCurrent();
  rt.generation++;
  release(el());
  release(standby());
  rt.preloaded = null;
  rt.lastRequest = null;
  if (rt.persistTimer) clearTimeout(rt.persistTimer);
  rt.persistTimer = null;
  rt.claimed = false;
  rt.remoteCtl = null;
  if (opts.forget) {
    rt.revision = 0;
    void api.delete('/me/player/queue').catch(() => undefined);
  }
  set({ ...initial, volume: get().volume });
  clearMediaSession();
}
