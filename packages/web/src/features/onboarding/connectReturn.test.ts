/**
 * Signing in from a Music Connections consent page comes back to it: the
 * request is remembered per tab for as long as it lives, and only a
 * well-formed request id is ever remembered.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  forgetConsentRequest, forgetReturnPath, rememberConsentRequest, rememberedConsentRequest, rememberedReturnPath, rememberSignedOutPage, safeReturnPath, signInTarget,
} from './connectReturn';

const ID = `mcq_${'a'.repeat(43)}`;

describe('consent sign-in return', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as { sessionStorage?: unknown }).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
  });
  afterEach(() => {
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  });

  it('goes Home when nothing is remembered', () => {
    expect(signInTarget()).toEqual({ to: '/' });
  });

  it('comes back to the consent page, more than once until it is forgotten', () => {
    rememberConsentRequest(ID, 1000);
    expect(signInTarget(2000)).toEqual({ to: '/connect/consent', search: { request: ID } });
    expect(signInTarget(3000)).toEqual({ to: '/connect/consent', search: { request: ID } });
    forgetConsentRequest();
    expect(signInTarget(4000)).toEqual({ to: '/' });
  });

  it('forgets a request after ten minutes', () => {
    rememberConsentRequest(ID, 0);
    expect(rememberedConsentRequest(10 * 60 * 1000)).toBeNull();
  });

  it('never remembers anything but a request id', () => {
    rememberConsentRequest('/settings?x=1');
    rememberConsentRequest('https://evil.example/');
    expect(rememberedConsentRequest()).toBeNull();
  });

  it('works without storage', () => {
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    expect(() => rememberConsentRequest(ID)).not.toThrow();
    expect(signInTarget()).toEqual({ to: '/' });
  });

  // I1: a signed-out visit to a page comes back to it after signing in (same origin, relative paths only)
  describe('the page asked for', () => {
    it('a signed-out visit to /settings/remote-access returns there after login', () => {
      rememberSignedOutPage('/settings/remote-access', '/settings/remote-access', 1000);
      expect(signInTarget(2000)).toEqual({ to: '/', href: '/settings/remote-access' });
      // asked again (the login page and the shell both ask): the same answer
      expect(signInTarget(3000)).toEqual({ to: '/', href: '/settings/remote-access' });
      forgetReturnPath();
      expect(signInTarget(4000)).toEqual({ to: '/' });
    });

    it('keeps the search, and forgets the page after ten minutes', () => {
      rememberSignedOutPage('/albums', '/albums?q=blue', 0);
      expect(rememberedReturnPath(60_000)).toBe('/albums?q=blue');
      expect(rememberedReturnPath(10 * 60 * 1000)).toBeNull();
    });

    it('an absolute, protocol-relative or foreign return path is ignored', () => {
      for (const bad of ['https://evil.example/settings', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'settings', '', '/\u0000x', 42, null]) {
        expect(safeReturnPath(bad), String(bad)).toBeNull();
        rememberSignedOutPage('/x', bad as string, 0);
        expect(rememberedReturnPath(1)).toBeNull();
      }
      expect(safeReturnPath('/settings/remote-access')).toBe('/settings/remote-access');
    });

    it('the shell remembers the page on its way to /login, and forgets it once a signed-in page shows', async () => {
      const { readFileSync } = await import('node:fs');
      const app = readFileSync(new URL('../../app/shell/App.tsx', import.meta.url), 'utf8');
      expect(app).toMatch(/rememberSignedOutPage\(location\.pathname, location\.href,[^\n]*\);\s*navigate\(\{ to: '\/login' \}\)/);
      expect(app).toMatch(/user && !isAuthPage\) \{[^}]*forgetReturnPath\(\)/);
    });

    it('Home and the sign-in pages are not remembered; a consent request wins', () => {
      for (const p of ['/', '/login', '/login/2fa', '/setup']) {
        rememberSignedOutPage(p, p, 0);
        expect(rememberedReturnPath(1)).toBeNull();
      }
      rememberSignedOutPage('/connect/consent', `/connect/consent?request=${ID}`, 0, { request: ID });
      expect(signInTarget(1)).toEqual({ to: '/connect/consent', search: { request: ID } });
    });
  });
});
