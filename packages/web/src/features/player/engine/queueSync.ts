/**
 * Server queue persistence & cross-device synchronization (`PUT /me/player/queue`).
 *
 * The queue follows the person across devices; any device may edit it while the
 * playing device picks up changes and plays on. Only a play action moves playback.
 */
import type { QueueStampView, QueueStateView } from '@tagave/shared';
import { api, type ApiError } from '../../../lib/api/api';
import { deviceId, randomId } from '../deviceIdentity';
import { nextPlayable } from '../logic';
import { leaveCurrent } from './events';
import { setPlaybackState, updateMetadata } from './mediaSession';
import { currentTrack, el, entry, get, initial, release, rt, set, standby, type QueueEntry } from './store';
import { clearHandoff } from './transport';

export type QueueEdit = (tracks: readonly QueueEntry[], index: number) => readonly QueueEntry[];

/**
 * How many queue changes were saved (an edit's PUT answered) or taken from
 * the server (a sync): what reads the saved queue (Mixes well leaves it out)
 * asks again. A saved place (persistNow) is not a change.
 */
let savedSeq = 0;
const savedListeners = new Set<() => void>();
export function queueSaved(): number { return savedSeq; }
export function subscribeQueueSaved(fn: () => void): () => void {
  savedListeners.add(fn);
  return () => { savedListeners.delete(fn); };
}
function announceSaved() {
  savedSeq++;
  for (const fn of savedListeners) fn();
}

/** Puts these tracks in the queue here, the playing one at `index`; what waits preloaded is dropped when it is no longer next. */
export function replaceTracks(tracks: readonly QueueEntry[], index = get().index) {
  const s = get();
  if (!s.queue) return;
  set({ queue: { ...s.queue, tracks: [...tracks] }, index });
  if (rt.deckOwner) { rt.deckOwner.queueChanged(); return; }
  const next = nextPlayable(tracks, index);
  if (rt.preloaded && rt.preloaded.trackId !== tracks[next]?.localTrackId) {
    clearHandoff();
    release(standby());
    rt.preloaded = null;
  }
}

/**
 * A change to the queue (Play next, Add to queue, reorder, remove, clear).
 * It is the person's queue, whichever device they change it on: the device
 * that plays keeps playing and picks the change up; this device takes
 * nothing over. Made from an older copy (the queue moved on elsewhere), it
 * is made again on the latest one.
 */
export function editQueue(edit: QueueEdit) {
  const s = get();
  if (!s.queue) return;
  const tracks = edit(s.queue.tracks, s.index);
  if (tracks === s.queue.tracks) return;
  replaceTracks(tracks);
  void sendEdit(edit, 2);
}

async function sendEdit(edit: QueueEdit, retries: number): Promise<void> {
  if (rt.persistTimer) clearTimeout(rt.persistTimer);
  rt.persistTimer = null;
  const body = snapshot();
  if (!body || typeof fetch === 'undefined') return;
  try {
    const r = await api.put<{ updatedAt: string; revision: number }>('/me/player/queue', { ...body, mode: rt.claimed ? 'save' : 'edit', revision: rt.revision });
    if (r?.revision) rt.revision = r.revision;
    announceSaved();
  } catch (err) {
    if ((err as ApiError)?.status !== 409 || retries <= 0) return;
    // the queue changed elsewhere (or another device plays now): follow it, then make the change again
    await syncQueue();
    const s = get();
    if (!s.queue) return;
    const tracks = edit(s.queue.tracks, s.index);
    if (tracks !== s.queue.tracks) replaceTracks(tracks);
    await sendEdit(edit, retries - 1);
  }
}

export function snapshot() {
  const s = get();
  if (!s.queue || s.queue.tracks.length === 0) return null;
  return {
    items: s.queue.tracks.map((t) => ({ id: t.localTrackId, origin: t.origin })),
    context: s.queue.context,
    index: s.index,
    positionMs: Math.max(0, Math.round((s.position || 0) * 1000)),
    deviceId: deviceId(),
  };
}

/**
 * The device that plays writes its place and track (mode save), or takes
 * playback (mode play: it just started playing). Fire and forget; refused
 * (409), it follows the server: another device plays now (it pauses), or the
 * queue changed elsewhere (it takes the change and plays on).
 */
export function persistNow(opts: { keepalive?: boolean; mode?: 'play' | 'save' } = {}): Promise<void> {
  if (rt.persistTimer) clearTimeout(rt.persistTimer);
  rt.persistTimer = null;
  const snap = snapshot();
  if (!snap || typeof fetch === 'undefined') return Promise.resolve();
  const body = { ...snap, mode: opts.mode ?? 'save', ...(rt.revision ? { revision: rt.revision } : {}) };
  if (opts.keepalive) {
    try {
      void fetch('/api/v1/me/player/queue', { method: 'PUT', body: JSON.stringify(body), keepalive: true, credentials: 'include', headers: { 'Content-Type': 'application/json' } }).catch(() => undefined);
    } catch { /* dropped */ }
    return Promise.resolve();
  }
  const sent = api.put<{ updatedAt: string; revision: number }>('/me/player/queue', body).then(
    (r) => { if (r?.revision && r.revision > rt.revision) rt.revision = r.revision; },
    (err: ApiError) => { if (err?.status === 409) void syncQueue(); },
  );
  if (body.mode === 'play') {
    rt.plays++;
    // a claim on its way: what the other devices did meanwhile is read once it is in (syncQueue)
    const mine = sent.finally(() => { if (rt.claiming === mine) rt.claiming = null; });
    rt.claiming = mine;
    return mine;
  }
  return sent;
}

/** The device that plays writes its place a moment after a change (they come in bursts). Other devices write only edits. */
export function persistSoon() {
  if (!get().queue || !rt.claimed) return;
  if (rt.persistTimer) clearTimeout(rt.persistTimer);
  rt.persistTimer = setTimeout(() => persistNow(), 800);
}

/**
 * The page goes to the background (the phone locked, another app in front):
 * the place is written now, as a phone may freeze or end a hidden page
 * without a pagehide. While it plays hidden, timeupdate keeps saving it
 * every POSITION_SAVE_MS.
 */
export function persistOnHide() {
  if (get().queue && rt.claimed) persistNow();
}

/** Leaving the page: the place it stopped is written while the page can still send. */
export function persistOnLeave() {
  if (get().queue && rt.claimed) persistNow({ keepalive: true });
}

/** Drops the audio loaded here (another device plays the queue now). */
export function unload() {
  rt.deckOwner?.leave(false);
  try { rt.sink?.pause(); } catch { /* the session is gone already */ }
  clearHandoff();
  leaveCurrent();
  rt.generation++;
  release(el());
  release(standby());
  rt.preloaded = null;
  if (rt.persistTimer) clearTimeout(rt.persistTimer);
  rt.persistTimer = null;
}

/** The server's queue, paused where it is: a device that does not play. */
export function adopt(view: QueueStateView) {
  rt.revision = view.revision;
  const tracks = view.items.map((t) => entry(t, t.origin));
  if (tracks.length === 0) {
    set({ ...initial, volume: get().volume, remoteDeviceId: get().remoteDeviceId });
    return;
  }
  const index = Math.min(Math.max(view.index, 0), tracks.length - 1);
  const t = tracks[index]!;
  if (rt.remoteCtl) {
    // showing another device: its play state and place come with its own state, not from here
    set({ queue: { context: view.context, tracks, scanRequested: false, scan: null }, queueId: get().queueId ?? randomId(), index, message: null, retry: null, loadingAlbumId: null, duration: t.durationMs ? t.durationMs / 1000 : null });
    return;
  }
  set({
    queue: { context: view.context, tracks, scanRequested: false, scan: null },
    queueId: get().queueId ?? randomId(),
    index,
    status: 'paused',
    message: null,
    retry: null,
    loadingAlbumId: null,
    position: view.positionMs / 1000,
    duration: t.durationMs ? t.durationMs / 1000 : null,
  });
  updateMetadata(t);
  setPlaybackState('paused');
}

/**
 * The device that plays takes a change made on another device: the new
 * tracks around the one playing, which plays on. When the playing track is
 * not in it any more, this device's own queue stays (its next save wins).
 */
function merge(view: QueueStateView) {
  rt.revision = view.revision;
  const cur = currentTrack();
  const tracks = view.items.map((t) => entry(t, t.origin));
  if (!cur) { adopt(view); return; }
  let index = view.index;
  if (tracks[index]?.localTrackId !== cur.localTrackId) {
    const near = tracks.map((t, i) => (t.localTrackId === cur.localTrackId ? i : -1)).filter((i) => i >= 0)
      .sort((a, b) => Math.abs(a - view.index) - Math.abs(b - view.index));
    index = near[0] ?? -1;
  }
  if (index < 0) return;
  const s = get();
  set({ queue: { ...(s.queue ?? { scanRequested: false, scan: null }), context: view.context, tracks } });
  replaceTracks(tracks, index);
}

/** On opening tagave: the person's queue as they left it, paused where it stopped. Nothing when this device already has one. */
export async function restoreQueue(): Promise<void> {
  if (get().queue) return;
  try {
    const view = await api.get<QueueStateView>('/me/player/queue');
    if (get().queue) return;
    adopt(view);
  } catch { /* nothing to restore */ }
}

/**
 * Follows changes made on the person's other devices (on focus, every so
 * often, and after a refused write):
 *   another device pressed play      this one pauses and shows the queue there
 *   another device changed the queue the one that plays plays on with the change;
 *                                    one that does not play shows it
 * Resolves to what happened.
 */
export async function syncQueue(): Promise<'none' | 'taken' | 'merged' | 'adopted'> {
  // this device's own claim first: the server decides by arrival, and its answer says which came last
  if (rt.claiming) await rt.claiming;
  let stamp: QueueStampView;
  try { stamp = await api.get<QueueStampView>('/me/player/queue/stamp'); } catch { return 'none'; }
  if (!stamp || stamp.revision <= rt.revision) return 'none';
  let view: QueueStateView;
  try { view = await api.get<QueueStateView>('/me/player/queue'); } catch { return 'none'; }
  if (view.revision <= rt.revision) return 'none';
  const mine = view.deviceId === deviceId();
  if (rt.claimed && !mine) {
    // another device plays now: stop here, show the queue as it is there
    rt.claimed = false;
    unload();
    adopt(view);
    announceSaved();
    return 'taken';
  }
  if (rt.claimed) {
    merge(view);
    announceSaved();
    return 'merged';
  }
  if (rt.remoteCtl) {
    adopt(view);
    announceSaved();
    return 'adopted';
  }
  const s = get().status;
  if (s === 'playing' || s === 'buffering' || s === 'loading') {
    // playing here without having said so yet: the change joins what plays
    merge(view);
    announceSaved();
    return 'merged';
  }
  unload();
  adopt(view);
  announceSaved();
  return 'adopted';
}
