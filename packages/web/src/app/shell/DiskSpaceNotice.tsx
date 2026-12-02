/**
 * Disk space health surfacing for the owner:
 * - `warn` (85 to 94%): never pushes page content down. Surfaces persistently
 *   as a subtle amber dot + compact status row in AccountFooter (and the mobile
 *   menu dot), plus a quiet, dismissible warning toast fired once per 24 hours
 *   (snoozed in localStorage).
 * - `error` (>= 95%, Postgres stop risk): bypasses the warn snooze immediately
 *   and renders a slim, dismissible per-session danger bar above <main> (clear
 *   of FloatingSearchTrigger), alongside the red danger dot + row in AccountFooter.
 * - Settings › Status keeps the full explanation (diskNoticeText) untouched.
 *
 * Reads status from public /health every five minutes and when the tab comes
 * back. Only when a disk warns or fails does it ask owner-only /system/checks
 * for the numbers. Only people who can manage the system ever ask.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { can, type DiskSpaceView, type SessionUser } from '@tagave/shared';
import { CloseIcon, IconButton, dismissToast, showToast } from '../../ui/primitives';
import { useMe } from '../../lib/auth/useAuth';
import { api } from '../../lib/api/api';
import { formatBytes } from '../../lib/format/format';
import styles from './DiskSpaceNotice.module.css';

export const DISK_WARN_SNOOZE_KEY = 'tagave:disk-notice-snoozed-until';
export const DISK_WARN_SNOOZE_MS = 24 * 60 * 60 * 1000;
export const DISK_ERROR_DISMISSED_KEY = 'tagave:disk-error-dismissed';

let memoryWarnSnoozedUntil = 0;
let memoryErrorDismissed = false;

function defaultLocalStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function defaultSessionStorage(): Storage | null {
  try {
    return typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null;
  } catch {
    return null;
  }
}

/** True while a prior warn toast is still within its 24h snooze window. */
export function isDiskWarnSnoozed(
  now = Date.now(),
  storage?: Pick<Storage, 'getItem'> | null,
): boolean {
  const store = storage === undefined ? defaultLocalStorage() : storage;
  if (store) {
    try {
      const raw = store.getItem(DISK_WARN_SNOOZE_KEY);
      if (raw !== null) {
        const until = Number(raw);
        return Number.isFinite(until) && until > now;
      }
      return false;
    } catch {
      // Private mode or blocked storage: fall back to in-memory snooze below.
    }
  }
  return storage === undefined && memoryWarnSnoozedUntil > now;
}

/** Persists a 24h snooze timestamp for the warn toast (safe under SSR/private mode). */
export function snoozeDiskWarn(
  now = Date.now(),
  storage?: Pick<Storage, 'setItem'> | null,
): number {
  const until = now + DISK_WARN_SNOOZE_MS;
  const store = storage === undefined ? defaultLocalStorage() : storage;
  if (store) {
    try {
      store.setItem(DISK_WARN_SNOOZE_KEY, String(until));
      return until;
    } catch {
      // Private mode or blocked storage: fall back to in-memory snooze.
    }
  }
  if (storage === undefined) memoryWarnSnoozedUntil = until;
  return until;
}

function readDiskErrorDismissed(storage?: Pick<Storage, 'getItem'> | null): boolean {
  const store = storage === undefined ? defaultSessionStorage() : storage;
  if (store) {
    try {
      return store.getItem(DISK_ERROR_DISMISSED_KEY) === '1';
    } catch {
      // Fall back to in-memory flag.
    }
  }
  return storage === undefined && memoryErrorDismissed;
}

function writeDiskErrorDismissed(dismissed: boolean, storage?: Pick<Storage, 'setItem' | 'removeItem'> | null): void {
  const store = storage === undefined ? defaultSessionStorage() : storage;
  if (store) {
    try {
      if (dismissed) store.setItem(DISK_ERROR_DISMISSED_KEY, '1');
      else store.removeItem(DISK_ERROR_DISMISSED_KEY);
      return;
    } catch {
      // Fall back to in-memory flag.
    }
  }
  if (storage === undefined) memoryErrorDismissed = dismissed;
}

/** The disk status from a /health body (200 or 503): ok, warn or error. */
export function diskStatusFromHealth(body: unknown): 'ok' | 'warn' | 'error' | null {
  const disk = (body as { disk?: unknown } | null)?.disk;
  return disk === 'ok' || disk === 'warn' || disk === 'error' ? disk : null;
}

/** The disk check's numbers from a /system/checks body (owner only), if it has them. */
export function diskFromChecks(body: unknown): DiskSpaceView | null {
  const checks = (body as { checks?: Array<{ id?: string; disk?: DiskSpaceView }> } | null)?.checks;
  if (!Array.isArray(checks)) return null;
  return checks.find((c) => c.id === 'disk')?.disk ?? null;
}

/** "Backups", "Backups and cache", "Backups, cache and database". */
export function pathsLabel(labels: string[]): string {
  const words = labels.map((l, i) => (i === 0 ? l : l.toLowerCase()));
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * What the notice says, or null when there is nothing to say. Without the
 * numbers (they could not be fetched) it still says how the disk is.
 */
export function diskNoticeText(disk: DiskSpaceView | null | undefined, status?: 'ok' | 'warn' | 'error' | null): { tone: 'warning' | 'danger'; text: string } | null {
  if (!disk) {
    if (status === 'error') return { tone: 'danger', text: 'A disk is almost full. When it fills up the database stops; free space now.' };
    if (status === 'warn') return { tone: 'warning', text: 'A disk is filling up, or its free space could not be read.' };
    return null;
  }
  if (disk.status === 'pass') return null;
  const worst = disk.filesystems.find((f) => f.status === disk.status);
  if (!worst) return { tone: 'warning', text: 'The free space of this server’s disks could not be read.' };
  const what = `${pathsLabel(worst.paths.map((p) => p.label))}: ${Math.floor(worst.usedPct)}% used, ${formatBytes(worst.freeBytes)} free.`;
  return disk.status === 'fail'
    ? { tone: 'danger', text: `The disk is almost full. ${what} When it fills up the database stops; free space now.` }
    : { tone: 'warning', text: `The disk is filling up. ${what} Free space before the next update.` };
}

/**
 * The shell notice's one line, labels and values only: "Disk 90% full ·
 * 10.6 GB free". Settings › Status keeps the longer text (diskNoticeText).
 */
export function diskNoticeLine(disk: DiskSpaceView | null | undefined, status?: 'ok' | 'warn' | 'error' | null): { tone: 'warning' | 'danger'; text: string } | null {
  const notice = diskNoticeText(disk, status);
  if (!notice) return null;
  const worst = disk?.filesystems.find((f) => f.status === disk.status);
  if (worst) return { tone: notice.tone, text: `Disk ${Math.floor(worst.usedPct)}% full · ${formatBytes(worst.freeBytes)} free` };
  if (disk) return { tone: notice.tone, text: 'Disk space unread' };
  return { tone: notice.tone, text: notice.tone === 'danger' ? 'Disk almost full' : 'Disk filling up' };
}

/** Whether this person sees a disk notice on this page: the owner, not on Status itself. */
export function showDiskNotice(
  user: Pick<SessionUser, 'role'> | null | undefined,
  disk: DiskSpaceView | null | undefined,
  pathname: string,
  status?: 'ok' | 'warn' | 'error' | null,
): boolean {
  return can(user?.role, 'system.manage') && !pathname.startsWith('/settings/status') && diskNoticeText(disk, status) !== null;
}

/** True when a quiet 24h-snoozed warn toast should fire on this page. */
export function shouldShowDiskWarnToast(o: {
  user: Pick<SessionUser, 'role'> | null | undefined;
  disk: DiskSpaceView | null | undefined;
  status?: 'ok' | 'warn' | 'error' | null;
  pathname: string;
  now?: number;
  storage?: Pick<Storage, 'getItem'> | null;
}): boolean {
  if (!showDiskNotice(o.user, o.disk, o.pathname, o.status)) return false;
  const notice = diskNoticeLine(o.disk, o.status);
  if (notice?.tone !== 'warning') return false;
  return !isDiskWarnSnoozed(o.now, o.storage);
}

/**
 * True when the critical (>=95%) danger bar should render above the page.
 * Never returns true for `warn` (85 to 94%) and always bypasses the warn snooze.
 */
export function shouldShowDiskErrorBanner(o: {
  user: Pick<SessionUser, 'role'> | null | undefined;
  disk: DiskSpaceView | null | undefined;
  status?: 'ok' | 'warn' | 'error' | null;
  pathname: string;
  dismissed?: boolean;
}): boolean {
  if (o.dismissed) return false;
  if (!showDiskNotice(o.user, o.disk, o.pathname, o.status)) return false;
  return diskNoticeLine(o.disk, o.status)?.tone === 'danger';
}

/** Fires the one-time 24h-snoozed warning toast if eligible; returns its toast id or null. */
export function maybeToastDiskWarn(o: {
  user: Pick<SessionUser, 'role'> | null | undefined;
  disk: DiskSpaceView | null | undefined;
  status?: 'ok' | 'warn' | 'error' | null;
  pathname: string;
  onOpenStatus: () => void;
  now?: number;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}): number | null {
  if (!shouldShowDiskWarnToast(o)) return null;
  const notice = diskNoticeLine(o.disk, o.status);
  if (!notice || notice.tone !== 'warning') return null;
  snoozeDiskWarn(o.now, o.storage);
  return showToast({
    tone: 'warning',
    message: notice.text,
    action: { label: 'Status', onClick: o.onOpenStatus },
    durationMs: 10_000,
  });
}

/**
 * Top-of-shell critical danger alert for `error` (>=95%) only.
 * Returns null for `ok` and `warn` so page headers are never pushed down on warning.
 */
export function DiskSpaceNoticeView({
  disk,
  status,
  action,
  onDismiss,
}: {
  disk: DiskSpaceView | null | undefined;
  status?: 'ok' | 'warn' | 'error' | null;
  action: ReactNode;
  onDismiss?: () => void;
}) {
  const notice = diskNoticeLine(disk, status);
  if (!notice || notice.tone !== 'danger') return null;
  return (
    <div className={styles.criticalBar} role="alert">
      <div className={styles.criticalInner}>
        <span className={styles.criticalDot} aria-hidden="true" />
        <span className={styles.criticalText}>
          {notice.text}
          {action ? <> · {action}</> : null}
        </span>
      </div>
      {onDismiss && (
        <IconButton
          variant="quiet"
          size="sm"
          label="Dismiss disk space alert"
          className={styles.criticalClose ?? ''}
          onClick={onDismiss}
        >
          <CloseIcon />
        </IconButton>
      )}
    </div>
  );
}

const FIVE_MINUTES = 5 * 60 * 1000;

/**
 * The disk status (public /health), and while it is not ok the numbers
 * (owner-only /system/checks). Nothing is fetched unless `enabled`.
 */
export function useDiskSpace(enabled: boolean) {
  const health = useQuery({
    queryKey: ['system', 'health', 'disk'],
    queryFn: async () => {
      try {
        return diskStatusFromHealth(await api.get<unknown>('/health'));
      } catch (err) {
        // 503 carries the same body while the database is down
        return diskStatusFromHealth(err);
      }
    },
    enabled,
    retry: false,
    staleTime: 60 * 1000,
    refetchInterval: FIVE_MINUTES,
  });
  const status = health.data ?? null;
  const detail = useQuery({
    queryKey: ['system', 'checks', 'disk', status],
    queryFn: async () => diskFromChecks(await api.get<unknown>('/system/checks')),
    enabled: enabled && (status === 'warn' || status === 'error'),
    retry: false,
    staleTime: 60 * 1000,
  });
  return { status, disk: status === 'warn' || status === 'error' ? detail.data ?? null : null, loading: detail.isLoading };
}

/** Mounted once in the app shell, above <main>. */
export function DiskSpaceNotice() {
  const { data: user } = useMe();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { status, disk, loading } = useDiskSpace(can(user?.role, 'system.manage'));
  const [errorDismissed, setErrorDismissed] = useState<boolean>(() => readDiskErrorDismissed());
  const toastIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (loading) return;
    const notice = diskNoticeLine(disk, status);
    const active = showDiskNotice(user, disk, pathname, status);

    if (!notice) {
      writeDiskErrorDismissed(false);
      setErrorDismissed(false);
      if (toastIdRef.current !== null) {
        dismissToast(toastIdRef.current);
        toastIdRef.current = null;
      }
      return;
    }

    if (!active || notice.tone === 'danger') {
      if (toastIdRef.current !== null) {
        dismissToast(toastIdRef.current);
        toastIdRef.current = null;
      }
      return;
    }

    const id = maybeToastDiskWarn({
      user,
      disk,
      status,
      pathname,
      onOpenStatus: () => void navigate({ to: '/settings/$section', params: { section: 'status' } }),
    });
    if (id !== null) toastIdRef.current = id;
  }, [loading, user, disk, status, pathname, navigate]);

  // wait for the numbers rather than flash the short text first
  if (loading || !shouldShowDiskErrorBanner({ user, disk, status, pathname, dismissed: errorDismissed })) return null;
  return (
    <DiskSpaceNoticeView
      disk={disk}
      status={status}
      action={<Link to="/settings/$section" params={{ section: 'status' }}>Status</Link>}
      onDismiss={() => {
        writeDiskErrorDismissed(true);
        setErrorDismissed(true);
      }}
    />
  );
}
