/**
 * Disk space surfacing (Direction A):
 * - warn (85 to 94%): never pushes page content down; fires a 24h-snoozed toast
 *   and stays visible quietly in AccountFooter.
 * - error (>= 95%): bypasses the warn snooze and renders a slim, dismissible
 *   danger alert above <main>.
 * - Settings › Status keeps the full explanation (diskNoticeText) untouched.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DiskSpaceView } from '@tagave/shared';
import {
  DISK_WARN_SNOOZE_KEY,
  DISK_WARN_SNOOZE_MS,
  DiskSpaceNoticeView,
  diskFromChecks,
  diskNoticeLine,
  diskNoticeText,
  diskStatusFromHealth,
  isDiskWarnSnoozed,
  maybeToastDiskWarn,
  pathsLabel,
  shouldShowDiskErrorBanner,
  shouldShowDiskWarnToast,
  showDiskNotice,
  snoozeDiskWarn,
} from './DiskSpaceNotice';
import * as toastMod from '../../ui/primitives/Toast';

const GB = 1024 ** 3;
const diskOf = (usedPct: number, status: DiskSpaceView['status']): DiskSpaceView => ({
  status,
  warnPct: 85,
  failPct: 95,
  checkedAt: '2026-10-16T08:00:00.000Z',
  filesystems: [{
    totalBytes: 100 * GB,
    usedBytes: usedPct * GB,
    freeBytes: (100 - usedPct) * GB,
    usedPct,
    status,
    paths: [{ key: 'backups', label: 'Backups', path: '/backups' }, { key: 'cache', label: 'Cache', path: '/cache' }],
  }],
  unmeasured: [],
});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    map,
  };
}

const owner = { role: 'owner' as const };
const listener = { role: 'listener' as const };
const editor = { role: 'editor' as const };

afterEach(() => {
  vi.restoreAllMocks();
  toastMod.dismissToast();
});

describe('showDiskNotice', () => {
  it('shows the owner a disk that warns or fails', () => {
    expect(showDiskNotice(owner, diskOf(88, 'warn'), '/albums')).toBe(true);
    expect(showDiskNotice(owner, diskOf(97, 'fail'), '/')).toBe(true);
  });

  it('never shows anyone else, and nothing while the disk is fine', () => {
    expect(showDiskNotice(listener, diskOf(97, 'fail'), '/albums')).toBe(false);
    expect(showDiskNotice(editor, diskOf(97, 'fail'), '/albums')).toBe(false);
    expect(showDiskNotice(undefined, diskOf(97, 'fail'), '/albums')).toBe(false);
    expect(showDiskNotice(owner, diskOf(40, 'pass'), '/albums')).toBe(false);
    expect(showDiskNotice(owner, null, '/albums')).toBe(false);
  });

  it('stays off Settings › Status, which says the same', () => {
    expect(showDiskNotice(owner, diskOf(97, 'fail'), '/settings/status')).toBe(false);
    expect(showDiskNotice(owner, diskOf(97, 'fail'), '/settings/backups')).toBe(true);
  });
});

describe('diskNoticeText', () => {
  it('names the fullest disk, its folders and the free space', () => {
    expect(diskNoticeText(diskOf(88.4, 'warn'))).toEqual({ tone: 'warning', text: 'The disk is filling up. Backups and cache: 88% used, 11.6 GB free. Free space before the next update.' });
    expect(diskNoticeText(diskOf(97, 'fail'))?.tone).toBe('danger');
    expect(diskNoticeText(diskOf(97, 'fail'))?.text).toMatch(/^The disk is almost full\. Backups and cache: 97% used, 3\.0 GB free\./);
  });

  it('says when nothing could be measured', () => {
    expect(diskNoticeText({ ...diskOf(0, 'warn'), filesystems: [] })?.text).toMatch(/could not be read/);
  });
});

describe('diskNoticeLine', () => {
  it('is one line of labels and values: how full, how much is free', () => {
    expect(diskNoticeLine(diskOf(88.4, 'warn'))).toEqual({ tone: 'warning', text: 'Disk 88% full · 11.6 GB free' });
    expect(diskNoticeLine(diskOf(97, 'fail'))).toEqual({ tone: 'danger', text: 'Disk 97% full · 3.0 GB free' });
    expect(diskNoticeLine(diskOf(40, 'pass'))).toBeNull();
  });

  it('without numbers it still says how the disk is', () => {
    expect(diskNoticeLine({ ...diskOf(0, 'warn'), filesystems: [] })?.text).toBe('Disk space unread');
    expect(diskNoticeLine(null, 'warn')).toEqual({ tone: 'warning', text: 'Disk filling up' });
    expect(diskNoticeLine(null, 'error')).toEqual({ tone: 'danger', text: 'Disk almost full' });
    expect(diskNoticeLine(null, 'ok')).toBeNull();
  });
});

describe('pathsLabel', () => {
  it('joins labels in a sentence', () => {
    expect(pathsLabel(['Backups'])).toBe('Backups');
    expect(pathsLabel(['Backups', 'Cache'])).toBe('Backups and cache');
    expect(pathsLabel(['Backups', 'Cache', 'Database'])).toBe('Backups, cache and database');
  });
});

describe('reading the disk', () => {
  it('takes only the status from the public /health, also a 503 one', () => {
    expect(diskStatusFromHealth({ status: 'ok', disk: 'warn', checks: [] })).toBe('warn');
    expect(diskStatusFromHealth({ status: 'error', disk: 'error' })).toBe('error');
    expect(diskStatusFromHealth({ status: 'ok' })).toBeNull();
    expect(diskStatusFromHealth(new TypeError('Failed to fetch'))).toBeNull();
    expect(diskStatusFromHealth(null)).toBeNull();
  });

  it('takes the numbers from the owner’s /system/checks', () => {
    const disk = diskOf(88, 'warn');
    expect(diskFromChecks({ ok: true, checks: [{ id: 'database', status: 'pass' }, { id: 'disk', status: 'warn', disk }] })).toEqual(disk);
    expect(diskFromChecks({ checks: [{ id: 'database' }] })).toBeNull();
    expect(diskFromChecks(null)).toBeNull();
  });

  it('still says how the disk is when the numbers could not be fetched', () => {
    expect(diskNoticeText(null, 'warn')?.tone).toBe('warning');
    expect(diskNoticeText(null, 'error')).toMatchObject({ tone: 'danger', text: expect.stringMatching(/almost full/) });
    expect(diskNoticeText(null, 'ok')).toBeNull();
    expect(showDiskNotice(owner, null, '/albums', 'error')).toBe(true);
    expect(showDiskNotice(listener, null, '/albums', 'error')).toBe(false);
  });
});

describe('DiskSpaceNoticeView', () => {
  it('never renders a top-of-page banner for warn or pass', () => {
    expect(renderToStaticMarkup(<DiskSpaceNoticeView disk={diskOf(88, 'warn')} action={<a href="/settings/status">Status</a>} />)).toBe('');
    expect(renderToStaticMarkup(<DiskSpaceNoticeView disk={null} status="warn" action={<a href="/settings/status">Status</a>} />)).toBe('');
    expect(renderToStaticMarkup(<DiskSpaceNoticeView disk={diskOf(40, 'pass')} action={null} />)).toBe('');
  });

  it('renders a dismissible danger alert for critical error (>=95%)', () => {
    const html = renderToStaticMarkup(
      <DiskSpaceNoticeView
        disk={diskOf(97, 'fail')}
        action={<a href="/settings/status">Status</a>}
        onDismiss={() => undefined}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html.replace(/<!-- -->/g, '')).toContain('Disk 97% full · 3.0 GB free · <a href="/settings/status">Status</a>');
    expect(html).toContain('aria-label="Dismiss disk space alert"');
  });
});

describe('warn 24h toast snooze and error escalation', () => {
  it('fires a warning toast once, persists a 24h snooze, and re-fires after 24h', () => {
    const store = memoryStorage();
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const onOpenStatus = vi.fn();
    const spy = vi.spyOn(toastMod, 'showToast');

    const firstId = maybeToastDiskWarn({
      user: owner,
      disk: diskOf(88, 'warn'),
      status: 'warn',
      pathname: '/albums',
      onOpenStatus,
      now,
      storage: store,
    });
    expect(firstId).not.toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({
      tone: 'warning',
      message: 'Disk 88% full · 12.0 GB free',
      action: expect.objectContaining({ label: 'Status' }),
    }));
    expect(store.getItem(DISK_WARN_SNOOZE_KEY)).toBe(String(now + DISK_WARN_SNOOZE_MS));
    expect(isDiskWarnSnoozed(now + 1000, store)).toBe(true);

    // Navigating or reloading within 24h does not re-fire
    const secondId = maybeToastDiskWarn({
      user: owner,
      disk: diskOf(88, 'warn'),
      status: 'warn',
      pathname: '/work',
      onOpenStatus,
      now: now + DISK_WARN_SNOOZE_MS - 1000,
      storage: store,
    });
    expect(secondId).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);

    // After 24h elapses, it fires again
    const thirdId = maybeToastDiskWarn({
      user: owner,
      disk: diskOf(89, 'warn'),
      status: 'warn',
      pathname: '/albums',
      onOpenStatus,
      now: now + DISK_WARN_SNOOZE_MS + 1,
      storage: store,
    });
    expect(thirdId).not.toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('never fires warn toast on /settings/status or for non-owners, and tolerates throwing storage', () => {
    const store = memoryStorage();
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    expect(shouldShowDiskWarnToast({ user: owner, disk: diskOf(88, 'warn'), pathname: '/settings/status', now, storage: store })).toBe(false);
    expect(shouldShowDiskWarnToast({ user: listener, disk: diskOf(88, 'warn'), pathname: '/albums', now, storage: store })).toBe(false);
    expect(shouldShowDiskWarnToast({ user: editor, disk: diskOf(88, 'warn'), pathname: '/albums', now, storage: store })).toBe(false);

    const brokenStore = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
    };
    expect(() => isDiskWarnSnoozed(now, brokenStore)).not.toThrow();
    expect(() => snoozeDiskWarn(now, brokenStore)).not.toThrow();
    expect(isDiskWarnSnoozed(now, brokenStore)).toBe(false);
  });

  it('error (>=95%) bypasses the 24h warn snooze and shows the danger alert unless dismissed this session', () => {
    const store = memoryStorage();
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    snoozeDiskWarn(now, store);
    expect(isDiskWarnSnoozed(now + 1000, store)).toBe(true);

    // warn is suppressed and never gets a banner
    expect(shouldShowDiskWarnToast({ user: owner, disk: diskOf(88, 'warn'), pathname: '/albums', now: now + 1000, storage: store })).toBe(false);
    expect(shouldShowDiskErrorBanner({ user: owner, disk: diskOf(88, 'warn'), pathname: '/albums' })).toBe(false);

    // escalating to error bypasses the warn snooze immediately
    expect(shouldShowDiskErrorBanner({ user: owner, disk: diskOf(97, 'fail'), pathname: '/albums' })).toBe(true);
    expect(shouldShowDiskErrorBanner({ user: owner, disk: null, status: 'error', pathname: '/albums' })).toBe(true);
    // stays off Settings › Status and hides when dismissed for the session
    expect(shouldShowDiskErrorBanner({ user: owner, disk: diskOf(97, 'fail'), pathname: '/settings/status' })).toBe(false);
    expect(shouldShowDiskErrorBanner({ user: owner, disk: diskOf(97, 'fail'), pathname: '/albums', dismissed: true })).toBe(false);
  });

  it('mounts DiskSpaceNotice above <main> in Layout so critical alerts never collide with FloatingSearchTrigger', () => {
    const layout = readFileSync(new URL('./Layout.tsx', import.meta.url), 'utf8');
    expect(layout.indexOf('<DiskSpaceNotice />')).toBeGreaterThan(-1);
    expect(layout.indexOf('<DiskSpaceNotice />')).toBeLessThan(layout.indexOf('<main id="main-content"'));
  });
});
