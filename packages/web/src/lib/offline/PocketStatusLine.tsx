/**
 * The hairline at the top of the page content while this device is offline:
 * "Offline pocket index · Synced 2h ago" when the answers come from the
 * pocket index, "Offline pocket index · Incomplete" when its last sync was
 * cut off, "Offline · No pocket index" when there is none. Nothing while
 * online.
 */
import { shortAgo } from '../format/time';
import type { PocketStatus } from './pocketSync';
import styles from './PocketStatusLine.module.css';

/** The line's words, or null while online. */
export function pocketStatusText(
  status: Pick<PocketStatus, 'online' | 'syncedAt'> & { complete?: boolean },
  now: Date = new Date(),
): string | null {
  if (status.online) return null;
  if (status.syncedAt && status.complete === false) return 'Offline pocket index · Incomplete';
  if (status.syncedAt) return `Offline pocket index · Synced ${shortAgo(status.syncedAt, now)}`;
  return 'Offline · No pocket index';
}

export function PocketStatusLine({ status, now }: { status: PocketStatus; now?: Date }) {
  const text = pocketStatusText(status, now);
  if (text === null) return null;
  return <p role="status" className={styles.line} data-pocket-status="">{text}</p>;
}
