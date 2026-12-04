/**
 * Loudness matching as the engines apply it (loudness.ts › applyLevel), with
 * fake <audio> elements on a fake audio context: Simple mode sets each
 * element's level when a track is bound to it (the incoming one before its
 * fade) and ramps it when the analysis arrives later; Off and the module
 * turned off ramp the levels to 0 dB; a stopped context resets the
 * crossfade gains and keeps the levels; the DJ view sets a deck's level when
 * a track loads into it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DjTrackInfo, QueueTrack } from '@tagave/shared';

class FakeAudio extends EventTarget {
  src = '';
  preload = '';
  volume = 1;
  paused = true;
  ended = false;
  seeking = false;
  currentTime = 0;
  duration = Number.NaN;
  readyState = 4;
  playbackRate = 1;
  get currentSrc() { return this.src; }
  onPlay: () => void = () => undefined;
  play() { this.onPlay(); this.paused = false; return Promise.resolve(); }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  load() { /* nothing to fetch */ }
  canPlayType() { return 'probably'; }
  getAttribute(name: string) { return name === 'src' && this.src ? this.src : null; }
  removeAttribute(name: string) { if (name === 'src') this.src = ''; }
  setAttribute() { /* AirPlay */ }
}

type Call = [string, ...number[]];
type FakeParam = { value: number; calls: Call[] } & Record<string, unknown>;
type FakeNode = { context: FakeContext; gain: FakeParam; connect(): void; disconnect(): void };
type FakeContext = { state: string; currentTime: number };

function param(): FakeParam {
  const p: FakeParam = {
    value: 1,
    calls: [],
    cancelScheduledValues(t: number) { p.calls.push(['cancel', t]); },
    setValueAtTime(v: number, t: number) { p.calls.push(['set', v, t]); p.value = v; },
    setTargetAtTime(v: number, t: number, c: number) { p.calls.push(['target', v, t, c]); },
    setValueCurveAtTime(_curve: Float32Array, t: number, d: number) { p.calls.push(['curve', t, d]); },
    linearRampToValueAtTime(v: number, t: number) { p.calls.push(['ramp', v, t]); },
  };
  return p;
}

let ctxs: FakeAudioContext[] = [];
class FakeAudioContext {
  state = 'running';
  currentTime = 3;
  destination = {};
  listeners: Array<() => void> = [];
  constructor() { ctxs.push(this); }
  addEventListener(_t: string, fn: () => void) { this.listeners.push(fn); }
  async resume() { /* running already */ }
  createGain(): FakeNode { return { context: this, gain: param(), connect() {}, disconnect() {} }; }
  createMediaElementSource() { return { connect() {}, disconnect() {} }; }
}

vi.mock('../deckFx', async (orig) => ({
  ...(await orig<typeof import('../deckFx')>()),
  DeckFx: class {
    input = { connect() {}, disconnect() {} };
    output = { connect() {}, disconnect() {} };
    apply() {}
    bypass() {}
  },
}));

const LOUD: Partial<DjTrackInfo> = { lufsIntegrated: -8, truePeakDbtp: -0.5 };
const MINUS_6 = Math.pow(10, -6 / 20);

function info(id: string, o: Partial<DjTrackInfo> = {}): DjTrackInfo {
  return {
    localTrackId: id, bpm: null, bpmConfidence: null, firstBeatMs: null, trimStartMs: null, trimEndMs: null, durationMs: 100_000,
    albumKey: `al-${id}`, trackNo: 1, discNo: 1, lufsIntegrated: null, truePeakDbtp: null, camelotKey: null, musicalKey: null, analysisPending: false, ...o,
  };
}

function track(id: string): QueueTrack {
  return {
    localTrackId: id, discNo: 1, trackNo: 1, title: `Song ${id}`, artist: 'Artist', album: 'Album', albumArtist: 'Artist', durationMs: 100_000,
    container: 'flac', codec: 'flac', lossless: true, mime: 'audio/flac', available: true, reason: null,
    albumId: `al-${id}`, coverUrl: null, artists: [], year: null,
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** What GET /me/dj/tracks answers, by id; `hold` keeps the answers until release(). */
let infos = new Map<string, DjTrackInfo>();
let held: Array<() => void> = [];
let hold = false;
/** The queue another device saved (GET /me/player/queue after a 409), and a PUT refused once. */
let serverQueue: { items: Array<QueueTrack & { origin: 'context' | 'queued' }>; index: number; deviceId: string | null } | null = null;
let conflictOnce = false;
let lastDevice: string | null = null;
const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.includes('/me/player/queue') && init?.method === 'PUT') {
    lastDevice = (JSON.parse(String(init.body)) as { deviceId?: string }).deviceId ?? lastDevice;
    if (conflictOnce) {
      conflictOnce = false;
      return new Response(JSON.stringify({ title: 'Conflict', status: 409 }), { status: 409, headers: { 'content-type': 'application/problem+json' } });
    }
  }
  if (u.includes('/me/player/queue/stamp')) return json({ deviceId: lastDevice, revision: serverQueue ? 50 : 0, updatedAt: 'now' });
  if (u.endsWith('/me/player/queue') && (!init?.method || init.method === 'GET') && serverQueue) {
    return json({ ...serverQueue, context: null, positionMs: 0, deviceId: lastDevice, revision: 50, updatedAt: 'now' });
  }
  if (u.includes('/me/dj/tracks')) {
    const ids = decodeURIComponent(u.split('ids=')[1] ?? '').split(',');
    const answer = () => json(ids.map((id) => infos.get(id) ?? null));
    if (!hold) return answer();
    return new Promise<Response>((resolve) => { held.push(() => resolve(answer())); });
  }
  if (u.includes('/me/dj/peaks')) return json({ peaks: [] });
  return json({ revision: 1, updatedAt: 'now' });
});

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

async function boot(settings: Record<string, unknown> = {}) {
  vi.resetModules();
  ctxs = [];
  held = [];
  hold = false;
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0', platform: 'Linux', maxTouchPoints: 0 });
  vi.stubGlobal('location', { href: 'https://tagave.test/albums/x', origin: 'https://tagave.test' });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('fetch', fetchMock);
  const engine = await import('../engine');
  const dj = await import('../djSettings');
  const graph = await import('../audioGraph');
  dj.setDjModuleOn(true);
  dj.setDjSettings({ crossfade: 'fixed', lengthSec: 6, ...settings });
  return { engine, dj, graph };
}

type Booted = Awaited<ReturnType<typeof boot>>;

function queue(engine: Booted['engine'], ids: string[]) {
  engine.usePlayerStore.setState({ queue: { context: null, tracks: ids.map((id, i) => ({ ...track(id), origin: 'context' as const, uid: `u${i}` })), scanRequested: false }, index: -1, queueId: 'q1' });
}

const levelOf = (graph: Booted['graph'], el: FakeAudio) => (graph.elementLevel(el as unknown as HTMLMediaElement) as unknown as FakeNode).gain;
const gainOf = (graph: Booted['graph'], el: FakeAudio) => (graph.elementGain(el as unknown as HTMLMediaElement) as unknown as FakeNode).gain;
/** The level the element was last sent to (setTargetAtTime), or null. */
const lastTarget = (p: FakeParam) => { const t = p.calls.filter((c) => c[0] === 'target').at(-1); return t ? t[1]! : null; };

/** Plays track 0: routed, the analysis answered. */
async function playFirst(b: Booted, ids: string[]) {
  queue(b.engine, ids);
  b.engine.playAt(0);
  await flush();
  const [a, n] = b.engine.mediaElements() as unknown as [FakeAudio, FakeAudio];
  a.dispatchEvent(new Event('playing'));
  return { a, n };
}

/** Moves the playing element to `sec` (of 100). */
function at(a: FakeAudio, sec: number) {
  a.duration = 100;
  a.currentTime = sec;
  a.dispatchEvent(new Event('timeupdate'));
}

afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockClear(); infos = new Map(); serverQueue = null; conflictOnce = false; });

describe('loudness matching in Simple mode', () => {
  it('sets the incoming element to -6 dB before its fade starts', async () => {
    infos = new Map([['a', info('a', LOUD)], ['b', info('b', LOUD)]]);
    const b = await boot();
    const { a, n } = await playFirst(b, ['a', 'b']);
    expect(lastTarget(levelOf(b.graph, a))).toBeCloseTo(MINUS_6, 6);
    let levelAtPlay: number | null = null;
    let gainCurveAtPlay = true;
    n.onPlay = () => {
      levelAtPlay = lastTarget(levelOf(b.graph, n));
      gainCurveAtPlay = gainOf(b.graph, n).calls.some((c) => c[0] === 'curve');
    };
    at(a, 80);
    expect(n.src).toContain('/b');
    at(a, 93.5);
    // the incoming track comes in at its start: it starts once that is due
    at(a, 93.99);
    await flush();
    expect(levelAtPlay).not.toBeNull();
    expect(levelAtPlay!).toBeCloseTo(MINUS_6, 6);
    expect(gainCurveAtPlay).toBe(false);
    // the fade itself went on the crossfade gain, the level untouched by it
    expect(gainOf(b.graph, n).calls.some((c) => c[0] === 'curve')).toBe(true);
    expect(levelOf(b.graph, n).calls.every((c) => c[0] === 'cancel' || c[0] === 'target')).toBe(true);
  });

  it('leaves an unmeasured track at 0 dB', async () => {
    infos = new Map([['a', info('a', LOUD)], ['b', info('b')]]);
    const b = await boot();
    const { a, n } = await playFirst(b, ['a', 'b']);
    at(a, 80);
    expect(lastTarget(levelOf(b.graph, n))).toBe(1);
  });

  it('ramps the playing element when its analysis arrives later', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    queue(b.engine, ['a', 'b']);
    hold = true;
    b.engine.playAt(0);
    await flush();
    const [a] = b.engine.mediaElements() as unknown as [FakeAudio];
    const level = levelOf(b.graph, a);
    expect(lastTarget(level)).not.toBeCloseTo(MINUS_6, 6);
    held.forEach((r) => r());
    await flush();
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
    expect(level.calls.some((c) => c[0] === 'set')).toBe(false);
  });

  it('Off: both levels at 0 dB', async () => {
    infos = new Map([['a', info('a', LOUD)], ['b', info('b', LOUD)]]);
    const b = await boot({ loudnessMatch: false });
    const { a, n } = await playFirst(b, ['a', 'b']);
    at(a, 80);
    expect(n.src).toContain('/b');
    expect(lastTarget(levelOf(b.graph, a))).toBe(1);
    expect(lastTarget(levelOf(b.graph, n))).toBe(1);
  });

  it('turned off while playing: the playing element ramps back to 0 dB', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b']);
    const level = levelOf(b.graph, a);
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
    b.dj.setDjSettings({ loudnessMatch: false });
    expect(lastTarget(level)).toBe(1);
    expect(level.calls.some((c) => c[0] === 'set')).toBe(false);
    b.dj.setDjSettings({ loudnessMatch: true });
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
  });

  it('the DJ module turned off ramps every level to 0 dB', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b']);
    b.dj.setDjModuleOn(false);
    expect(lastTarget(levelOf(b.graph, a))).toBe(1);
    expect(levelOf(b.graph, a).calls.some((c) => c[0] === 'set')).toBe(false);
  });

  it('moving to a track not measured puts the level back to 0 dB', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b']);
    expect(lastTarget(levelOf(b.graph, a))).toBeCloseTo(MINUS_6, 6);
    b.engine.playAt(1);
    expect(b.engine.mediaElements()[0]).toBe(a as unknown as HTMLAudioElement);
    expect(lastTarget(levelOf(b.graph, a))).toBe(1);
  });

  it('a stopped context resets the crossfade gains and keeps the levels', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b']);
    const level = levelOf(b.graph, a);
    const before = level.calls.length;
    gainOf(b.graph, a).value = 0.3;
    const c = ctxs[0]!;
    c.state = 'suspended';
    c.listeners.forEach((l) => l());
    expect(gainOf(b.graph, a).value).toBe(1);
    expect(level.calls.length).toBe(before);
  });
});

describe('loudness matching in the DJ view', () => {
  it('sets a deck\'s level when a track loads into it, and when its analysis arrives', async () => {
    infos = new Map([['a', info('a', LOUD)], ['b', info('b', { lufsIntegrated: -20, truePeakDbtp: -3 })], ['c', info('c')]]);
    const b = await boot();
    const { a, n } = await playFirst(b, ['a', 'b', 'c']);
    const decks = await import('../djDecks');
    expect(decks.openDecks()).toBe(true);
    await flush();
    // deck A plays on at its level
    expect(lastTarget(levelOf(b.graph, a))).toBeCloseTo(MINUS_6, 6);
    // a track loaded by hand into the free deck: its own level (+2 dB), 0 dB for one not measured
    b.engine.playAt(1);
    expect(lastTarget(levelOf(b.graph, n))).toBe(1);
    await flush();
    expect(lastTarget(levelOf(b.graph, n))).toBeCloseTo(Math.pow(10, 2 / 20), 6);
    b.engine.playAt(2);
    await flush();
    expect(lastTarget(levelOf(b.graph, n))).toBe(1);
    b.dj.setDjSettings({ loudnessMatch: false });
    expect(lastTarget(levelOf(b.graph, a))).toBe(1);
    decks.closeDecks();
  });

  it('opening the view keeps the heard deck\'s level while its analysis is asked for, through a settings change', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b']);
    const level = levelOf(b.graph, a);
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
    hold = true;
    const decks = await import('../djDecks');
    expect(decks.openDecks()).toBe(true);
    await flush();
    expect(held.length).toBeGreaterThan(0);
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
    // another setting changed while the answer is on its way: still its level
    b.dj.setDjSettings({ lengthSec: 8 });
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
    // matching off: 0 dB at once, and the answer arriving keeps it there
    b.dj.setDjSettings({ loudnessMatch: false });
    expect(lastTarget(level)).toBe(1);
    held.forEach((r) => r());
    await flush();
    expect(lastTarget(level)).toBe(1);
    decks.closeDecks();
  });

  it('closing the view keeps the heard deck\'s level while Simple mode mixes', async () => {
    infos = new Map([['a', info('a', LOUD)]]);
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b']);
    const decks = await import('../djDecks');
    decks.openDecks();
    await flush();
    const level = levelOf(b.graph, a);
    const before = level.calls.length;
    decks.closeDecks();
    expect(level.calls.length).toBe(before);
    expect(lastTarget(level)).toBeCloseTo(MINUS_6, 6);
  });

  it('closing the view with Simple mode\'s crossfade Off ramps both levels to 0 dB', async () => {
    infos = new Map([['a', info('a', LOUD)], ['b', info('b', LOUD)]]);
    const b = await boot();
    const { a, n } = await playFirst(b, ['a', 'b']);
    const decks = await import('../djDecks');
    decks.openDecks();
    b.engine.playAt(1);
    await flush();
    expect(lastTarget(levelOf(b.graph, n))).toBeCloseTo(MINUS_6, 6);
    b.dj.setDjSettings({ crossfade: 'off' });
    expect(lastTarget(levelOf(b.graph, a))).toBeCloseTo(MINUS_6, 6);
    decks.closeDecks();
    for (const e of [a, n]) {
      expect(lastTarget(levelOf(b.graph, e))).toBe(1);
      expect(levelOf(b.graph, e).calls.some((c) => c[0] === 'set')).toBe(false);
    }
  });
});

describe('Mixes well › Load deck', () => {
  it('puts the track in as next and loads it into the free deck now, over the next track it held', async () => {
    const b = await boot();
    const { n } = await playFirst(b, ['a', 'b', 'c']);
    const decks = await import('../djDecks');
    // the decks' tick and its clock run on fake time; flush() keeps the real setTimeout
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    expect(decks.openDecks()).toBe(true);
    await flush();
    decks.loadFreeDeck(track('x'));
    const q = b.engine.usePlayerStore.getState().queue!.tracks.map((t) => t.localTrackId);
    expect(q).toEqual(['a', 'x', 'b', 'c']);
    expect(n.src).toContain('/stream/x?');
    expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
    // the free deck keeps it: the autoload does not take it back to b
    try {
      vi.advanceTimersByTime(1700);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('Play next after Load deck: the free deck keeps the loaded track', async () => {
    const b = await boot();
    await playFirst(b, ['a', 'b', 'c']);
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    expect(decks.openDecks()).toBe(true);
    await flush();
    try {
      decks.loadFreeDeck(track('x'));
      b.engine.enqueueResolvedTracks([track('y')], 'next');
      expect(b.engine.usePlayerStore.getState().queue!.tracks.map((t) => t.localTrackId)).toEqual(['a', 'y', 'x', 'b', 'c']);
      vi.advanceTimersByTime(1700);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });
});

describe('Mixes well › Load deck with Auto mix on', () => {
  /** Deck A plays a, deck B holds b, Auto mix on; the decks' tick runs on fake time. */
  async function mixing() {
    infos = new Map(['a', 'b', 'c', 'x'].map((id) => [id, info(id)]));
    const b = await boot();
    const { a } = await playFirst(b, ['a', 'b', 'c']);
    a.duration = 100;
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    expect(decks.openDecks()).toBe(true);
    await flush();
    decks.setAutoMix(true);
    // deck B takes the next track by itself, then Auto mix plans its way into it
    vi.advanceTimersByTime(1700);
    await flush();
    vi.advanceTimersByTime(40);
    return { b, a, decks };
  }
  const ids = (b: Booted) => b.engine.usePlayerStore.getState().queue!.tracks.map((t) => t.localTrackId);

  it('a transition still waiting: planned again with the loaded track', async () => {
    const { b, decks } = await mixing();
    try {
      expect(decks.autoMixPhase()).toBe('wait');
      expect(decks.useDecks.getState().decks[1].trackId).toBe('b');
      decks.loadFreeDeck(track('x'));
      expect(ids(b)).toEqual(['a', 'x', 'b', 'c']);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
      vi.advanceTimersByTime(40);
      expect(decks.autoMixPhase()).toBe('wait');
      vi.advanceTimersByTime(1700);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('the fade under way: b plays on, the track goes in after it and loads into the deck the fade frees', async () => {
    const { b, a, decks } = await mixing();
    try {
      // the outgoing track runs up to its fade
      for (let t = 60; t < 100 && decks.autoMixPhase() !== 'fading'; t += 0.1) { a.currentTime = t; vi.advanceTimersByTime(20); }
      expect(decks.autoMixPhase()).toBe('fading');
      decks.loadFreeDeck(track('x'));
      expect(ids(b)).toEqual(['a', 'b', 'x', 'c']);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('b');
      // the fade ends: deck B is heard, deck A (freed) loads x
      ctxs.forEach((c) => { c.currentTime += 60; });
      vi.advanceTimersByTime(40);
      expect(decks.autoMixPhase()).toBeNull();
      expect(decks.useDecks.getState().heard).toBe(1);
      vi.advanceTimersByTime(1700);
      expect(decks.useDecks.getState().decks[0].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  /**
   * The queue contents this engine sent (PUT /me/player/queue), in order, one per change. Only this
   * test's device: an earlier test's engine (another module instance, another device id) can still
   * save its place on a real timer into the shared fetch mock. A place saved again is not a change.
   */
  const edits = (device: string) => {
    const mine = (fetchMock.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit | undefined]>)
      .filter(([u, init]) => String(u).includes('/me/player/queue') && init?.method === 'PUT')
      .map(([, init]) => JSON.parse(String(init!.body)) as { deviceId: string; items: Array<{ id: string }> })
      .filter((body) => body.deviceId === device)
      .map((body) => body.items.map((t) => t.id).join(','));
    return mine.filter((items, k) => k === 0 || items !== mine[k - 1]);
  };

  it('Load deck during the fade is one queue edit', async () => {
    const { decks, a } = await mixing();
    try {
      for (let t = 60; t < 100 && decks.autoMixPhase() !== 'fading'; t += 0.1) { a.currentTime = t; vi.advanceTimersByTime(20); }
      const device = (await import('../deviceIdentity')).deviceId();
      const before = edits(device);
      expect(before).toEqual(['a,b,c']);
      decks.loadFreeDeck(track('x'));
      await flush();
      expect(edits(device)).toEqual([...before, 'a,b,x,c']);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('Play next while the transition waits: planned again for the new next track', async () => {
    const { b, decks } = await mixing();
    try {
      expect(decks.autoMixPhase()).toBe('wait');
      b.engine.enqueueResolvedTracks([track('x')], 'next');
      expect(ids(b)).toEqual(['a', 'x', 'b', 'c']);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
      vi.advanceTimersByTime(40);
      expect(decks.autoMixPhase()).toBe('wait');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('Mixes well › Play next during the fade: after the incoming track, which plays on', async () => {
    const { b, a, decks } = await mixing();
    try {
      for (let t = 60; t < 100 && decks.autoMixPhase() !== 'fading'; t += 0.1) { a.currentTime = t; vi.advanceTimersByTime(20); }
      decks.playNextInDecks(track('x'));
      expect(ids(b)).toEqual(['a', 'b', 'x', 'c']);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('b');
      expect(decks.autoMixPhase()).toBe('fading');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });
});

describe('Mixes well during a mix by hand', () => {
  const ids = (b: Booted) => b.engine.usePlayerStore.getState().queue!.tracks.map((t) => t.localTrackId);

  it('Load deck while the free deck plays: after it; the deck freed by the crossfader loads it', async () => {
    infos = new Map(['a', 'b', 'c', 'x'].map((id) => [id, info(id)]));
    const b = await boot();
    await playFirst(b, ['a', 'b', 'c']);
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      expect(decks.openDecks()).toBe(true);
      await flush();
      vi.advanceTimersByTime(1700);
      await flush();
      expect(decks.useDecks.getState().decks[1].trackId).toBe('b');
      decks.toggleDeck(1);
      await flush();
      decks.loadFreeDeck(track('x'));
      expect(ids(b)).toEqual(['a', 'b', 'x', 'c']);
      expect(decks.useDecks.getState().decks.map((d) => d.trackId)).toEqual(['a', 'b']);
      decks.setCrossfader(1);
      vi.advanceTimersByTime(40);
      expect(decks.useDecks.getState().heard).toBe(1);
      // A stops: it is free
      decks.toggleDeck(0);
      vi.advanceTimersByTime(1700);
      expect(decks.useDecks.getState().decks[0].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('Play next after Load deck: after the loaded track', async () => {
    const b = await boot();
    await playFirst(b, ['a', 'b', 'c']);
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      expect(decks.openDecks()).toBe(true);
      await flush();
      decks.loadFreeDeck(track('x'));
      decks.playNextInDecks(track('y'));
      expect(ids(b)).toEqual(['a', 'x', 'y', 'b', 'c']);
      vi.advanceTimersByTime(1700);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });
});

describe('a row whose analysis is pending (0105: its tempo served, key and loudness to come)', () => {
  /** How many times /me/dj/tracks was asked about `id`. */
  const asked = (id: string) => fetchMock.mock.calls.filter(([u]) => String(u).includes('/me/dj/tracks') && decodeURIComponent(String(u).split('ids=')[1] ?? '').split(',').includes(id)).length;

  it('Simple mode asks again while it is pending, then stops; a finished row without tempo or key is not asked again', async () => {
    infos = new Map([['a', info('a', { bpm: 120, trimEndMs: 99_000, analysisPending: true })], ['b', info('b')]]);
    const b = await boot();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { a } = await playFirst(b, ['a', 'b']);
      at(a, 10);
      await flush();
      const first = asked('a');
      expect(first).toBeGreaterThan(0);
      const bAsked = asked('b');
      vi.setSystemTime(Date.now() + 21_000);
      at(a, 11);
      await flush();
      expect(asked('a')).toBe(first + 1);
      // b finished (no tempo, no key): never again
      expect(asked('b')).toBe(bAsked);
      // measured now: one more answer, then no more asks
      infos.set('a', info('a', { bpm: 120, trimEndMs: 99_000, lufsIntegrated: -8, truePeakDbtp: -0.5, camelotKey: '8A', analysisPending: false }));
      vi.setSystemTime(Date.now() + 21_000);
      at(a, 12);
      await flush();
      const done = asked('a');
      vi.setSystemTime(Date.now() + 21_000);
      at(a, 13);
      await flush();
      expect(asked('a')).toBe(done);
    } finally { vi.useRealTimers(); }
  });

  it('Simple mode gives up on a row still pending after its tries', async () => {
    infos = new Map([['a', info('a', { bpm: 120, analysisPending: true })], ['b', info('b')]]);
    const b = await boot();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { a } = await playFirst(b, ['a', 'b']);
      for (let k = 0; k < 40; k++) { vi.setSystemTime(Date.now() + 21_000); at(a, 10 + k / 10); await flush(); }
      const n = asked('a');
      expect(n).toBeLessThanOrEqual(15);
      vi.setSystemTime(Date.now() + 21_000);
      at(a, 20);
      await flush();
      expect(asked('a')).toBe(n);
    } finally { vi.useRealTimers(); }
  });

  it('the decks ask again for a pending deck track while the view is open, and stop once it is measured', async () => {
    infos = new Map([['a', info('a', { bpm: 120, analysisPending: true })], ['b', info('b')]]);
    const b = await boot();
    await playFirst(b, ['a', 'b']);
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance', 'Date'] });
    try {
      expect(decks.openDecks()).toBe(true);
      await flush();
      const first = asked('a');
      expect(first).toBeGreaterThan(0);
      vi.setSystemTime(Date.now() + 21_000);
      vi.advanceTimersByTime(40);
      await flush();
      expect(asked('a')).toBe(first + 1);
      infos.set('a', info('a', { bpm: 120, lufsIntegrated: -8, truePeakDbtp: -0.5, analysisPending: false }));
      vi.setSystemTime(Date.now() + 21_000);
      vi.advanceTimersByTime(40);
      await flush();
      const done = asked('a');
      vi.setSystemTime(Date.now() + 21_000);
      vi.advanceTimersByTime(40);
      await flush();
      expect(asked('a')).toBe(done);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });
});

describe('the ask budget starts again on a later playback or deck load', () => {
  const asked = (id: string) => fetchMock.mock.calls.filter(([u]) => String(u).includes('/me/dj/tracks') && decodeURIComponent(String(u).split('ids=')[1] ?? '').split(',').includes(id)).length;

  it('Simple mode: played again, asked again', async () => {
    infos = new Map([['a', info('a', { bpm: 120, analysisPending: true })], ['b', info('b')]]);
    const b = await boot();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { a } = await playFirst(b, ['a', 'b']);
      for (let k = 0; k < 40; k++) { vi.setSystemTime(Date.now() + 21_000); at(a, 10 + k / 10); await flush(); }
      const n = asked('a');
      // b, then a again
      b.engine.playAt(1);
      await flush();
      b.engine.playAt(0);
      await flush();
      expect(asked('a')).toBe(n + 1);
    } finally { vi.useRealTimers(); }
  });

  it('the decks: loaded again, asked again', async () => {
    infos = new Map([['a', info('a')], ['b', info('b', { bpm: 120, analysisPending: true })]]);
    const b = await boot();
    await playFirst(b, ['a', 'b']);
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance', 'Date'] });
    try {
      expect(decks.openDecks()).toBe(true);
      await flush();
      b.engine.playAt(1);
      await flush();
      for (let k = 0; k < 40; k++) { vi.setSystemTime(Date.now() + 21_000); vi.advanceTimersByTime(40); await flush(); }
      const n = asked('b');
      vi.setSystemTime(Date.now() + 21_000);
      b.engine.playAt(1);
      await flush();
      expect(asked('b')).toBe(n + 1);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });
});

describe('codex round 3', () => {
  const ids = (b: Booted) => b.engine.usePlayerStore.getState().queue!.tracks.map((t) => t.localTrackId);
  const asked = (id: string) => fetchMock.mock.calls.filter(([u]) => String(u).includes('/me/dj/tracks') && decodeURIComponent(String(u).split('ids=')[1] ?? '').split(',').includes(id)).length;

  /** Deck A plays a, deck B took b by itself; Auto mix as asked; the tick on fake time. */
  async function opened(autoMix: boolean, list = ['a', 'b', 'c']) {
    infos = new Map([...list, 'x', 'y'].map((id) => [id, info(id)]));
    const b = await boot();
    const { a } = await playFirst(b, list);
    a.duration = 100;
    const decks = await import('../djDecks');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance', 'Date'] });
    expect(decks.openDecks()).toBe(true);
    await flush();
    if (autoMix) decks.setAutoMix(true);
    vi.advanceTimersByTime(1700);
    await flush();
    vi.advanceTimersByTime(40);
    return { b, a, decks };
  }

  it('Play next: a standby deck that took its track by itself takes the new next track at once', async () => {
    const { b, decks } = await opened(false);
    try {
      expect(decks.useDecks.getState().decks[1].trackId).toBe('b');
      b.engine.enqueueResolvedTracks([track('x')], 'next');
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('Next checks the standby deck against the queue before it plays it', async () => {
    const { b, decks } = await opened(false);
    try {
      // the queue changed without the decks hearing of it
      const s = b.engine.usePlayerStore.getState();
      const tracks = [...s.queue!.tracks];
      tracks.splice(1, 0, { ...track('x'), origin: 'queued', uid: 'ux' });
      b.engine.usePlayerStore.setState({ queue: { ...s.queue!, tracks } });
      b.engine.next();
      await flush();
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
      expect(decks.useDecks.getState().heard).toBe(1);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('a loaded suggestion taken out of the queue before the fade: the waiting mix goes to the next track', async () => {
    const { b, decks } = await opened(true);
    try {
      decks.loadFreeDeck(track('x'));
      vi.advanceTimersByTime(40);
      expect(decks.autoMixPhase()).toBe('wait');
      expect(ids(b)).toEqual(['a', 'x', 'b', 'c']);
      b.engine.removeFromQueue(1);
      expect(decks.useDecks.getState().decks[1].trackId).toBe('b');
      vi.advanceTimersByTime(40);
      expect(decks.autoMixPhase()).toBe('wait');
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('a loaded suggestion taken out with nothing after it: the deck is emptied', async () => {
    const { b, decks } = await opened(false, ['a']);
    try {
      decks.loadFreeDeck(track('x'));
      expect(decks.useDecks.getState().decks[1].trackId).toBe('x');
      b.engine.removeFromQueue(1);
      expect(decks.useDecks.getState().decks[1].trackId).toBeNull();
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('Load deck during a fade, refused once (409): made again after the incoming track on the synced queue', async () => {
    const { b, a, decks } = await opened(true);
    try {
      for (let t = 60; t < 100 && decks.autoMixPhase() !== 'fading'; t += 0.1) { a.currentTime = t; vi.advanceTimersByTime(20); }
      expect(decks.autoMixPhase()).toBe('fading');
      // another device added z at the end meanwhile
      serverQueue = { items: ['a', 'b', 'c', 'z'].map((id) => ({ ...track(id), origin: 'context' as const })), index: 0, deviceId: null };
      conflictOnce = true;
      decks.loadFreeDeck(track('x'));
      for (let k = 0; k < 4; k++) await flush();
      expect(ids(b)).toEqual(['a', 'b', 'x', 'c', 'z']);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('a queue edit saved or synced is announced (Mixes well asks again); a saved place is not', async () => {
    const { b, decks } = await opened(false);
    try {
      const before = b.engine.queueSaved();
      b.engine.enqueueResolvedTracks([track('y')], 'end');
      await flush();
      expect(b.engine.queueSaved()).toBe(before + 1);
      b.engine.persistOnHide();
      await flush();
      expect(b.engine.queueSaved()).toBe(before + 1);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });

  it('a failed analysis: no asks while it plays, asked again when it plays again', async () => {
    infos = new Map([['a', info('a')], ['b', info('b')]]);
    const b = await boot();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { a } = await playFirst(b, ['a', 'b']);
      at(a, 10);
      await flush();
      const n = asked('a');
      vi.setSystemTime(Date.now() + 21_000);
      at(a, 11);
      await flush();
      expect(asked('a')).toBe(n);
      b.engine.playAt(1);
      await flush();
      b.engine.playAt(0);
      await flush();
      expect(asked('a')).toBe(n + 1);
    } finally { vi.useRealTimers(); }
  });

  it('the decks: a failed analysis is asked for again when its track loads again', async () => {
    const { b, decks } = await opened(false);
    try {
      const n = asked('b');
      vi.setSystemTime(Date.now() + 21_000);
      vi.advanceTimersByTime(40);
      await flush();
      expect(asked('b')).toBe(n);
      b.engine.playAt(1);
      await flush();
      expect(asked('b')).toBe(n + 1);
    } finally { decks.closeDecks(); vi.useRealTimers(); }
  });
});
