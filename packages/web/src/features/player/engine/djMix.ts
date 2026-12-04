/**
 * The DJ module, Simple mode: crossfades and tempo transitions (djPlan.ts).
 *
 * While the module is on, the person's crossfade is not Off and this device
 * can mix (not an iOS home-screen app), the two elements run through the
 * page's graph (audioGraph.ts), made from a play gesture. A fade is gain
 * automation on the audio clock (equal power); el.play() is not on that
 * clock, so the incoming element starts a little early, silent, and is kept
 * on the outgoing one's beat by nudging its playbackRate until and through
 * the fade. Anything the person does (pause, seek, next, a queue change,
 * casting) ends a fade at once: the incoming track plays on at full gain.
 * Nothing here may stop playback: without the analysis, the graph, or a
 * started element, the transition is today's gapless handoff.
 *
 * Loudness matching (loudness.ts): each element's level follows the track
 * it holds, set when the track is bound to it (the incoming one before its
 * fade) and again when the analysis arrives; a track not measured, or the
 * module or matching off, 0 dB. The fades never touch the level.
 */
import type { DjTrackInfo } from '@tagave/shared';
import { api, type ApiError } from '../../../lib/api/api';
import {
  allRouted,
  elementGain,
  existingContext,
  onContextTrouble,
  resetGains,
  routeElements,
  setGainNow,
  startContext as resumeGraph,
} from '../audioGraph';
import { applyLevel } from '../loudness';
import { DJ_MAX_ASKS, analysisDone, analysisEmpty, equalPowerFrom, expectedIncoming, lockRate, planTransition, preloadAtSec, rampRate, trackFacts, type DjTransition } from '../djPlan';
import { djWanted, getDjSettings, subscribeDj } from '../djSettings';
import { heardDelta, nextPlayable, shownDuration, shownPosition } from '../logic';
import { sendEvent } from './events';
import { updateMetadata } from './mediaSession';
import { persistSoon } from './queueSync';
import { el, get, release, rt, set, standby, useLinks, type FadePlan, type Mix } from './store';
import { markPlaying, preloadNext } from './transport';

/** The incoming element starts this long before its fade, silent (gain 0). */
const PREROLL_SEC = 0.6;
/** el.play() to sound (Chrome, measured for rr82): the element is started this much early. */
const START_LATENCY_SEC = 0.03;
/**
 * How far the lock may move the incoming rate while it is silent. Once the
 * fade begins both elements run on the same audio clock at fixed rates, so
 * they stay together without it (measured: a lock during the fade only added
 * the time-stretcher's jitter).
 */
const LOCK_PREROLL_SLEW = 0.15;
/** Before the fade, an incoming element further off than this is moved there. */
const RESEEK_SEC = 0.12;
const DJ_ASK_AGAIN_MS = 20_000;

/** How many times each track was asked for (bounded: DJ_MAX_ASKS). */
const djAsks = new Map<string, number>();
/** Rows with nothing measured, asked for once more (the track plays again). */
const djRecheck = new Set<string>();

/** DJ runs now: wanted, this device plays its own elements, and the graph runs. */
export function djOn(): boolean {
  if (!djWanted() || rt.sink || useLinks() || rt.remoteCtl || !rt.elements) return false;
  const c = existingContext();
  return !!c && c.state === 'running' && allRouted(rt.elements);
}

/** A play gesture: route the elements once (DJ wanted), or resume a context the browser stopped. */
export function djGesture() {
  if (!rt.elements || rt.sink || useLinks()) return;
  if (allRouted(rt.elements)) { void resumeGraph(); return; }
  if (djWanted()) void routeElements(rt.elements).then((ok) => { if (ok) djLevels(); });
}

/**
 * Each element's level for the track it holds: the playing one (rt.cur) and
 * the one waiting (rt.preloaded). An element holding no track keeps its
 * level (the outgoing one of a fade fades out at it). Not in the DJ view:
 * the decks set their own.
 */
export function djLevels() {
  if (rt.deckOwner || !rt.elements) return;
  const wanted = djWanted();
  const a = el();
  if (a && rt.cur) applyLevel(a, wanted ? rt.djInfo.get(rt.cur.trackId) : null);
  const b = standby();
  if (b && rt.preloaded) applyLevel(b, wanted ? rt.djInfo.get(rt.preloaded.trackId) : null);
}

/** Every element's level back to 0 dB, on the ramp (matching or the module turned off). */
function levelsToZero() {
  for (const e of rt.elements ?? []) applyLevel(e, null);
}

/**
 * Asks for the analysis of this track and the next two (never waited for;
 * again later, a few times, while one is pending). `fresh`: the track starts
 * playing now, its budget of asks starts again.
 */
export function djPrepare(index: number, fresh = false) {
  if (!djWanted() || rt.djServerOff) return;
  const tracks = get().queue?.tracks ?? [];
  // a later playback of the track: a new budget of asks (the cap is for the asks while it plays)
  const now0 = tracks[index];
  if (fresh && now0) {
    djAsks.delete(now0.localTrackId);
    rt.djAskedAt.delete(now0.localTrackId);
    if (analysisEmpty(rt.djInfo.get(now0.localTrackId))) djRecheck.add(now0.localTrackId);
  }
  const ids: string[] = [];
  const now = Date.now();
  for (let i = index, k = 0; i >= 0 && k < 3; i = nextPlayable(tracks, i), k++) {
    const t = tracks[i];
    if (!t || ids.includes(t.localTrackId) || (analysisDone(rt.djInfo.get(t.localTrackId)) && !djRecheck.has(t.localTrackId)) || (djAsks.get(t.localTrackId) ?? 0) >= DJ_MAX_ASKS) continue;
    const at = rt.djAskedAt.get(t.localTrackId);
    if (at == null || now - at > DJ_ASK_AGAIN_MS) ids.push(t.localTrackId);
  }
  if (ids.length === 0) return;
  for (const id of ids) { rt.djAskedAt.set(id, now); djAsks.set(id, (djAsks.get(id) ?? 0) + 1); djRecheck.delete(id); if (!rt.djInfo.has(id)) rt.djInfo.set(id, null); }
  void api.get<Array<DjTrackInfo | null>>(`/me/dj/tracks?ids=${ids.map(encodeURIComponent).join(',')}`).then(
    (list) => {
      for (const info of Array.isArray(list) ? list : []) if (info?.localTrackId) rt.djInfo.set(info.localTrackId, info);
      // a track measured since it was bound to its element: its level now, on the ramp
      djLevels();
    },
    (err: ApiError) => { if (err?.status === 404) rt.djServerOff = true; },
  );
}

/** The playing track's way into the next one. */
function djNextPlan(a: HTMLAudioElement): { next: number; plan: DjTransition } | null {
  const tracks = get().queue?.tracks;
  if (!tracks || !rt.cur) return null;
  const next = nextPlayable(tracks, rt.cur.index);
  const out = tracks[rt.cur.index];
  const inc = tracks[next];
  if (next < 0 || !out || !inc) return null;
  const plan = planTransition(
    trackFacts(out, rt.djInfo.get(out.localTrackId), rt.cur.format === 'original' ? a.duration : null),
    trackFacts(inc, rt.djInfo.get(inc.localTrackId)),
    getDjSettings(),
  );
  return { next, plan };
}

/** On the playing element's timeupdate: loads and arms a planned fade. False: today's handoff applies. */
export function djTime(a: HTMLAudioElement, position: number, duration: number | null): boolean {
  rt.djFadeAhead = false;
  if (!djOn() || !rt.cur || a.paused) return false;
  // a track measured since it was first asked for (asks again at most every 20 s)
  djPrepare(rt.cur.index);
  const p = djNextPlan(a);
  if (!p || p.plan.kind !== 'fade') return false;
  const plan = p.plan;
  // too late for this one (a seek near the end): the plain handoff
  if (position > plan.startSec + plan.lengthSec - 1) return false;
  rt.djFadeAhead = true;
  if (!rt.preloaded && duration != null && position >= preloadAtSec(plan, duration)) preloadNext(plan.inAtSec - 1.5 * plan.rateIn);
  if (rt.preloaded && rt.preloaded.index === p.next && position >= plan.startSec - PREROLL_SEC - 1.5) armMix(p.next, plan);
  return true;
}

function setPitchKept(a: HTMLAudioElement) {
  try { a.preservesPitch = true; } catch { /* not settable here */ }
  try { (a as HTMLAudioElement & { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true; } catch { /* older Safari */ }
}

function armMix(nextIndex: number, plan: FadePlan) {
  const a = el();
  const b = standby();
  const ga = elementGain(a);
  const gb = elementGain(b);
  if (!a || !b || !ga || !gb || !rt.preloaded || !rt.cur) return;
  rt.mix = {
    phase: 'armed',
    from: a,
    to: b,
    fromBase: rt.cur.base,
    toBase: rt.preloaded.base,
    plan,
    nextIndex,
    trackId: rt.preloaded.trackId,
    format: rt.preloaded.format,
    fadeEndCtx: Number.POSITIVE_INFINITY,
  };
  setGainNow(gb, 0);
  setGainNow(ga, 1);
  setPitchKept(b);
  b.playbackRate = plan.rateIn;
  syncDjTimer();
  mixTick();
}

/** Every 20 ms while a fade is on its way (and on each timeupdate, which a background tab still gets). */
export function mixTick() {
  const m = rt.mix;
  if (!m) return;
  const ctx = existingContext();
  if (!ctx) { cancelMix(); return; }
  const { from: a, to: b, plan } = m;
  const rateA = a.playbackRate || 1;
  const posA = m.fromBase + a.currentTime;
  if (m.phase === 'armed') {
    if (a.paused) return;
    if (posA > plan.startSec + plan.lengthSec - 1) { cancelMix(); return; }
    const dt = (plan.startSec - posA) / rateA;
    if (dt > PREROLL_SEC + START_LATENCY_SEC) return;
    // where the incoming track should be when its sound starts, START_LATENCY_SEC from now
    const at = plan.inAtSec - (dt - START_LATENCY_SEC) * plan.rateIn;
    // it comes in at its very start: wait until that is due
    if (at < 0) return;
    const local = at - m.toBase;
    if (local < 0) { cancelMix(); return; }
    try { if (Math.abs(b.currentTime - local) > 0.005) b.currentTime = local; } catch { /* not seekable yet */ }
    m.phase = 'preroll';
    const started = () => { if (rt.mix === m) scheduleFade(m); };
    const p = b.play();
    if (p && typeof p.then === 'function') p.then(started, () => { if (rt.mix === m) cancelMix(); });
    else started();
    return;
  }
  // silent, the incoming track is pulled onto the outgoing one's beat
  if (m.phase === 'preroll' && plan.beatAligned && !b.paused && b.readyState >= 3 && !a.paused) {
    const want = expectedIncoming(posA, plan.startSec, plan.inAtSec, plan.rateIn, rateA);
    const err = m.toBase + b.currentTime - want;
    if (Math.abs(err) > RESEEK_SEC) {
      try { b.currentTime = want + START_LATENCY_SEC * plan.rateIn - m.toBase; } catch { /* next tick */ }
    } else {
      b.playbackRate = lockRate(err, plan.rateIn, LOCK_PREROLL_SLEW);
    }
  }
  if (m.phase === 'preroll' && posA >= plan.startSec) {
    if (b.paused || b.readyState < 3) {
      // the next one did not start in time: the outgoing track plays out, the handoff follows
      if (posA > plan.startSec + plan.lengthSec / 2) cancelMix();
      return;
    }
    b.playbackRate = plan.rateIn;
    swapToIncoming();
    return;
  }
  if (m.phase === 'fading' && ctx.currentTime >= m.fadeEndCtx) finishMix();
}

/** The incoming element sounds: both gains move on the audio clock, from the fade's start (or as far in as it already is). */
function scheduleFade(m: Mix) {
  const ctx = existingContext();
  const ga = elementGain(m.from);
  const gb = elementGain(m.to);
  if (!ctx || !ga || !gb) { cancelMix(); return; }
  const rateA = m.from.playbackRate || 1;
  const posA = m.fromBase + m.from.currentTime;
  const now = ctx.currentTime;
  const wallLength = m.plan.lengthSec / rateA;
  const dt = (m.plan.startSec - posA) / rateA;
  const progress = dt < 0 ? Math.min(0.95, -dt / wallLength) : 0;
  const at = now + Math.max(0.01, dt);
  const length = Math.max(0.05, wallLength * (1 - progress));
  try {
    ga.gain.cancelScheduledValues(0);
    ga.gain.setValueAtTime(1, now);
    ga.gain.setValueCurveAtTime(equalPowerFrom(256, false, progress), at, length);
    gb.gain.cancelScheduledValues(0);
    gb.gain.setValueAtTime(0, now);
    gb.gain.setValueCurveAtTime(equalPowerFrom(256, true, progress), at, length);
  } catch {
    ga.gain.cancelScheduledValues(0);
    gb.gain.cancelScheduledValues(0);
    ga.gain.setValueAtTime(1, now);
    gb.gain.setValueAtTime(0, now);
    ga.gain.linearRampToValueAtTime(0, at + length);
    gb.gain.linearRampToValueAtTime(1, at + length);
  }
  m.fadeEndCtx = at + length;
}

/** The fade begins: the outgoing track is done, the incoming one is the current track (the bar, the events, the queue). */
export function swapToIncoming() {
  const m = rt.mix;
  if (!m || !rt.elements) return;
  if (rt.cur) {
    if (m.from.currentTime > 0) rt.cur.heardSec += heardDelta(rt.cur.lastTime, m.from.currentTime);
    rt.cur.completed = true;
    set({ position: get().duration ?? get().position });
    sendEvent('completed');
  }
  rt.active = rt.elements.indexOf(m.to) as 0 | 1;
  rt.generation++;
  rt.preloaded = null;
  const track = get().queue?.tracks[m.nextIndex];
  rt.cur = {
    trackId: m.trackId,
    index: m.nextIndex,
    format: m.format,
    base: m.toBase,
    triedFallback: false,
    started: false,
    completed: false,
    heardSec: 0,
    lastTime: m.to.currentTime,
  };
  m.phase = 'fading';
  const lengthMs = Math.round((m.plan.lengthSec / (m.from.playbackRate || 1)) * 1000);
  set({
    index: m.nextIndex,
    message: null,
    retry: null,
    mix: { lengthMs, at: Date.now() },
    position: shownPosition(m.toBase, m.to.currentTime),
    duration: track ? shownDuration(m.format, track.durationMs, m.to.duration) : null,
  });
  if (track) updateMetadata(track);
  markPlaying();
  persistSoon();
  djLevels();
  djPrepare(m.nextIndex, true);
}

/** The fade is over (or cut short): the outgoing element goes, the incoming one at full gain; a tempo-matched one eases back. */
export function finishMix() {
  const m = rt.mix;
  if (!m) return;
  rt.mix = null;
  release(m.from);
  const ga = elementGain(m.from);
  if (ga) setGainNow(ga, 1);
  const gb = elementGain(m.to);
  if (gb) setGainNow(gb, 1);
  if (get().mix) set({ mix: null });
  if (m.plan.rampSec > 0 && rt.cur && el() === m.to) {
    rt.ramp = { el: m.to, fromRate: m.to.playbackRate, startPos: rt.cur.base + m.to.currentTime, lengthSec: m.plan.rampSec };
  } else {
    m.to.playbackRate = 1;
  }
  syncDjTimer();
}

/** Ends a fade at once. Before it began: the next track waits again, silent and paused. */
export function cancelMix() {
  const m = rt.mix;
  if (!m) return;
  if (m.phase === 'fading') { finishMix(); return; }
  rt.mix = null;
  try { m.to.pause(); } catch { /* already stopped */ }
  m.to.playbackRate = 1;
  if (rt.preloaded) rt.preloaded.seeked = true;
  const ga = elementGain(m.from);
  if (ga) setGainNow(ga, 1);
  const gb = elementGain(m.to);
  if (gb) setGainNow(gb, 1);
  syncDjTimer();
}

/** Along the ease back to the track's own tempo (on timeupdate and the DJ timer). */
export function tickRamp() {
  const r = rt.ramp;
  if (!r) return;
  const a = el();
  if (a !== r.el || !rt.cur) { endRamp(); return; }
  const p = (rt.cur.base + a.currentTime - r.startPos) / r.lengthSec;
  if (p >= 1) { endRamp(); return; }
  const rate = rampRate(r.fromRate, p);
  if (Math.abs(a.playbackRate - rate) > 0.0005) a.playbackRate = rate;
}

export function endRamp() {
  const r = rt.ramp;
  rt.ramp = null;
  if (r) { try { r.el.playbackRate = 1; } catch { /* released */ } }
  syncDjTimer();
}

export function syncDjTimer() {
  const wanted = !!rt.mix || !!rt.ramp;
  if (wanted && !rt.djTimer) {
    rt.djTimer = setInterval(() => { if (rt.mix) mixTick(); tickRamp(); }, 20);
  } else if (!wanted && rt.djTimer) {
    clearInterval(rt.djTimer);
    rt.djTimer = null;
  }
}

/** Wire DJ settings & AudioContext trouble listeners once on module boot. */
export function initDjSubscriptions(onPause: () => void) {
  // DJ turned off (or this device can no longer mix): a fade ends, the gains go back to 1, the levels ramp
  // to 0 dB, the graph stays; loudness matching turned on or off: the levels follow
  subscribeDj(() => {
    if (rt.deckOwner) return;
    if (!djWanted()) {
      cancelMix();
      endRamp();
      resetGains();
      levelsToZero();
      return;
    }
    if (!getDjSettings().loudnessMatch) levelsToZero();
    else djLevels();
  });

  // the browser stopped the context (a call, the lock screen, a Bluetooth switch): nothing stays half faded
  // (the levels stay: they are the tracks' own), and a player that would be silent is shown paused, so the next Play (a gesture) resumes it
  onContextTrouble(() => {
    if (rt.deckOwner) { rt.deckOwner.trouble(); return; }
    cancelMix();
    resetGains();
    setTimeout(() => {
      const c = existingContext();
      const a = el();
      if (c && c.state !== 'running' && a && !a.paused && rt.elements && allRouted(rt.elements)) onPause();
    }, 1500);
  });
}
