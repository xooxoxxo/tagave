/**
 * On an https PUBLIC_URL Better Auth reads only `__Secure-tagave.session_token`.
 * The terminal gate on /api/auth reads the same cookie, and a terminal's
 * session under either cookie name is a terminal: a junk plain cookie beside
 * a terminal's `__Secure-` cookie does not slip past it.
 */
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { createAuth, readAuthEnv, type AuthHandle } from '@tagave/auth';
import { TEST_APP_SECRET, buildAuthApp, cookieJar, createScratchDb, migrateAll } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { markTerminalSession } from '../../lib/terminalSessions.js';

const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'https://music.example.test';
const SECURE = '__Secure-tagave.session_token';
const PLAIN = 'tagave.session_token';

/** One request written byte for byte (the Cookie line as given, latin1); the status back. */
function rawStatus(port: number, method: 'GET' | 'POST', path: string, cookie: Buffer, body?: object): Promise<number> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const sock = connect(port, '127.0.0.1', () => {
      sock.write(Buffer.concat([
        Buffer.from(`${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${ORIGIN}\r\n`),
        ...(data ? [Buffer.from(`Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(data)}\r\n`)] : []),
        Buffer.from('Cookie: '), cookie, Buffer.from('\r\n'),
        Buffer.from(`Connection: close\r\n\r\n${data}`),
      ]));
    });
    const chunks: Buffer[] = [];
    sock.on('data', (d: Buffer) => chunks.push(d));
    sock.on('error', reject);
    sock.on('close', () => resolve(Number(Buffer.concat(chunks).toString('latin1').split(' ')[1])));
  });
}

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
  let port = 0;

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
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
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

  it('Better Auth reads the __Secure- cookie', async () => {
    const ctx = await handle.auth.$context;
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

  describe('cookies the two parsers read differently', () => {
    const NBSP = Buffer.from([0xa0]);
    const b = (...parts: Array<string | Buffer>) => Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));
    const enc = () => encodeURIComponent(terminalValue);
    const reach = async (cookie: Buffer) => [
      await rawStatus(port, 'GET', '/api/auth/passkey/generate-register-options', cookie),
      await rawStatus(port, 'POST', '/api/auth/update-user', cookie, { name: 'Taken Over' }),
    ];

    it('quoted, or with U+00A0 before the name or the value: never reaches an account route', async () => {
      const vectors: Array<[string, Buffer]> = [
        ['quoted value', b(`${SECURE}="${enc()}"`)],
        ['0xA0 before the name', b(NBSP, `${SECURE}=${enc()}`)],
        ['0xA0 before the name, junk after', b(NBSP, `${SECURE}=${enc()}; ${SECURE}=junk`)],
        ['0xA0 before the value', b(`${SECURE}=`, NBSP, enc())],
      ];
      for (const [name, cookie] of vectors) {
        for (const withJunk of [cookie, b(`${PLAIN}=junk; `, cookie), b(cookie, `; ${PLAIN}=junk`)]) {
          const [options, rename] = await reach(withJunk);
          expect([400, 403], `${name} options ${withJunk.toString('latin1')}`).toContain(options);
          expect([400, 403], `${name} update-user`).toContain(rename);
        }
      }
      const [u] = await sql<Array<{ display_name: string }>>`select display_name from users where id = ${person.userId}`;
      expect(u!.display_name).toBe('Secure Owner');
    });

    it('the same name twice, either order: never reaches an account route', async () => {
      for (const cookie of [b(`${SECURE}=junk; ${SECURE}=${enc()}`), b(`${SECURE}=${enc()}; ${SECURE}=junk`)]) {
        const [options, rename] = await reach(cookie);
        expect(options, cookie.toString('latin1')).not.toBe(200);
        expect(rename, cookie.toString('latin1')).not.toBe(200);
      }
    });

    it('a quoted browser cookie is 400 (pinned); the plain one is 200', async () => {
      const browserValue = person.jar[SECURE]!;
      const quoted = b(`${SECURE}="${browserValue}"`);
      expect(await rawStatus(port, 'GET', '/api/auth/passkey/generate-register-options', quoted)).toBe(400);
      expect(await rawStatus(port, 'GET', '/api/v1/probe', quoted)).toBe(400);
      expect(await rawStatus(port, 'GET', '/api/auth/passkey/generate-register-options', b(`${SECURE}=${browserValue}`))).toBe(200);
      expect(await rawStatus(port, 'GET', '/api/v1/probe', b(`${SECURE}=${browserValue}`))).toBe(200);
    });

    it('sign-in still works with a terminal cookie present', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/email',
        headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: secure(terminalValue) },
        payload: { email: person.email, password: person.password },
      });
      expect(res.statusCode, res.body).toBe(200);
    });
  });

  it('when the session cannot be resolved, nothing is forwarded: 500', async () => {
    const spy = vi.spyOn(handle.auth.api, 'getSession').mockRejectedValueOnce(new Error('db down'));
    try {
      const res = await app.inject({ method: 'POST', url: '/api/auth/update-user', headers: json(person.cookie), payload: { name: 'Not Saved' } });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('db down');
    } finally {
      spy.mockRestore();
    }
    const [u] = await sql<Array<{ display_name: string }>>`select display_name from users where id = ${person.userId}`;
    expect(u!.display_name).toBe('Secure Owner');
  });

  it('a session without its kind is refused, never taken for a browser: 500', async () => {
    const real = await handle.auth.api.getSession({ headers: new Headers({ cookie: person.cookie }) });
    const { clientKind: _kind, ...session } = real!.session as typeof real extends null ? never : Record<string, unknown>;
    const answer = { session, user: real!.user };
    const spy = vi.spyOn(handle.auth.api, 'getSession');
    try {
      spy.mockResolvedValueOnce(answer as never);
      const res = await app.inject({ method: 'POST', url: '/api/auth/update-user', headers: json(person.cookie), payload: { name: 'Not Saved' } });
      expect(res.statusCode).toBe(500);
      spy.mockResolvedValueOnce({ headers: new Headers(), response: answer } as never);
      expect((await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { cookie: person.cookie } })).statusCode).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const [u] = await sql<Array<{ display_name: string }>>`select display_name from users where id = ${person.userId}`;
    expect(u!.display_name).toBe('Secure Owner');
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
