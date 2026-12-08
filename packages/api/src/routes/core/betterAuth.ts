import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sessionCookieNames, type Auth } from '@tagave/auth';
import {
  canonicalAuthorization,
  cookieNamesTerminal,
  forwardSetCookies,
  getAuthHandle,
  hasBearer,
  isAuthPath,
  rawPath,
  refuseCookieAndBearer,
  refuseOddSessionCookie,
  sessionKind,
} from '../../middleware/auth.js';
import { RateLimiter } from '../../lib/rateLimit.js';
import { keepTerminalSession, signOutTerminal } from '../../lib/terminalSessions.js';
import { deviceGuard, finishDeviceResponse, isDevicePath, readDeviceRequest, DEVICE_PATHS } from './deviceAuth.js';

/**
 * The Better Auth endpoints tagave uses; every other one answers 404 (deny
 * by default). Each acts on the caller's own session or account only: no
 * admin plugin is installed, so nobody reaches another person's sessions,
 * passkeys or password through here. Account changes for someone else go
 * through Settings › Users (routes/users.ts, owner only).
 */
export const BETTER_AUTH_ALLOWED: ReadonlySet<string> = new Set([
  'GET /ok',
  'GET /error',
  'GET /get-session',
  'POST /get-session',
  'POST /sign-in/email',
  'POST /sign-out',
  'POST /change-password',
  'POST /update-user',
  'GET /list-sessions',
  'POST /revoke-other-sessions',
  'POST /two-factor/enable',
  'POST /two-factor/disable',
  'POST /two-factor/get-totp-uri',
  'POST /two-factor/verify-totp',
  'POST /two-factor/verify-backup-code',
  'POST /two-factor/generate-backup-codes',
  'GET /passkey/generate-register-options',
  'POST /passkey/verify-registration',
  'GET /passkey/generate-authenticate-options',
  'POST /passkey/verify-authentication',
  'GET /passkey/list-user-passkeys',
  'POST /passkey/update-passkey',
  'POST /passkey/delete-passkey',
  // The login service's answer (routes/oidc.ts starts every flow server-side:
  // /sign-in/social and /link-social stay off this list).
  'GET /callback/oidc',
  // Terminal sign-in (deviceAuth.ts): approval needs a fresh step-up.
  'POST /device/code',
  'POST /device/token',
  'GET /device',
  'POST /device/approve',
  'POST /device/deny',
]);

const OIDC_CALLBACK = '/callback/oidc';
/** Answers from the login service per client address: far past anyone signing in by hand. */
const callbackHits = new RateLimiter(30, 60_000);

/**
 * Every way a login-service sign-in can fail ends on the same `?oidc=failed`:
 * "not linked", "may not join", "account exists", a bad state or nonce all
 * look alike, so the page never tells whether an account exists. The reason
 * goes to the log (its code only; no token ever is in it).
 */
export function genericCallbackLocation(location: string, origin: string): { location: string; code: string | null } {
  let url: URL;
  try {
    url = new URL(location, origin);
  } catch {
    return { location: `${origin}/login?oidc=failed`, code: 'bad_location' };
  }
  if (url.origin !== origin) return { location: `${origin}/login?oidc=failed`, code: 'foreign_location' };
  const code = url.searchParams.get('error');
  if (code === null && url.pathname !== '/api/auth/error') return { location: url.toString(), code: null };
  const target = url.pathname.startsWith('/api/') ? new URL('/login', origin) : new URL(url.pathname, origin);
  target.searchParams.set('oidc', 'failed');
  return { location: target.toString(), code: code ?? 'unknown' };
}

export function betterAuthAllowed(method: string, pathname: string): boolean {
  const path = isAuthPath(pathname) ? pathname.slice('/api/auth'.length) : pathname;
  return BETTER_AUTH_ALLOWED.has(`${method} ${path.replace(/\/+$/, '') || '/'}`);
}

/**
 * What a terminal's session may reach on /api/auth/*, whether it comes as a
 * bearer or as a cookie; device code and token need no session.
 */
export const TERMINAL_ALLOWED: ReadonlySet<string> = new Set(['GET /get-session', 'POST /sign-out']);

/**
 * Routes that act without a session: sign-in (email, the login service's
 * answer, a passkey) and the terminal's own code and token calls. Everything
 * else is gated on the session Better Auth resolves.
 */
const SESSIONLESS: ReadonlySet<string> = new Set([
  'GET /ok',
  'GET /error',
  'POST /sign-in/email',
  'GET /callback/oidc',
  'GET /passkey/generate-authenticate-options',
  'POST /passkey/verify-authentication',
  'POST /device/code',
  'POST /device/token',
]);

/**
 * Passkey sign-in options: with a session Better Auth lists that person's
 * passkeys in them. It reads no other cookie, so it gets none.
 */
const PASSKEY_SIGN_IN_OPTIONS = 'GET /passkey/generate-authenticate-options';

/** The answers that carry a session (or its token): reading it, and every sign-in on the allowlist. */
const SESSION_ANSWERS: ReadonlySet<string> = new Set([
  '/get-session',
  '/list-sessions',
  '/sign-in/email',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/passkey/verify-authentication',
  '/passkey/verify-registration',
  // with revokeOtherSessions it answers the new session's token
  '/change-password',
]);

/**
 * A session's token is its key: no answer carries it (the browser holds its
 * own in an httpOnly cookie; a terminal got its own once, from
 * /device/token). Dropped at the top level, from `session`, and from each
 * session of a list.
 */
export function withoutSessionTokens(subPath: string, text: string | null): string | null {
  if (text === null || !SESSION_ANSWERS.has(subPath)) return text;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }
  const isObject = (s: unknown): s is Record<string, unknown> => Boolean(s) && typeof s === 'object' && !Array.isArray(s);
  const strip = (s: unknown) => {
    if (isObject(s)) delete s.token;
  };
  if (Array.isArray(body)) body.forEach(strip);
  else if (isObject(body)) {
    if (!('token' in body) && !isObject(body.session)) return text;
    strip(body);
    strip(body.session);
  }
  return JSON.stringify(body);
}

/**
 * Wrong passwords per account, from any address: Better Auth limits sign-in
 * per client address only, and a client on the LAN can name any address in
 * X-Forwarded-For. The authenticator-code checks lock per account in Better
 * Auth (10 wrong codes), step-up per person (stepUp.ts); a passkey cannot be
 * guessed.
 */
export const SIGN_IN_FAILURES_PER_ACCOUNT = 10;
const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;
export const ACCOUNT_SIGN_IN_LIMITED = 'ACCOUNT_SIGN_IN_LIMITED';
export const accountTries = new RateLimiter(SIGN_IN_FAILURES_PER_ACCOUNT, SIGN_IN_WINDOW_MS);

/** Normalized per-account rate-limit key for an email address. */
export function emailPasswordTryKey(email: string): string {
  return `email:${email.trim().toLowerCase()}`;
}

/** Tests only. */
export function resetAccountSignInLimits(): void {
  accountTries.reset();
  callbackHits.reset();
}

/** The account a password try is for: the email of a sign-in, the person changing their password (B-08). */
async function resolvePasswordTryKey(
  request: FastifyRequest,
  path: string,
  body: string | undefined,
  auth: Auth,
  headers: Headers,
): Promise<string | null> {
  if (request.method !== 'POST') return null;
  if (path === '/sign-in/email') {
    try {
      const email = (JSON.parse(body ?? '') as { email?: unknown }).email;
      return typeof email === 'string' && email.trim() ? emailPasswordTryKey(email) : null;
    } catch {
      return null;
    }
  }
  if (path === '/change-password') {
    if (request.user) return `user:${request.user.id}`;
    // middleware/auth.ts skips resolveSession on /api/auth/*, so resolve the session user here.
    try {
      const session = await auth.api.getSession({ headers });
      if (session?.user?.id) return `user:${session.user.id}`;
    } catch {
      // fall through to hashed session cookie fallback below
    }
    const cookieVal = sessionCookieNames()
      .map((name) => request.cookies?.[name])
      .find((v): v is string => typeof v === 'string' && v.length > 0);
    if (cookieVal) {
      return `cookie:${createHash('sha256').update(cookieVal).digest('hex')}`;
    }
  }
  return null;
}

/**
 * Better Auth's HTTP surface at /api/auth/* (sign-in, sign-out, session,
 * two-factor, passkeys), handed to `auth.handler` as a Fetch Request.
 * Register it as a plugin: bodies reach Better Auth as the raw text the
 * browser sent (an empty JSON POST such as sign-out included).
 */
export async function createBetterAuthRoutes(fastify: FastifyInstance) {
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  fastify.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const { auth } = getAuthHandle();
      const url = new URL(request.url, `${request.protocol}://${request.headers.host ?? 'localhost'}`);
      // one path for every check and for Better Auth: the canonical one
      // (the root hook refuses the others first; this is the backstop)
      if (rawPath(request.url) !== url.pathname) {
        return reply.status(400).send({ status: 400, title: 'Bad Request', detail: 'Use the canonical path.' });
      }
      if (!betterAuthAllowed(request.method, url.pathname)) {
        return reply.status(404).send({ status: 404, title: 'Not Found', detail: 'Not available on tagave' });
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const v of value) headers.append(key, v);
        else headers.append(key, String(value));
      }
      if (url.pathname.replace(/\/+$/, '') === `/api/auth${OIDC_CALLBACK}` && !callbackHits.allow(`ip:${request.ip}`)) {
        reply.header('retry-after', String(callbackHits.retryAfterS(`ip:${request.ip}`)));
        return reply.status(429).send({ status: 429, title: 'Too Many Requests', detail: 'Too many tries. Wait a minute and try again.' });
      }
      // the client's Authorization never goes on as sent (middleware/auth.ts parseAuthorization)
      canonicalAuthorization(request, headers);
      const body = request.method !== 'GET' && typeof request.body === 'string' && request.body.length > 0 ? request.body : undefined;
      headers.delete('content-length');
      // a hit is taken before the try (tries at once cannot all pass) and handed back when it succeeds
      const subPath = url.pathname.slice('/api/auth'.length).replace(/\/+$/, '');
      // a claim names its account and terminal: every answer, refusals included
      const isClaim = subPath === DEVICE_PATHS.verify;
      if (isClaim) reply.header('cache-control', 'private, no-store');
      // A bearer is a terminal's session, never a browser's, and never beside a cookie.
      refuseCookieAndBearer(request);
      refuseOddSessionCookie(request);
      const bearer = hasBearer(request);
      const route = `${request.method} ${subPath}`;
      const sessionless = SESSIONLESS.has(route);
      // the session Better Auth itself will act on: the very headers the
      // handler gets, read by its own parser (no refresh, no cookie)
      let resolved: { id: string; userId: string; kind: 'browser' | 'terminal' } | null = null;
      if (!sessionless || bearer) {
        try {
          const s = await auth.api.getSession({ headers, query: { disableRefresh: true } });
          if (s) {
            resolved = { id: s.session.id, userId: s.user.id, kind: sessionKind(s.session) };
            // the terminal's own expiry and last use, as on /api/v1; done
            // first, the answer carries the new end and Better Auth's 30-day
            // refresh is never due
            const u = s.user as { disabledAt?: unknown; removedAt?: unknown };
            if (resolved.kind === 'terminal' && route === 'GET /get-session' && !u.disabledAt && !u.removedAt) {
              await keepTerminalSession(getAuthHandle().sql, s.session);
            }
          }
        } catch (err) {
          // fail closed: the handler is never asked without the check
          request.log.error({ err, route }, 'auth: could not resolve the session for the terminal check');
          return reply.status(500).send({ status: 500, title: 'Internal Server Error', detail: 'Could not check the session.' });
        }
      }
      if (bearer && resolved?.kind !== 'terminal') {
        return reply.status(401).send({ status: 401, title: 'Unauthorized', detail: 'Authentication required' });
      }
      // A terminal reads its session and signs out; account changes
      // (passkeys, two-factor, password, profile, other sessions) and
      // claiming codes happen in a browser. By the session's kind: a
      // terminal's session sent as a cookie is still a terminal's (a second
      // check looks at every session cookie present, either name). A sign-in
      // route makes a new session and is open to a cookie of any kind.
      const terminal = resolved?.kind === 'terminal' || (!sessionless && await cookieNamesTerminal(request));
      if (terminal && !TERMINAL_ALLOWED.has(route)) {
        return reply.status(403).send({ status: 403, title: 'Forbidden', detail: 'Not available to a terminal session' });
      }
      if (route === PASSKEY_SIGN_IN_OPTIONS) headers.delete('cookie');
      // signed out: nothing is claimed (Better Auth would answer as for someone else's code)
      if (isClaim && !resolved) {
        return reply.status(401).send({ status: 401, title: 'Unauthorized', detail: 'Authentication required' });
      }
      await deviceGuard(request, reply, subPath);
      const tryKey = await resolvePasswordTryKey(request, subPath, body, auth, headers);
      const tryAt = Date.now();
      if (tryKey && !accountTries.allow(tryKey, tryAt)) {
        reply.header('retry-after', String(accountTries.retryAfterS(tryKey, tryAt)));
        return reply.status(429).send({ code: ACCOUNT_SIGN_IN_LIMITED, message: 'Too many wrong passwords for this account. Try again in 15 minutes.' });
      }
      const device = isDevicePath(subPath) ? await readDeviceRequest(request, subPath, body) : null;
      if (device && 'status' in device) return reply.status(device.status).send(device.body);
      let sent = body;
      if (device && subPath === DEVICE_PATHS.token) {
        sent = JSON.stringify(device.fields);
        headers.set('content-type', 'application/json');
        headers.set('content-length', String(Buffer.byteLength(sent)));
      }
      const response = await auth.handler(
        new Request(url, { method: request.method, headers, ...(sent !== undefined ? { body: sent } : {}) }),
      );
      if (response.ok && route === 'POST /sign-out' && resolved?.kind === 'terminal') {
        // Better Auth accepted the request and left the session (the delete
        // hook in @tagave/auth): deleted and audited here, or an error
        await signOutTerminal(getAuthHandle().sql, resolved.userId, resolved.id, true);
        request.log.info({ event: 'auth.device_session.revoked', userId: resolved.userId, sessionId: resolved.id, current: true }, 'terminal signed out');
      }
      if (tryKey && response.ok) accountTries.release(tryKey, tryAt);
      const text = response.body ? await response.text() : null;
      const out = device && response.ok && text !== null
        ? await finishDeviceResponse(request, device, text)
        : withoutSessionTokens(subPath, text);
      if (out !== null && typeof out === 'object') return reply.status(out.status).send(out.body);
      reply.status(response.status);
      const isCallback = url.pathname.slice('/api/auth'.length).replace(/\/+$/, '') === OIDC_CALLBACK;
      response.headers.forEach((value: string, key: string) => {
        if (key === 'set-cookie' || key === 'content-length' || (isClaim && key === 'cache-control')) return;
        // The bearer plugin copies the session token into a header page
        // scripts could read; in a browser it stays in the httpOnly cookie.
        if (key === 'set-auth-token') return;
        if (key === 'access-control-expose-headers') {
          const kept = value.split(',').map((h) => h.trim()).filter((h) => h && h.toLowerCase() !== 'set-auth-token');
          if (kept.length > 0) reply.header(key, kept.join(', '));
          return;
        }
        if (isCallback && key === 'location') {
          const origin = getAuthHandle().env.publicUrl.origin;
          const out = genericCallbackLocation(value, origin);
          if (out.code) request.log.warn({ event: 'auth.oidc.callback_failed', code: out.code }, 'login service sign-in refused');
          reply.header(key, out.location);
          return;
        }
        reply.header(key, value);
      });
      // a terminal gets its token in the body and never a cookie: a bearer's
      // refreshed session would come back as a browser's signed cookie
      if (subPath !== DEVICE_PATHS.token && !bearer) forwardSetCookies(reply, response.headers);
      return reply.send(out);
    },
  });
}
