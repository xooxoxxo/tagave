/**
 * Bridge between the player engine and the DJ Advanced mode decks (djDecks.ts).
 *
 * While the DJ view is open its two decks own the two <audio> elements; the
 * bar, Now playing, queue, play events and Media Session mirror the heard deck.
 * Leaving the view hands playback back cleanly with optional tempo ramp.
 */
import type { PlayEventKind } from '@tagave/shared';
import { bypassEffects, elementGain, setGainNow } from '../audioGraph';
import { djWanted } from '../djSettings';
import { applyLevel } from '../loudness';
import { shownDuration, shownPosition } from '../logic';
import { syncDjTimer } from './djMix';
import { postEvent } from './events';
import { setPlaybackState, updateMetadata, updatePositionState } from './mediaSession';
import { persistNow, persistSoon } from './queueSync';
import { get, POSITION_SAVE_MS, release, rt, set, standby, useLinks, type DeckOwner, type DeckSession, type DeckStart, type PlayerState, type PlayerStatus } from './store';
import { clearHandoff, ensureElements } from './transport';

/** The decks take both elements. Null when they cannot here (casting, another device plays, no elements). */
export function enterDecks(owner: DeckOwner): DeckStart | null {
  if (rt.deckOwner === owner) return null;
  if (rt.deckOwner) rt.deckOwner.leave(true);
  if (rt.sink || useLinks() || rt.remoteCtl) return null;
  const els = ensureElements();
  if (!els) return null;
  // a fade on its way finishes now (the incoming track is the current one), a tempo ramp stops where it is
  clearHandoff();
  if (rt.ramp) { rt.ramp = null; syncDjTimer(); }
  const tracks = get().queue?.tracks ?? [];
  const a = els[rt.active]!;
  const entryNow = rt.cur ? tracks[rt.cur.index] : null;
  const current = rt.cur && entryNow && a.getAttribute('src')
    ? { uid: entryNow.uid, trackId: rt.cur.trackId, format: rt.cur.format, base: rt.cur.base, started: rt.cur.started, heardSec: rt.cur.heardSec, position: get().position, playing: !a.paused }
    : null;
  const p = rt.preloaded;
  const pe = p ? tracks[p.index] : null;
  const standbyNow = p && pe && pe.localTrackId === p.trackId && standby()?.getAttribute('src') ? { uid: pe.uid, trackId: p.trackId, format: p.format, base: p.base } : null;
  if (!standbyNow) release(standby());
  rt.preloaded = null;
  // the decks keep their own records; nothing here sends events for them now
  rt.cur = null;
  rt.generation++;
  rt.deckOwner = owner;
  return { elements: els, active: rt.active as 0 | 1, current, standby: standbyNow };
}

/**
 * The view closed: `deck` (the heard one) plays on as the engine's track,
 * the other element stops; the effects are bypassed and every gain is back
 * at 1. The heard deck keeps its loudness level while Simple mode's DJ
 * runs; without it the levels ramp to 0 dB. A pitched deck eases back to
 * its own tempo over 8 bars.
 */
export function leaveDecks(owner: DeckOwner, back: { deck: 0 | 1; session: DeckSession | null; rampSec: number }) {
  if (rt.deckOwner !== owner) return;
  rt.deckOwner = null;
  const els = rt.elements;
  if (!els) return;
  rt.active = back.deck;
  const a = els[rt.active]!;
  release(els[1 - rt.active]!);
  rt.preloaded = null;
  bypassEffects();
  for (const e of els) { const g = elementGain(e); if (g) setGainNow(g, 1); }
  // loudness matching goes on only while DJ mixing runs: without Simple mode, both levels ramp to 0 dB now
  if (!djWanted()) for (const e of els) applyLevel(e, null);
  rt.generation++;
  const tracks = get().queue?.tracks ?? [];
  const index = back.session ? tracks.findIndex((t) => t.uid === back.session!.uid) : -1;
  if (!back.session || index < 0 || !a.getAttribute('src')) {
    rt.cur = null;
    release(a);
    if (get().status !== 'idle') set({ status: 'paused' });
    setPlaybackState('paused');
    return;
  }
  const sn = back.session;
  rt.cur = { trackId: sn.trackId, index, format: sn.format, base: sn.base, triedFallback: false, started: sn.started, completed: false, heardSec: sn.heardSec, lastTime: a.paused ? null : a.currentTime };
  const track = tracks[index]!;
  set({ index, status: a.paused ? 'paused' : 'playing', position: shownPosition(sn.base, a.currentTime), duration: shownDuration(sn.format, track.durationMs, a.duration), mix: null });
  updateMetadata(track);
  setPlaybackState(a.paused ? 'paused' : 'playing');
  if (Math.abs(a.playbackRate - 1) > 1e-4) {
    rt.ramp = { el: a, fromRate: a.playbackRate, startPos: sn.base + a.currentTime, lengthSec: Math.max(2, back.rampSec) };
    syncDjTimer();
  }
  persistSoon();
}

/** The bar, Now playing, the queue and the Media Session show the heard deck. */
export function showDeck(p: { uid: string | null; status: PlayerStatus; position: number; duration: number | null }) {
  if (!rt.deckOwner) return;
  const s = get();
  const tracks = s.queue?.tracks ?? [];
  const index = p.uid ? tracks.findIndex((t) => t.uid === p.uid) : -1;
  const patch: Partial<PlayerState> = {};
  if (index >= 0 && index !== s.index) {
    patch.index = index;
    updateMetadata(tracks[index]!);
  }
  if (p.status !== s.status) patch.status = p.status;
  if (Math.abs(p.position - s.position) > 0.2 || patch.index != null) patch.position = p.position;
  if (p.duration !== s.duration) patch.duration = p.duration;
  if (s.message || s.retry) { patch.message = null; patch.retry = null; }
  if (s.needsTap && p.status === 'playing') patch.needsTap = false;
  if (Object.keys(patch).length) set(patch);
  if (patch.status) setPlaybackState(p.status === 'playing' ? 'playing' : 'paused');
  const t = Date.now();
  if (t - rt.lastPositionState > 1000 || patch.index != null) { rt.lastPositionState = t; updatePositionState(); }
  if (patch.index != null || t - rt.lastPositionSave > POSITION_SAVE_MS) { rt.lastPositionSave = t; persistSoon(); }
}

/** A deck's play event (now_playing when it is first heard; completed or skipped when it lets the track go). */
export function deckEvent(kind: PlayEventKind, trackId: string, heardSec: number, positionSec: number) {
  postEvent(kind, trackId, heardSec, positionSec);
}

/** The heard deck plays: this device plays the queue now (said once, so another device pauses). */
export function deckClaim() {
  if (!rt.claimed) { rt.claimed = true; void persistNow({ mode: 'play' }); }
}

/** The DJ view holds the elements. */
export function decksOpen(): boolean {
  return rt.deckOwner !== null;
}
