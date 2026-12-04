/**
 * The one Web Audio graph of the page, shared by the DJ module and the
 * equalizer glow (adaptive/levels.ts):
 *
 *   <audio> ─ MediaElementSource ─ [deck effects] ─ level ─ gain ─┐
 *   <audio> ─ MediaElementSource ─ [deck effects] ─ level ─ gain ─┴─ master ─ destination
 *                                                                       └──── the glow's analyser
 *
 * createMediaElementSource is once per element for the life of the page, so
 * an element routed here stays routed until a reload: DJ turned off sets the
 * gains to 1 and keeps the graph. Elements join only once the context runs
 * (a suspended context would silence them), which takes a play gesture the
 * first time. A context the browser stops later (a call, the lock screen, a
 * Bluetooth switch) is resumed while something plays, and on the next play
 * gesture; the engine hears of it (onContextTrouble) and puts the gains back
 * to 1 so nothing stays half faded. Never built in an iOS home-screen app
 * (djSettings.ts › djAvailableHere; levels.ts never routes on iOS).
 *
 * The level is the track's own loudness matching (loudness.ts,
 * setElementLevel), kept apart from the gain so a fade never undoes it:
 * resetGains leaves it, resetLevels puts it back to 1.
 *
 * The deck effects (Filter, EQ, Echo: deckFx.ts) go in the first time the
 * DJ view opens (deckEffects), between the element's source and its level,
 * so the gain stays the deck's crossfade gain. Out of the view they are
 * bypassed: what plays is heard as is.
 */
import { DeckFx } from './deckFx';
// loudness.ts imports setElementLevel from here: use its exports only inside functions (an import cycle)
import { dbToLinear } from './loudness';

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
const gains = new Map<HTMLMediaElement, GainNode>();
const levels = new Map<HTMLMediaElement, GainNode>();
const sources = new Map<HTMLMediaElement, AudioNode>();
const effects = new Map<HTMLMediaElement, DeckFx>();
const graphWatchers = new Set<(master: GainNode) => void>();
const troubleWatchers = new Set<(state: string) => void>();

/** The page's context, made on first ask (it may start suspended until a gesture). */
export function sharedContext(): AudioContext | null {
  if (ctx) return ctx;
  if (typeof globalThis.AudioContext === 'undefined') return null;
  try {
    ctx = new AudioContext({ latencyHint: 'playback' });
  } catch {
    try { ctx = new AudioContext(); } catch { return null; }
  }
  ctx.addEventListener('statechange', onStateChange);
  return ctx;
}

/** The context if one was made. */
export function existingContext(): AudioContext | null {
  return ctx;
}

/** Resumes the context (from a gesture where one is needed); whether it runs. */
export async function startContext(): Promise<boolean> {
  const c = sharedContext();
  if (!c) return false;
  if (c.state === 'running') return true;
  try { await c.resume(); } catch { /* not without a gesture */ }
  return (c.state as string) === 'running';
}

/** The master bus once some element is routed, else null (the glow then keeps its own way). */
export function graphMaster(): GainNode | null {
  return master;
}

export function isRouted(el: HTMLMediaElement): boolean {
  return gains.has(el);
}

/** Every element routed. */
export function allRouted(els: readonly HTMLMediaElement[]): boolean {
  return els.length > 0 && els.every((e) => gains.has(e));
}

/** The element's own gain (the fades move it), or null when it is not routed. */
export function elementGain(el: HTMLMediaElement | null | undefined): GainNode | null {
  return el ? gains.get(el) ?? null : null;
}

/** The element's level (loudness matching), or null when it is not routed. */
export function elementLevel(el: HTMLMediaElement | null | undefined): GainNode | null {
  return el ? levels.get(el) ?? null : null;
}

/** Moves the element's level to `db` over about `rampSec`; nothing when it is not routed. */
export function setElementLevel(el: HTMLMediaElement, db: number, rampSec = 0.25): void {
  const level = levels.get(el);
  if (!level) return;
  try {
    const t = level.context.currentTime;
    level.gain.cancelScheduledValues(t);
    level.gain.setTargetAtTime(dbToLinear(db), t, rampSec / 3);
  } catch { /* a closed context */ }
}

/** Every element's level back to 1 (loudness matching off). */
export function resetLevels(): void {
  for (const l of levels.values()) setGainNow(l, 1);
}

/**
 * Routes the elements through the graph, once the context runs. Resolves to
 * whether all of them are routed; false leaves them exactly as they were.
 */
export async function routeElements(els: readonly HTMLMediaElement[]): Promise<boolean> {
  if (allRouted(els)) return true;
  if (!(await startContext()) || !ctx) return false;
  try {
    if (!master) {
      master = ctx.createGain();
      master.connect(ctx.destination);
    }
    for (const el of els) {
      if (gains.has(el)) continue;
      const g = ctx.createGain();
      g.connect(master);
      const level = ctx.createGain();
      level.connect(g);
      const src = ctx.createMediaElementSource(el);
      src.connect(level);
      gains.set(el, g);
      levels.set(el, level);
      sources.set(el, src);
      el.addEventListener('play', wake);
    }
  } catch {
    return allRouted(els);
  }
  const m = master;
  graphWatchers.forEach((w) => w(m));
  return true;
}

/**
 * The element's deck effects, put in between its source and its level the
 * first time they are asked for (the DJ view). Null when it is not routed.
 */
export function deckEffects(el: HTMLMediaElement | null | undefined): DeckFx | null {
  if (!el) return null;
  const have = effects.get(el);
  if (have) return have;
  const src = sources.get(el);
  const level = levels.get(el);
  if (!ctx || !src || !level) return null;
  try {
    const fx = new DeckFx(ctx);
    fx.output.connect(level);
    src.connect(fx.input);
    src.disconnect(level);
    effects.set(el, fx);
    return fx;
  } catch {
    return null;
  }
}

/** Every deck's effects bypassed (the DJ view closed). */
export function bypassEffects(): void {
  for (const fx of effects.values()) fx.bypass();
}

/** Calls `watch` with the master bus once it exists (now, if it does). */
export function onGraph(watch: (master: GainNode) => void): () => void {
  graphWatchers.add(watch);
  if (master) watch(master);
  return () => { graphWatchers.delete(watch); };
}

/** Called when the context stops while routed elements play (the engine puts the gains back). */
export function onContextTrouble(watch: (state: string) => void): () => void {
  troubleWatchers.add(watch);
  return () => { troubleWatchers.delete(watch); };
}

/** Every element's crossfade gain at full, nothing scheduled (the levels stay as they are). */
export function resetGains(): void {
  for (const g of gains.values()) setGainNow(g, 1);
}

export function setGainNow(g: GainNode, value: number): void {
  try {
    const t = g.context.currentTime;
    g.gain.cancelScheduledValues(0);
    g.gain.setValueAtTime(value, t);
  } catch { /* a closed context */ }
  try { g.gain.value = value; } catch { /* automation owns it */ }
}

function playing(): boolean {
  for (const el of gains.keys()) if (!el.paused) return true;
  return false;
}

function wake() {
  if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
}

function onStateChange() {
  if (!ctx || ctx.state === 'running' || gains.size === 0 || !playing()) return;
  troubleWatchers.forEach((w) => w(ctx!.state));
  wake();
}
