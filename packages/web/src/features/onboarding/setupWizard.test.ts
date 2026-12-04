import { describe, expect, it } from 'vitest';
import {
  SETUP_STEPS,
  firstScanState,
  folderAdvice,
  folderCheckerLive,
  infrastructureChecks,
  clearFieldError,
  nextCodeAsked,
  normalizeAccount,
  setupCodeProblem,
  accountBody,
  setupBlocked,
  stepNumber,
  validateAccount,
  validateContact,
  workerLive,
  type AccountForm,
  type SystemCheck,
} from './setupWizard';

const good: AccountForm = { email: 'me@example.com', password: 'twelve-chars', displayName: 'Me', contactString: 'me@example.com' };

describe('validateAccount', () => {
  it('accepts what the server accepts', () => {
    expect(validateAccount(good)).toEqual({});
    expect(validateAccount({ ...good, contactString: 'https://example.com' })).toEqual({});
  });

  it('uses the server password rule: at least 12 characters', () => {
    expect(validateAccount({ ...good, password: 'eleven11111' }).password).toBeTruthy();
    expect(validateAccount({ ...good, password: '123456789012' }).password).toBeUndefined();
  });

  it('requires a contact the server takes: an email or a URL', () => {
    expect(validateAccount({ ...good, contactString: '' }).contactString).toBeTruthy();
    expect(validateAccount({ ...good, contactString: 'tagave/1.0' }).contactString).toBeTruthy();
    expect(validateAccount({ ...good, contactString: 'example.com' }).contactString).toBeTruthy();
  });

  it('flags every missing field with plain text', () => {
    const errors = validateAccount({ email: '', password: '', displayName: '  ', contactString: '' });
    expect(Object.keys(errors).sort()).toEqual(['contactString', 'displayName', 'email', 'password']);
    for (const message of Object.values(errors)) expect(message).not.toContain('undefined');
  });

  it('checks a contact on its own with the same rule', () => {
    expect(validateContact(' me@example.com ')).toBeUndefined();
    expect(validateContact('https://example.com')).toBeUndefined();
    expect(validateContact('tagave/1.0')).toBeTruthy();
  });

  it('trims everything except the password', () => {
    expect(normalizeAccount({ email: ' a@b.co ', password: ' pass word ', displayName: ' A ', contactString: ' a@b.co ' }))
      .toEqual({ email: 'a@b.co', password: ' pass word ', displayName: 'A', contactString: 'a@b.co' });
  });
});

describe('steps', () => {
  it('numbers steps by their position', () => {
    expect(SETUP_STEPS.map(stepNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(stepNumber('Protect your account')).toBe(5);
    expect(stepNumber('Music folder')).toBe(3);
  });
});

describe('system checks before the account exists', () => {
  const checks: SystemCheck[] = [
    { id: 'database', title: 'Database', status: 'pass' },
    { id: 'migrations', title: 'Migrations', status: 'pass' },
    { id: 'contactString', title: 'Contact String', status: 'fail' },
    { id: 'workerHeartbeat', title: 'Worker Heartbeat', status: 'fail' },
    { id: 'scanRoots', title: 'Scan Roots', status: 'warn' },
    { id: 'providers', title: 'Providers', status: 'skip' },
  ];

  it('leaves out the checks that later steps take care of', () => {
    expect(infrastructureChecks(checks).map((c) => c.id)).toEqual(['database', 'migrations', 'workerHeartbeat']);
  });

  it('keeps the disk check /health reports (QA Q-11: "All good", then a disk banner)', () => {
    const disk: SystemCheck = { id: 'disk', title: 'Disk space', status: 'warn' };
    expect(infrastructureChecks([...checks, disk]).map((c) => c.id)).toContain('disk');
  });

  it('blocks the account only on the database or its schema', () => {
    expect(setupBlocked(checks)).toBe(false);
    expect(setupBlocked([{ id: 'migrations', title: 'Migrations', status: 'fail' }])).toBe(true);
    expect(setupBlocked([{ id: 'database', title: 'Database', status: 'fail' }])).toBe(true);
  });

  it('reads worker liveness from the heartbeat check', () => {
    expect(workerLive(checks)).toBe(false);
    expect(workerLive([{ id: 'workerHeartbeat', title: '', status: 'warn' }])).toBe(true);
    expect(workerLive(undefined)).toBeUndefined();
  });
});

describe('folderAdvice', () => {
  const root = { path: '/music', validationMessage: null, probeWritable: null, writable: true, createdAt: '2026-09-28T10:00:00.000Z' };
  const now = Date.parse('2026-09-28T10:00:05.000Z');

  it('waits quietly while a live worker checks the folder', () => {
    expect(folderAdvice({ ...root, validationStatus: 'pending' }, { workerLive: true, now }).tone).toBe('info');
  });

  it('says no worker is running when a folder cannot be checked', () => {
    const advice = folderAdvice({ ...root, validationStatus: 'pending' }, { workerLive: false, now });
    expect(advice.tone).toBe('warning');
    expect(advice.text).toMatch(/Start the worker/);
  });

  it('says so when the running workers do not check folders', () => {
    const advice = folderAdvice({ ...root, validationStatus: 'pending' }, { workerLive: true, checkerLive: false, now });
    expect(advice.tone).toBe('warning');
    expect(advice.title).toMatch(/No running worker checks folders/);
    expect(advice.text).not.toMatch(/is looking at the folder/);
  });

  it('explains a missing path in terms of the worker host, for split installs', () => {
    const advice = folderAdvice({ ...root, validationStatus: 'missing' }, { now });
    expect(advice.tone).toBe('danger');
    expect(advice.text).toContain('/music');
    expect(advice.text).toMatch(/worker host/);
    expect(advice.text).toMatch(/NFS/);
    expect(advice.text).toMatch(/SMB/);
    expect(advice.text).not.toMatch(/mkdir/);
  });

  it('gives a permission fix for an unreadable folder, not a mkdir', () => {
    const advice = folderAdvice({ ...root, validationStatus: 'unreadable' }, { now });
    expect(advice.text).toMatch(/read access/);
    expect(advice.text).not.toMatch(/mkdir/);
  });

  it('marks a read-only mount as usable, with a note', () => {
    expect(folderAdvice({ ...root, validationStatus: 'ok', probeWritable: false }, { now }).tone).toBe('warning');
    expect(folderAdvice({ ...root, validationStatus: 'ok', probeWritable: true }, { now }).tone).toBe('success');
    expect(folderAdvice({ ...root, validationStatus: 'ok', probeWritable: false, writable: false }, { now }).tone).toBe('success');
  });

  it('warns about an empty folder, which is what an unshared Docker mount looks like', () => {
    const advice = folderAdvice({ ...root, validationStatus: 'ok', validationMessage: 'folder is empty', probeWritable: false }, { now });
    expect(advice.tone).toBe('warning');
    expect(advice.title).toMatch(/empty/);
    expect(advice.text).toMatch(/home folder/);
  });

  it('never renders undefined', () => {
    for (const status of ['pending', 'ok', 'missing', 'not_directory', 'unreadable'] as const) {
      const advice = folderAdvice({ ...root, validationStatus: status }, { now });
      expect(`${advice.title} ${advice.text}`).not.toContain('undefined');
    }
  });
});

describe('folderCheckerLive', () => {
  it('counts the worker that scans, or one that serves every queue', () => {
    expect(folderCheckerLive(undefined)).toBeUndefined();
    expect(folderCheckerLive([])).toBe(false);
    expect(folderCheckerLive([{ queues: ['tags.preview', 'editions.fetch'] }])).toBe(false);
    expect(folderCheckerLive([{ queues: ['identify.album'] }, { queues: ['scan.root', 'scan.dir'] }])).toBe(true);
    expect(folderCheckerLive([{ queues: ['*'] }])).toBe(true);
  });
});

describe('firstScanState', () => {
  const base = { scanStatus: 'done', albumsFound: 0, grouping: 0, statsLoaded: true };
  it('finishes once every album found has been decided (QA Q-01: it said "Identifying albums…" for good)', () => {
    expect(firstScanState({ ...base, albumsFound: 7, pending: 7 })).toBe('found');
    expect(firstScanState({ ...base, albumsFound: 7, pending: 0 })).toBe('decided');
    // an older API without the count keeps the old behaviour
    expect(firstScanState({ ...base, albumsFound: 7 })).toBe('found');
    // files still being grouped can add albums
    expect(firstScanState({ ...base, albumsFound: 7, pending: 0, grouping: 3 })).toBe('found');
  });
  it('waits for queued grouping jobs before calling a finished scan empty', () => {
    expect(firstScanState({ ...base, grouping: 14 })).toBe('grouping');
    expect(firstScanState(base)).toBe('empty');
  });
  it('is scanning while the scan runs or the stats load', () => {
    expect(firstScanState({ ...base, scanStatus: 'running' })).toBe('scanning');
    expect(firstScanState({ ...base, statsLoaded: false, grouping: undefined })).toBe('scanning');
  });
  it('is found as soon as one album exists', () => {
    expect(firstScanState({ ...base, albumsFound: 3, grouping: 5 })).toBe('found');
    expect(firstScanState({ ...base, scanStatus: 'running', albumsFound: 1 })).toBe('found');
  });
});

describe('setup code', () => {
  it('sends no setupCode key unless one was typed', () => {
    expect('setupCode' in normalizeAccount(good)).toBe(false);
    expect('setupCode' in normalizeAccount({ ...good, setupCode: '   ' })).toBe(false);
  });

  it('sends the typed code without surrounding spaces', () => {
    expect(normalizeAccount({ ...good, setupCode: ' ab12-cd34 ' }).setupCode).toBe('ab12-cd34');
  });

  it('stays valid with a code, and rejects one the server would (over 64 characters)', () => {
    expect(validateAccount({ ...good, setupCode: 'ab12' }, { setupCodeShown: true })).toEqual({});
    expect(validateAccount({ ...good, setupCode: 'x'.repeat(65) }, { setupCodeShown: true }).setupCode).toBeTruthy();
  });

  it('asks for the code when its field is shown and left empty, before anything is sent', () => {
    expect(validateAccount(good, { setupCodeShown: true })).toEqual({ setupCode: 'Enter the setup code' });
    expect(validateAccount({ ...good, setupCode: '  ' }, { setupCodeShown: true })).toEqual({ setupCode: 'Enter the setup code' });
  });

  it('neither checks nor sends the code while its field is hidden', () => {
    expect(validateAccount(good)).toEqual({});
    expect(validateAccount({ ...good, setupCode: 'x'.repeat(65) })).toEqual({});
    expect('setupCode' in accountBody({ ...good, setupCode: 'ab12-cd34' }, false)).toBe(false);
    expect(accountBody({ ...good, setupCode: ' ab12-cd34 ' }, true).setupCode).toBe('ab12-cd34');
  });

  it('reads the 403 "Setup code required" problem as a field error', () => {
    expect(setupCodeProblem({ status: 403, title: 'Setup code required', detail: 'Enter the setup code' })).toBe('Enter the setup code');
    expect(setupCodeProblem({ status: 403, title: 'Setup code required' })).toBe('Enter the setup code');
  });

  it('leaves every other failure to the banner', () => {
    expect(setupCodeProblem({ status: 403, title: 'Forbidden' })).toBeUndefined();
    expect(setupCodeProblem({ status: 429, title: 'Too many requests', detail: 'Try again later' })).toBeUndefined();
    expect(setupCodeProblem(null)).toBeUndefined();
  });
});

describe('clearFieldError', () => {
  it('drops only the edited field\'s error', () => {
    const errors = { email: 'bad', setupCode: 'Enter the setup code' };
    expect(clearFieldError(errors, 'setupCode')).toEqual({ email: 'bad', setupCode: undefined });
    expect(clearFieldError(errors, 'password')).toBe(errors);
  });
});

describe('nextCodeAsked', () => {
  const rejected = { status: 403, title: 'Setup code required' };
  it('latches once the server has asked, even after the error is cleared', () => {
    const asked = nextCodeAsked(false, rejected);
    expect(asked).toBe(true);
    expect(nextCodeAsked(asked, null)).toBe(true);
  });
  it('stays false for other errors and no error', () => {
    expect(nextCodeAsked(false, null)).toBe(false);
    expect(nextCodeAsked(false, { status: 409 })).toBe(false);
  });
});
