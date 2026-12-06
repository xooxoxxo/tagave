/**
 * Settings › Account & security: the Trusted devices group, with the
 * terminals (the tagave CLI) signed in to this account after the remembered
 * browsers. A browser row: Forget; a terminal row: a `Terminal` badge
 * (`This terminal` for the one asking) and Sign out. Presentational only:
 * SettingsSecurityPage's TrustedDevicesSection owns the queries, the
 * confirms and the status line.
 */
import type { TerminalSessionView } from '@tagave/shared';
import { Badge, Button, SaveStatus, SettingsGroup, SettingsRow } from '../../ui/primitives';
import { shortDate } from '../../lib/format/time';
import styles from './SettingsSecurityPage.module.css';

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

/** A remembered browser, as the Trusted devices group shows it. */
export interface TrustedBrowserRow {
  id: string;
  /** "Safari on macOS" */
  label: string;
  lastUsedAt: string | null;
  expiresAt: string;
  ipAddress: string | null;
  current: boolean;
}

export interface DevicesAndTerminalsProps {
  devices: TrustedBrowserRow[];
  terminals: TerminalSessionView[];
  /** the clock the "ago" labels count from (stories pin it) */
  now?: Date;
  /** a Forget or a Sign out in flight */
  pending?: boolean;
  /** the group's status line: a fixed label, never the server's text */
  error?: string | null;
  onForget?: (id: string, current: boolean) => void;
  onSignOut?: (id: string, current: boolean) => void;
}

/** Trusted devices: the browsers (Forget), then the terminals (Sign out). */
export function DevicesAndTerminalsSection({ devices, terminals, now = new Date(), pending = false, error = null, onForget = noop, onSignOut = noop }: DevicesAndTerminalsProps) {
  return (
    <SettingsGroup
      title="Trusted devices"
      meta={devices.length + terminals.length === 0 ? 'None' : null}
      status={error ? <SaveStatus state="failed" detail={error} /> : null}
    >
      {devices.map((d) => (
        <SettingsRow
          key={d.id}
          as="div"
          label={d.label}
          value={<span className={styles.value}>
            {d.current && <Badge tone="neutral">This device</Badge>}{' '}
            {d.lastUsedAt ? shortDate(d.lastUsedAt, { now }) : 'Unknown'} · until {shortDate(d.expiresAt, { time: false, now })}{d.ipAddress ? ` · ${d.ipAddress}` : ''}
          </span>}
        >
          <Button variant="quiet-danger" size="sm" onClick={() => onForget(d.id, d.current)} disabled={pending}>Forget</Button>
        </SettingsRow>
      ))}
      {terminals.map((t) => (
        <SettingsRow
          key={t.id}
          as="div"
          label={t.name}
          value={<span className={styles.value}>
            <Badge tone="neutral">{t.current ? 'This terminal' : 'Terminal'}</Badge>{' '}
            {lastSeen(t.lastSeenAt, now)} · since {shortDate(t.createdAt, { time: false, now })}
          </span>}
        >
          <Button variant="quiet-danger" size="sm" onClick={() => onSignOut(t.id, t.current)} disabled={pending}>Sign out</Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}
