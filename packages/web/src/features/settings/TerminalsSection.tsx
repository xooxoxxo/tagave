/**
 * Settings › Account & security: the terminals (the tagave CLI) signed in to
 * this account. Presentational only: the page (S6) owns the query and the
 * sign-out. Two directions are drawn for the owner to pick from:
 *
 * - A: a Terminals group of its own, after Trusted devices, with the
 *   Trusted devices row shape: name, last seen, Sign out.
 * - B: one Trusted devices group: browsers and terminals together, a
 *   `Terminal` badge on the terminal rows.
 */
import type { TerminalSessionView } from '@tagave/shared';
import { Badge, Button, SaveStatus, SettingsGroup, SettingsRow } from '../../ui/primitives';
import { shortDate } from '../../lib/format/time';
import styles from './SettingsSecurityPage.module.css';

export interface TerminalsSectionProps {
  terminals: TerminalSessionView[];
  /** the clock the "ago" labels count from (stories pin it) */
  now?: Date;
  /** a sign-out in flight */
  pending?: boolean;
  failed?: boolean;
  onSignOut?: (id: string, current: boolean) => void;
}

const noop = () => undefined;

/** "Just now", "2 min ago", "3 h ago", "3 d ago", then the date. */
export function lastSeen(iso: string, now: Date): string {
  const s = Math.floor((now.getTime() - new Date(iso).getTime()) / 1000);
  if (Number.isNaN(s)) return iso;
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)} d ago`;
  return shortDate(iso, { time: false, now });
}

function TerminalValue({ t, now, badge }: { t: TerminalSessionView; now: Date; badge: boolean }) {
  return (
    <span className={styles.value}>
      {t.current ? <><Badge tone="neutral">This terminal</Badge>{' '}</> : badge && <><Badge tone="neutral">Terminal</Badge>{' '}</>}
      {lastSeen(t.lastSeenAt, now)} · since {shortDate(t.createdAt, { time: false, now })}
    </span>
  );
}

/** Direction A: a Terminals group after Trusted devices. */
export function TerminalsSection({ terminals, now = new Date(), pending = false, failed = false, onSignOut = noop }: TerminalsSectionProps) {
  return (
    <SettingsGroup
      title="Terminals"
      meta={terminals.length === 0 ? 'None' : null}
      status={failed ? <SaveStatus state="failed" detail="Could not sign out that terminal." /> : null}
    >
      {terminals.map((t) => (
        <SettingsRow key={t.id} as="div" label={t.name} value={<TerminalValue t={t} now={now} badge={false} />}>
          <Button variant="quiet-danger" size="sm" onClick={() => onSignOut(t.id, t.current)} disabled={pending}>Sign out</Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

/** A remembered browser, as the Trusted devices group shows it. */
export interface TrustedBrowserRow {
  id: string;
  /** "Safari on macOS" */
  label: string;
  lastUsedAt: string;
  expiresAt: string;
  ipAddress: string | null;
  current: boolean;
}

export interface DevicesAndTerminalsProps extends TerminalsSectionProps {
  devices: TrustedBrowserRow[];
  onForget?: (id: string, current: boolean) => void;
}

/** Direction B: Trusted devices holds the terminals too, badged `Terminal`. */
export function DevicesAndTerminalsSection({ devices, terminals, now = new Date(), pending = false, failed = false, onSignOut = noop, onForget = noop }: DevicesAndTerminalsProps) {
  return (
    <SettingsGroup
      title="Trusted devices"
      meta={devices.length + terminals.length === 0 ? 'None' : null}
      status={failed ? <SaveStatus state="failed" detail="Could not sign out that terminal." /> : null}
    >
      {devices.map((d) => (
        <SettingsRow
          key={d.id}
          as="div"
          label={d.label}
          value={<span className={styles.value}>
            {d.current && <><Badge tone="neutral">This device</Badge>{' '}</>}
            {shortDate(d.lastUsedAt, { now })} · until {shortDate(d.expiresAt, { time: false, now })}{d.ipAddress ? ` · ${d.ipAddress}` : ''}
          </span>}
        >
          <Button variant="quiet-danger" size="sm" onClick={() => onForget(d.id, d.current)} disabled={pending}>Forget</Button>
        </SettingsRow>
      ))}
      {terminals.map((t) => (
        <SettingsRow key={t.id} as="div" label={t.name} value={<TerminalValue t={t} now={now} badge />}>
          <Button variant="quiet-danger" size="sm" onClick={() => onSignOut(t.id, t.current)} disabled={pending}>Sign out</Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}
