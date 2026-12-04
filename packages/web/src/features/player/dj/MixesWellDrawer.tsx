/**
 * Mixes well: tracks that mix with the heard deck's track (api › dj
 * mixes-well), best first. Each row: the Camelot · BPM pill, how the keys
 * relate (Same key, Up one, Down one, Relative; nothing without a key), the
 * title and artist, Load deck <the free deck> and Play next. One row across
 * on a desktop; on a phone the actions stack so their words fit. With
 * nothing to list: the label and a value. A list kept from the track heard
 * before shows with its actions off. Driven by props (stories); DjPage
 * connects it, and the phone's sheet shows it too.
 */
import type { DjMixesWellItem, DjMixesWellView, QueueTrack } from '@tagave/shared';
import { Button, Chip } from '../../../ui/primitives';
import styles from './MixesWellDrawer.module.css';

export interface MixesWellDrawerProps {
  /** undefined while asked for */
  view: DjMixesWellView | null | undefined;
  /** the deck Load deck loads into: the one not heard */
  freeDeck: 'A' | 'B';
  onLoad: (track: QueueTrack) => void;
  onPlayNext: (track: QueueTrack) => void;
  loading?: boolean | undefined;
  error?: boolean | undefined;
  /** the list is another track's, kept while the heard track's is asked for: shown, its actions off */
  stale?: boolean | undefined;
}

/** "8A · 122 BPM"; "122 BPM" without a key. */
export function pillText(item: Pick<DjMixesWellItem, 'bpm' | 'camelotKey'>): string {
  const bpm = `${Math.round(item.bpm)} BPM`;
  return item.camelotKey ? `${item.camelotKey} · ${bpm}` : bpm;
}

const camelotNumber = (key: string | null) => {
  const n = key ? Number.parseInt(key, 10) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

/** How the row's key relates to the source's: one step up or down the wheel (12 and 1 meet). */
export function keyRelation(sourceKey: string | null, item: Pick<DjMixesWellItem, 'camelotKey' | 'keyMatch'>): string | null {
  switch (item.keyMatch) {
    case 'same': return 'Same key';
    case 'relative': return 'Relative';
    case 'adjacent': {
      const from = camelotNumber(sourceKey);
      const to = camelotNumber(item.camelotKey);
      if (from == null || to == null) return null;
      return (from % 12) + 1 === to ? 'Up one' : 'Down one';
    }
    default: return null;
  }
}

export function MixesWellDrawer({ view, freeDeck, onLoad, onPlayNext, loading, error, stale }: MixesWellDrawerProps) {
  const items = view?.items ?? [];
  if (items.length === 0) {
    const value = view && !stale ? 'None' : error ? 'Not available' : loading || stale ? 'Loading' : 'None';
    return (
      <div className={styles.field}>
        <span className={styles.label}>Mixes well</span>
        <span className={styles.value} role="status">{value}</span>
      </div>
    );
  }
  const load = `Load deck ${freeDeck}`;
  return (
    <ul className={styles.list} aria-label="Mixes well" aria-busy={stale || undefined}>
      {items.map((item) => {
        const relation = keyRelation(view?.source.camelotKey ?? null, item);
        const t = item.track;
        return (
          <li key={t.localTrackId} className={styles.row}>
            <span className={styles.pill}><Chip>{pillText(item)}</Chip></span>
            {relation && <span className={styles.relation}>{relation}</span>}
            <span className={styles.names}>
              <span className={styles.title} dir="auto">{t.title}</span>
              <span className={styles.artist} dir="auto">{t.artist || t.albumArtist}</span>
            </span>
            <span className={styles.actions}>
              <Button variant="secondary" size="sm" aria-label={`${load}: ${t.title}`} disabled={stale || undefined} onClick={() => onLoad(t)}>{load}</Button>
              <Button variant="secondary" size="sm" aria-label={`Play next: ${t.title}`} disabled={stale || undefined} onClick={() => onPlayNext(t)}>Play next</Button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
