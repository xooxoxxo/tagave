import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sessionCookieNames, type Auth } from '@tagave/auth';
import {
  bearerSessionToken,
  canonicalAuthorization,
  forwardSetCookies,
  getAuthHandle,
  hasBearer,
  isAuthPath,
  rawPath,
  refuseCookieAndBearer,
} from '../../middleware/auth.js';
import { RateLimiter } from '../../lib/rateLimit.js';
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
  'POST /revoke-session',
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

async function isTerminalToken(token: string | null): Promise<boolean> {
  if (!token) return false;
  const [row] = await getAuthHandle().sql<Array<{ kind: string }>>`
    select client_kind as kind from auth_sessions where token = ${token}`;
  return row?.kind === 'terminal';
}

/** What a terminal's bearer may reach on /api/auth/*; device code and token need no session. */
export const TERMINAL_ALLOWED: ReadonlySet<string> = new Set(['GET /get-session', 'POST /sign-out']);

const SESSION_ANSWERS: ReadonlySet<string> = new Set(['/get-session', '/list-sessions']);

/**
 * A session's token is its key: get-session and list-sessions answer without
 * it (the browser holds its own in an httpOnly cookie; a terminal got its own
 * once, from /device/token).
 */
export function withoutSessionTokens(subPath: string, text: string | null): string | null {
  if (text === null || !SESSION_ANSWERS.has(subPath)) return text;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }
  const strip = (s: unknown) => {
    if (s && typeof s === 'object' && !Array.isArray(s)) delete (s as Record<string, unknown>).token;
  };
  if (Array.isArray(body)) body.forEach(strip);
  else if (body && typeof body === 'object') strip((body as Record<string, unknown>).session);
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
      // A bearer is a terminal's session, never a browser's, and never beside a cookie.
      refuseCookieAndBearer(request);
      if (hasBearer(request)) {
        if (!(await isTerminalToken(bearerSessionToken(request)))) {
          return reply.status(401).send({ status: 401, title: 'Unauthorized', detail: 'Authentication required' });
        }
        // A terminal reads its session and signs out; account changes
        // (passkeys, two-factor, password, profile, other sessions) and
        // claiming codes happen in a browser.
        if (!TERMINAL_ALLOWED.has(`${request.method} ${subPath}`)) {
          return reply.status(403).send({ status: 403, title: 'Forbidden', detail: 'Not available to a terminal session' });
        }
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
      const response = await auth.handler(
        new Request(url, { method: request.method, headers, ...(body !== undefined ? { body } : {}) }),
      );
      if (tryKey && response.ok) accountTries.release(tryKey, tryAt);
      const text = response.body ? await response.text() : null;
      const out = device && response.ok && text !== null
        ? await finishDeviceResponse(request, device, text)
        : withoutSessionTokens(subPath, text);
      reply.status(response.status);
      const isCallback = url.pathname.slice('/api/auth'.length).replace(/\/+$/, '') === OIDC_CALLBACK;
      response.headers.forEach((value: string, key: string) => {
        if (key === 'set-cookie' || key === 'content-length') return;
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
      // a terminal gets its token in the body and no cookie
      if (subPath !== DEVICE_PATHS.token) forwardSetCookies(reply, response.headers);
      return reply.send(out);
    },
  });
}
