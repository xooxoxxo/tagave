import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { remediationFor } from './remediation.js';

const ids = ['database', 'migrations', 'contactString', 'workerHeartbeat', 'versions', 'scanRoots', 'cacheDir', 'providers', 'appSecret', 'disk', 'forwardedHeaders', 'publicHttps', 'secondFactor', 'playerBind', 'tunnel'];

describe('remediationFor', () => {
  it('says nothing for a passing or skipped check', () => {
    for (const id of ids) {
      expect(remediationFor({ id, status: 'pass', detail: '' })).toBeNull();
      expect(remediationFor({ id, status: 'skip', detail: '' })).toBeNull();
    }
  });

  it('gives a fix for every check the doctor runs when it fails or warns', () => {
    for (const id of ids) {
      for (const status of ['fail', 'warn'] as const) {
        const text = remediationFor({ id, status, detail: '' });
        expect(text, `${id}/${status}`).toBeTruthy();
        expect(text).not.toContain('undefined');
      }
    }
  });

  it('tells a split install that folders are checked on the worker host', () => {
    expect(remediationFor({ id: 'scanRoots', status: 'fail', detail: '' })).toMatch(/worker host/);
  });

  it('changes an app secret only through reseal, so stored secrets stay readable', () => {
    for (const status of ['fail', 'warn'] as const) {
      const fix = remediationFor({ id: 'appSecret', status, detail: '' });
      expect(fix).toMatch(/tagave-doctor reseal/);
      expect(fix).toMatch(/security\/#rotate-your-secret$/);
      expect(fix).not.toMatch(/openssl/);
    }
  });

  it('a backup that cannot be written: the fix points at what the check names, not one cause', () => {
    expect(remediationFor({ id: 'backups', status: 'warn', detail: 'pg_dump 15 is older than the server (16)' })).not.toMatch(/writable/);
  });

  it('distinguishes a missing worker from a short one', () => {
    expect(remediationFor({ id: 'workerHeartbeat', status: 'fail', detail: '' })).toMatch(/docker compose up -d/);
    expect(remediationFor({ id: 'workerHeartbeat', status: 'warn', detail: '' })).toMatch(/No worker takes this kind of work/);
  });

  it('a missing worker: the one command and its folder, the rest behind a docs link', () => {
    const text = remediationFor({ id: 'workerHeartbeat', status: 'fail', detail: '' }) ?? '';
    expect(text).toContain('`docker compose up -d`');
    expect(text).toContain('~/tagave');
    expect(text).toMatch(/ https:\/\/tagave\.app\/docs\/operations\/#no-worker-is-running$/);
  });

  // Owner, 2026-12-08: the fixes were "way too huge". Each is a sentence or two; the docs hold the rest.
  const variants = [
    ...ids.flatMap((id) => (['fail', 'warn'] as const).map((status) => ({ id, status, detail: '' }))),
    { id: 'migrations', status: 'fail' as const, detail: 'Database is newer than this build' },
    { id: 'disk', status: 'warn' as const, detail: 'Disk filling up (85% or more used)' },
    { id: 'publicUrl', status: 'warn' as const, detail: 'PUBLIC_URL not set here' },
    { id: 'publicUrl', status: 'warn' as const, detail: 'passkeys do not work at x' },
    { id: 'forwardedHeaders', status: 'warn' as const, detail: 'X-Forwarded-For from 10.0.0.2 ignored: not in TRUST_PROXY' },
  ];

  it('keeps every fix under 30 words, not counting its docs link', () => {
    for (const v of variants) {
      const text = (remediationFor(v) ?? '').replace(/ https:\/\/\S+$/, '');
      expect(text.split(/\s+/).length, `${v.id}/${v.status}: ${text}`).toBeLessThanOrEqual(30);
    }
  });

  it('links only to headings the docs have', () => {
    const slug = (h: string) => h.trim().toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-');
    for (const v of variants) {
      const link = /https:\/\/tagave\.app\/docs\/([\w-]+)\/#([\w-]+)$/.exec(remediationFor(v) ?? '');
      if (!link) continue;
      const md = readFileSync(new URL(`../../../docs/${link[1]}.md`, import.meta.url), 'utf8');
      const anchors = [...md.matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]!));
      expect(anchors, `${v.id}: #${link[2]}`).toContain(link[2]);
    }
  });

  it('tells a full disk from one it could not read, and never suggests deleting volumes', () => {
    const full = remediationFor({ id: 'disk', status: 'fail', detail: 'Disk almost full (95% or more used). Backups /backups: 97% used' }) ?? '';
    expect(full).toMatch(/almost full/);
    expect(full).toContain('docker image prune -f');
    expect(full).toMatch(/Never delete Docker volumes/);
    expect(remediationFor({ id: 'disk', status: 'warn', detail: 'Disk filling up (85% or more used). Cache /cache: 88% used' })).toMatch(/filling up/);
    expect(remediationFor({ id: 'disk', status: 'warn', detail: 'Backups: could not be measured: EIO' })).toMatch(/could not be read/);
  });

  it('returns null for a check it does not know', () => {
    expect(remediationFor({ id: 'nope', status: 'fail', detail: '' })).toBeNull();
  });
});
