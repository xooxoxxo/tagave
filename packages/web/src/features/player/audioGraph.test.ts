/**
 * The page's audio graph (audioGraph.ts) on a fake context: element →
 * source → [deck effects] → level → gain → master, the level apart from
 * the crossfade gain.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Fake = { name: string; out: Fake[]; context: FakeContext; gain: FakeParam; connect(n: Fake): void; disconnect(n?: Fake): void };
type FakeParam = { value: number; calls: Array<[string, ...number[]]>; cancelScheduledValues(t: number): void; setValueAtTime(v: number, t: number): void; setTargetAtTime(v: number, t: number, c: number): void };
type FakeContext = { state: string; currentTime: number; destination: Fake; closed: boolean };

function param(ctx: FakeContext): FakeParam {
  const p: FakeParam = {
    value: 1,
    calls: [],
    cancelScheduledValues(t) { if (ctx.closed) throw new Error('closed'); p.calls.push(['cancel', t]); },
    setValueAtTime(v, t) { if (ctx.closed) throw new Error('closed'); p.calls.push(['set', v, t]); p.value = v; },
    setTargetAtTime(v, t, c) { if (ctx.closed) throw new Error('closed'); p.calls.push(['target', v, t, c]); },
  };
  return p;
}

function node(ctx: FakeContext, name: string): Fake {
  const n: Fake = {
    name, out: [], context: ctx, gain: param(ctx),
    connect(to) { n.out.push(to); },
    disconnect(to) { n.out = to ? n.out.filter((x) => x !== to) : []; },
  };
  return n;
}

let made: Fake[] = [];
let sources: Fake[] = [];

class FakeAudioContext {
  state = 'running';
  currentTime = 3;
  closed = false;
  destination: Fake;
  constructor() { this.destination = node(this as unknown as FakeContext, 'destination'); }
  addEventListener() {}
  async resume() {}
  createGain() { const g = node(this as unknown as FakeContext, `gain${made.length}`); made.push(g); return g; }
  createMediaElementSource() { const s = node(this as unknown as FakeContext, 'source'); sources.push(s); return s; }
}

vi.mock('./deckFx', () => ({
  DeckFx: class {
    input: Fake;
    output: Fake;
    constructor(ctx: FakeContext) { this.input = node(ctx, 'fx.in'); this.output = node(ctx, 'fx.out'); this.input.connect(this.output); }
    bypass() {}
  },
}));

const el = () => ({ paused: true, addEventListener() {} }) as unknown as HTMLMediaElement;

/** The names along the one path from a node to the destination. */
function path(from: Fake): string[] {
  const names = [from.name];
  let at = from;
  while (at.out.length) {
    expect(at.out).toHaveLength(1);
    at = at.out[0]!;
    names.push(at.name);
  }
  return names;
}

type Graph = typeof import('./audioGraph');
let g: Graph;

beforeEach(async () => {
  made = [];
  sources = [];
  vi.resetModules();
  vi.stubGlobal('AudioContext', FakeAudioContext);
  g = await import('./audioGraph');
});
afterEach(() => { vi.unstubAllGlobals(); });

const name = (n: unknown) => (n as Fake).name;
const fake = (n: unknown) => n as Fake;

describe('audioGraph levels', () => {
  it('routes element → source → level → gain → master', async () => {
    const a = el();
    expect(g.elementLevel(a)).toBeNull();
    expect(await g.routeElements([a])).toBe(true);
    const level = fake(g.elementLevel(a));
    const gain = fake(g.elementGain(a));
    expect(level).toBeTruthy();
    expect(level).not.toBe(gain);
    expect(path(sources[0]!)).toEqual(['source', level.name, gain.name, name(g.graphMaster()), 'destination']);
  });

  it('puts the deck effects before the level', async () => {
    const a = el();
    await g.routeElements([a]);
    const level = fake(g.elementLevel(a));
    const fx = g.deckEffects(a)!;
    expect(fx).toBeTruthy();
    expect(path(sources[0]!)).toEqual(['source', 'fx.in', 'fx.out', level.name, name(g.elementGain(a)), name(g.graphMaster()), 'destination']);
  });

  it('moves the level on the audio clock, in dB', async () => {
    const a = el();
    await g.routeElements([a]);
    const level = fake(g.elementLevel(a));
    g.setElementLevel(a, -6);
    const target = level.gain.calls.find((c) => c[0] === 'target')!;
    expect(target[1]).toBeCloseTo(0.501, 3);
    expect(target[2]).toBe(3);
    expect(target[3]).toBeCloseTo(0.25 / 3, 6);
    g.setElementLevel(a, 0, 0.6);
    const last = level.gain.calls.at(-1)!;
    expect(last.slice(0, 3)).toEqual(['target', 1, 3]);
    expect(last[3]).toBeCloseTo(0.2, 9);
  });

  it('resetGains leaves the levels; resetLevels puts them to 1', async () => {
    const a = el();
    await g.routeElements([a]);
    const level = fake(g.elementLevel(a));
    level.gain.value = 0.5;
    g.resetGains();
    expect(level.gain.value).toBe(0.5);
    expect(fake(g.elementGain(a)).gain.value).toBe(1);
    g.resetLevels();
    expect(level.gain.value).toBe(1);
  });

  it('a closed context or an unrouted element does nothing', async () => {
    const a = el();
    g.setElementLevel(a, -3);
    await g.routeElements([a]);
    fake(g.elementLevel(a)).context.closed = true;
    expect(() => g.setElementLevel(a, -3)).not.toThrow();
  });
});
