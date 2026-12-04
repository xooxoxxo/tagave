/**
 * Mixes well (the DJ view's suggestions for the heard deck's track): each
 * row's Camelot · BPM pill and key relation, Load deck <free> and Play next,
 * the label and value while there is nothing to list; the query that feeds
 * it follows the heard deck's track.
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { keepPreviousData } from '@tanstack/react-query';
import type { DjMixesWellItem, DjMixesWellView, QueueTrack } from '@tagave/shared';
import { Button } from '../../../ui/primitives';
import { MixesWellDrawer, keyRelation, pillText } from './MixesWellDrawer';
import { mixesWellQuery, mixesWellSource, mixesWellStale, mixesWellTitle, withoutQueued } from '../useMixesWell';
import { DjView } from './DjView';
import { EchoOff } from './DjPhoneSheet';
import { FX_DEFAULTS, cloneFx } from '../deckFx';
import type { DeckView } from '../djDecks';

const track = (id: string, title: string, artist = 'Juno Park'): QueueTrack => ({
  localTrackId: id, discNo: 1, trackNo: 1, title, artist, album: 'Harbour', albumArtist: artist, durationMs: 300_000,
  container: 'flac', codec: 'flac', lossless: true, mime: 'audio/flac', available: true, reason: null,
  albumId: `al-${id}`, coverUrl: null, artists: [], year: null,
});
const item = (id: string, title: string, o: Partial<DjMixesWellItem> = {}): DjMixesWellItem => ({
  track: track(id, title), bpm: 122.4, camelotKey: '8A', keyMatch: 'same', tempo: 'same', ...o,
});
const view = (items: DjMixesWellItem[], camelotKey: string | null = '8A'): DjMixesWellView => ({ source: { localTrackId: 'src', bpm: 122, camelotKey }, items });

/** Every Button in the drawer's tree, with its text. */
function buttons(node: ReactNode): Array<{ text: string; props: Record<string, unknown> }> {
  const out: Array<{ text: string; props: Record<string, unknown> }> = [];
  const text = (n: ReactNode): string => (typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(text).join('') : isValidElement(n) ? text((n.props as { children?: ReactNode }).children) : '');
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!isValidElement(n)) return;
    const el = n as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
    if (el.type === Button) out.push({ text: text(el.props.children), props: el.props });
    walk(el.props.children);
  };
  walk(node);
  return out;
}

describe('Mixes well rows', () => {
  it('a pill of the Camelot key and the BPM, rounded; the BPM alone without a key', () => {
    expect(pillText(item('a', 'A'))).toBe('8A · 122 BPM');
    expect(pillText(item('a', 'A', { bpm: 121.6, camelotKey: null }))).toBe('122 BPM');
    const html = renderToStaticMarkup(<MixesWellDrawer view={view([item('a', 'Harbour Line'), item('b', 'Fold', { camelotKey: null, keyMatch: null, bpm: 120.2 })])} freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} />);
    expect(html).toContain('8A · 122 BPM');
    expect(html).toContain('>120 BPM<');
    expect(html).toContain('Harbour Line');
    expect(html).toContain('Juno Park');
    expect(html).not.toContain('—');
  });

  it('the key relation: same, up one, down one (12 and 1 wrap), relative, none without a key', () => {
    expect(keyRelation('8A', item('a', 'A', { camelotKey: '8A', keyMatch: 'same' }))).toBe('Same key');
    expect(keyRelation('8A', item('a', 'A', { camelotKey: '9A', keyMatch: 'adjacent' }))).toBe('Up one');
    expect(keyRelation('8A', item('a', 'A', { camelotKey: '7A', keyMatch: 'adjacent' }))).toBe('Down one');
    expect(keyRelation('12B', item('a', 'A', { camelotKey: '1B', keyMatch: 'adjacent' }))).toBe('Up one');
    expect(keyRelation('1B', item('a', 'A', { camelotKey: '12B', keyMatch: 'adjacent' }))).toBe('Down one');
    expect(keyRelation('8A', item('a', 'A', { camelotKey: '8B', keyMatch: 'relative' }))).toBe('Relative');
    expect(keyRelation(null, item('a', 'A', { keyMatch: null }))).toBeNull();
    const html = renderToStaticMarkup(<MixesWellDrawer view={view([item('a', 'A', { camelotKey: '9A', keyMatch: 'adjacent' })])} freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} />);
    expect(html).toContain('Up one');
  });

  it('Load deck <free> and Play next hand the row\'s track over', () => {
    const onLoad = vi.fn();
    const onPlayNext = vi.fn();
    const a = item('a', 'Harbour Line');
    const tree = MixesWellDrawer({ view: view([a]), freeDeck: 'B', onLoad, onPlayNext });
    const keys = buttons(tree);
    expect(keys.map((k) => k.text)).toEqual(['Load deck B', 'Play next']);
    expect(keys[0]!.props['aria-label']).toBe('Load deck B: Harbour Line');
    (keys[0]!.props.onClick as () => void)();
    expect(onLoad).toHaveBeenCalledWith(a.track);
    (keys[1]!.props.onClick as () => void)();
    expect(onPlayNext).toHaveBeenCalledWith(a.track);
    // deck A free: its letter
    expect(buttons(MixesWellDrawer({ view: view([a]), freeDeck: 'A', onLoad, onPlayNext }))[0]!.text).toBe('Load deck A');
  });

  it('a stale list (another heard track): still shown, its actions off', () => {
    const tree = MixesWellDrawer({ view: view([item('a', 'Harbour Line')]), freeDeck: 'B', onLoad: () => undefined, onPlayNext: () => undefined, stale: true });
    expect(buttons(tree).map((k) => k.props.disabled)).toEqual([true, true]);
    const html = renderToStaticMarkup(<MixesWellDrawer view={view([item('a', 'Harbour Line')])} freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} stale />);
    expect(html).toContain('Harbour Line');
    expect(html).toContain('aria-busy="true"');
    expect(buttons(MixesWellDrawer({ view: view([item('a', 'A')]), freeDeck: 'B', onLoad: () => undefined, onPlayNext: () => undefined })).map((k) => k.props.disabled)).toEqual([undefined, undefined]);
  });

  it('nothing to list: the label Mixes well and a value (None, Loading, Not available)', () => {
    const empty = renderToStaticMarkup(<MixesWellDrawer view={view([])} freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} />);
    expect(empty).toContain('Mixes well');
    expect(empty).toContain('None');
    expect(empty).not.toContain('<ul');
    const loading = renderToStaticMarkup(<MixesWellDrawer view={undefined} loading freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} />);
    expect(loading).toContain('Mixes well');
    expect(loading).toContain('Loading');
    const failed = renderToStaticMarkup(<MixesWellDrawer view={undefined} error freeDeck="B" onLoad={() => undefined} onPlayNext={() => undefined} />);
    expect(failed).toContain('Not available');
  });
});

describe('the Mixes well query', () => {
  const deck = (o: Partial<DeckView> = {}): DeckView => ({
    uid: 'q1', trackId: 't1', title: 'Undertow', artist: 'Mira', album: 'U', coverUrl: null, durationSec: 30, bpm: 122, firstBeatSec: 0, bpmConfidence: 1, camelotKey: null,
    rate: 1, sync: false, playing: true, loading: false, cue: 0, peaks: [], fx: cloneFx(FX_DEFAULTS), ...o,
  });

  it('follows the heard deck\'s track id', () => {
    const decks: [DeckView, DeckView] = [deck(), deck({ uid: 'q2', trackId: 't2' })];
    expect(mixesWellSource({ heard: 0, decks })).toBe('t1');
    expect(mixesWellSource({ heard: 1, decks })).toBe('t2');
    expect(mixesWellSource({ heard: 1, decks: [decks[0], deck({ uid: null, trackId: null })] })).toBeNull();
  });

  it('is keyed by the track, kept a minute, off without a track', () => {
    const q = mixesWellQuery('t1');
    expect(q.queryKey).toEqual(['dj', 'mixes-well', 't1']);
    expect(q.staleTime).toBe(60_000);
    expect(q.enabled).toBe(true);
    expect(mixesWellQuery(null).enabled).toBe(false);
    // the heard track changes: the last list stays until the new one comes (no Loading in between)
    expect(q.placeholderData).toBe(keepPreviousData);
  });

  it('asks again every 15 s while the source is being measured, a bounded number of times', () => {
    type State = { dataUpdateCount: number; errorUpdateCount: number; error: unknown };
    const every = (pending: boolean, state: Partial<State>) => (mixesWellQuery('t1', pending).refetchInterval as (q: { state: State }) => number | false)({ state: { dataUpdateCount: 0, errorUpdateCount: 0, error: null, ...state } });
    expect(every(true, { dataUpdateCount: 1 })).toBe(15_000);
    expect(every(false, { dataUpdateCount: 1 })).toBe(false);
    expect(every(true, { dataUpdateCount: 20 })).toBe(false);
    // failed polls count too, and a 404 (the module off) stops them
    expect(every(true, { dataUpdateCount: 5, errorUpdateCount: 15 })).toBe(false);
    expect(every(true, { dataUpdateCount: 1, errorUpdateCount: 1, error: { status: 404 } })).toBe(false);
    expect(every(true, { dataUpdateCount: 1, errorUpdateCount: 1, error: { status: 503 } })).toBe(15_000);
  });

  it('the list is stale while it is for another track than the heard one', () => {
    const v = view([item('a', 'A')]);
    expect(mixesWellStale(v, 'src')).toBe(false);
    expect(mixesWellStale(v, 'SRC')).toBe(false);
    expect(mixesWellStale(v, 'other')).toBe(true);
    expect(mixesWellStale(undefined, 'src')).toBe(false);
  });

  it('the heading keeps the title of the track the list is for until the heard track\'s list comes', () => {
    const v = view([item('a', 'A')]);
    const seen = new Map([['src', 'Undertow']]);
    expect(mixesWellTitle(v, 'src', 'Undertow', seen)).toBe('Undertow');
    expect(mixesWellTitle(v, 'other', 'Glass Stairs', seen)).toBe('Undertow');
    expect(mixesWellTitle(undefined, 'other', 'Glass Stairs', seen)).toBe('Glass Stairs');
  });

  it('leaves out what is already in the queue (Play next and Load show at once)', () => {
    const v = view([item('a', 'A'), item('b', 'B')]);
    expect(withoutQueued(v, [{ localTrackId: 'b' }])?.items.map((i) => i.track.localTrackId)).toEqual(['a']);
    expect(withoutQueued(undefined, [])).toBeUndefined();
  });
});

describe('the DJ view with Mixes well', () => {
  const deck = (o: Partial<DeckView> = {}): DeckView => ({
    uid: 'q1', trackId: 't1', title: 'Undertow', artist: 'Mira', album: 'U', coverUrl: null, durationSec: 30, bpm: 122, firstBeatSec: 0, bpmConfidence: 1, camelotKey: null,
    rate: 1, sync: false, playing: true, loading: false, cue: 0, peaks: [], fx: cloneFx(FX_DEFAULTS), ...o,
  });
  const props = { state: { x: 0, heard: 0 as const, decks: [deck(), deck()] as [DeckView, DeckView] }, position: () => 0, deck: () => ({ onToggle() {}, onCue() {}, onSync() {}, onPitch() {}, onSeek() {}, onFilter() {}, onBand() {}, onKill() {}, onEcho() {} }), onCrossfader: () => undefined };

  it('the queue section becomes tabs, Queue | Mixes well, only with the slot', () => {
    const plain = renderToStaticMarkup(<DjView {...props} queue={<ol data-q="" />} />);
    expect(plain).not.toContain('role="tablist"');
    expect(plain).toContain('<h2');
    const tabbed = renderToStaticMarkup(<DjView {...props} queue={<ol data-q="" />} mixesWell={<ul data-mw="" />} />);
    expect(tabbed).toContain('role="tablist"');
    expect(tabbed).toMatch(/role="tab"[^>]*>.*Queue/);
    expect(tabbed).toContain('Mixes well');
    expect(tabbed).toContain('role="tabpanel"');
    // Queue first; Mixes well when asked
    expect(tabbed).toContain('data-q=""');
    expect(tabbed).not.toContain('data-mw=""');
    const mixes = renderToStaticMarkup(<DjView {...props} queue={<ol data-q="" />} mixesWell={<ul data-mw="" />} defaultPanel="mixes" />);
    expect(mixes).toContain('data-mw=""');
    expect(mixes).not.toContain('data-q=""');
  });
});

describe('the phone EQ sheet: Echo', () => {
  it('shows only while the deck\'s echo is on, and turns it off', () => {
    expect(renderToStaticMarkup(<EchoOff letter="B" mix={0} onEcho={() => undefined} />)).toBe('');
    const html = renderToStaticMarkup(<EchoOff letter="B" mix={0.3} onEcho={() => undefined} />);
    expect(html).toContain('>Echo<');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="Deck B echo"');
    const onEcho = vi.fn();
    const el = EchoOff({ letter: 'B', mix: 0.3, onEcho }) as ReactElement<{ onClick: () => void }>;
    el.props.onClick();
    expect(onEcho).toHaveBeenCalledWith({ mix: 0 });
  });
});
