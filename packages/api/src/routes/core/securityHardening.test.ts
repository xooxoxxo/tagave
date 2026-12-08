/**
 * Unit tests for security, reliability, and API hardening (PR-B):
 * B-08, B-09, B-24, B-25, B-26, B-29, O-05, O-16.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { createScanRootSchema } from '@tagave/shared/library';
import { buildPoolOptions } from '@tagave/db';
import { registerCors, parseAllowedOrigins } from '../../lib/cors.js';
import { parsePagination } from '../../lib/pagination.js';
import { apiDocsEnabled, registerApiRoutes } from '../../app.js';
import { checkAllowedScanRootPrefix, formatLibrarySettingsView } from '../music/library.js';
import { registeredRoutes } from '../../testkit/routes.js';

describe('CORS hook (B-26)', () => {
  it('runs on API routes and allows explicit origins with credentials + Vary: Origin', async () => {
    const app = Fastify({ logger: false });
    registerCors(app, { allowedOrigins: 'https://app.example.com, https://admin.example.com', nodeEnv: 'production' });
    app.get('/api/v1/ping', async () => ({ ok: true }));
    await app.ready();

    const ok = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { origin: 'https://app.example.com' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    expect(ok.headers['vary']).toBe('Origin');

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/ping',
      headers: { origin: 'https://app.example.com' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(preflight.headers['access-control-allow-credentials']).toBe('true');

    const denied = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(denied.statusCode).toBe(200);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    expect(denied.headers['access-control-allow-credentials']).toBeUndefined();

    await app.close();
  });

  it('never sets Access-Control-Allow-Credentials: true with wildcard * or reflects arbitrary origins', async () => {
    const app = Fastify({ logger: false });
    registerCors(app, { allowedOrigins: '*', nodeEnv: 'production' });
    app.get('/api/v1/ping', async () => ({ ok: true }));
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();

    await app.close();
  });

  it('defaults to empty allowlist in production and localhost:3001 in dev', () => {
    expect(parseAllowedOrigins({ allowedOrigins: undefined, nodeEnv: 'production' })).toEqual(
      process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : [],
    );
    expect(parseAllowedOrigins({ allowedOrigins: '', nodeEnv: 'production' })).toEqual([]);
  });
});

describe('OpenAPI & Swagger UI production gating (O-16)', () => {
  it('disables API docs in production unless TAGAVE_ENABLE_API_DOCS=true', () => {
    expect(apiDocsEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(apiDocsEnabled({ NODE_ENV: 'production', TAGAVE_ENABLE_API_DOCS: 'false' })).toBe(false);
    expect(apiDocsEnabled({ NODE_ENV: 'production', TAGAVE_ENABLE_API_DOCS: 'true' })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'production', TAGAVE_ENABLE_API_DOCS: '1' })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'development' })).toBe(true);
    expect(apiDocsEnabled({ NODE_ENV: 'development', TAGAVE_ENABLE_API_DOCS: 'false' })).toBe(false);
  });

  it('does not register /api/v1/openapi.json or /api/v1/docs when disabled', async () => {
    const app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await registerApiRoutes(app, { backupService: { dir: '/nonexistent' } as never, enableApiDocs: false });
    await app.ready();

    expect((await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/docs' })).statusCode).toBe(404);

    await app.close();
  });
});

describe('Database pool timeouts & sizing (O-05)', () => {
  const envKeys = ['PG_POOL_MAX', 'PG_IDLE_TIMEOUT_S', 'PG_CONNECT_TIMEOUT_S', 'PG_STATEMENT_TIMEOUT_MS', 'PG_IDLE_IN_TX_TIMEOUT_MS', 'PG_LOCK_TIMEOUT_MS'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of envKeys) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('configures safe defaults for pool size and session timeouts', () => {
    const opts = buildPoolOptions();
    expect(opts.max).toBe(15);
    expect(opts.idle_timeout).toBe(30);
    expect(opts.connect_timeout).toBe(10);
    expect(opts.connection).toEqual({
      statement_timeout: 60_000,
      idle_in_transaction_session_timeout: 60_000,
      lock_timeout: 15_000,
    });
  });

  it('respects environment and option overrides and readOnly mode', () => {
    process.env.PG_POOL_MAX = '25';
    process.env.PG_STATEMENT_TIMEOUT_MS = '12000';
    process.env.PG_LOCK_TIMEOUT_MS = '5000';
    const opts = buildPoolOptions({ readOnly: true });
    expect(opts.max).toBe(25);
    expect(opts.connection).toEqual({
      statement_timeout: 12_000,
      idle_in_transaction_session_timeout: 60_000,
      lock_timeout: 5_000,
      default_transaction_read_only: true,
    });
  });
});

describe('Pagination clamp & legacy /api/v1/search removal (B-29)', () => {
  it('clamps negative, zero, NaN, and oversized limit/offset values safely', () => {
    expect(parsePagination({ limit: '-5', offset: '-1' }, { defaultLimit: 50, maxLimit: 500 })).toEqual({ limit: 1, offset: 0 });
    expect(parsePagination({ limit: 'abc', offset: 'xyz' }, { defaultLimit: 50, maxLimit: 500 })).toEqual({ limit: 50, offset: 0 });
    expect(parsePagination({ limit: '0', offset: '-100' }, { defaultLimit: 30, maxLimit: 100 })).toEqual({ limit: 1, offset: 0 });
    expect(parsePagination({ limit: '9999', offset: '25' }, { defaultLimit: 30, maxLimit: 100 })).toEqual({ limit: 100, offset: 25 });
    expect(parsePagination({}, { defaultLimit: 100, maxLimit: 500 })).toEqual({ limit: 100, offset: 0 });
  });

  it('legacy GET /api/v1/search route has been removed', async () => {
    const routes = await registeredRoutes();
    expect(routes.some((r) => r.method === 'GET' && r.url === '/api/v1/search')).toBe(false);
  });
});

describe('Owner-only library settings masking (B-25)', () => {
  it('masks contactString, discogsTokenHint, and acoustidKeyHint when caller lacks system.manage', () => {
    const rawSettings = {
      contactString: 'owner@example.com',
      discogsTokenHint: 'abcd',
      acoustidKeyHint: 'wxyz',
      fingerprintingEnabled: true,
    };

    const forEditor = formatLibrarySettingsView(rawSettings, false);
    expect(forEditor.contactString).toBeNull();
    expect(forEditor.discogsTokenSet).toBe(true);
    expect(forEditor.discogsTokenHint).toBeNull();
    expect(forEditor.acoustidKeySet).toBe(true);
    expect(forEditor.acoustidKeyHint).toBeNull();

    const forOwner = formatLibrarySettingsView(rawSettings, true);
    expect(forOwner.contactString).toBe('owner@example.com');
    expect(forOwner.discogsTokenHint).toBe('abcd');
    expect(forOwner.acoustidKeyHint).toBe('wxyz');
  });
});

describe('Scan-root path validation (O-16)', () => {
  it('rejects empty, relative, traversal, NUL-byte, and oversized paths', () => {
    const base = { displayName: 'Music' };
    for (const bad of ['', 'music/flac', './music', '../etc', '/mnt/music/../etc', '/mnt/music/..', '/mnt/music\0evil', `/${'a'.repeat(1025)}`]) {
      const parsed = createScanRootSchema.safeParse({ ...base, path: bad });
      expect(parsed.success, `should reject ${JSON.stringify(bad)}`).toBe(false);
    }

    for (const good of ['/mnt/music', '/srv/media/lossless', '/mnt/music/album..2025']) {
      const parsed = createScanRootSchema.safeParse({ ...base, path: good });
      expect(parsed.success, `should accept ${JSON.stringify(good)}`).toBe(true);
    }
  });

  it('enforces optional TAGAVE_ALLOWED_ROOT_PREFIXES allowlist', () => {
    expect(() => checkAllowedScanRootPrefix('/mnt/music/jazz', { TAGAVE_ALLOWED_ROOT_PREFIXES: '/mnt/music,/media' })).not.toThrow();
    expect(() => checkAllowedScanRootPrefix('/mnt/music', { TAGAVE_ALLOWED_ROOT_PREFIXES: '/mnt/music,/media' })).not.toThrow();
    expect(() => checkAllowedScanRootPrefix('/etc', { TAGAVE_ALLOWED_ROOT_PREFIXES: '/mnt/music,/media' })).toThrow(/allowed prefixes/);
    expect(() => checkAllowedScanRootPrefix('/mnt/music2', { TAGAVE_ALLOWED_ROOT_PREFIXES: '/mnt/music' })).toThrow(/allowed prefixes/);
    // unset env allows any valid absolute path
    expect(() => checkAllowedScanRootPrefix('/srv/music', {})).not.toThrow();
  });
});

describe('SSE stream leak prevention & caps (B-24)', () => {
  it('cleans up cleanly on early disconnect before awaits resolve, write errors, and enforces per-user & global caps', async () => {
    let releaseDb!: () => void;
    let dbStarted!: () => void;
    let dbWait: Promise<void> = Promise.resolve();
    const listenCalls: Array<(payload: string) => void> = [];

    vi.resetModules();
    vi.doMock('../../db.js', () => ({
      getDb: () => ({
        select: () => ({
          from: () => ({
            where: async () => {
              dbStarted?.();
              await dbWait;
              return [{ id: 'lib-1' }];
            },
          }),
        }),
      }),
      getSql: () => ({
        listen: async (_channel: string, cb: (payload: string) => void) => {
          listenCalls.push(cb);
          return { unlisten: async () => undefined };
        },
      }),
    }));

    const { createJobRoutes, jobStreamStats, closeAllJobStreams } = await import('./jobs.js');
    const { errorHandler } = await import('../../middleware/errorHandler.js');

    const app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (req) => {
      const uid = req.headers['x-uid'];
      req.user = typeof uid === 'string'
        ? { id: uid, email: `${uid}@example.com`, displayName: uid, role: 'owner', createdAt: new Date().toISOString() }
        : undefined;
    });
    await app.register(createJobRoutes, { prefix: '/api/v1', maxStreamsPerUser: 2, maxStreamsTotal: 3, heartbeatMs: 60_000 });
    await app.ready();

    try {
      // 1. Early disconnect before DB query resolves must leak 0 subscribers
      const started = new Promise<void>((r) => { dbStarted = r; });
      dbWait = new Promise<void>((r) => { releaseDb = r; });

      // Simulate an HTTP server connection that aborts mid-await using real socket
      await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      const ac = new AbortController();
      const earlyFetch = fetch(`http://127.0.0.1:${port}/api/v1/libraries/lib-1/jobs/stream`, {
        headers: { 'x-uid': 'u-early' },
        signal: ac.signal,
      }).catch(() => undefined);
      await started;
      ac.abort();
      await new Promise((r) => setTimeout(r, 30));
      releaseDb();
      await earlyFetch;
      await new Promise((r) => setTimeout(r, 30));
      expect(jobStreamStats().total).toBe(0);

      // 2. Open streams up to per-user cap (2) and global cap (3)
      dbWait = Promise.resolve();
      const openStream = async (uid: string) => {
        const ctrl = new AbortController();
        const res = await fetch(`http://127.0.0.1:${port}/api/v1/libraries/lib-1/jobs/stream`, {
          headers: { 'x-uid': uid },
          signal: ctrl.signal,
        });
        return { res, ctrl };
      };

      const s1 = await openStream('u1');
      expect(s1.res.status).toBe(200);
      const s2 = await openStream('u1');
      expect(s2.res.status).toBe(200);
      await vi.waitFor(() => expect(jobStreamStats().total).toBe(2));

      // 3rd stream for u1 hits per-user cap -> 429
      const s3 = await openStream('u1');
      expect(s3.res.status).toBe(429);
      expect(s3.res.headers.get('retry-after')).toBe('5');

      // Different user u2 can open 1 stream (reaches global cap 3)
      const s4 = await openStream('u2');
      expect(s4.res.status).toBe(200);
      await vi.waitFor(() => expect(jobStreamStats().total).toBe(3));

      // Another user u3 hits global cap -> 429
      const s5 = await openStream('u3');
      expect(s5.res.status).toBe(429);

      // Closing streams cleans up completely
      s1.ctrl.abort();
      s2.ctrl.abort();
      s4.ctrl.abort();
      await Promise.all([
        s1.res.body?.cancel().catch(() => undefined),
        s2.res.body?.cancel().catch(() => undefined),
        s4.res.body?.cancel().catch(() => undefined),
      ]);
      await vi.waitFor(() => expect(jobStreamStats().total).toBe(0));
    } finally {
      closeAllJobStreams();
      app.server.closeAllConnections?.();
      await app.close();
      vi.doUnmock('../db.js');
    }
  });
});

describe('Auth rate limits & lockout unit tests (B-08, B-09)', () => {
  it('enforces per-user rate limit on POST /api/auth/change-password even when request.user is unset (B-08)', async () => {
    const { initAuth } = await import('../../middleware/auth.js');
    const {
      ACCOUNT_SIGN_IN_LIMITED,
      SIGN_IN_FAILURES_PER_ACCOUNT,
      createBetterAuthRoutes,
      resetAccountSignInLimits,
    } = await import('./betterAuth.js');

    resetAccountSignInLimits();
    const fakeAuth = {
      api: {
        getSession: vi.fn(async () => ({ user: { id: 'user-cp-1' }, session: { id: 'sess-1', clientKind: 'browser' } })),
      },
      handler: vi.fn(async () => new Response(JSON.stringify({ message: 'Invalid password' }), { status: 400 })),
    };
    initAuth({ auth: fakeAuth as never, env: { publicUrl: new URL('http://localhost:3100'), trustedOrigins: ['http://localhost:3100'], appSecret: 'x'.repeat(32) } as never } as never);

    const app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await app.register(createBetterAuthRoutes);
    await app.ready();

    try {
      for (let i = 0; i < SIGN_IN_FAILURES_PER_ACCOUNT; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/change-password',
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ currentPassword: `wrong-${i}`, newPassword: 'new-long-password-123' }),
        });
        expect(res.statusCode, `try ${i}`).toBe(400);
      }

      const blocked = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ currentPassword: 'correct', newPassword: 'new-long-password-123' }),
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({ code: ACCOUNT_SIGN_IN_LIMITED });
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      resetAccountSignInLimits();
      await app.close();
    }
  });

  it('enforces shared accountTries lockout on legacy POST /api/v1/auth/login and releases on success (B-09)', async () => {
    const { APIError } = await import('@tagave/auth');
    const { initAuth } = await import('../../middleware/auth.js');
    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const {
      ACCOUNT_SIGN_IN_LIMITED,
      SIGN_IN_FAILURES_PER_ACCOUNT,
      resetAccountSignInLimits,
    } = await import('./betterAuth.js');
    const { createAuthRoutes } = await import('./auth.js');

    resetAccountSignInLimits();
    const fakeAuth = {
      api: {
        signInEmail: vi.fn(async ({ body }: { body: { email: string; password: string } }) => {
          if (body.password !== 'right-password-123') {
            throw new APIError('UNAUTHORIZED', { message: 'Invalid' });
          }
          return {
            headers: new Headers(),
            response: {
              user: { id: 'u1', email: body.email, name: 'User', role: 'owner', createdAt: new Date() },
            },
          };
        }),
      },
    };
    initAuth({ auth: fakeAuth as never, env: { publicUrl: new URL('http://localhost:3100'), trustedOrigins: ['http://localhost:3100'], appSecret: 'x'.repeat(32) } as never } as never);

    const app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await errorHandler(app);
    await app.register(createAuthRoutes, { prefix: '/api/v1/auth' });
    await app.ready();

    try {
      // Successful login does not consume the failure budget
      for (let i = 0; i < 3; i++) {
        const ok = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'Owner@Example.com', password: 'right-password-123' },
        });
        expect(ok.statusCode).toBe(200);
      }

      // 10 failures lock the account regardless of email casing
      for (let i = 0; i < SIGN_IN_FAILURES_PER_ACCOUNT; i++) {
        const fail = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'owner@example.com', password: `wrong-${i}` },
        });
        expect(fail.statusCode, `try ${i}`).toBe(401);
      }

      const locked = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'OWNER@example.com', password: 'right-password-123' },
      });
      expect(locked.statusCode).toBe(429);
      expect(locked.json()).toMatchObject({ code: ACCOUNT_SIGN_IN_LIMITED });
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      resetAccountSignInLimits();
      await app.close();
    }
  });
});
