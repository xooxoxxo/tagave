/**
 * /device: a person approves a tagave CLI terminal's sign-in. The page
 * claims the code (GET /api/auth/device?user_code=), then approves or denies
 * it (POST /api/auth/device/approve|deny, { userCode }). Approving needs a
 * fresh step-up; signing in from /device comes back to it with the code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isStepUpRequired } from '../settings/users/useStepUpAction';
import { DeviceApprove, DeviceShell, type DeviceApproveProps } from './DeviceApprove';
import { createDeviceApproval, deviceApi, type DeviceApi, type StepUpRun } from './useDeviceApproval';
import { displayUserCode, normaliseUserCode, rememberDeviceCode, rememberedDeviceCode } from './deviceCode';
import { authRedirect } from '../../app/shell/authRedirect';
import { signInTarget } from '../onboarding/connectReturn';

const ACCOUNT = 'deniz@example.com';
const STEP_UP = { status: 403, type: 'about:blank', title: 'Step-up required', detail: 'Confirm it is you.' };
const EXPIRED = { status: 400, error: 'expired_token', error_description: 'User code has expired' };
const INVALID = { status: 400, error: 'invalid_request', error_description: 'Invalid user code' };

function claimed(userCode = 'WDJBMJHT') {
  return { user_code: userCode, status: 'pending' as const, client_id: 'tagave-cli', client_name: 'tagave on studio' };
}

/** A fake api: each call takes the next answer (a value, or an error to throw). */
function fakeApi(answers: { claim?: unknown[]; approve?: unknown[]; deny?: unknown[] }) {
  const calls: Array<[string, string]> = [];
  const next = (kind: 'claim' | 'approve' | 'deny', code: string) => {
    calls.push([kind, code]);
    const list = answers[kind] ?? [];
    const a = list.length > 1 ? list.shift() : list[0];
    const failed = a instanceof Error || (a !== null && typeof a === 'object' && typeof (a as { status?: unknown }).status === 'number');
    return failed ? Promise.reject(a) : Promise.resolve(a);
  };
  const api: DeviceApi = {
    claim: (code) => next('claim', code) as ReturnType<DeviceApi['claim']>,
    decide: (code, decision) => next(decision, code),
  };
  return { api, calls };
}

/** useStepUpAction's run, with the dialog answered by `confirm`. */
function fakeRun(confirm: boolean) {
  const opened: string[] = [];
  const run: StepUpRun = async (action, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (!isStepUpRequired(err)) throw err;
      opened.push(action);
      return confirm ? fn() : undefined;
    }
  };
  return { run, opened };
}

function flow(answers: Parameters<typeof fakeApi>[0], opts: { confirm?: boolean; framed?: boolean } = {}) {
  const { api, calls } = fakeApi(answers);
  const { run, opened } = fakeRun(opts.confirm ?? true);
  const c = createDeviceApproval({ api, run, account: () => ACCOUNT, framed: opts.framed ?? false });
  return { c, calls, opened };
}

const page = (props: DeviceApproveProps) =>
  renderToStaticMarkup(
    <DeviceShell>
      <DeviceApprove {...props} />
    </DeviceShell>,
  );

function memoryStorage() {
  const store = new Map<string, string>();
  (globalThis as { sessionStorage?: unknown }).sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  return store;
}

beforeEach(() => {
  memoryStorage();
});
afterEach(() => {
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  vi.useRealTimers();
});

describe('the code', () => {
  it('is sent upper case without dashes, and shown as XXXX-XXXX', () => {
    expect(normaliseUserCode(' wdjb-mjht ')).toBe('WDJBMJHT');
    expect(normaliseUserCode('WDJB MJHT')).toBe('WDJBMJHT');
    expect(displayUserCode('wdjbmjht')).toBe('WDJB-MJHT');
    expect(displayUserCode('WDJB-MJHT')).toBe('WDJB-MJHT');
  });
});

describe('signed out', () => {
  it('goes to /login, remembers the code, and comes back to /device after sign-in (full router)', async () => {
    const out = authRedirect({ pathname: '/device', search: { user_code: 'wdjb-mjht' } }, { signedIn: false, signedOut: true });
    expect(out).toEqual({ to: '/login' });
    // password, 2FA and passkey sign-ins all finish through signInTarget (afterSignIn)
    const back = authRedirect({ pathname: '/login', search: {} }, { signedIn: true, signedOut: false });
    expect(back).toEqual({ to: '/device', search: { user_code: 'WDJB-MJHT' } });
    expect(signInTarget()).toEqual(back);

    const { router } = await import('../../app/router');
    const loc = router.buildLocation(back as never);
    expect(loc.href).toBe('/device?user_code=WDJB-MJHT');
    const match = router.matchRoutes(loc.pathname, loc.search as Record<string, unknown>).at(-1);
    expect(match?.routeId).toBe('/device');
    expect(match?.search).toMatchObject({ user_code: 'WDJB-MJHT' });
  });

  it('an all-digit code in the address stays a code', async () => {
    const { router } = await import('../../app/router');
    const match = router.matchRoutes('/device', { user_code: 23456789 }).at(-1);
    expect(match?.search).toMatchObject({ user_code: '23456789' });
  });

  it('a login-service (OIDC) sign-in lands on Home first: the first load there goes on to /device', () => {
    authRedirect({ pathname: '/device', search: { user_code: 'WDJBMJHT' } }, { signedIn: false, signedOut: true });
    expect(authRedirect({ pathname: '/', search: {} }, { signedIn: true, signedOut: false, firstLoad: true })).toEqual({
      to: '/device',
      search: { user_code: 'WDJB-MJHT' },
    });
    // a later visit to Home inside the app stays there
    expect(authRedirect({ pathname: '/', search: {} }, { signedIn: true, signedOut: false, firstLoad: false })).toBeNull();
  });

  it('remembers the code for 10 minutes, and only a well-formed code', () => {
    rememberDeviceCode('WDJB-MJHT', 0);
    expect(rememberedDeviceCode(9 * 60 * 1000)).toBe('WDJBMJHT');
    expect(rememberedDeviceCode(10 * 60 * 1000)).toBeNull();
    rememberDeviceCode('/settings?x=1');
    rememberDeviceCode('https://evil.example/');
    expect(rememberedDeviceCode()).toBeNull();
    expect(signInTarget()).toEqual({ to: '/' });
  });

  it('shows the code and a Sign in button while the redirect happens', () => {
    const html = page({ state: { step: 'signed-out', code: 'WDJB-MJHT' } });
    expect(html).toContain('WDJB-MJHT');
    expect(html).toMatch(/<button[^>]*>.*Sign in.*<\/button>/s);
  });
});

describe('a code from the link', () => {
  it('is claimed (normalised) and shows the terminal name as the terminal sent it', async () => {
    const { c, calls } = flow({ claim: [claimed()] });
    await c.start('wdjb-mjht');
    expect(calls).toEqual([['claim', 'WDJBMJHT']]);
    const s = c.getState();
    expect(s.step).toEqual({
      step: 'confirm',
      account: ACCOUNT,
      request: { userCode: 'WDJB-MJHT', clientName: 'tagave CLI', terminalName: 'tagave on studio' },
    });
    const html = page({ state: s.step });
    expect(html).toContain('tagave on studio');
    expect(html).toContain('Name it sent');
    expect(html).toContain('Same code as in your terminal?');
    expect(html).toContain('Same as yours');
    expect(html).toContain(ACCOUNT);
  });

  it('a terminal name is text, never markup', async () => {
    const { c } = flow({ claim: [{ ...claimed(), client_name: '<img src=x onerror=alert(1)>' }] });
    await c.start('WDJBMJHT');
    expect(page({ state: c.getState().step })).not.toContain('<img');
  });

  it('no code: the entry form; a typed code is claimed on Continue', async () => {
    const { c, calls } = flow({ claim: [claimed('ABCD2345')] });
    await c.start(undefined);
    expect(c.getState().step).toEqual({ step: 'enter', code: '' });
    expect(calls).toEqual([]);
    c.setCode('abcd-2345');
    await c.submit();
    expect(calls).toEqual([['claim', 'ABCD2345']]);
    expect(c.getState().step.step).toBe('confirm');
  });

  it('an unknown code goes back to entry with the reason', async () => {
    const { c } = flow({ claim: [INVALID] });
    await c.start('WDJBMJHX');
    expect(c.getState().step).toEqual({ step: 'enter', code: 'WDJB-MJHX', error: 'No such code.' });
  });

  it('a code claimed by someone else (no client_id for this person) offers nothing to approve', async () => {
    const { c } = flow({ claim: [{ user_code: 'WDJBMJHT', status: 'pending' }] });
    await c.start('WDJBMJHT');
    const s = c.getState().step;
    expect(s.step).toBe('enter');
    expect(s.step === 'enter' && s.error).toBe('This code belongs to another person.');
  });
});

describe('approve', () => {
  it('STEP_UP_REQUIRED opens the step-up dialog, then the approval is sent again', async () => {
    const { c, calls, opened } = flow({ claim: [claimed()], approve: [STEP_UP, { success: true }] });
    await c.start('WDJBMJHT');
    await c.decide('approve');
    expect(opened).toEqual(['Approve tagave on studio']);
    expect(calls.filter(([k]) => k === 'approve')).toEqual([
      ['approve', 'WDJBMJHT'],
      ['approve', 'WDJBMJHT'],
    ]);
    expect(c.getState()).toMatchObject({ step: { step: 'approved', terminalName: 'tagave on studio' }, pending: null });
    expect(page({ state: c.getState().step })).toContain('Approved');
  });

  it('the requests: claim by query, decide with { userCode }; a 403 step-up is the error the hook waits for', async () => {
    const sent: Array<{ url: string; init: RequestInit | undefined }> = [];
    const answers = [
      new Response(JSON.stringify(claimed()), { status: 200 }),
      new Response(JSON.stringify({ type: 'about:blank', title: 'Step-up required', status: 403, detail: 'Confirm it is you.' }), { status: 403 }),
      new Response(JSON.stringify(EXPIRED), { status: 400 }),
    ];
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      sent.push({ url, init });
      return Promise.resolve(answers.shift()!);
    });
    try {
      await expect(deviceApi.claim('WDJBMJHT')).resolves.toMatchObject({ client_name: 'tagave on studio' });
      const stale = await deviceApi.decide('WDJBMJHT', 'approve').catch((e: unknown) => e);
      expect(isStepUpRequired(stale)).toBe(true);
      await expect(deviceApi.decide('WDJBMJHT', 'deny')).rejects.toMatchObject({ status: 400, error: 'expired_token' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent.map((r) => [r.init?.method ?? 'GET', r.url, r.init?.body ?? null])).toEqual([
      ['GET', '/api/auth/device?user_code=WDJBMJHT', null],
      ['POST', '/api/auth/device/approve', JSON.stringify({ userCode: 'WDJBMJHT' })],
      ['POST', '/api/auth/device/deny', JSON.stringify({ userCode: 'WDJBMJHT' })],
    ]);
    expect(sent.every((r) => r.init?.credentials === 'include')).toBe(true);
  });

  it('closing the step-up dialog leaves the code to decide on', async () => {
    const { c } = flow({ claim: [claimed()], approve: [STEP_UP] }, { confirm: false });
    await c.start('WDJBMJHT');
    await c.decide('approve');
    expect(c.getState()).toMatchObject({ step: { step: 'confirm' }, pending: null, error: null });
  });

  it('too many tries shows the reason', async () => {
    const { c } = flow({ claim: [claimed()], approve: [{ status: 429, title: 'Too Many Requests', detail: 'Too many tries. Wait 15 minutes and try again.' }] });
    await c.start('WDJBMJHT');
    await c.decide('approve');
    expect(c.getState()).toMatchObject({ step: { step: 'confirm' }, pending: null, error: 'Too many tries. Wait 15 minutes and try again.' });
  });

  it('forgets the remembered code once decided', async () => {
    rememberDeviceCode('WDJBMJHT');
    const { c } = flow({ claim: [claimed()], approve: [{ success: true }] });
    await c.start('WDJBMJHT');
    await c.decide('approve');
    expect(rememberedDeviceCode()).toBeNull();
  });
});

describe('deny', () => {
  it('shows Denied', async () => {
    rememberDeviceCode('WDJBMJHT');
    const { c, calls, opened } = flow({ claim: [claimed()], deny: [{ success: true }] });
    await c.start('WDJBMJHT');
    await c.decide('deny');
    expect(calls.at(-1)).toEqual(['deny', 'WDJBMJHT']);
    expect(opened).toEqual([]);
    expect(c.getState().step).toEqual({ step: 'denied', terminalName: 'tagave on studio' });
    const html = page({ state: c.getState().step });
    expect(html).toContain('Denied');
    expect(html).toContain('tagave on studio');
    expect(rememberedDeviceCode()).toBeNull();
  });
});

describe('expired', () => {
  it('an expired code shows Code expired', async () => {
    const { c } = flow({ claim: [EXPIRED] });
    await c.start('WDJBMJHT');
    expect(c.getState().step).toEqual({ step: 'expired', code: 'WDJB-MJHT' });
    const html = page({ state: c.getState().step });
    expect(html).toContain('Code expired');
    expect(html).toContain('tagave login');
  });

  it('a code that expires before the decision shows Code expired too', async () => {
    const { c } = flow({ claim: [claimed()], approve: [EXPIRED] });
    await c.start('WDJBMJHT');
    await c.decide('approve');
    expect(c.getState().step).toEqual({ step: 'expired', code: 'WDJB-MJHT' });
  });
});

describe('inside a frame', () => {
  it('nothing can be approved: no buttons, only the notice', () => {
    const html = page({ state: { step: 'confirm', request: { userCode: 'WDJB-MJHT', clientName: 'tagave CLI', terminalName: 'tagave on studio' }, account: ACCOUNT }, framed: true });
    expect(html).not.toContain('<button');
    expect(html).not.toContain('Approve');
    expect(html).toContain('Shown inside another site. Open tagave directly.');
  });

  it('the code is never claimed or decided', async () => {
    const { c, calls } = flow({ claim: [claimed()], approve: [{ success: true }] }, { framed: true });
    await c.start('WDJBMJHT');
    await c.decide('approve');
    expect(calls).toEqual([]);
  });
});
