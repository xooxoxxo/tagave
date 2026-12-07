/**
 * Terminals (GET /api/v1/me/terminals, DELETE /api/v1/me/terminals/:id):
 * each person sees and signs out only their own terminal sessions, made
 * through the real device grant. A signed-out terminal's event stream
 * (GET /me/player/events) closes at its next ping.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from '@tagave/auth';
import type { TerminalSessionView } from '@tagave/shared';
import { TEST_PUBLIC_URL, buildAuthApp, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { deviceClient, rowToken } from '../../testkit/deviceClient.js';
import { createJobRoutes } from './jobs.js';
import { createTerminalRoutes } from './terminals.js';
import { createPlayerDeviceRoutes } from '../extensions/playerDevices.js';
import { EVENTS_PING_MS } from '../../lib/streamSession.js';
import { resetDeviceDecisionLimits } from './deviceAuth.js';

vi.mock('../../boss.js', () => ({ getBoss: async () => ({ send: async () => 'job' }) }));

const url = process.env.TEST_DATABASE_URL;

interface Stream {
  frames: string[];
  ended: Promise<void>;
  isEnded: () => boolean;
  next: (type: string) => Promise<unknown>;
  close: () => void;
}

/** An open event stream with these headers; collects the frames it hears. */
function openStream(port: number, headers: Record<string, string>, path = '/api/v1/me/player/events'): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const frames: string[] = [];
    const events: Array<{ type: string; data: unknown; taken: boolean }> = [];
    const waiters: Array<{ type: string; resolve: (d: unknown) => void }> = [];
    let ended = false;
    let buf = '';
    let onEnd = () => {};
    const endedP = new Promise<void>((r) => { onEnd = r; });
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      if (res.statusCode !== 200) { reject(new Error(`status ${res.statusCode}`)); return; }
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          frames.push(frame);
          const type = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (!type || !data) continue;
          const e = { type, data: JSON.parse(data) as unknown, taken: false };
          events.push(e);
          const w = waiters.find((x) => x.type === type);
          if (w) { waiters.splice(waiters.indexOf(w), 1); e.taken = true; w.resolve(e.data); }
        }
      });
      const done = () => { ended = true; onEnd(); };
      res.on('end', done);
      res.on('close', done);
      resolve({
        frames,
        ended: endedP,
        isEnded: () => ended,
        // the first event of this type not yet taken
        next: (type) => new Promise((r, j) => {
          const seen = events.find((e) => e.type === type && !e.taken);
          if (seen) { seen.taken = true; r(seen.data); return; }
          waiters.push({ type, resolve: r });
          setTimeout(() => j(new Error(`no ${type} event`)), 3000);
        }),
        close: () => req.destroy(),
      });
    });
    req.on('error', reject);
  });
}

describe.skipIf(!url)('terminals (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let sql: postgres.Sql;
  let port = 0;
  let ada: TestUser;
  let bea: TestUser;
  const c = deviceClient(() => app, () => sql);

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const cookie = (u: TestUser) => ({ origin: TEST_PUBLIC_URL, cookie: u.cookie });
  const list = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/v1/me/terminals', headers });
  const revoke = (id: string, headers: Record<string, string>) =>
    app.inject({ method: 'DELETE', url: `/api/v1/me/terminals/${id}`, headers });
  const sessionId = async (token: string) =>
    (await sql<Array<{ id: string }>>`select id from auth_sessions where token = ${rowToken(token)}`)[0]?.id;

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    const { initDb } = await import('../../db.js');
    await initDb(db.url);
    handle = testAuth(db.url);
    sql = handle.sql;
    app = await buildAuthApp(handle, async (instance) => {
      await instance.register(createTerminalRoutes, { prefix: '/api/v1' });
      await instance.register(createPlayerDeviceRoutes, { prefix: '/api/v1' });
      await instance.register(createJobRoutes, { prefix: '/api/v1' });
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
    ada = await createTestUser(handle, { role: 'owner', name: 'Ada Terminals' });
    bea = await createTestUser(handle, { role: 'listener', name: 'Bea Terminals' });
  }, 60_000);

  afterEach(() => {
    resetDeviceDecisionLimits();
    vi.useRealTimers();
  });

  afterAll(async () => {
    await app?.close();
    const { closeDb } = await import('../../db.js');
    await closeDb(2);
    await handle?.close();
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
  });

  it('lists only the caller’s terminals, never browsers, newest use first', async () => {
    const studio = await c.signInTerminal(ada, 'tagave on studio');
    const laptop = await c.signInTerminal(ada, 'tagave on laptop');
    await c.signInTerminal(bea, 'tagave on bea');
    // studio was used last
    await sql`update auth_sessions set updated_at = now() + interval '1 minute' where token = ${rowToken(studio)}`;

    const res = await list(bearer(laptop));
    expect(res.statusCode, res.body).toBe(200);
    const { terminals } = res.json() as { terminals: TerminalSessionView[] };
    expect(terminals.map((t) => [t.name, t.current])).toEqual([['tagave on studio', false], ['tagave on laptop', true]]);
    expect(terminals[0]!.id).toBe(await sessionId(studio));
    for (const t of terminals) {
      expect(Object.keys(t).sort()).toEqual(['createdAt', 'current', 'id', 'lastSeenAt', 'name']);
      expect(new Date(t.createdAt).toISOString()).toBe(t.createdAt);
      expect(new Date(t.lastSeenAt).toISOString()).toBe(t.lastSeenAt);
    }

    // from a browser: the same terminals, none of them current
    const fromBrowser = (await list(cookie(ada))).json() as { terminals: TerminalSessionView[] };
    expect(fromBrowser.terminals.map((t) => [t.name, t.current])).toEqual([['tagave on studio', false], ['tagave on laptop', false]]);

    // Bea sees only hers
    const beas = (await list(cookie(bea))).json() as { terminals: TerminalSessionView[] };
    expect(beas.terminals.map((t) => t.name)).toEqual(['tagave on bea']);

    // signed out: 401
    expect((await app.inject({ method: 'GET', url: '/api/v1/me/terminals' })).statusCode).toBe(401);
  });

  it('delete: the session is gone, its token is 401, and the audit row is written', async () => {
    const token = await c.signInTerminal(ada, 'tagave on gone');
    const id = (await sessionId(token))!;
    expect((await c.me(token)).statusCode).toBe(200);

    const res = await revoke(id, cookie(ada));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await sessionId(token)).toBeUndefined();
    expect((await c.me(token)).statusCode).toBe(401);

    const audit = await sql<Array<{ actor_user_id: string; subject_type: string; payload: { clientName: string } }>>`
      select actor_user_id, subject_type, payload from audit_log where action = 'device_session.revoked' and subject_id = ${id}`;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: ada.userId, subject_type: 'auth_session', payload: { clientName: 'tagave on gone' } });

    // a second time: 404
    expect((await revoke(id, cookie(ada))).statusCode).toBe(404);
  });

  it('another person’s terminal, a browser session, or a bad id: 404, nothing deleted', async () => {
    const beaToken = await c.signInTerminal(bea, 'tagave on bea two');
    const beaId = (await sessionId(beaToken))!;
    expect((await revoke(beaId, cookie(ada))).statusCode).toBe(404);
    expect(await sessionId(beaToken)).toBe(beaId);
    expect((await c.me(beaToken)).statusCode).toBe(200);

    const [browserRow] = await sql<Array<{ id: string }>>`
      select id from auth_sessions where user_id = ${ada.userId} and client_kind = 'browser' limit 1`;
    expect((await revoke(browserRow!.id, cookie(ada))).statusCode).toBe(404);
    expect((await list(cookie(ada))).statusCode).toBe(200);

    expect((await revoke('not-a-uuid', cookie(ada))).statusCode).toBe(404);
    expect((await sql`select 1 from audit_log where action = 'device_session.revoked' and subject_id = ${beaId}`)).toHaveLength(0);
  });

  it('current: signs out the caller’s own terminal; from a browser it is 404', async () => {
    const token = await c.signInTerminal(ada, 'tagave on self');
    const other = await c.signInTerminal(ada, 'tagave on other');
    const id = (await sessionId(token))!;

    const res = await revoke('current', bearer(token));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await sessionId(token)).toBeUndefined();
    expect((await c.me(token)).statusCode).toBe(401);
    // the other terminal stays signed in
    expect((await c.me(other)).statusCode).toBe(200);
    expect((await sql`select 1 from audit_log where action = 'device_session.revoked' and subject_id = ${id}`)).toHaveLength(1);

    // a browser has no terminal session of its own
    expect((await revoke('current', cookie(ada))).statusCode).toBe(404);
    expect((await list(cookie(ada))).statusCode).toBe(200);
  });

  it('signing out from the terminal itself writes the audit row too (/api/auth/sign-out, /api/v1/auth/logout)', async () => {
    const viaAuth = await c.signInTerminal(ada, 'tagave on sign-out');
    const viaV1 = await c.signInTerminal(ada, 'tagave on logout');
    const authId = (await sessionId(viaAuth))!;
    const v1Id = (await sessionId(viaV1))!;

    const out = await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', ...bearer(viaAuth) }, payload: {} });
    expect(out.statusCode, out.body).toBe(200);
    expect(out.headers['set-cookie']).toBeUndefined();
    const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { origin: TEST_PUBLIC_URL, ...bearer(viaV1) } });
    expect(logout.statusCode, logout.body).toBe(200);
    // a bearer request gets no cookie headers at all, not even the legacy cookie cleared
    expect(logout.headers['set-cookie']).toBeUndefined();
    expect(await sessionId(viaAuth)).toBeUndefined();
    expect(await sessionId(viaV1)).toBeUndefined();

    const audit = await sql<Array<{ subject_id: string; actor_user_id: string; subject_type: string; payload: { clientName: string; current: boolean } }>>`
      select subject_id, actor_user_id, subject_type, payload from audit_log
       where action = 'device_session.revoked' and subject_id in (${authId}, ${v1Id}) order by at`;
    expect(audit).toEqual([
      { subject_id: authId, actor_user_id: ada.userId, subject_type: 'auth_session', payload: { clientName: 'tagave on sign-out', current: true } },
      { subject_id: v1Id, actor_user_id: ada.userId, subject_type: 'auth_session', payload: { clientName: 'tagave on logout', current: true } },
    ]);

    // a browser signing out writes none
    const browserUser = await createTestUser(handle, { role: 'listener', name: 'Browser Out' });
    const [row] = await sql<Array<{ id: string }>>`select id from auth_sessions where user_id = ${browserUser.userId}`;
    expect((await app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { ...cookie(browserUser), 'content-type': 'application/json' }, payload: {} })).statusCode).toBe(200);
    expect(await sql`select 1 from audit_log where action = 'device_session.revoked' and subject_id = ${row!.id}`).toHaveLength(0);
  });

  it.each(['/api/auth/sign-out', '/api/v1/auth/logout'])('%s: a delete the database refuses is an error, never a sign-out', async (path) => {
    const token = await c.signInTerminal(ada, 'tagave on stuck');
    const id = (await sessionId(token))!;
    await sql.unsafe(`
      create function refuse_session_delete() returns trigger language plpgsql as $$ begin raise exception 'no delete'; end $$;
      create trigger refuse_session_delete before delete on auth_sessions for each row execute function refuse_session_delete();`);
    const out = () => app.inject({ method: 'POST', url: path, headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', ...bearer(token) }, payload: {} });
    try {
      expect((await out()).statusCode).toBe(500);
      expect((await c.me(token)).statusCode).toBe(200);
      expect(await sql`select 1 from audit_log where subject_id = ${id}`).toHaveLength(0);
    } finally {
      await sql.unsafe('drop trigger refuse_session_delete on auth_sessions; drop function refuse_session_delete();');
    }
    expect((await out()).statusCode).toBe(200);
    expect((await c.me(token)).statusCode).toBe(401);
    expect(await sql`select 1 from audit_log where subject_id = ${id}`).toHaveLength(1);
  });

  it('a sign-out Better Auth refuses (origin, body) leaves the terminal signed in, unaudited', async () => {
    const token = await c.signInTerminal(ada, 'tagave on refused');
    const id = (await sessionId(token))!;
    const signedCookie = `tagave.session_token=${encodeURIComponent(token)}`;
    const out = (headers: Record<string, string>, payload: object) =>
      app.inject({ method: 'POST', url: '/api/auth/sign-out', headers: { 'content-type': 'application/json', ...headers }, payload });
    // Better Auth leaves its origin check out under test: on for this request
    const ctx = await handle.auth.$context;
    ctx.skipOriginCheck = false;
    const foreign = await out({ origin: 'https://evil.example', cookie: signedCookie }, {});
    ctx.skipOriginCheck = true;
    expect(foreign.statusCode).toBe(403);
    expect((await out({ origin: TEST_PUBLIC_URL, ...bearer(token) }, { disableRedirect: 'x' })).statusCode).toBe(400);
    expect((await out({ origin: TEST_PUBLIC_URL, 'content-type': 'text/plain', ...bearer(token) }, {})).statusCode).toBe(415);
    expect((await c.me(token)).statusCode).toBe(200);
    expect(await sql`select 1 from audit_log where subject_id = ${id}`).toHaveLength(0);
    expect((await out({ origin: TEST_PUBLIC_URL, cookie: signedCookie }, {})).statusCode).toBe(200);
    expect((await c.me(token)).statusCode).toBe(401);
    expect(await sql`select 1 from audit_log where subject_id = ${id}`).toHaveLength(1);
  });

  it('last seen moves when a terminal is used, at most once an hour', async () => {
    const token = await c.signInTerminal(ada, 'tagave on seen');
    const seen = async () => (await sql<Array<{ updated_at: Date }>>`select updated_at from auth_sessions where token = ${rowToken(token)}`)[0]!.updated_at.getTime();

    // used two hours ago, end not due to move: the next use moves last seen
    await sql`update auth_sessions set updated_at = now() - interval '2 hours' where token = ${rowToken(token)}`;
    expect((await c.me(token)).statusCode).toBe(200);
    // the database's clock, not this machine's
    const [clock] = await sql<Array<{ now: Date }>>`select now() as now`;
    expect(await seen()).toBeGreaterThan(clock!.now.getTime() - 60_000);

    // used half an hour ago: left alone
    await sql`update auth_sessions set updated_at = now() - interval '30 minutes' where token = ${rowToken(token)}`;
    const before = await seen();
    expect((await c.me(token)).statusCode).toBe(200);
    expect(await seen()).toBe(before);

    const listed = (await list(bearer(token))).json() as { terminals: TerminalSessionView[] };
    expect(listed.terminals.find((t) => t.current)!.lastSeenAt).toBe(new Date(before).toISOString());
  });

  it('a signed-out terminal’s event stream closes at its next ping; another session’s stream keeps going', async () => {
    const token = await c.signInTerminal(ada, 'tagave on stream');
    const id = (await sessionId(token))!;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

    const terminal = await openStream(port, bearer(token));
    const browser = await openStream(port, { cookie: ada.cookie });
    try {
      await terminal.next('devices');
      await browser.next('devices');

      // a ping while the session is good: both stay open
      vi.advanceTimersByTime(EVENTS_PING_MS);
      await new Promise((r) => setTimeout(r, 200));
      expect(terminal.isEnded()).toBe(false);
      expect(terminal.frames).toContain(': ping');

      expect((await revoke(id, cookie(ada))).statusCode).toBe(200);
      vi.advanceTimersByTime(EVENTS_PING_MS);
      await Promise.race([terminal.ended, new Promise((_, j) => setTimeout(() => j(new Error('stream still open')), 3000))]);
      expect(terminal.isEnded()).toBe(true);

      // the browser's stream is still open and still hears its person's devices
      expect(browser.isEnded()).toBe(false);
      const heard = browser.next('devices');
      const put = await app.inject({
        method: 'PUT', url: '/api/v1/me/player/device', headers: { ...cookie(ada), 'content-type': 'application/json' },
        payload: { deviceId: 'mac-after', name: 'Chrome on Mac', track: null, index: -1, positionMs: 0, playing: false, blocked: false, volume: 1, hidden: false, casting: null },
      });
      expect(put.statusCode, put.body).toBe(200);
      expect(((await heard) as { devices: Array<{ deviceId: string }> }).devices.map((d) => d.deviceId)).toContain('mac-after');
    } finally {
      terminal.close();
      browser.close();
    }
  });

  it('the job event stream of a signed-out terminal closes at its next ping; a browser’s stays', async () => {
    const [library] = await sql<Array<{ id: string }>>`insert into libraries (owner_user_id, name, settings) values (${ada.userId}, 'Jobs', '{}') returning id`;
    const path = `/api/v1/libraries/${library!.id}/jobs/stream`;
    const token = await c.signInTerminal(ada, 'tagave on jobs');
    const id = (await sessionId(token))!;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const terminal = await openStream(port, bearer(token), path);
    const browser = await openStream(port, { cookie: ada.cookie }, path);
    try {
      vi.advanceTimersByTime(EVENTS_PING_MS);
      await new Promise((r) => setTimeout(r, 200));
      expect(terminal.isEnded()).toBe(false);
      expect((await revoke(id, cookie(ada))).statusCode).toBe(200);
      vi.advanceTimersByTime(EVENTS_PING_MS);
      await Promise.race([terminal.ended, new Promise((_, j) => setTimeout(() => j(new Error('stream still open')), 3000))]);
      expect(browser.isEnded()).toBe(false);
    } finally {
      terminal.close();
      browser.close();
    }
  });

  it.each([
    ['player', 'fails'], ['player', 'never answers'], ['job', 'fails'], ['job', 'never answers'],
  ] as const)('a %s stream whose session check %s ends, and hears nothing more', async (which, how) => {
    const [library] = await sql<Array<{ id: string }>>`insert into libraries (owner_user_id, name, settings) values (${ada.userId}, 'Checks', '{}') returning id`;
    const path = which === 'job' ? `/api/v1/libraries/${library!.id}/jobs/stream` : '/api/v1/me/player/events';
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stream = await openStream(port, { cookie: ada.cookie }, path);
    const real = handle.sql;
    try {
      // only the streams' own check is cut off
      (handle as { sql: unknown }).sql = new Proxy(real, {
        apply: (target, self, args: unknown[]) =>
          Array.isArray(args[0]) && args[0].join('').includes('select 1 from auth_sessions s join users u')
            ? (how === 'fails' ? Promise.reject(new Error('database down')) : new Promise(() => undefined))
            : Reflect.apply(target as never, self, args),
      });
      vi.advanceTimersByTime(EVENTS_PING_MS);
      if (how === 'never answers') {
        await new Promise((r) => setTimeout(r, 100));
        expect(stream.isEnded()).toBe(false);
        vi.advanceTimersByTime(EVENTS_PING_MS);
      }
      await Promise.race([stream.ended, new Promise((_, j) => setTimeout(() => j(new Error('stream still open')), 3000))]);
      const heard = stream.frames.length;
      if (which === 'job') await sql`select pg_notify('tagave_jobs', ${JSON.stringify({ type: 'job.progress', libraryId: library!.id })})`;
      else {
        const put = await app.inject({
          method: 'PUT', url: '/api/v1/me/player/device', headers: { ...cookie(ada), 'content-type': 'application/json' },
          payload: { deviceId: `late-${how.length}-device`, name: 'Late', track: null, index: -1, positionMs: 0, playing: false, blocked: false, volume: 1, hidden: false, casting: null },
        });
        expect(put.statusCode, put.body).toBe(200);
      }
      await new Promise((r) => setTimeout(r, 200));
      expect(stream.frames).toHaveLength(heard);
    } finally {
      (handle as { sql: unknown }).sql = real;
      stream.close();
    }
  });

  it('an expired session’s stream closes at its next ping', async () => {
    const token = await c.signInTerminal(ada, 'tagave on expiring');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const terminal = await openStream(port, bearer(token));
    try {
      await terminal.next('devices');
      await sql`update auth_sessions set expires_at = now() - interval '1 second' where token = ${rowToken(token)}`;
      vi.advanceTimersByTime(EVENTS_PING_MS);
      await Promise.race([terminal.ended, new Promise((_, j) => setTimeout(() => j(new Error('stream still open')), 3000))]);
      expect(terminal.isEnded()).toBe(true);
    } finally {
      terminal.close();
    }
  });
});
