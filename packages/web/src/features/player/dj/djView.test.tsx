import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Fader, Knob, faderFill, keyValue, knobAngle } from '../../../ui/primitives';
import { DjHead, DjUnavailable, DjView, crossfaderText } from './DjView';
import { deckState } from './Deck';
import { DjPhoneSheetLazy, DjPortraitLayout, mixesWithText, publishHeight, topDeck, type DjPortraitLayoutProps } from './DjPortraitLayout';
import { viewKey } from '../DjPage';
import { djUnavailableText, djViewAvailability } from '../useDj';
import { EMPTY_INPUT, suggestions, type GrammarContext } from '../../../app/shell/searchGrammar';
import { FX_DEFAULTS, cloneFx } from '../deckFx';
import type { DeckView } from '../djDecks';

const deck = (o: Partial<DeckView> = {}): DeckView => ({
  uid: 'q1', trackId: 't1', title: 'Grid One', artist: 'Metro Nome', album: 'Grid Works', coverUrl: null, durationSec: 30, bpm: 120, firstBeatSec: 1.5, bpmConfidence: 0.95, camelotKey: null,
  rate: 1, sync: false, playing: false, loading: false, cue: 1.5, peaks: [0.2, 0.5, 0.9], fx: cloneFx(FX_DEFAULTS), ...o,
});
const handlers = () => ({ onToggle() {}, onCue() {}, onSync() {}, onPitch() {}, onSeek() {}, onFilter() {}, onBand() {}, onKill() {}, onEcho() {} });

describe('Knob and Fader', () => {
  it('are sliders with a name and a value as text', () => {
    const k = renderToStaticMarkup(<Knob label="Deck A low" caption="Low" value={-6} min={-12} max={12} step={0.5} defaultValue={0} format={(v) => `${v} dB`} onChange={() => undefined} />);
    expect(k).toContain('role="slider"');
    expect(k).toContain('aria-label="Deck A low"');
    expect(k).toContain('aria-valuetext="-6 dB"');
    expect(k).toContain('tabindex="0"');
    expect(k).toContain('data-away=""');
    const f = renderToStaticMarkup(<Fader label="Crossfader" value={0.25} min={0} max={1} onChange={() => undefined} start="A" end="B" />);
    expect(f).toContain('role="slider"');
    expect(f).toContain('aria-valuenow="0.25"');
    expect(f).toContain('aria-label="Crossfader"');
  });

  it('turn and fill by transform only', () => {
    expect(knobAngle(0, -12, 12)).toBe(0);
    expect(knobAngle(-12, -12, 12)).toBe(-135);
    expect(knobAngle(12, -12, 12)).toBe(135);
    expect(faderFill(0.25, false)).toBe('scaleX(0.25)');
    expect(faderFill(0.75, true)).toBe('translateX(50%) scaleX(0.25)');
    expect(faderFill(0.25, true)).toBe('translateX(25%) scaleX(0.25)');
    const f = renderToStaticMarkup(<Fader label="Pitch" value={2} min={-8} max={8} centred onChange={() => undefined} />);
    expect(f).toMatch(/style="transform:translateX\(62\.5%\)"/);
  });

  it('step by keys: arrows, pages, the ends, and back to rest', () => {
    const k = { value: 0, min: -12, max: 12, unit: 0.5, rest: 0 };
    expect(keyValue('ArrowUp', k)).toBe(0.5);
    expect(keyValue('ArrowLeft', k)).toBe(-0.5);
    expect(keyValue('PageUp', k)).toBe(5);
    expect(keyValue('Home', k)).toBe(-12);
    expect(keyValue('End', k)).toBe(12);
    expect(keyValue('Delete', { ...k, value: 7 })).toBe(0);
    expect(keyValue('a', k)).toBeNull();
    // a fiftieth of the range when that is more than a step
    expect(keyValue('ArrowRight', { value: 0, min: 0, max: 1, unit: 0.005, rest: 0 })).toBeCloseTo(0.02, 10);
  });
});

describe('the DJ view', () => {
  it('shows two decks, the crossfader and the queue, labels and values only', () => {
    const html = renderToStaticMarkup(
      <DjView state={{ x: 0.3, heard: 0, decks: [deck({ playing: true }), deck({ uid: null, title: '' })] }} position={() => 4} deck={handlers} onCrossfader={() => undefined} queue={<ol />} />,
    );
    expect(html).toContain('aria-label="Deck A"');
    expect(html).toContain('aria-label="Deck B"');
    expect(html).toContain('aria-label="Crossfader"');
    expect(html).toContain('aria-label="Deck A pitch"');
    expect(html).toContain('aria-label="Sync Deck A"');
    expect(html).toContain('aria-label="Kill Deck A low"');
    expect(html).toContain('aria-label="Deck A position"');
    expect(html).toContain('120.0');
    expect(html).toContain('Live');
    expect(html).toContain('Empty');
    expect(html).toContain('>Queue<');
  });

  it('shows the tempo heard: the BPM after Pitch', () => {
    const html = renderToStaticMarkup(<DjView state={{ x: 0, heard: 0, decks: [deck({ rate: 1.025 }), deck()] }} position={() => 0} deck={handlers} onCrossfader={() => undefined} />);
    expect(html).toContain('123.0');
    expect(html).toContain('+2.5 %');
  });

  it('names the deck states', () => {
    expect(deckState(deck({ playing: true }), true)).toBe('Live');
    expect(deckState(deck({ playing: true }), false)).toBe('Playing');
    expect(deckState(deck(), true)).toBe('Loaded');
    expect(deckState(deck({ uid: null }), false)).toBe('Empty');
    expect(crossfaderText(0)).toBe('A 100 % · B 0 %');
    expect(crossfaderText(0.5)).toBe('A 71 % · B 71 %');
  });

  it('has Auto mix as Off/On in its header', () => {
    const html = renderToStaticMarkup(<DjHead auto onAuto={() => undefined} onClose={() => undefined} />);
    expect(html).toContain('aria-label="Auto mix"');
    expect(html).toMatch(/checked="" value="on"/);
    expect(html).toContain('aria-label="Close DJ"');
  });

  it('says why when it cannot run here', () => {
    expect(djViewAvailability({ moduleOn: true, availableHere: true, casting: false, remoteDeviceId: null })).toBe('ok');
    expect(djViewAvailability({ moduleOn: false, availableHere: true, casting: false, remoteDeviceId: null })).toBe('off');
    expect(djViewAvailability({ moduleOn: true, availableHere: false, casting: false, remoteDeviceId: null })).toBe('device');
    expect(djViewAvailability({ moduleOn: true, availableHere: true, casting: true, remoteDeviceId: null })).toBe('casting');
    expect(djViewAvailability({ moduleOn: true, availableHere: true, casting: false, remoteDeviceId: 'd2' })).toBe('elsewhere');
    expect(djViewAvailability({ moduleOn: null, availableHere: true, casting: false, remoteDeviceId: null })).toBe('unknown');
    expect(djUnavailableText('device')).toBe('Not on this device');
    expect(djUnavailableText('elsewhere')).toBe('Not on this device');
    expect(djUnavailableText('casting')).toBe('Casting');
    expect(djUnavailableText('ok')).toBeNull();
    expect(renderToStaticMarkup(<DjUnavailable value="Casting" />)).toContain('role="status">Casting<');
  });
});

describe('the DJ view\'s keys', () => {
  const ev = (key: string, more: Partial<KeyboardEvent> = {}) => ({ key, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, ...more });
  const el = (tag: string, role: string | null = null) => ({ tagName: tag, getAttribute: (n: string) => (n === 'role' ? role : null), closest: () => null }) as unknown as Element;

  it('moves the crossfader with ←/→ and kills with 1, 2, 3', () => {
    expect(viewKey(ev('ArrowLeft'), el('DIV'))).toBe('left');
    expect(viewKey(ev('ArrowRight'), null)).toBe('right');
    expect(viewKey(ev('1'), el('BUTTON'))).toBe('low');
    expect(viewKey(ev('2'), null)).toBe('mid');
    expect(viewKey(ev('3'), null)).toBe('high');
  });

  it('leaves fields, sliders, radios and modified keys alone', () => {
    expect(viewKey(ev('ArrowLeft'), el('INPUT'))).toBeNull();
    expect(viewKey(ev('1'), el('TEXTAREA'))).toBeNull();
    expect(viewKey(ev('ArrowLeft'), el('DIV', 'slider'))).toBeNull();
    expect(viewKey(ev('ArrowRight'), el('INPUT', 'radio'))).toBeNull();
    expect(viewKey(ev('1', { metaKey: true }), null)).toBeNull();
    expect(viewKey(ev('ArrowLeft', { defaultPrevented: true }), null)).toBeNull();
    expect(viewKey(ev('4'), null)).toBeNull();
  });
});

describe('⌘K /dj', () => {
  const ctx: GrammarContext = { playlists: true, player: true, dj: true };
  it('offers /dj where the view can run, and only there', () => {
    expect(suggestions({ ...EMPTY_INPUT, text: '/' }, ctx)!.map((s) => s.primary)).toEqual(['/play', '/queue', '/shuffle', '/go', '/theme', '/dj']);
    expect(suggestions({ ...EMPTY_INPUT, text: '/d' }, ctx)).toEqual([{ type: 'command', primary: '/dj', secondary: 'DJ', command: 'dj' }]);
    expect(suggestions({ ...EMPTY_INPUT, text: '/d' }, { ...ctx, dj: false })).toEqual([]);
    expect(suggestions({ ...EMPTY_INPUT, text: '/', scope: 'song' }, ctx)!.map((s) => s.primary)).not.toContain('/dj');
  });
});

describe('the DJ view on a phone (portrait)', () => {
  const mixes = <ul aria-label="Mixes well"><li>Harbour Line</li></ul>;
  const props = (o: Partial<DjPortraitLayoutProps> = {}): DjPortraitLayoutProps => ({
    state: { x: 0.7, heard: 1, decks: [deck({ title: 'Glass Stairs', artist: 'Ines Varga', bpm: 121, camelotKey: '9A' }), deck({ uid: 'q2', title: 'Undertow', playing: true, bpm: 122, camelotKey: '8A' })] },
    position: () => 4, deck: handlers, onCrossfader: () => undefined, ...o,
  });

  it('puts the heard deck on top, the other as a cue strip, then the crossfader', () => {
    const html = renderToStaticMarkup(<DjPortraitLayout {...props()} />);
    expect(html).toContain('data-layout="portrait"');
    const heard = html.indexOf('aria-label="Deck B"');
    const strip = html.indexOf('aria-label="Deck A"');
    const fader = html.indexOf('aria-label="Crossfader"');
    expect(heard).toBeGreaterThan(-1);
    expect(strip).toBeGreaterThan(heard);
    expect(fader).toBeGreaterThan(strip);
    // the heard deck: a tall waveform, Play, Cue, Sync, Pitch; its EQ lives in the sheet
    expect(html).toContain('style="height:96px"');
    expect(html).toContain('aria-label="Pause Deck B"');
    expect(html).toContain('aria-label="Cue Deck B"');
    expect(html).toContain('aria-label="Sync Deck B"');
    expect(html).toContain('aria-label="Deck B pitch"');
    expect(html).not.toContain('aria-label="Kill Deck B low"');
    // the cue strip: a thin waveform, the name, the tempo, Cue
    expect(html).toContain('style="height:28px"');
    expect(html).toContain('Glass Stairs');
    expect(html).toContain('9A · 121 BPM');
    expect(html).toContain('Ines Varga');
    // the heard deck names its key by the tempo
    expect(html).toContain('BPM · 8A');
    expect(html).toContain('aria-label="Cue Deck A"');
    expect(html).not.toContain('aria-label="Deck A pitch"');
  });

  it('gives the crossfader a 44px hit area', () => {
    const html = renderToStaticMarkup(<DjPortraitLayout {...props()} />);
    expect(html).toMatch(/data-size="lg"[^>]*role="slider"[^>]*aria-label="Crossfader"|role="slider"[^>]*aria-label="Crossfader"[^>]*data-size="lg"/);
    const css = readFileSync(new URL('../../../ui/primitives/Fader.module.css', import.meta.url), 'utf8');
    const lg = /\.lg \.fader\s*\{[^}]*height:\s*(\d+)px/.exec(css);
    expect(Number(lg?.[1])).toBeGreaterThanOrEqual(44);
  });

  it('has the sheet closed, with a handle and EQ and Mixes well N', () => {
    const html = renderToStaticMarkup(<DjPortraitLayout {...props({ mixesWell: mixes, mixesWellInfo: { count: 6, camelotKey: '8A', bpm: 122 } })} />);
    expect(html).toMatch(/<button[^>]*aria-label="EQ and mixes well"[^>]*aria-expanded="false"|<button[^>]*aria-expanded="false"[^>]*aria-label="EQ and mixes well"/);
    expect(html).toMatch(/>EQ</);
    expect(html).toMatch(/>Mixes well<\/span><span[^>]*>6</);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('Harbour Line');
    // the count unknown: no number
    const loading = renderToStaticMarkup(<DjPortraitLayout {...props({ mixesWell: mixes })} />);
    expect(loading).toMatch(/>Mixes well<\/span><\/button>/);
    // no Mixes well (the module off): EQ only
    const off = renderToStaticMarkup(<DjPortraitLayout {...props()} />);
    expect(off).toMatch(/>EQ</);
    expect(off).not.toContain('Mixes well');
  });

  it('loads the sheet lazily', () => {
    expect((DjPhoneSheetLazy as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.lazy'));
  });

  it('heads Mixes well with the heard track, its key and tempo', () => {
    expect(mixesWithText('Undertow', '8A', 122.4)).toBe('With Undertow · 8A · 122 BPM');
    expect(mixesWithText('Undertow', null, 122)).toBe('With Undertow · 122 BPM');
    expect(mixesWithText('Undertow', null, null)).toBe('With Undertow');
  });
});

describe('the phone DJ view, fix round 1', () => {
  const css = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const coarse = (source: string) => [...source.matchAll(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');

  it('shows the tempo alone when the key is unknown', () => {
    const html = renderToStaticMarkup(<DjPortraitLayout state={{ x: 0.2, heard: 0, decks: [deck(), deck({ uid: 'q2', title: 'Far', bpm: 121 })] }} position={() => 0} deck={handlers} onCrossfader={() => undefined} />);
    expect(html).toContain('>121 BPM<');
    expect(html).not.toContain('BPM ·');
  });

  it('swaps the decks only past the middle band (0.45 to 0.55)', () => {
    expect(topDeck(0, 1, 0.52)).toBe(0);
    expect(topDeck(0, 1, 0.56)).toBe(1);
    expect(topDeck(1, 0, 0.48)).toBe(1);
    expect(topDeck(1, 0, 0.44)).toBe(0);
    expect(topDeck(1, 1, 0.5)).toBe(1);
  });

  it('publishes the sheet bar height on the root while mounted, and removes it', () => {
    const props = new Map<string, string>();
    const root = { style: { setProperty: (k: string, v: string) => props.set(k, v), removeProperty: (k: string) => props.delete(k) } };
    const el = { getBoundingClientRect: () => ({ height: 92.4 }) } as unknown as Element;
    const stop = publishHeight(el, root, '--dj-sheet-h');
    expect(props.get('--dj-sheet-h')).toBe('92.4px');
    stop();
    expect(props.has('--dj-sheet-h')).toBe(false);
  });

  it('lifts the Maintenance pill and the toasts over the sheet bar', () => {
    expect(css('../../../app/shell/Layout.module.css')).toMatch(/\.modePill\s*\{[^}]*bottom:\s*calc\([^;]*var\(--dj-sheet-h, 0px\)/);
    expect(css('../../../ui/primitives/Toast.module.css')).toMatch(/\.region\s*\{[^}]*bottom:\s*calc\([^;]*var\(--dj-sheet-h, 0px\)/);
  });

  it('gives every phone control a 40px touch target under a coarse pointer', () => {
    const dj = coarse(css('./DjView.module.css'));
    expect(dj).toMatch(/\.toggle[^{]*\{[^}]*min-height:\s*40px/);
    expect(dj).toMatch(/\.kill::before\s*\{[^}]*height:\s*max\(100%, 40px\)/);
    expect(coarse(css('../../../ui/primitives/Knob.module.css'))).toMatch(/\.dial\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px/);
    expect(coarse(css('../../../ui/primitives/Fader.module.css'))).toMatch(/\.fader\s*\{[^}]*height:\s*40px/);
  });

  it('clips the Fader runner on its runway, not the whole Fader', () => {
    const fader = css('../../../ui/primitives/Fader.module.css');
    expect(fader).toMatch(/\.runway\s*\{[^}]*overflow:\s*clip/);
    expect(/\.fader\s*\{[^}]*overflow:/.exec(fader)).toBeNull();
  });
});

describe('the phone sheet bar', () => {
  it('sits under the phone navigation (its drawer and scrim are at --z-sticky)', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('./DjPortraitLayout.module.css', import.meta.url), 'utf8');
    const bar = /\.sheetBar \{([\s\S]*?)\}/.exec(css)?.[1] ?? '';
    expect(bar).toContain('z-index: calc(var(--z-sticky) - 1)');
  });
});
