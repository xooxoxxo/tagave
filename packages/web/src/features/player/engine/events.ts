/**
 * Play event reporting, stream failure probing, and offline-skip tracking.
 */
import type { PlayEventKind } from '@tagave/shared';
import { setPlaybackState } from './mediaSession';
import { el, get, rt, set, type PlayerState } from './store';

/** A one-byte request to the stream URL: its status tells a 409 or 429 from a decode failure. */
export async function probe(url: string): Promise<{ status: number | null; problem?: { type?: string; title?: string; instance?: string } }> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeout = setTimeout(() => ctrl?.abort(), 6000);
  try {
    const res = await fetch(url, { credentials: 'include', headers: { Range: 'bytes=0-0' }, ...(ctrl ? { signal: ctrl.signal } : {}) });
    if (!res.ok && (res.headers.get('content-type') ?? '').includes('json')) {
      const problem = await res.json().catch(() => undefined);
      return { status: res.status, problem };
    }
    void res.body?.cancel().catch(() => undefined);
    return { status: res.status };
  } catch {
    return { status: null };
  } finally {
    clearTimeout(timeout);
    ctrl?.abort();
  }
}

export function markUnavailable(index: number, reason: 'not_scanned' | 'offline' = 'not_scanned') {
  const q = get().queue;
  if (!q) return;
  const tracks = q.tracks.map((t, i) => (i === index ? { ...t, available: false, reason: t.reason ?? reason } : t));
  set({ queue: { ...q, tracks } });
}

/** A run of offline skips ends with a song playing: the bar says how many were skipped, once. */
export function endOfflineRun() {
  if (rt.offlinePending <= 0) return;
  set({ offlineSkips: { id: ++rt.offlineRunSeq, count: rt.offlinePending } });
  rt.offlinePending = 0;
}

/** The skipped songs are not worth a word any more (nothing plays after them, or the queue went): forget the count. */
export function dropOfflineRun() {
  rt.offlinePending = 0;
}

/** The bar's error. A run of offline skips that ends here gets no toast: the error already says why nothing plays. */
export function showError(message: string, retry: PlayerState['retry']) {
  dropOfflineRun();
  try { el()?.pause(); } catch { /* already stopped */ }
  set({ status: 'error', message, retry, loadingAlbumId: null });
  setPlaybackState('paused');
}

/** The bar has shown the toast for `offlineSkips`: it is not shown again (a remount, the player coming back). */
export function clearOfflineSkips() {
  if (get().offlineSkips) set({ offlineSkips: null });
}

const MAX_MS = 24 * 3600_000;
const clampMs = (sec: number) => Math.min(MAX_MS, Math.max(0, Math.round(sec * 1000)));

/** Fire and forget: never blocks playback, never retries. */
export function sendEvent(kind: PlayEventKind) {
  if (!rt.cur) return;
  postEvent(kind, rt.cur.trackId, rt.cur.heardSec, get().position);
}

export function postEvent(kind: PlayEventKind, trackId: string, heardSec: number, positionSec: number) {
  const s = get();
  if (!s.queueId || typeof fetch === 'undefined') return;
  const body = JSON.stringify({ kind, localTrackId: trackId, queueId: s.queueId, playedMs: clampMs(heardSec), positionMs: clampMs(positionSec) });
  try {
    void fetch('/api/v1/player/events', { method: 'POST', body, keepalive: true, credentials: 'include', headers: { 'Content-Type': 'application/json' } }).catch(() => undefined);
  } catch { /* dropped */ }
}

/** Moving away from a track that started and did not finish: a skip. */
export function leaveCurrent() {
  if (rt.cur && rt.cur.started && !rt.cur.completed) sendEvent('skipped');
  rt.cur = null;
}
