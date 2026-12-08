import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { uuidv7 } from 'uuidv7';
import { sql } from 'drizzle-orm';
import { users } from '@tagave/db';
import { getDb } from '../../db.js';
import { APIError, LEGACY_SESSION_COOKIE } from '@tagave/auth';
import { setupRequestSchema, loginRequestSchema } from '@tagave/shared/auth';
import { ApiError } from '../../middleware/errorHandler.js';
import { authRequestHeaders, forwardSetCookies, getAuthHandle, hasBearer, toSessionUser, tryGetAuthHandle } from '../../middleware/auth.js';
import { signOutTerminal } from '../../lib/terminalSessions.js';
import { createAuthSecurityRoutes } from './authSecurity.js';
import { createStepUpRoutes } from './stepUp.js';
import { createOidcAuthRoutes } from './oidc.js';
import { ACCOUNT_SIGN_IN_LIMITED, accountTries, emailPasswordTryKey } from './betterAuth.js';
import { resetHealthCache } from './health.js';
import { clearSetupCode, setupCodeMatches } from '@tagave/core/setup-code';
import { RateLimiter } from '../../lib/rateLimit.js';
import { ensurePendingSetupCode, setupCodeDir, setupCodeRequired } from '../../lib/setupCode.js';

/** Held (transaction-scoped) while setup checks for and creates the owner. */
export const SETUP_LOCK_KEY = 7_302_026_101;

/** Wrong (or missing) setup codes per client address: 10 in 15 minutes. */
const setupCodeTries = new RateLimiter(10, 15 * 60_000);

/**
 * Does setup from this request need the code? PUBLIC_URL's host comes from
 * the auth settings the app runs with; when it cannot be read, the code is
 * asked for.
 */
function codeRequiredFor(request: FastifyRequest): boolean {
  let host: string | null = tryGetAuthHandle()?.env.publicUrl.hostname ?? null;
  if (host === null) {
    try {
      host = new URL(process.env.PUBLIC_URL ?? '').hostname || null;
    } catch {
      host = null;
    }
  }
  return host === null || setupCodeRequired(request, host);
}

function isSecureConnection(request: FastifyRequest): boolean {
  return (
    request.protocol === 'https' ||
    request.headers['x-forwarded-proto']?.includes('https') === true
  );
}

export async function createAuthRoutes(fastify: FastifyInstance) {
  // Settings > Security (signed-in only)
  await fastify.register(createAuthSecurityRoutes);
  // Re-verification for sensitive actions (signed-in only)
  await fastify.register(createStepUpRoutes);
  // Sign in with your login service: the button, flow starts, Account's link
  await fastify.register(createOidcAuthRoutes);

  // Is the owner account still to be created? The login page sends a fresh
  // install to /setup on `true`. A database error is a 503, never a guess:
  // treating it as "setup required" would open the wizard on a broken
  // install instead of showing what is wrong.
  fastify.get('/setup-required', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const h = tryGetAuthHandle();
      const rows = h ? await h.sql`select 1 from users limit 1` : await getDb().select({ one: sql<number>`1` }).from(users).limit(1);
      const setupRequired = rows.length === 0;
      const codeRequired = setupRequired && codeRequiredFor(request);
      if (codeRequired) {
        await ensurePendingSetupCode(setupCodeDir(), request.log).catch((err: unknown) =>
          request.log.error({ err }, 'setup-required: could not write the setup code; make CACHE_DIR writable'));
      }
      return reply.status(200).send({ setupRequired, setupCodeRequired: codeRequired });
    } catch (err) {
      request.log.error({ err }, 'setup-required: user lookup failed');
      return reply.status(503).send({
        status: 503,
        title: 'Service Unavailable',
        detail: 'The app cannot read its database. Check that Postgres is running and that DATABASE_URL is right.',
      });
    }
  });

  // First-run owner account. Better Auth's HTTP sign-up stays disabled; the
  // owner is created server-side under an advisory lock, so two tabs cannot
  // both create one.
  fastify.post('/setup', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isSecureConnection(request) && process.env.ALLOW_INSECURE_HTTP !== 'true') {
      throw new ApiError(
        400,
        'Insecure Connection',
        'Setup requires HTTPS. Set ALLOW_INSECURE_HTTP=true to allow HTTP in development.',
        '/api/v1/auth/setup'
      );
    }

    const body = setupRequestSchema.parse(request.body);
    const { auth, sql } = getAuthHandle();

    // From outside the network (or through a proxy) the owner needs the code
    // from the server log or `tagave-doctor setup-code`.
    const cacheDir = setupCodeDir();
    if (codeRequiredFor(request)) {
      // An owner already exists (another browser finished setup): the same 409
      // the locked check gives, so the wizard offers sign-in instead of asking
      // for a code that was removed. The locked recheck below still covers a
      // concurrent creation.
      if ((await sql`select 1 from users limit 1`).length > 0) {
        throw new ApiError(409, 'Conflict', 'An owner account already exists', '/api/v1/auth/setup');
      }
      // No owner yet: make sure a code is pending (a code written after setup would stay pending).
      await ensurePendingSetupCode(cacheDir, request.log);
      const tryKey = request.ip;
      const tryAt = Date.now();
      setupCodeTries.check(tryKey, tryAt, 'Too many wrong setup codes. Try again in 15 minutes.');
      if (!(await setupCodeMatches(cacheDir, body.setupCode ?? ''))) {
        throw new ApiError(403, 'Setup code required', 'Enter the setup code', '/api/v1/auth/setup');
      }
      setupCodeTries.release(tryKey, tryAt);
    }

    const created = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${SETUP_LOCK_KEY}::bigint)`;
      const existing = await tx`select 1 from users limit 1`;
      if (existing.length > 0) {
        throw new ApiError(409, 'Conflict', 'An owner account already exists', '/api/v1/auth/setup');
      }
      const res = await auth.api.createOwner({
        body: { email: body.email, password: body.password, name: body.displayName },
        headers: authRequestHeaders(request),
        returnHeaders: true,
      });
      const user = res.response.user;
      await tx`
        insert into libraries (id, owner_user_id, name, settings, created_at)
        values (${uuidv7()}, ${user.id}, 'My Music Library',
                ${JSON.stringify({ contactString: body.contactString })}::text::jsonb, now())`;
      return res;
    });

    await clearSetupCode(cacheDir).catch((err) => request.log.warn({ err }, 'setup: could not remove the setup code file'));
    resetHealthCache();
    forwardSetCookies(reply, created.headers);
    return reply.status(201).send({ user: toSessionUser(created.response.user) });
  });

  // Kept for one release so a 0.6.x SPA still signs in: a thin wrapper over
  // Better Auth's email sign-in (the SPA itself uses /api/auth/sign-in/email).
  fastify.post('/login', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = loginRequestSchema.parse(request.body);
    const tryKey = emailPasswordTryKey(body.email);
    const tryAt = Date.now();
    if (!accountTries.allow(tryKey, tryAt)) {
      reply.header('retry-after', String(accountTries.retryAfterS(tryKey, tryAt)));
      return reply.status(429).send({
        status: 429,
        title: 'Too Many Requests',
        code: ACCOUNT_SIGN_IN_LIMITED,
        detail: 'Too many wrong passwords for this account. Try again in 15 minutes.',
      });
    }
    const { auth } = getAuthHandle();
    let result;
    try {
      result = await auth.api.signInEmail({
        body: { email: body.email, password: body.password },
        headers: authRequestHeaders(request),
        returnHeaders: true,
      });
    } catch (err) {
      if (err instanceof APIError && (err.statusCode === 401 || err.statusCode === 400)) {
        throw new ApiError(401, 'Unauthorized', 'Invalid email or password', '/api/v1/auth/login');
      }
      throw err;
    }
    // Password verified — release the failure slot.
    accountTries.release(tryKey, tryAt);
    forwardSetCookies(reply, result.headers);
    reply.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
    const response = result.response as { user?: Parameters<typeof toSessionUser>[0]; twoFactorRedirect?: boolean };
    if (response.twoFactorRedirect || !response.user) {
      throw new ApiError(403, 'Two-factor required', 'Sign in from the updated sign-in page to enter your code.', '/api/v1/auth/login');
    }
    return reply.status(200).send({ user: toSessionUser(response.user) });
  });

  // Kept for one release: signs out of Better Auth and drops any legacy session.
  fastify.post('/logout', async (request: FastifyRequest, reply: FastifyReply) => {
    const { auth, sql } = getAuthHandle();
    const bearer = hasBearer(request);
    // a bearer is a terminal's or nobody's: a browser's token never ends its session from here
    if (bearer && request.clientKind !== 'terminal') throw new ApiError(401, 'Unauthorized', 'Authentication required', '/api/v1/auth/logout');
    const legacy = request.cookies[LEGACY_SESSION_COOKIE];
    if (legacy && /^[0-9a-f-]{36}$/i.test(legacy)) {
      await sql`delete from sessions where id = ${legacy}`;
    }
    // a terminal: deleted with its audit row, or an error (Better Auth's signOut hides a failed delete)
    if (request.clientKind === 'terminal' && request.sessionId && request.user) {
      await signOutTerminal(sql, request.user.id, request.sessionId, true);
      request.log.info({ event: 'auth.device_session.revoked', userId: request.user.id, sessionId: request.sessionId, current: true }, 'terminal signed out');
    }
    // a bearer gets no cookie headers at all
    if (bearer) return reply.status(200).send({ success: true });
    try {
      const res = await auth.api.signOut({ headers: authRequestHeaders(request), returnHeaders: true });
      forwardSetCookies(reply, res.headers);
    } catch (err) {
      request.log.debug({ err }, 'logout: no Better Auth session to end');
    }
    reply.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
    reply.status(200).send({ success: true });
  });

  // Get current user endpoint
  fastify.get('/me', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required', '/api/v1/auth/me');
    }

    reply.status(200).send({ user: request.user });
  });
}
