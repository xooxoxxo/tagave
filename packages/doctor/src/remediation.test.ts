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

  it('distinguishes a missing worker from a short one', () => {
    expect(remediationFor({ id: 'workerHeartbeat', status: 'fail', detail: '' })).toMatch(/docker compose up -d/);
    expect(remediationFor({ id: 'workerHeartbeat', status: 'warn', detail: '' })).toMatch(/none of them takes/);
  });

  it('a missing worker: the command, its folder and the log, in under 45 words', () => {
    const text = remediationFor({ id: 'workerHeartbeat', status: 'fail', detail: '' }) ?? '';
    for (const part of ['~/tagave', '`docker compose up -d`', '`docker compose logs worker-files`', 'split install']) expect(text).toContain(part);
    expect(text.split(/\s+/).length).toBeLessThan(45);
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
