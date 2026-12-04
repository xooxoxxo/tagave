/**
 * The DJ view on a phone (≤ 720px, direction A "Stacked"): the heard deck on
 * top (a tall waveform, Play, Cue, Sync, Pitch), the other deck under it as
 * a cue strip (a thin waveform, its name, its tempo, Play, Cue, Sync), the
 * crossfader with a 44px hit area, the queue, and a sheet along the bottom
 * edge: closed, a handle and EQ / Mixes well N; open, both decks' Filter
 * and EQ with the kills, or Mixes well for the heard track. The sheet's
 * body loads only when it is first opened (React.lazy, DjPhoneSheet.tsx).
 * Enter on the handle opens it, Escape closes it, focus goes back to the
 * control that opened it. While it shows, the sheet bar's height is
 * --dj-sheet-h on the root, so the Maintenance pill and toasts sit above it. Driven by props, like DjView.
 */
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import type { DeckIndex, DecksState } from '../djDecks';
import { effectiveBpm } from '../deckMath';
import { Chip, CueIcon, EmbossIconButton, Fader, PauseIcon, PlayIcon } from '../../../ui/primitives';
import { Deck, deckState, type DeckHandlers } from './Deck';
import { useMediaQuery } from '../../../lib/hooks/useMediaQuery';
import { Waveform } from './Waveform';
import { pillText } from './MixesWellDrawer';
import { crossfaderText } from './DjView';
import deckStyles from './DjView.module.css';
import styles from './DjPortraitLayout.module.css';

/** What the phone's sheet says about Mixes well: how many, the heard track's key and tempo. */
export interface MixesWellInfo {
  /** undefined while asked for */
  count?: number | undefined;
  camelotKey: string | null;
  bpm: number | null;
  /** the track the list is for (the heard one, or the one heard before while its list stays) */
  title?: string | undefined;
}

export type PhoneSheetTab = 'eq' | 'mixes';

export interface DjPortraitLayoutProps {
  state: Pick<DecksState, 'x' | 'heard' | 'decks'>;
  position: (i: DeckIndex) => number;
  deck: (i: DeckIndex) => DeckHandlers;
  onCrossfader: (x: number) => void;
  queue?: ReactNode;
  mixesWell?: ReactNode;
  mixesWellInfo?: MixesWellInfo | undefined;
  /** the sheet open on this tab at first (stories) */
  defaultSheet?: PhoneSheetTab | undefined;
}

/** "With Undertow · 8A · 122 BPM": Mixes well's heading, the heard track. */
export function mixesWithText(title: string, camelotKey: string | null, bpm: number | null): string {
  return [`With ${title}`, camelotKey, bpm != null ? `${Math.round(bpm)} BPM` : null].filter(Boolean).join(' · ');
}

/**
 * The deck on top: the heard one, but only once the crossfader is past the
 * middle band (0.45 to 0.55), so dragging around the middle does not swap
 * the decks back and forth.
 */
export function topDeck(prev: DeckIndex, heard: DeckIndex, x: number): DeckIndex {
  if (heard === prev) return prev;
  return x > 0.45 && x < 0.55 ? prev : heard;
}

/** Writes an element's height to a custom property on the root, following its size; returns the undo. */
export function publishHeight(el: Element, root: { style: { setProperty: (k: string, v: string) => void; removeProperty: (k: string) => void } }, name: string): () => void {
  const write = () => root.style.setProperty(name, `${Math.round(el.getBoundingClientRect().height * 10) / 10}px`);
  write();
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(write) : null;
  ro?.observe(el);
  return () => { ro?.disconnect(); root.style.removeProperty(name); };
}

const loadSheet = () => import('./DjPhoneSheet');
/** The sheet's body, loaded when the sheet first opens. */
export const DjPhoneSheetLazy = lazy(loadSheet);

export function DjPortraitLayout({ state, position, deck, onCrossfader, queue, mixesWell, mixesWellInfo, defaultSheet }: DjPortraitLayoutProps) {
  const heard = state.heard;
  const topRef = useRef<DeckIndex>(heard);
  topRef.current = topDeck(topRef.current, heard, state.x);
  const top = topRef.current;
  const other: DeckIndex = top === 0 ? 1 : 0;
  const letter = (i: DeckIndex) => (i === 0 ? 'A' : 'B');
  const [open, setOpen] = useState(defaultSheet != null);
  const [tab, setTab] = useState<PhoneSheetTab>(defaultSheet ?? 'eq');
  // mounted on first open, then kept so it can animate closed
  const [mounted, setMounted] = useState(defaultSheet != null);
  const handle = useRef<HTMLButtonElement>(null);
  // focus goes back to the control that opened the sheet
  const opener = useRef<HTMLElement | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bar.current;
    if (!el || typeof document === 'undefined') return;
    return publishHeight(el, document.documentElement, '--dj-sheet-h');
  }, []);
  const show = (t: PhoneSheetTab, from: HTMLElement | null) => { opener.current = from ?? handle.current; setTab(t); setMounted(true); setOpen(true); };
  const warm = () => { void loadSheet(); };
  const count = mixesWellInfo?.count;
  return (
    <div className={styles.body} data-layout="portrait">
      <Deck key={top} letter={letter(top)} deck={state.decks[top]} heard={top === heard} position={() => position(top)} variant="hero" {...deck(top)} />
      <CueStrip
        key={other}
        letter={letter(other)}
        state={state}
        index={other}
        position={() => position(other)}
        heard={other === heard}
        handlers={deck(other)}
        onLoad={mixesWell ? (from) => show('mixes', from) : undefined}
      />
      <div className={styles.crossfader}>
        <span className={styles.xfValue} aria-hidden="true">{crossfaderText(state.x)}</span>
        <Fader label="Crossfader" size="lg" value={state.x} min={0} max={1} step={0.005} defaultValue={0.5} format={crossfaderText} onChange={onCrossfader} start="A" end="B" />
      </div>
      {queue && (
        <section className={styles.queue} aria-label="Queue">
          <h2 className={deckStyles.queueTitle}>Queue</h2>
          {queue}
        </section>
      )}
      <div ref={bar} className={styles.sheetBar}>
        <button
          ref={handle}
          type="button"
          className={styles.handle}
          aria-label={mixesWell ? 'EQ and mixes well' : 'EQ'}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={(e) => show(tab === 'mixes' && !mixesWell ? 'eq' : tab, e.currentTarget)}
          onFocus={warm}
          onPointerEnter={warm}
        >
          <span className={styles.grab} aria-hidden="true" />
        </button>
        <div className={styles.peeks}>
          <button type="button" className={styles.peek} aria-haspopup="dialog" aria-expanded={open && tab === 'eq'} onClick={(e) => show('eq', e.currentTarget)} onFocus={warm} onPointerEnter={warm}>
            <span>EQ</span>
          </button>
          {mixesWell && (
            <button type="button" className={styles.peek} aria-haspopup="dialog" aria-expanded={open && tab === 'mixes'} onClick={(e) => show('mixes', e.currentTarget)} onFocus={warm} onPointerEnter={warm}>
              <span>Mixes well</span>{count != null && <span className={styles.count}>{count}</span>}
            </button>
          )}
        </div>
      </div>
      {mounted && (
        <Suspense fallback={null}>
          <DjPhoneSheetLazy
            open={open}
            onOpenChange={setOpen}
            tab={tab === 'mixes' && !mixesWell ? 'eq' : tab}
            onTab={setTab}
            returnFocus={opener}
            state={state}
            deck={deck}
            mixesWell={mixesWell}
            mixesWellInfo={mixesWellInfo}
          />
        </Suspense>
      )}
    </div>
  );
}

/** The deck not heard: a thin waveform, its name and tempo, Play, Cue, Sync, Load (Mixes well). */
function CueStrip({ letter, state, index, heard, position, handlers, onLoad }: {
  letter: 'A' | 'B';
  heard: boolean;
  state: DjPortraitLayoutProps['state'];
  index: DeckIndex;
  position: () => number;
  handlers: DeckHandlers;
  onLoad?: ((from: HTMLElement) => void) | undefined;
}) {
  const d = state.decks[index];
  const name = `Deck ${letter}`;
  const empty = !d.uid;
  const bpm = effectiveBpm(d.bpm, d.rate);
  const tempo = bpm != null ? pillText({ bpm, camelotKey: d.camelotKey }) : d.camelotKey;
  // a touch screen: the thin waveform still a 40px target
  const coarse = useMediaQuery('(pointer: coarse)');
  return (
    <section className={styles.strip} aria-label={name}>
      <div className={styles.stripHead}>
        <span className={deckStyles.letter}>{name}</span>
        <span className={deckStyles.state}>{deckState(d, heard)}</span>
      </div>
      <Waveform label={`${name} position`} peaks={d.peaks} durationSec={d.durationSec} bpm={d.bpm} firstBeatSec={d.firstBeatSec} position={position} onSeek={handlers.onSeek} height={coarse ? 40 : 28} />
      <div className={styles.stripRow}>
        <div className={styles.stripName}>
          <span className={styles.stripNames}>
            <span className={styles.stripTitle} dir="auto">{d.title || 'Empty'}</span>
            {d.artist && <span className={styles.stripArtist} dir="auto">{d.artist}</span>}
          </span>
          {tempo && <Chip>{tempo}</Chip>}
        </div>
        <div className={styles.stripActs}>
          <EmbossIconButton label={`${d.playing ? 'Pause' : 'Play'} ${name}`} disabled={empty} onClick={handlers.onToggle} aria-busy={d.loading || undefined}>
            {d.playing ? <PauseIcon /> : <PlayIcon />}
          </EmbossIconButton>
          <EmbossIconButton label={`Cue ${name}`} disabled={empty} onClick={handlers.onCue}><CueIcon /></EmbossIconButton>
          <button type="button" className={deckStyles.toggle} aria-pressed={d.sync} aria-label={`Sync ${name}`} disabled={empty || d.bpm == null} onClick={handlers.onSync}>Sync</button>
          {onLoad && <button type="button" className={deckStyles.toggle} aria-haspopup="dialog" onClick={(e) => onLoad(e.currentTarget)}>Load</button>}
        </div>
      </div>
    </section>
  );
}
