/**
 * A Music Connections consent page opened while signed out: the request is
 * remembered for this tab (for as long as the request itself lives), and
 * signing in comes back to it instead of Home. The consent page forgets it.
 *
 * A terminal's /device page is remembered the same way (device/deviceCode.ts).
 * So is any other page opened while signed out (Settings › Remote access,
 * which a turn-off's "Sign in at <address>" link opens), as a same-origin
 * relative path only; the shell forgets that one once a signed-in page shows.
 * Only the latest of the three is kept.
 */
import { CONSENT_KEY as KEY, deviceTarget, forgetDeviceCode, pageDeviceCode, rememberDeviceCode, type DeviceTarget } from '../device/deviceCode';

const REQUEST_RE = /^mcq_[A-Za-z0-9_-]{43}$/;
/** The api's REQUEST_TTL_S. */
const KEEP_MS = 10 * 60 * 1000;

export function isConsentRequestId(id: unknown): id is string {
  return typeof id === 'string' && REQUEST_RE.test(id);
}

export function rememberConsentRequest(id: unknown, now = Date.now()): void {
  if (!isConsentRequestId(id)) return;
  forgetDeviceCode();
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ id, at: now }));
  } catch {
    /* storage blocked: sign-in lands on Home */
  }
}

/** The remembered request id, if any (still remembered after reading). */
export function rememberedConsentRequest(now = Date.now()): string | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const { id, at } = JSON.parse(raw) as { id?: unknown; at?: unknown };
    if (isConsentRequestId(id) && typeof at === 'number' && now - at < KEEP_MS) return id;
    sessionStorage.removeItem(KEY);
    return null;
  } catch {
    return null;
  }
}

export function forgetConsentRequest(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to forget */
  }
}

const PATH_KEY = 'tagave-return-path';
/** Pages a sign-in never comes back to by their path: /device and the consent page have their own way back. */
const NOT_A_RETURN = new Set(['/', '/login', '/login/2fa', '/setup', '/connect/consent', '/device', '/logout']);

/** The page a path opens: the router decodes it and ignores extra slashes ("/%64evice/" is /device). */
function pageOf(pathname: string): string {
  return decodeURIComponent(pathname).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
}

/**
 * `raw` as a path on this origin ("/settings/remote-access?x=1"), or null:
 * never an absolute or protocol-relative address, a backslash, a control
 * character or anything that resolves to another origin (no open redirect),
 * nor a page a sign-in must not come back to, however it is spelled.
 */
export function safeReturnPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 1024 || !raw.startsWith('/') || raw.startsWith('//')) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  const base = 'http://tagave.invalid';
  try {
    const u = new URL(raw, base);
    const page = pageOf(u.pathname);
    // "$": the router reads a target as a route template and drops such a part ("/device/$" opens /device)
    if (u.origin !== base || u.pathname.startsWith('//') || page.includes('$') || NOT_A_RETURN.has(page.toLowerCase())) return null;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

/** The page asked for, if any (still remembered after reading). */
export function rememberedReturnPath(now = Date.now()): string | null {
  try {
    const raw = sessionStorage.getItem(PATH_KEY);
    if (!raw) return null;
    const { path, at } = JSON.parse(raw) as { path?: unknown; at?: unknown };
    const safe = safeReturnPath(path);
    if (safe && typeof at === 'number' && now - at < KEEP_MS) return safe;
    sessionStorage.removeItem(PATH_KEY);
    return null;
  } catch {
    return null;
  }
}

export function forgetReturnPath(): void {
  try {
    sessionStorage.removeItem(PATH_KEY);
  } catch {
    /* nothing to forget */
  }
}

/**
 * Signed out on a page (`href`: its path with the search): remember where to
 * come back to after signing in. /device keeps its code, a consent page its
 * request, any other page its path, when it is a safe one.
 */
export function rememberSignedOutPage(
  { pathname, href, search }: { pathname: string; href: unknown; search?: unknown },
  { framed = false, now = Date.now() }: { framed?: boolean | undefined; now?: number } = {},
): void {
  const asked = (search ?? {}) as { request?: unknown; user_code?: unknown };
  let page = pathname;
  try {
    page = pageOf(pathname);
  } catch {
    /* not decodable: no page of ours */
  }
  // inside another site's frame a code is never carried through sign-in, as a path neither
  if (page === '/device' && framed) return;
  forgetReturnPath();
  if (page === '/device') return rememberDeviceCode(pageDeviceCode(asked.user_code), now);
  if (page === '/connect/consent') return rememberConsentRequest(asked.request, now);
  const path = safeReturnPath(href);
  if (!path) return;
  forgetConsentRequest();
  forgetDeviceCode();
  try {
    sessionStorage.setItem(PATH_KEY, JSON.stringify({ path, at: now }));
  } catch {
    /* storage blocked: sign-in lands on Home */
  }
}

const OIDC_KEY = 'tagave-oidc-return';

/** Leaving for the login service from /login: it comes back to Home in a new page load, which goes on to the page asked for. */
export function expectOidcReturn(now = Date.now()): void {
  try {
    sessionStorage.setItem(OIDC_KEY, String(now));
  } catch {
    /* storage blocked: sign-in lands on Home */
  }
}

/** Whether this tab just left for the login service; asked once. */
export function takeOidcReturn(now = Date.now()): boolean {
  try {
    const at = sessionStorage.getItem(OIDC_KEY);
    if (at === null) return false;
    sessionStorage.removeItem(OIDC_KEY);
    return now - Number(at) < KEEP_MS;
  } catch {
    return false;
  }
}

/** The page asked for goes as `href` (the router parses its search and hash; it wins over `to`). */
export type SignInTarget = { to: '/connect/consent'; search: { request: string } } | DeviceTarget | { to: '/'; href: string } | { to: '/' };

/** Where a finished sign-in goes: the remembered /device or consent page, else the page asked for, else Home. */
export function signInTarget(now = Date.now()): SignInTarget {
  const device = deviceTarget(now);
  if (device) return device;
  const request = rememberedConsentRequest(now);
  if (request) return { to: '/connect/consent', search: { request } };
  const path = rememberedReturnPath(now);
  return path ? { to: '/', href: path } : { to: '/' };
}

export function afterSignIn(navigate: (opts: SignInTarget) => unknown): void {
  navigate(signInTarget());
}
