/**
 * The phone DJ view's sheet, opened: tabs EQ | Mixes well N. EQ is both
 * decks' Filter, Low, Mid and High with their kills (and Echo, to turn it
 * off, while a deck's echo is on), the heard deck first;
 * Mixes well is headed by the heard track ("With Undertow · 8A · 122 BPM")
 * and lists the suggestions (MixesWellDrawer, its actions stacked). Loaded
 * lazily by DjPortraitLayout the first time the sheet opens.
 */
import { useId, type ReactNode, type RefObject } from 'react';
import type { DeckIndex } from '../djDecks';
import { Tabs, tabIdFor, type TabItem } from '../../../ui/primitives';
import { Sheet } from '../../../ui/primitives/Sheet';
import { DeckEq, type DeckHandlers } from './Deck';
import { mixesWithText, type DjPortraitLayoutProps, type MixesWellInfo, type PhoneSheetTab } from './DjPortraitLayout';
import deckStyles from './DjView.module.css';
import styles from './DjPortraitLayout.module.css';

export interface DjPhoneSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tab: PhoneSheetTab;
  onTab: (tab: PhoneSheetTab) => void;
  returnFocus: RefObject<HTMLElement | null>;
  state: DjPortraitLayoutProps['state'];
  deck: (i: DeckIndex) => DeckHandlers;
  mixesWell?: ReactNode;
  mixesWellInfo?: MixesWellInfo | undefined;
}

/**
 * A deck's echo, on: one pressed key that turns it off (the echo's knobs are
 * on the wide layout only). Nothing while it is off.
 */
export function EchoOff({ letter, mix, onEcho }: { letter: 'A' | 'B'; mix: number; onEcho: DeckHandlers['onEcho'] }) {
  if (mix < 0.005) return null;
  return (
    <button type="button" className={[deckStyles.toggle, styles.echoOff].join(' ')} aria-pressed="true" aria-label={`Deck ${letter} echo`} onClick={() => onEcho({ mix: 0 })}>Echo</button>
  );
}

export default function DjPhoneSheet({ open, onOpenChange, tab, onTab, returnFocus, state, deck, mixesWell, mixesWellInfo }: DjPhoneSheetProps) {
  const panelId = useId();
  const heard = state.heard;
  const order: DeckIndex[] = heard === 0 ? [0, 1] : [1, 0];
  const items: TabItem[] = [{ value: 'eq', label: 'EQ' }];
  if (mixesWell) {
    const count = mixesWellInfo?.count;
    items.push(count != null ? { value: 'mixes', label: 'Mixes well', count } : { value: 'mixes', label: 'Mixes well' });
  }
  const heardDeck = state.decks[heard];
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={mixesWell ? 'EQ and mixes well' : 'EQ'} returnFocus={returnFocus} className={styles.sheet}>
      <div className={styles.sheetTabs}>
        <Tabs items={items} value={tab} onChange={(v) => onTab(v as PhoneSheetTab)} label={mixesWell ? 'EQ and mixes well' : 'EQ'} panelId={panelId} />
      </div>
      <div role="tabpanel" id={panelId} aria-labelledby={tabIdFor(panelId, tab)} className={styles.sheetPanel}>
        {tab === 'mixes' && mixesWell ? (
          <>
            <p className={styles.subhead} dir="auto">{mixesWithText(mixesWellInfo?.title ?? heardDeck.title, mixesWellInfo?.camelotKey ?? null, mixesWellInfo?.bpm ?? heardDeck.bpm)}</p>
            <div className={styles.mixes}>{mixesWell}</div>
          </>
        ) : order.map((i) => {
          const letter = i === 0 ? 'A' : 'B';
          const d = state.decks[i];
          const h = deck(i);
          return (
            <div key={i} className={styles.eqDeck}>
              <div className={styles.eqHead}>
                <span className={deckStyles.letter} data-on={i === heard ? '' : undefined}>{`Deck ${letter}`}</span>
                <span className={styles.eqTitle} dir="auto">{d.title || 'Empty'}</span>
              </div>
              <DeckEq letter={letter} deck={d} onFilter={h.onFilter} onBand={h.onBand} onKill={h.onKill} />
              <EchoOff letter={letter} mix={d.fx.echo.mix} onEcho={h.onEcho} />
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}
