/**
 * The DJ view (Advanced mode, vault "tagave - DJ Module"; direction B of the
 * prototype): two decks side by side (stacked on a phone), the crossfader,
 * then the queue; given Mixes well, the queue's section is two tabs, Queue |
 * Mixes well. Auto mix Off/On in the header. Labels and values only. On a
 * phone (≤ 720px) it is DjPortraitLayout instead: the heard deck on top,
 * the other as a cue strip, EQ and Mixes well in a sheet.
 * Driven by props (stories); pages/DjPage.tsx connects it.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { DeckIndex, DecksState } from '../djDecks';
import { BackIcon, EmbossIconButton, Fader, SegmentedControl, Tabs, tabIdFor } from '../../../ui/primitives';
import { useMediaQuery, PHONE_QUERY } from '../../../lib/hooks/useMediaQuery';
import { Deck, type DeckHandlers } from './Deck';
import { DjPortraitLayout, type MixesWellInfo, type PhoneSheetTab } from './DjPortraitLayout';
import styles from './DjView.module.css';

export interface DjViewProps {
  state: Pick<DecksState, 'x' | 'heard' | 'decks'>;
  position: (i: DeckIndex) => number;
  deck: (i: DeckIndex) => DeckHandlers;
  onCrossfader: (x: number) => void;
  /** the queue (QueuePanel) */
  queue?: ReactNode;
  /** Mixes well (MixesWellDrawer): with it, the queue's section is tabs */
  mixesWell?: ReactNode;
  /** the tab shown first (stories) */
  defaultPanel?: QueuePanelTab | undefined;
  /** Mixes well's count and the heard track's key and tempo (the phone's sheet) */
  mixesWellInfo?: MixesWellInfo | undefined;
  /** the phone's sheet open on this tab at first (stories) */
  defaultSheet?: PhoneSheetTab | undefined;
}

export type QueuePanelTab = 'queue' | 'mixes';

const ON_OFF = [{ value: 'off' as const, label: 'Off' }, { value: 'on' as const, label: 'On' }];

/** "A 71 · B 71" (equal power). */
export function crossfaderText(x: number): string {
  const a = Math.round(Math.cos((x * Math.PI) / 2) * 100);
  const b = Math.round(Math.sin((x * Math.PI) / 2) * 100);
  return `A ${a} % · B ${b} %`;
}

/** The view's header: Close, "DJ", Auto mix Off/On (PageShell's hero). */
export function DjHead({ auto, onAuto, onClose }: { auto?: boolean; onAuto?: ((on: boolean) => void) | undefined; onClose: () => void }) {
  return (
    <div className={styles.head}>
      <EmbossIconButton label="Close DJ" place="header" onClick={onClose}><BackIcon /></EmbossIconButton>
      <h1 className={styles.heading}>DJ</h1>
      {onAuto && (
        <div className={styles.auto}>
          <span className={styles.ctlLabel} aria-hidden="true">Auto mix</span>
          <SegmentedControl label="Auto mix" size="sm" value={auto ? 'on' : 'off'} onChange={(v) => onAuto(v === 'on')} options={ON_OFF} />
        </div>
      )}
    </div>
  );
}

/** The decks, the crossfader and the queue (inside the page's PageShell, under DjHead). */
export function DjView(props: DjViewProps) {
  const phone = useMediaQuery(PHONE_QUERY);
  return phone ? <DjPortraitLayout {...props} /> : <DjWideLayout {...props} />;
}

/** Wider than a phone: the decks side by side (stacked under 900px), the crossfader, the queue. */
function DjWideLayout({ state, position, deck, onCrossfader, queue, mixesWell, defaultPanel }: DjViewProps) {
  // Mixes well's tabs go (the module off, no heard track) while focus is in them: focus goes to the queue's heading
  const heading = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || mixesWell) return;
    refocus.current = false;
    heading.current?.focus();
  }, [mixesWell]);
  return (
    <div className={styles.body}>
      <div className={styles.decks}>
        {([0, 1] as const).map((i) => (
          <Deck key={i} letter={i === 0 ? 'A' : 'B'} deck={state.decks[i]} heard={state.heard === i} position={() => position(i)} {...deck(i)} />
        ))}
      </div>
      <div className={styles.crossfader}>
        <Fader label="Crossfader" value={state.x} min={0} max={1} step={0.005} defaultValue={0.5} format={crossfaderText} onChange={onCrossfader} start="A" end="B" />
      </div>
      {mixesWell ? (
        <QueueTabs queue={queue} mixesWell={mixesWell} defaultPanel={defaultPanel} onLeaveWithFocus={() => { refocus.current = true; }} />
      ) : queue && (
        <section className={styles.queue} aria-label="Queue">
          <h2 ref={heading} tabIndex={-1} className={styles.queueTitle}>Queue</h2>
          {queue}
        </section>
      )}
    </div>
  );
}

const PANELS = [{ value: 'queue', label: 'Queue' }, { value: 'mixes', label: 'Mixes well' }];

/** Queue | Mixes well, the panel under the tabs. */
function QueueTabs({ queue, mixesWell, defaultPanel = 'queue', onLeaveWithFocus }: { queue: ReactNode; mixesWell: ReactNode; defaultPanel?: QueuePanelTab | undefined; onLeaveWithFocus: () => void }) {
  const [tab, setTab] = useState<QueuePanelTab>(defaultPanel);
  const panelId = useId();
  const section = useRef<HTMLElement>(null);
  const leave = useRef(onLeaveWithFocus);
  leave.current = onLeaveWithFocus;
  // runs before the section leaves the page, while focus is still in it
  useLayoutEffect(() => {
    const el = section.current;
    return () => { if (el && typeof document !== 'undefined' && el.contains(document.activeElement)) leave.current(); };
  }, []);
  return (
    <section ref={section} className={styles.queue} aria-label="Queue and mixes well">
      <div className={styles.queueTabs}>
        <Tabs items={PANELS} value={tab} onChange={(v) => setTab(v as QueuePanelTab)} label="Queue and mixes well" panelId={panelId} />
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabIdFor(panelId, tab)} className={styles.queuePanel}>
        {tab === 'queue' ? queue : mixesWell}
      </div>
    </section>
  );
}

/** The route when the view cannot run here: one label, one value. */
export function DjUnavailable({ value }: { value: string }) {
  return (
    <div className={styles.field}>
      <span className={styles.ctlLabel}>DJ</span>
      <span className={styles.fieldValue} role="status">{value}</span>
    </div>
  );
}
