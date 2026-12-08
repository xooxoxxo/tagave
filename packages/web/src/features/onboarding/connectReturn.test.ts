/**
 * Signing in from a Music Connections consent page comes back to it: the
 * request is remembered per tab for as long as it lives, and only a
 * well-formed request id is ever remembered.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  forgetConsentRequest, forgetReturnPath, rememberConsentRequest, rememberedConsentRequest, rememberedReturnPath, rememberSignedOutPage, safeReturnPath, signInTarget,
} from './connectReturn';
import { forgetDeviceCode } from '../device/deviceCode';

const ID = `mcq_${'a'.repeat(43)}`;

function signedOutAt(href: string, now: number, framed = false): void {
  const u = new URL(href, 'http://localhost');
  rememberSignedOutPage({ pathname: u.pathname, href, search: Object.fromEntries(u.searchParams) }, { now, framed });
}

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
      signedOutAt('/settings/remote-access', 1000);
      expect(signInTarget(2000)).toEqual({ to: '/', href: '/settings/remote-access' });
      // asked again (the login page and the shell both ask): the same answer
      expect(signInTarget(3000)).toEqual({ to: '/', href: '/settings/remote-access' });
      forgetReturnPath();
      expect(signInTarget(4000)).toEqual({ to: '/' });
    });

    it('keeps the search, and forgets the page after ten minutes', () => {
      signedOutAt('/albums?q=blue', 0);
      expect(rememberedReturnPath(60_000)).toBe('/albums?q=blue');
      expect(rememberedReturnPath(10 * 60 * 1000)).toBeNull();
    });

    it('an absolute, protocol-relative or foreign return path is ignored', () => {
      for (const bad of ['https://evil.example/settings', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'settings', '', '/\u0000x', 42, null]) {
        expect(safeReturnPath(bad), String(bad)).toBeNull();
        rememberSignedOutPage({ pathname: '/x', href: bad }, { now: 0 });
        expect(rememberedReturnPath(1)).toBeNull();
      }
      expect(safeReturnPath('/settings/remote-access')).toBe('/settings/remote-access');
    });

    it('Home and the sign-in pages are not remembered; a consent page is by its request', () => {
      for (const p of ['/', '/login', '/login/2fa', '/setup']) {
        signedOutAt(p, 0);
        expect(rememberedReturnPath(1)).toBeNull();
      }
      signedOutAt(`/connect/consent?request=${ID}`, 0);
      expect(signInTarget(1)).toEqual({ to: '/connect/consent', search: { request: ID } });
    });

    it('a path the router reads as a template, the sign-in pages in any case, /logout, and one that resolves to another host: not kept', () => {
      for (const p of ['/device/$', '/login/$', '/albums/$/x', '/albums/%24', '/albums/{-$x}', '/LOGIN', '/Setup/', '/logout', '/.//evil.example']) expect(safeReturnPath(p), p).toBeNull();
      expect(safeReturnPath('/albums?q=$')).toBe('/albums?q=$');
    });

    it('/device is never kept as a path, however it is spelled; in a frame nothing of it is kept', () => {
      for (const p of ['/device', '/device/', '//device', '/%64evice', '/x/../device']) expect(safeReturnPath(`${p}?user_code=WDJB-MJHT`), p).toBeNull();
      for (const p of ['/device', '/device/', '/%64evice']) {
        signedOutAt(`${p}?user_code=WDJB-MJHT`, 0, true);
        expect(signInTarget(1), p).toEqual({ to: '/' });
        signedOutAt(`${p}?user_code=WDJB-MJHT`, 0);
        expect(signInTarget(1), p).toEqual({ to: '/device', search: { user_code: 'WDJB-MJHT' } });
        forgetDeviceCode();
      }
    });

    it('only the latest of /device, a consent page and another page is kept; Home takes nothing away', () => {
      const device = { to: '/device', search: { user_code: 'WDJB-MJHT' } };
      const consent = { to: '/connect/consent', search: { request: ID } };
      const page = { to: '/', href: '/settings/remote-access' };
      const visit = new Map<object, string>([[device, '/device?user_code=WDJB-MJHT'], [consent, `/connect/consent?request=${ID}`], [page, page.href]]);
      for (const want of [device, consent, page, device, page, consent, device]) {
        signedOutAt(visit.get(want)!, 0);
        expect(signInTarget(1)).toEqual(want);
      }
      signedOutAt('/', 0);
      expect(signInTarget(1)).toEqual(device);
      forgetDeviceCode();
      expect(signInTarget(1)).toEqual({ to: '/' });
    });
  });
});
