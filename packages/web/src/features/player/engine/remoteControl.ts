/**
 * Multi-device remote playback control (player/devices.ts):
 * mirroring another playing device, holding optimistic local control states,
 * handoff, takeover, and claiming playback back on this device.
 */
import type { QueueStateView } from '@tagave/shared';
import { api } from '../../../lib/api/api';
import { deviceId, randomId } from '../deviceIdentity';
import { setPlaybackState } from './mediaSession';
import { adopt, persistNow, unload } from './queueSync';
import { get, rt, set, type PlayerState, type PlayerStatus, type QueueEntry, type RemoteControl, type RemoteState } from './store';
import { loadTrack } from './transport';

const HOLD_MS = 1500;

export function hold(what: keyof typeof rt.held) {
  rt.held[what] = Date.now() + HOLD_MS;
}

const isHeld = (what: keyof typeof rt.held) => Date.now() < rt.held[what];

/**
 * Another device plays (`remoteId`): this one shows it, and play, pause,
 * next, previous, seek, volume and a queue row go there through `control`.
 * Null: this device is on its own again.
 */
export function setRemoteControl(control: RemoteControl | null, remoteId: string | null = null) {
  if (control) {
    if (!rt.remoteCtl) rt.localVolume = get().volume;
    rt.remoteCtl = control;
    if (get().remoteDeviceId !== remoteId) set({ remoteDeviceId: remoteId });
    return;
  }
  leaveRemote();
}

export function leaveRemote() {
  if (!rt.remoteCtl && !get().remoteDeviceId) return;
  rt.remoteCtl = null;
  const volume = rt.localVolume ?? get().volume;
  rt.localVolume = null;
  for (const a of rt.elements ?? []) a.volume = volume;
  set({ remoteDeviceId: null, volume });
}

/** Whether this device shows another one. */
export function isRemote(): boolean {
  return rt.remoteCtl !== null;
}

/** Whether this device plays the queue, or has audio of its own loaded (it pressed play since it last followed another). */
export function playsHere(): boolean {
  return rt.claimed || rt.cur !== null;
}

/** How many plays were started on this device (a newer one ends a handoff being read). */
export function playsStarted(): number {
  return rt.plays;
}

/** The queue revision this device has (0: none). */
export function queueRevision(): number {
  return rt.revision;
}

/** The queue entry nearest `index` that holds `trackId` (the entry itself when it does), or -1. */
function entryOf(tracks: readonly QueueEntry[], index: number, trackId: string | null): number {
  if (!trackId) return index >= 0 && index < tracks.length ? index : -1;
  if (tracks[index]?.localTrackId === trackId) return index;
  const near = tracks.map((t, i) => (t.localTrackId === trackId ? i : -1)).filter((i) => i >= 0)
    .sort((a, b) => Math.abs(a - index) - Math.abs(b - index));
  return near[0] ?? -1;
}

/**
 * Shows the other device's state. Returns false when its track is not in
 * the queue this device has (the caller follows the queue then).
 */
export function mirrorRemote(m: RemoteState): boolean {
  if (!rt.remoteCtl) return true;
  const s = get();
  const tracks = s.queue?.tracks ?? [];
  const index = entryOf(tracks, m.index, m.trackId);
  if (index < 0) return false;
  const patch: Partial<PlayerState> = {};
  if (index !== s.index) {
    patch.index = index;
    rt.held.position = 0;
  }
  if (!isHeld('status')) {
    const status: PlayerStatus = m.playing ? 'playing' : 'paused';
    if (status !== s.status) patch.status = status;
  }
  if (!isHeld('position')) patch.position = m.position;
  const ms = m.durationMs ?? tracks[index]?.durationMs ?? null;
  const duration = ms ? ms / 1000 : null;
  if (duration !== s.duration) patch.duration = duration;
  if (!isHeld('volume') && Math.abs(m.volume - s.volume) > 0.004) patch.volume = m.volume;
  if (s.message || s.retry) { patch.message = null; patch.retry = null; }
  if (s.needsTap) patch.needsTap = false;
  set(patch);
  return true;
}

/**
 * The device that played went away (no heartbeat): this one is on its own,
 * paused where that one was last heard of. Play plays here from there.
 */
export function restAt(m: RemoteState) {
  leaveRemote();
  if (playsHere()) return;
  const s = get();
  const tracks = s.queue?.tracks ?? [];
  const at = entryOf(tracks, m.index, m.trackId);
  const index = at >= 0 ? at : s.index;
  if (index < 0) return;
  const ms = tracks[index]?.durationMs ?? null;
  set({ index, position: m.position, status: 'paused', duration: ms ? ms / 1000 : s.duration });
  setPlaybackState('paused');
}

/** Runs another device's command: not a play pressed here (rt.plays), so a handoff being read stands. */
export function asCommand(run: () => void): void {
  const { plays } = rt;
  run();
  rt.plays = plays;
}

/**
 * Playback was handed here (another device chose this one): the queue as it
 * is now, from the entry and second it was at, playing. This device plays
 * from now on, even when the browser waits for a tap first ("Tap to play
 * here").
 *
 * With `revision` (the server's handoff) the queue already names this device:
 * it saves on that revision and claims nothing. When another device played
 * since, or this one did, the handoff is superseded and changes nothing. So
 * is any handoff once a newer one arrived, whichever queue is read first.
 *
 * Resolves to whether this device has the queue handed over (or one handed
 * over later), and no play pressed here came in between.
 */
export async function takeOver(index: number, positionSec: number, opts: { autoplay?: boolean; revision?: number | undefined } = {}): Promise<boolean> {
  const { revision } = opts;
  const { plays } = rt;
  const turn = ++rt.handoffs;
  // this device's own claim first, so its revision is known
  if (revision !== undefined && rt.claiming) await rt.claiming;
  if (revision === undefined) leaveRemote();
  let view: QueueStateView | null = null;
  try { view = await api.get<QueueStateView>('/me/player/queue'); } catch { /* the copy here, then */ }
  if (rt.handoffs !== turn) return false;
  let at = { index, positionSec };
  if (revision !== undefined) {
    // unread, the copy here is not the queue handed over
    if (!view || view.deviceId !== deviceId()) return false;
    if (view.revision !== revision && rt.claimed && rt.revision === view.revision) return rt.plays === plays;
    // a play pressed here while the queue was read is the newer one
    if (rt.plays !== plays) return false;
    // the place as the server resolves it now: tracks may have left since the command
    at = { index: view.index, positionSec: view.positionMs / 1000 };
    leaveRemote();
  }
  if (view) {
    rt.claimed = false;
    unload();
    adopt(view);
  }
  const tracks = get().queue?.tracks ?? [];
  if (tracks.length === 0) return false;
  const i = Math.min(Math.max(at.index, 0), tracks.length - 1);
  if (!get().queueId) set({ queueId: randomId() });
  const autoplay = opts.autoplay !== false;
  loadTrack(i, { offset: at.positionSec, autoplay });
  if (!autoplay) set({ needsTap: true });
  rt.claimed = true;
  // a save is refused (409) once another device plays, and this one then goes quiet
  void persistNow({ mode: revision === undefined ? 'play' : 'save' });
  return true;
}

/**
 * Hands playback to another device: its place is written first (the other
 * device reads it from the server), then this one goes quiet. Resolves to
 * where it was, or null when nothing was loaded.
 */
export async function handOff(): Promise<{ index: number; position: number } | null> {
  const s = get();
  if (!s.queue || s.index < 0) return null;
  const at = { index: s.index, position: s.position };
  if (rt.claimed) await persistNow();
  rt.claimed = false;
  unload();
  if (get().status !== 'idle') set({ status: 'paused' });
  setPlaybackState('paused');
  return at;
}

/** "This device": playback comes here, from where the other device is now. */
export function playHere() {
  const s = get();
  leaveRemote();
  if (!s.queue || s.index < 0) return;
  loadTrack(s.index, { offset: s.position });
  rt.claimed = true;
  void persistNow({ mode: 'play' });
}
