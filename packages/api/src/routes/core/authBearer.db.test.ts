/**
 * Bearer sessions: /api/v1 accepts `Authorization: Bearer <session token>`
 * (what the tagave CLI sends) as well as the session cookie, but only for a
 * terminal's session (device sign-in); a browser's token as a bearer is
 * refused, and so is a request with both. Session answers never carry the
 * token. The Subsonic gateway keeps its own sign-in and never reads the header.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from '@tagave/auth';
import { TEST_PUBLIC_URL, buildAuthApp, cookieJar, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { createSubsonicGatewayRoutes } from '../extensions/subsonicGateway.js';
import { markTerminalSession } from '../../lib/terminalSessions.js';

const url = process.env.TEST_DATABASE_URL;

const owner = {
  email: 'bearer@example.com',
  password: 'twelve chars+',
  displayName: 'Bearer Owner',
  contactString: 'bearer@example.com',
};

const PLAYER_ENV = {
  TAGAVE_PLAYER_URL: 'http://127.0.0.1:9',
  TAGAVE_PLAYER_USER: 'admin',
  TAGAVE_PLAYER_PASSWORD: 'nav-admin-pw',
  APP_SECRET: 'test-app-secret-'.padEnd(48, 'g'),
  ALLOW_INSECURE_HTTP: 'true',
} as const;

describe.skipIf(!url)('bearer sessions (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let sql: postgres.Sql;
  let userId = '';
  /** A terminal session's credential: its row's token, signed. */
  let signedToken = '';
  /** The terminal session row's own token. */
  let rawToken = '';
  /** The browser session (password sign-in at setup): its cookie and its row's token. */
  let browserCookie = '';
  let browserToken = '';
  const savedEnv: Record<string, string | undefined> = {};

  const me = (authorization: string) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization } });

  beforeAll(async () => {
    for (const [k, v] of Object.entries(PLAYER_ENV)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    handle = testAuth(db.url);
    sql = handle.sql;
    app = await buildAuthApp(handle, undefined, async (root) => root.register(createSubsonicGatewayRoutes));

    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { origin: TEST_PUBLIC_URL }, payload: owner });
    expect(res.statusCode).toBe(201);
    userId = res.json().user.id;
    const jar = cookieJar(res.headers['set-cookie']);
    const name = Object.keys(jar).find((n) => n.endsWith('session_token'));
    expect(name).toBeDefined();
    browserCookie = `${name}=${jar[name!]}`;
    const [row] = await sql<{ token: string }[]>`select token from auth_sessions where user_id = ${userId}`;
    browserToken = row!.token;

    // a second sign-in, made a terminal's session the way /device/token does
    const second = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
      payload: { email: owner.email, password: owner.password },
    });
    expect(second.statusCode).toBe(200);
    const jar2 = cookieJar(second.headers['set-cookie']);
    signedToken = decodeURIComponent(jar2[name!]!);
    rawToken = signedToken.split('.')[0]!;
    const [terminal] = await sql<{ id: string }[]>`select id from auth_sessions where token = ${rawToken}`;
    await markTerminalSession(sql, terminal!.id, 'tagave on test');
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await app?.close();
    await handle?.close();
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
  });

  it('bearer token reads /api/v1/auth/me', async () => {
    const res = await me(`Bearer ${signedToken}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ id: userId, email: owner.email });
    // request.sessionId is set the same way as with the cookie
    const probe = await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { authorization: `Bearer ${signedToken}` } });
    expect(probe.statusCode).toBe(200);
    const [session] = await sql<{ id: string }[]>`select id from auth_sessions where token = ${rawToken}`;
    expect(probe.json().sessionId).toBe(session!.id);
  });

  it('the stored token alone, or signed with another secret, is 401 everywhere', async () => {
    const signedElsewhere = `${rawToken}.${createHmac('sha256', 'another secret').update(rawToken).digest('base64')}`;
    for (const token of [rawToken, signedElsewhere, `${rawToken}.`]) {
      const headers = { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', authorization: `Bearer ${token}` };
      expect((await me(`Bearer ${token}`)).statusCode, token).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/api/auth/get-session', headers })).statusCode, token).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers, payload: {} })).statusCode, token).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { authorization: headers.authorization } })).statusCode, token).toBe(401);
    }
    expect(await sql`select 1 from auth_sessions where token = ${rawToken}`).toHaveLength(1);
  });

  it('legacy logout: a browser session sent as a bearer is 401 and stays signed in', async () => {
    const signed = decodeURIComponent(browserCookie.slice(browserCookie.indexOf('=') + 1));
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { authorization: `Bearer ${signed}` } });
    expect(res.statusCode).toBe(401);
    expect(await sql`select 1 from auth_sessions where token = ${browserToken}`).toHaveLength(1);
  });

  it('get-session keeps a terminal on its own expiry: a year, and last use', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const read = async () => {
      const res = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { authorization: `Bearer ${signedToken}` } });
      expect(res.statusCode, res.body).toBe(200);
      return new Date(res.json().session.expiresAt).getTime();
    };
    const row = async () => (await sql<Array<{ expires_at: Date; used: boolean }>>`
      select expires_at, updated_at > now() - interval '1 minute' as used from auth_sessions where token = ${rawToken}`)[0]!;
    await sql`update auth_sessions set expires_at = now() + interval '3 days', updated_at = now() - interval '2 hours' where token = ${rawToken}`;
    const answered = await read();
    expect(answered).toBeGreaterThan(Date.now() + 364 * DAY);
    expect((await row()).expires_at.getTime()).toBe(answered);
    expect((await row()).used).toBe(true);
    // the end not due to move: only the last use does
    await sql`update auth_sessions set updated_at = now() - interval '2 hours' where token = ${rawToken}`;
    await read();
    expect((await row()).used).toBe(true);
  });

  it('a revoked browser session: the answer clears its cookie', async () => {
    const signIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
      payload: { email: owner.email, password: owner.password },
    });
    const name = browserCookie.slice(0, browserCookie.indexOf('='));
    const value = cookieJar(signIn.headers['set-cookie'])[name]!;
    await sql`delete from auth_sessions where token = ${decodeURIComponent(value).split('.')[0]!}`;
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: `${name}=${value}` } });
    expect(res.statusCode).toBe(401);
    expect([res.headers['set-cookie']].flat().find((h) => h?.startsWith(`${name}=`))).toMatch(/max-age=0/i);
    // a revoked terminal's bearer gets no cookie header
    const gone = await me(`Bearer ${decodeURIComponent(value)}`);
    expect(gone.statusCode).toBe(401);
    expect(gone.headers['set-cookie']).toBeUndefined();
  });

  it('passkey sign-in options never list a terminal holder\'s passkeys, and work with a stale cookie', async () => {
    await sql`insert into auth_passkeys (user_id, name, public_key, credential_id, counter, device_type, backed_up)
              values (${userId}, 'key', 'cHVi', 'Y3JlZC1zZWNyZXQ', 0, 'singleDevice', false)`;
    const name = browserCookie.slice(0, browserCookie.indexOf('='));
    try {
      for (const cookie of [`${name}=${encodeURIComponent(signedToken)}`, `${name}=stale.junk`]) {
        const res = await app.inject({ method: 'GET', url: '/api/auth/passkey/generate-authenticate-options', headers: { origin: TEST_PUBLIC_URL, cookie } });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().challenge).toEqual(expect.any(String));
        expect(res.body).not.toContain('Y3JlZC1zZWNyZXQ');
        // the challenge cookie still reaches the browser
        expect(String(res.headers['set-cookie'])).toContain('passkey');
      }
    } finally {
      await sql`delete from auth_passkeys where user_id = ${userId}`;
    }
  });

  it('a cookie sign-in never hands the session token to page scripts', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
      payload: { email: owner.email, password: owner.password },
    });
    expect(res.statusCode).toBe(200);
    expect(cookieJar(res.headers['set-cookie'])).not.toEqual({});
    expect(res.headers['set-auth-token']).toBeUndefined();
    expect(String(res.headers['access-control-expose-headers'] ?? '')).not.toMatch(/set-auth-token/i);
  });

  it('a password sign-in\'s token used as a bearer is 401', async () => {
    expect((await me(`Bearer ${browserToken}`)).statusCode).toBe(401);
    const signed = decodeURIComponent(browserCookie.slice(browserCookie.indexOf('=') + 1));
    expect((await me(`Bearer ${signed}`)).statusCode).toBe(401);
    // nor on Better Auth's own routes
    const res = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { authorization: `Bearer ${browserToken}` } });
    expect(res.statusCode).toBe(401);
    // a terminal's bearer works there
    const ok = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { authorization: `Bearer ${signedToken}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user).toMatchObject({ id: userId });
  });

  it('a cookie and a bearer together are 400', async () => {
    const both = { cookie: browserCookie, authorization: `Bearer ${signedToken}` };
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: both })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: both })).statusCode).toBe(400);
  });

  it('get-session and list-sessions never carry a session token', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ cookie: browserCookie }, '/api/auth/get-session'],
      [{ cookie: browserCookie }, '/api/auth/list-sessions'],
      // a terminal reaches get-session only (deviceAuth.db.test.ts covers the rest)
      [{ authorization: `Bearer ${signedToken}` }, '/api/auth/get-session'],
    ];
    for (const [headers, path] of cases) {
      const res = await app.inject({ method: 'GET', url: path, headers });
      expect(res.statusCode, path).toBe(200);
      const body = res.json() as { session?: Record<string, unknown> } | Array<Record<string, unknown>>;
      const sessions = Array.isArray(body) ? body : [body.session!];
      expect(sessions.length, path).toBeGreaterThan(0);
      for (const s of sessions) expect(s, path).not.toHaveProperty('token');
      expect(res.body).not.toContain(rawToken);
      expect(res.body).not.toContain(browserToken);
    }
  });

  it('a proxy-injected JWT is dropped: cookie requests work, anonymous ones stay anonymous', async () => {
    // oauth2-proxy --pass-authorization-header, Traefik ForwardAuth: `Bearer <header>.<payload>.<signature>`
    const jwt = { authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlX2hlcmU' };
    const withCookie = { ...jwt, cookie: browserCookie };
    const meRes = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: withCookie });
    expect(meRes.statusCode, meRes.body).toBe(200);
    expect(meRes.json().user).toMatchObject({ id: userId });
    const gs = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: withCookie });
    expect(gs.statusCode, gs.body).toBe(200);
    expect(gs.json().user).toMatchObject({ id: userId });

    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: jwt })).statusCode).toBe(401);
    const anon = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: jwt });
    expect(anon.statusCode, anon.body).toBe(200);
    expect(anon.json()).toBeNull();

    // browser sign-in with the header on every request
    const signIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { ...jwt, origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
      payload: { email: owner.email, password: owner.password },
    });
    expect(signIn.statusCode, signIn.body).toBe(200);
    expect(cookieJar(signIn.headers['set-cookie'])).not.toEqual({});

    // passkey sign-in answers exactly as it does without the header
    const calls: Array<['GET' | 'POST', string, object | undefined]> = [
      ['GET', '/api/auth/passkey/generate-authenticate-options', undefined],
      ['POST', '/api/auth/passkey/verify-authentication', { response: {} }],
      ['POST', '/api/auth/two-factor/verify-totp', { code: '000000' }],
    ];
    for (const [method, path, payload] of calls) {
      const base = { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' };
      const plain = await app.inject({ method, url: path, headers: base, ...(payload ? { payload } : {}) });
      const proxied = await app.inject({ method, url: path, headers: { ...base, ...jwt }, ...(payload ? { payload } : {}) });
      expect(proxied.statusCode, `${method} ${path}: ${proxied.body}`).toBe(plain.statusCode);
    }
  });

  it('a lower-case scheme is a bearer (RFC 7235)', async () => {
    const res = await me(`bearer ${signedToken}`);
    expect(res.statusCode, res.body).toBe(200);
    const gs = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { authorization: `bEaReR ${signedToken}` } });
    expect(gs.statusCode, gs.body).toBe(200);
    expect(gs.json().user).toMatchObject({ id: userId });
    // still exactly one space
    expect((await me(`bearer  ${signedToken}`)).statusCode).toBe(400);
  });

  it('a terminal session held as a cookie is a terminal: /api/auth keeps it to get-session and sign-out', async () => {
    const name = browserCookie.slice(0, browserCookie.indexOf('='));
    const terminalCookie = `${name}=${encodeURIComponent(signedToken)}`;
    const refused = await app.inject({ method: 'GET', url: '/api/auth/passkey/generate-register-options', headers: { origin: TEST_PUBLIC_URL, cookie: terminalCookie } });
    expect(refused.statusCode, refused.body).toBe(403);
    for (const [method, path, payload] of [
      ['POST', '/api/auth/passkey/verify-registration', { response: {} }],
      ['POST', '/api/auth/update-user', { name: 'Taken Over' }],
      ['GET', '/api/auth/list-sessions', undefined],
    ] as const) {
      const res = await app.inject({ method, url: path, headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: terminalCookie }, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${path}`).toBe(403);
    }
    const gs = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { cookie: terminalCookie } });
    expect(gs.statusCode).toBe(200);
    // on /api/v1 it is the terminal session, as its bearer is
    const probe = await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { cookie: terminalCookie } });
    expect(probe.statusCode).toBe(200);
    expect(probe.json().clientKind).toBe('terminal');
    // the browser cookie still reaches its account routes
    const browser = await app.inject({ method: 'GET', url: '/api/auth/passkey/generate-register-options', headers: { origin: TEST_PUBLIC_URL, cookie: browserCookie } });
    expect(browser.statusCode, browser.body).toBe(200);
  });

  it('a bearer get-session due for refresh hands out no cookie', async () => {
    // inside Better Auth's refresh window (expiresIn less updateAge)
    await sql`update auth_sessions set expires_at = now() + interval '3 days' where token = ${rawToken}`;
    try {
      const res = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { authorization: `Bearer ${signedToken}` } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['set-cookie']).toBeUndefined();
      const v1 = await me(`Bearer ${signedToken}`);
      expect(v1.statusCode).toBe(200);
      expect(v1.headers['set-cookie']).toBeUndefined();
    } finally {
      await sql`update auth_sessions set expires_at = now() + interval '365 days' where token = ${rawToken}`;
    }
  });

  it('sign-in answers carry no session token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
      payload: { email: owner.email, password: owner.password },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('token');
    expect(res.json().user).toMatchObject({ id: userId });
  });

  it('bad bearer is 401', async () => {
    expect((await me('Bearer nope')).statusCode).toBe(401);
    expect((await me('Bearer nope.forged')).statusCode).toBe(401);
  });

  it('subsonic gateway still refuses Authorization', async () => {
    const res = await app.inject({ method: 'GET', url: '/rest/ping.view?f=json', headers: { authorization: `Bearer ${signedToken}` } });
    expect(res.statusCode).toBe(200);
    const body = res.json()['subsonic-response'];
    expect(body.status).toBe('failed');
    expect([10, 40]).toContain(body.error.code);
  });

  it('bearer of a disabled person is 401', async () => {
    await sql`update users set disabled_at = now() where id = ${userId}`;
    try {
      expect((await me(`Bearer ${signedToken}`)).statusCode).toBe(401);
    } finally {
      await sql`update users set disabled_at = null where id = ${userId}`;
    }
  });
});
