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
  const USER = { id: '01890000-0000-7000-8000-000000000001', email: '', displayName: 'A', role: 'owner' as const, createdAt: '' };
  const NOTE = { id: USER.id, role: 'owner' as const, displayName: 'A', libraryId: 'lib-1' };
  const deps = (over: Record<string, unknown> = {}) => ({
    session: async () => USER, remembered: () => NOTE, forget: vi.fn(), isOnline: () => true, ...over,
  });

  it('a network failure keeps the remembered person signed in (no /login)', async () => {
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe(deps({ get: () => Promise.reject(new TypeError('Failed to fetch')) }))).resolves.toEqual(USER);
  });

  it('offline at the start answers with the remembered person at once', async () => {
    const get = vi.fn(async () => ({ user: USER }));
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe(deps({ get, isOnline: () => false }))).resolves.toEqual(USER);
    expect(get).not.toHaveBeenCalled();
  });

  it('never invents a session: without a pocket index the network error stands', async () => {
    const err = new TypeError('Failed to fetch');
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe(deps({ get: () => Promise.reject(err), session: async () => null }))).rejects.toBe(err);
  });

  it.each([401, 403])('a %i in time signs out and forgets the remembered person', async (status) => {
    const err = { status };
    const d = deps({ get: () => Promise.reject(err) });
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe(d)).rejects.toBe(err);
    expect(d.forget).toHaveBeenCalledTimes(1);
  });

  it('someone else signing in forgets the remembered person', async () => {
    const other = { ...USER, id: '01890000-0000-7000-8000-000000000002' };
    const d = deps({ get: async () => ({ user: other }) });
    const { fetchMe } = await import('./useAuth');
    await expect(fetchMe(d)).resolves.toEqual(other);
    expect(d.forget).toHaveBeenCalledTimes(1);
    // the same person: kept
    const same = deps({ get: async () => ({ user: USER }) });
    await fetchMe(same);
    expect(same.forget).not.toHaveBeenCalled();
  });

  it('a hanging /auth/me answers with the remembered person after 2 s; the late answer is handed on', async () => {
    vi.useFakeTimers();
    try {
      const fresh = { ...USER, displayName: 'B' };
      const onLate = vi.fn();
      const { fetchMe } = await import('./useAuth');
      const pending = fetchMe(deps({ get: () => new Promise((resolve) => setTimeout(() => resolve({ user: fresh }), 5000)), onLate }));
      await vi.advanceTimersByTimeAsync(2000);
      await expect(pending).resolves.toEqual(USER);
      await vi.advanceTimersByTimeAsync(3000);
      expect(onLate).toHaveBeenCalledWith(fresh);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a late 401 after the remembered person answered: forgotten, role cleared, the auth query reset (to /login)', async () => {
    vi.useFakeTimers();
    try {
      const { QueryClient } = await import('@tanstack/react-query');
      const { meQueryFn, AUTH_QUERY_KEY } = await import('./useAuth');
      const { currentRole } = await import('./usePermissions');
      const client = new QueryClient();
      const reset = vi.spyOn(client, 'resetQueries').mockResolvedValue(undefined);
      const d = deps({ get: () => new Promise((_, reject) => setTimeout(() => reject({ status: 401 }), 5000)) });
      const pending = meQueryFn(client, d)();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(pending).resolves.toEqual(USER);
      expect(currentRole()).toBe('owner');
      expect(d.forget).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3000);
      expect(d.forget).toHaveBeenCalledTimes(1);
      expect(currentRole()).toBeNull();
      expect(reset).toHaveBeenCalledWith({ queryKey: AUTH_QUERY_KEY });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a sign-in never shows the remembered (previous) person', () => {
  it('forgets the remembered note before the auth query is asked again', async () => {
    const order: string[] = [];
    const { refreshAfterSignIn, AUTH_QUERY_KEY } = await import('./useAuth');
    const client = { invalidateQueries: vi.fn(async () => { order.push('invalidate'); }) };
    await refreshAfterSignIn(client as never, () => order.push('forget'));
    expect(order).toEqual(['forget', 'invalidate']);
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: AUTH_QUERY_KEY });
  });

  it('every sign-in path goes through it (password, passkey, 2FA, OIDC, setup, invite)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
    expect(src('./useAuth.ts')).toMatch(/if \(outcome\.status === 'signed-in'\) await refreshAfterSignIn\(queryClient\);/);
    expect(src('../../features/onboarding/LoginPage.tsx')).toMatch(/passkeyDone = async \(\) => \{\s*await refreshAfterSignIn\(queryClient\);/);
    expect(src('../../features/onboarding/TwoFactorPage.tsx')).toMatch(/await refreshAfterSignIn\(queryClient\);\s*afterSignIn\(navigate\);/);
    expect(src('./oidc.ts')).toMatch(/forgetPocketSession\(\);\s*window\.location\.assign\(url\);/);
    // setup and an accepted invite set the new person directly: the note goes first
    expect(src('./useAuth.ts')).toMatch(/onSuccess: \(data\) => \{\s*forgetPocketSession\(\);\s*setCurrentRole\(data\.user\.role\);/);
    expect(src('../../features/settings/useUsers.ts')).toMatch(/onSuccess: \(data\) => \{\s*forgetPocketSession\(\);\s*setCurrentRole\(data\.user\.role\);/);
  });
});

describe('meQueryFn: a session that is over clears the role', () => {
  it.each([401, 403])('a %i clears the role', async (status) => {
    const { QueryClient } = await import('@tanstack/react-query');
    const { meQueryFn } = await import('./useAuth');
    const { currentRole, setCurrentRole } = await import('./usePermissions');
    setCurrentRole('owner');
    const err = { status };
    await expect(meQueryFn(new QueryClient(), {
      get: () => Promise.reject(err), session: async () => null, remembered: () => null, forget: vi.fn(), isOnline: () => true,
    })()).rejects.toBe(err);
    expect(currentRole()).toBeNull();
  });
});

describe('an open tab that goes offline (TanStack pauses online-only work)', () => {
  const within = <T,>(p: Promise<T>, ms = 300) => Promise.race([p, new Promise<'paused'>((r) => setTimeout(() => r('paused'), ms))]);

  afterEach(async () => {
    const { onlineManager } = await import('@tanstack/react-query');
    onlineManager.setOnline(true);
    vi.doUnmock('../offline/pocketSync');
  });

  it('signing out with no network still clears this device: the pocket, the remembered person, the role', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const forgetPocket = vi.fn(async () => undefined);
    vi.doMock('../offline/pocketSync', () => ({ forgetPocket }));
    const { QueryClient, MutationObserver, onlineManager } = await import('@tanstack/react-query');
    const { logoutMutation } = await import('./useAuth');
    const { currentRole, setCurrentRole } = await import('./usePermissions');
    const { rememberPocketSession, pocketSession } = await import('../offline/pocketSession');
    rememberPocketSession({ id: 'u1', role: 'owner', displayName: 'A' }, 'lib-1');
    setCurrentRole('owner');
    onlineManager.setOnline(false);

    const client = new QueryClient();
    const observer = new MutationObserver(client, logoutMutation(client));
    await within(observer.mutate().catch(() => 'failed'));
    expect(forgetPocket).toHaveBeenCalledTimes(1);
    expect(pocketSession()).toBeNull();
    expect(currentRole()).toBeNull();
    // the server did not confirm: no redirect as if it had
    expect(observer.getCurrentResult().isError).toBe(true);
  });

  it('clears this device before the server answers (a hanging sign-out does not hold it)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const forgetPocket = vi.fn(async () => undefined);
    vi.doMock('../offline/pocketSync', () => ({ forgetPocket }));
    const { signOut } = await import('./useAuth');
    void signOut();
    await vi.waitFor(() => expect(forgetPocket).toHaveBeenCalledTimes(1));
  });

  it('/auth/me still asks the pocket when the tab went offline in place', async () => {
    const USER = { id: 'u1', email: '', displayName: 'A', role: 'owner' as const, createdAt: '' };
    const { QueryClient, onlineManager } = await import('@tanstack/react-query');
    const { meQuery } = await import('./useAuth');
    onlineManager.setOnline(false);
    const client = new QueryClient();
    const answer = await within(client.fetchQuery(meQuery(client, {
      get: () => Promise.reject(new TypeError('Failed to fetch')),
      session: async () => USER, remembered: () => null, forget: vi.fn(), isOnline: () => false,
    })));
    expect(answer).toEqual(USER);
  });
});
