/**
 * On an https PUBLIC_URL Better Auth reads only `__Secure-tagave.session_token`.
 * The terminal gate on /api/auth reads the same cookie, and a terminal's
 * session under either cookie name is a terminal: a junk plain cookie beside
 * a terminal's `__Secure-` cookie does not slip past it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { activeSessionCookieName, createAuth, readAuthEnv, type AuthHandle } from '@tagave/auth';
import { TEST_APP_SECRET, buildAuthApp, cookieJar, createScratchDb, migrateAll } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { markTerminalSession } from '../../lib/terminalSessions.js';

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'https://music.example.test';
const SECURE = '__Secure-tagave.session_token';
const PLAIN = 'tagave.session_token';

describe.skipIf(!url)('session cookie on an https PUBLIC_URL (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let sql: postgres.Sql;
  let person: TestUser;
  /** The terminal session's signed cookie value. */
  let terminalValue = '';
  let terminalId = '';

  const json = (cookie: string) => ({ origin: ORIGIN, 'content-type': 'application/json', cookie });
  const secure = (v: string) => `${SECURE}=${encodeURIComponent(v)}`;

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    const env = readAuthEnv({ APP_SECRET: TEST_APP_SECRET, PUBLIC_URL: ORIGIN });
    handle = createAuth({ env, databaseUrl: db.url, rateLimit: false, maxConnections: 4 });
    sql = handle.sql;
    app = await buildAuthApp(handle);
    person = await createTestUser(handle, { role: 'owner', name: 'Secure Owner' });
    expect(Object.keys(person.jar)).toContain(SECURE);

    // a second sign-in, made a terminal's session the way /device/token does
    const second = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      payload: { email: person.email, password: person.password },
    });
    expect(second.statusCode, second.body).toBe(200);
    terminalValue = decodeURIComponent(cookieJar(second.headers['set-cookie'])[SECURE]!);
    const [row] = await sql<Array<{ id: string }>>`select id from auth_sessions where token = ${terminalValue.split('.')[0]!}`;
    terminalId = row!.id;
    await markTerminalSession(sql, terminalId, 'tagave on https');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await handle?.close();
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
  });

  it('the gate reads the cookie Better Auth reads', async () => {
    const ctx = await handle.auth.$context;
    expect(activeSessionCookieName(handle.env)).toBe(ctx.authCookies.sessionToken.name);
    expect(ctx.authCookies.sessionToken.name).toBe(SECURE);
  });

  const refusedFor = async (cookie: string) => {
    const options = await app.inject({ method: 'GET', url: '/api/auth/passkey/generate-register-options', headers: { origin: ORIGIN, cookie } });
    const rename = await app.inject({ method: 'POST', url: '/api/auth/update-user', headers: json(cookie), payload: { name: 'Taken Over' } });
    return [options.statusCode, rename.statusCode];
  };

  it('a junk plain cookie beside a terminal’s __Secure- cookie is still a terminal: 403', async () => {
    expect(await refusedFor(`${PLAIN}=junk; ${secure(terminalValue)}`)).toEqual([403, 403]);
    // either order
    expect(await refusedFor(`${secure(terminalValue)}; ${PLAIN}=junk`)).toEqual([403, 403]);
    const [u] = await sql<Array<{ display_name: string }>>`select display_name from users where id = ${person.userId}`;
    expect(u!.display_name).toBe('Secure Owner');
  });

  it('a terminal’s __Secure- cookie alone: 403', async () => {
    expect(await refusedFor(secure(terminalValue))).toEqual([403, 403]);
    // its session still reads
    const gs = await app.inject({ method: 'GET', url: '/api/auth/get-session', headers: { cookie: secure(terminalValue) } });
    expect(gs.statusCode).toBe(200);
    expect(gs.json().user).toMatchObject({ id: person.userId });
  });

  it('a terminal’s session under the plain name beside a browser’s __Secure- cookie: 403', async () => {
    expect(await refusedFor(`${PLAIN}=${encodeURIComponent(terminalValue)}; ${person.cookie}`)).toEqual([403, 403]);
  });

  it('a browser’s __Secure- cookie: normal access', async () => {
    const options = await app.inject({ method: 'GET', url: '/api/auth/passkey/generate-register-options', headers: { origin: ORIGIN, cookie: person.cookie } });
    expect(options.statusCode, options.body).toBe(200);
    const me = await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { cookie: person.cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().clientKind).toBe('browser');
    // a junk plain cookie beside it changes nothing
    const both = await app.inject({ method: 'GET', url: '/api/auth/passkey/generate-register-options', headers: { origin: ORIGIN, cookie: `${PLAIN}=junk; ${person.cookie}` } });
    expect(both.statusCode, both.body).toBe(200);
  });

  it('a cookie-held terminal signing out writes its audit row', async () => {
    const out = await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: json(`${PLAIN}=junk; ${secure(terminalValue)}`), payload: {} });
    expect(out.statusCode, out.body).toBe(200);
    expect(await sql`select 1 from auth_sessions where id = ${terminalId}`).toHaveLength(0);
    const audit = await sql<Array<{ actor_user_id: string; payload: { clientName: string; current: boolean } }>>`
      select actor_user_id, payload from audit_log where action = 'device_session.revoked' and subject_id = ${terminalId}`;
    expect(audit).toEqual([{ actor_user_id: person.userId, payload: { clientName: 'tagave on https', current: true } }]);
  });
});
