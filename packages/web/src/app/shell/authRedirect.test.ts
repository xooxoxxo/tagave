/**
 * Where the shell sends a person, followed through a router: signed out to
 * /login and back to the page asked for, by password, two-factor or the
 * login service (which comes back to Home in a new page load).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { afterSignIn, expectOidcReturn, rememberedReturnPath } from '../../features/onboarding/connectReturn';
import { authRedirect } from './authRedirect';

const REQUEST = `mcq_${'a'.repeat(43)}`;
const PAGE = '/settings/remote-access';

/** A tab: the app loaded at `at`, its shell effect run until it stays put. */
async function load(at: string) {
  const root = createRootRoute();
  const paths = ['/', '/login', '/login/2fa', '/setup', '/onboarding', '/connect/consent', '/device', '/invite/$token', '/albums', PAGE, '$'];
  const router = createRouter({
    routeTree: root.addChildren(paths.map((path) => createRoute({ getParentRoute: () => root, path }))),
    history: createMemoryHistory({ initialEntries: [at] }),
    // node has no document: without these navigate() does nothing (planWizardHistory.test.ts)
    isServer: false,
    origin: 'http://localhost',
  });
  await router.load();
  const go = async (to: Parameters<typeof router.navigate>[0]) => { await router.navigate(to); await router.load(); };
  const shell = async (signedIn: boolean, movedTo: string | null = null, framed = false) => {
    for (let i = 0; i < 5; i++) {
      const target = authRedirect(router.state.location, { signedIn, signedOut: !signedIn, movedTo, framed });
      if (!target) break;
      await go(target as Parameters<typeof router.navigate>[0]);
    }
    return router.state.location.href;
  };
  return { shell, go, signIn: async () => { const to: unknown[] = []; afterSignIn((o) => to.push(o)); await go(to[0] as Parameters<typeof router.navigate>[0]); } };
}

describe('authRedirect', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as { sessionStorage?: unknown }).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
  });
  afterEach(() => { delete (globalThis as { sessionStorage?: unknown }).sessionStorage; });

  it('password: back to the page asked for, which is then forgotten', async () => {
    const tab = await load(`${PAGE}?x=1`);
    expect(await tab.shell(false)).toBe('/login');
    await tab.signIn();
    expect(await tab.shell(true)).toBe(`${PAGE}?x=1`);
    expect(rememberedReturnPath()).toBeNull();
  });

  it('two-factor: the same, from /login/2fa', async () => {
    const tab = await load(PAGE);
    await tab.shell(false);
    await tab.go({ to: '/login/2fa' });
    expect(await tab.shell(false)).toBe('/login/2fa');
    // the shell may see the session before the page moves on
    expect(await tab.shell(true)).toBe(PAGE);
    expect(rememberedReturnPath()).toBeNull();
  });

  it('login service: Home in a new load goes on to the page asked for, once', async () => {
    expect(await (await load(PAGE)).shell(false)).toBe('/login');
    expectOidcReturn();
    const back = await load('/');
    expect(await back.shell(true)).toBe(PAGE);
    await back.go({ to: '/' });
    expect(await back.shell(true)).toBe('/');
    expect(await (await load('/')).shell(true)).toBe('/');
  });

  it('login service from a consent page: back to it', async () => {
    await (await load(`/connect/consent?request=${REQUEST}`)).shell(false);
    expectOidcReturn();
    expect(await (await load('/')).shell(true)).toBe(`/connect/consent?request=${REQUEST}`);
  });

  // the three pages a sign-in comes back to, by each way to sign in
  for (const page of [PAGE, `/connect/consent?request=${REQUEST}`, '/device?user_code=WDJB-MJHT']) {
    it(`password, two-factor and login service all come back to ${page.split('?')[0]}`, async () => {
      const password = await load(page);
      expect(await password.shell(false)).toBe('/login');
      await password.signIn();
      expect(await password.shell(true)).toBe(page);

      const twoFactor = await load(page);
      await twoFactor.shell(false);
      await twoFactor.go({ to: '/login/2fa' });
      await twoFactor.shell(false);
      await twoFactor.signIn();
      expect(await twoFactor.shell(true)).toBe(page);

      await (await load(page)).shell(false);
      expectOidcReturn();
      const back = await load('/');
      expect(await back.shell(true)).toBe(page);
      await back.go({ to: '/' });
      expect(await back.shell(true)).toBe('/');
    });
  }

  it('inside a frame a /device code is not carried through any sign-in', async () => {
    for (const page of ['/device?user_code=WDJB-MJHT', '/device/?user_code=WDJB-MJHT', '/%64evice?user_code=WDJB-MJHT', '/device/$?user_code=WDJB-MJHT', '/device/%24/x?user_code=WDJB-MJHT']) {
      const tab = await load(page);
      expect(await tab.shell(false, null, true), page).toBe('/login');
      await tab.signIn();
      expect(await tab.shell(true, null, true), page).toBe('/');
      await (await load(page)).shell(false, null, true);
      expectOidcReturn();
      expect(await (await load('/')).shell(true, null, true), page).toBe('/');
    }
  });

  it('the Remote access link after an unfinished /device visit: sign-in goes to Remote access', async () => {
    await (await load('/device?user_code=WDJB-MJHT')).shell(false);
    const tab = await load(PAGE);
    await tab.shell(false);
    await tab.signIn();
    expect(await tab.shell(true)).toBe(PAGE);
  });

  it('an ordinary visit to Home does not jump, with a page still remembered', async () => {
    await (await load(PAGE)).shell(false);
    expect(await (await load('/')).shell(true)).toBe('/');
    expect(rememberedReturnPath()).toBeNull();
  });

  it('a login-service sign-in that came back signed out, or long ago, does not count later', async () => {
    expectOidcReturn();
    await (await load('/login')).shell(false);
    await (await load(PAGE)).shell(false);
    expect(await (await load('/')).shell(true)).toBe('/');
    await (await load(PAGE)).shell(false);
    expectOidcReturn(Date.now() - 11 * 60_000);
    expect(await (await load('/')).shell(true)).toBe('/');
  });

  it('signed out under a tunnel run at the retired address: Remote access says where to sign in; /login and invites stay', async () => {
    const to = 'https://music.example.com';
    const tab = await load(PAGE);
    expect(await tab.shell(false, to)).toBe(PAGE);
    expect(rememberedReturnPath()).toBeNull();
    expect(await (await load('/albums')).shell(false, to)).toBe(PAGE);
    expect(await (await load('/login')).shell(false, to)).toBe('/login');
    expect(await (await load('/invite/abc')).shell(false, to)).toBe('/invite/abc');
    // a roll back brought the session back, or a fresh visit (no run known)
    expect(await tab.shell(true)).toBe(PAGE);
    expect(await (await load(PAGE)).shell(false)).toBe('/login');
  });

  it('a new account goes to onboarding; an invite link stays, signed in or out', async () => {
    expect(await (await load('/setup')).shell(true)).toBe('/onboarding');
    for (const signedIn of [true, false]) expect(await (await load('/invite/abc')).shell(signedIn)).toBe('/invite/abc');
  });
});
