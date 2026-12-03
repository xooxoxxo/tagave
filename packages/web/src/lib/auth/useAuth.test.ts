/**
 * The SPA signs in and out through Better Auth (/api/auth/*); nothing goes
 * to the legacy /api/v1/auth/login or /logout wrappers any more (auth L2).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];

function stubFetch(body: unknown, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      calls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
}

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('window', { location: { origin: 'http://localhost:3100', href: 'http://localhost:3100/login' } });
  vi.resetModules();
});

afterEach(() => vi.unstubAllGlobals());

describe('sign-in through Better Auth', () => {
  it('posts to /api/auth/sign-in/email and reports a finished sign-in', async () => {
    stubFetch({ redirect: false, token: 't', user: { id: 'u' } });
    const { signInWithPassword } = await import('./useAuth');
    await expect(signInWithPassword({ email: 'me@example.com', password: 'twelve-chars!' })).resolves.toEqual({ status: 'signed-in' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/\/api\/auth\/sign-in\/email$/);
    expect(calls.some((c) => c.includes('/api/v1/auth/login'))).toBe(false);
  });

  it('sends a 2FA account to the code step', async () => {
    stubFetch({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    const { signInWithPassword } = await import('./useAuth');
    await expect(signInWithPassword({ email: 'me@example.com', password: 'twelve-chars!' })).resolves.toEqual({ status: 'two-factor' });
  });

  it('throws the Better Auth error for the login page to explain', async () => {
    stubFetch({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' }, 401);
    const { signInWithPassword } = await import('./useAuth');
    await expect(signInWithPassword({ email: 'me@example.com', password: 'wrong-password' })).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_EMAIL_OR_PASSWORD',
    });
  });

  it('signs out at /api/auth/sign-out', async () => {
    stubFetch({ success: true });
    const { signOut } = await import('./useAuth');
    await signOut();
    expect(calls[0]).toMatch(/\/api\/auth\/sign-out$/);
    expect(calls.some((c) => c.includes('/api/v1/auth/logout'))).toBe(false);
  });

  it('forgets the offline pocket index on sign-out, and signs out even when that fails', async () => {
    stubFetch({ success: true });
    const forgetPocket = vi.fn(async () => { throw new Error('IndexedDB is not available'); });
    vi.doMock('../offline/pocketSync', () => ({ forgetPocket }));
    try {
      const { signOut } = await import('./useAuth');
      await expect(signOut()).resolves.toBeUndefined();
      expect(forgetPocket).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('../offline/pocketSync');
    }
  });
});

describe('/auth/me offline: the person the pocket index belongs to', () => {
  const USER = { id: '01890000-0000-7000-8000-000000000001', email: 'a@example.test', displayName: 'A', role: 'owner' as const, createdAt: '2026-01-01T00:00:00.000Z' };

  it('a network failure keeps the remembered person signed in (no /login)', async () => {
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe({
      get: () => Promise.reject(new TypeError('Failed to fetch')), session: () => USER, isOnline: () => true,
    })).resolves.toEqual(USER);
  });

  it('offline at the start answers with the remembered person at once', async () => {
    const get = vi.fn(async () => ({ user: USER }));
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe({ get, session: () => USER, isOnline: () => false })).resolves.toEqual(USER);
    expect(get).not.toHaveBeenCalled();
  });

  it('never invents a session: without a pocket index the network error stands', async () => {
    const err = new TypeError('Failed to fetch');
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe({ get: () => Promise.reject(err), session: () => null, isOnline: () => true })).rejects.toBe(err);
  });

  it('a 401 signs out even with a pocket index', async () => {
    const err = { status: 401 };
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe({ get: () => Promise.reject(err), session: () => USER, isOnline: () => true })).rejects.toBe(err);
  });

  it('a hanging /auth/me answers with the remembered person after 2 s; the late answer is handed on', async () => {
    vi.useFakeTimers();
    try {
      const fresh = { ...USER, displayName: 'B' };
      const onLate = vi.fn();
      const { fetchMe } = await import('./useAuth');
      const pending = fetchMe({
        get: () => new Promise((resolve) => setTimeout(() => resolve({ user: fresh }), 5000)), session: () => USER, isOnline: () => true, onLate,
      });
      await vi.advanceTimersByTimeAsync(2000);
      await expect(pending).resolves.toEqual(USER);
      await vi.advanceTimersByTimeAsync(3000);
      expect(onLate).toHaveBeenCalledWith(fresh);
    } finally {
      vi.useRealTimers();
    }
  });
});
