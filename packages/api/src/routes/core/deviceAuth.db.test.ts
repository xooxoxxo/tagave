/**
 * Device-code sign-in (RFC 8628) for the tagave CLI: the terminal asks for a
 * code, a signed-in person with a fresh step-up approves it in the browser,
 * and the terminal's poll returns a session token. Those sessions are marked
 * `terminal`, carry the name the terminal sent, and last 365 days, sliding.
 * Approve and deny pass one guard, on the canonical path only (checked over a
 * real socket: inject normalises the path).
 */
import { request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { createAuth, decideDeviceCode, deviceCredential, lastVerifiedAt, readAuthEnv, terminalCredential, type AuthHandle } from '@tagave/auth';
import { TEST_APP_SECRET, TEST_PUBLIC_URL, buildAuthApp, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { DEVICE_GRANT, deviceClient as client, rowToken } from '../../testkit/deviceClient.js';
import { changeUser } from '../../lib/users.js';
import { createSimilarArtistsRoutes } from '../music/similarArtists.js';
import { STEP_UP_REQUIRED } from './stepUp.js';
import { resetDeviceDecisionLimits, DEVICE_DECISIONS_PER_PERSON } from './deviceAuth.js';

const url = process.env.TEST_DATABASE_URL;

const DAY_MS = 24 * 60 * 60 * 1000;
/** The title the web app's step-up hook waits for (web/src/features/settings/users/useStepUpAction.tsx). */
const WEB_STEP_UP_TITLE = 'Step-up required';

const PLAYER_ENV = {
  TAGAVE_PLAYER_URL: 'http://127.0.0.1:9',
  TAGAVE_PLAYER_USER: 'admin',
  TAGAVE_PLAYER_PASSWORD: 'nav-admin-pw',
  APP_SECRET: 'test-app-secret-'.padEnd(48, 'g'),
  ALLOW_INSECURE_HTTP: 'true',
} as const;

/** One request over a real socket, the path sent exactly as given. */
function raw(port: number, method: string, path: string, headers: Record<string, string>, body?: object): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}) } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** One GET written byte for byte (header lines as given); the status code and the Set-Cookie lines back. */
function rawBytes(port: number, path: string, headerLines: Buffer[]): Promise<{ status: number; setCookie: string[] }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => {
      sock.write(Buffer.concat([
        Buffer.from(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${TEST_PUBLIC_URL}\r\n`),
        ...headerLines.map((l) => Buffer.concat([l, Buffer.from('\r\n')])),
        Buffer.from('Connection: close\r\n\r\n'),
      ]));
    });
    const chunks: Buffer[] = [];
    sock.on('data', (d: Buffer) => chunks.push(d));
    sock.on('error', reject);
    sock.on('close', () => {
      const head = Buffer.concat(chunks).toString('latin1').split('\r\n\r\n')[0]!.split('\r\n');
      resolve({
        status: Number(head[0]!.split(' ')[1]),
        setCookie: head.filter((l) => /^set-cookie:/i.test(l)),
      });
    });
  });
}

describe.skipIf(!url)('device-code sign-in (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let sql: postgres.Sql;
  let owner: TestUser;
  let port = 0;
  const savedEnv: Record<string, string | undefined> = {};
  const c = client(() => app, () => sql);

  const sessionRow = async (token: string) =>
    (await sql<Array<{ id: string; client_kind: string; client_name: string | null; expires_at: Date }>>`
      select id, client_kind, client_name, expires_at from auth_sessions where token = ${rowToken(token)}`)[0];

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
    app = await buildAuthApp(handle, async (instance) => {
      await instance.register(createSimilarArtistsRoutes, { prefix: '/api/v1' });
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
    owner = await createTestUser(handle, { role: 'owner', name: 'Ada Owner' });
    // a module whose switch is step-up protected (similar artists)
    await sql`insert into libraries (owner_user_id, name, settings) values (${owner.userId}, 'Shared', '{}')`;
    await sql`insert into installed_modules (id, enabled, enabled_at) values ('similar-artists', true, now()) on conflict (id) do nothing`;
  }, 60_000);

  beforeEach(() => {
    resetDeviceDecisionLimits();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it('code → approve → token: the token reads /api/v1/auth/me', async () => {
    const code = await c.newCode('tagave on studio');
    expect(code).toMatchObject({ expires_in: 600, interval: 5 });
    expect(code.verification_uri).toBe(`${TEST_PUBLIC_URL}/device`);
    expect(code.verification_uri_complete).toBe(`${TEST_PUBLIC_URL}/device?user_code=${code.user_code.slice(0, 4)}-${code.user_code.slice(4)}`);
    // signed: the stored code and its signature, safe in a form body
    expect(code.device_code).toMatch(/^[A-Za-z0-9]{40}\.[A-Za-z0-9_-]{43}$/);

    // before approval the terminal waits
    const pending = await c.poll(code.device_code);
    expect(pending.statusCode).toBe(400);
    expect(pending.json().error).toBe('authorization_pending');

    const seen = await c.claim(owner, code.user_code);
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toMatchObject({ status: 'pending', client_id: 'tagave-cli', client_name: 'tagave on studio', account: owner.email });
    await c.freshen(owner);
    expect((await c.approve(owner, code.user_code)).statusCode).toBe(200);

    // the next poll comes after the interval
    await sql`update auth_device_codes set last_polled_at = now() - interval '10 seconds' where device_code = ${rowToken(code.device_code)}`;
    const res = await c.poll(code.device_code);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { access_token: string; token_type: string; expires_in: number };
    // the row's token signed: one dot, b64token characters, and never the stored value itself
    expect(body.access_token).toMatch(/^[A-Za-z0-9]{20,}\.[A-Za-z0-9+/]{43}=$/);
    expect(body.token_type).toBe('Bearer');
    // the 365-day end, as the session has it
    expect(Math.abs(body.expires_in - 31_536_000)).toBeLessThanOrEqual(5);
    // the token only ever travels in the body
    expect(res.headers['set-auth-token']).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();

    const who = await c.me(body.access_token);
    expect(who.statusCode).toBe(200);
    expect(who.json().user).toMatchObject({ id: owner.userId });

    // one use only
    const again = await c.poll(code.device_code);
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe('invalid_grant');
  });

  it('terminal session marked: kind, name, a year', async () => {
    const token = await c.signInTerminal(owner, 'tagave on studio');
    const row = await sessionRow(token);
    expect(row).toMatchObject({ client_kind: 'terminal', client_name: 'tagave on studio' });
    expect(row!.expires_at.getTime()).toBeGreaterThan(Date.now() + 364 * DAY_MS);
    // a browser sign-in stays a browser session
    const [browserRow] = await sql<Array<{ client_kind: string; client_name: string | null }>>`
      select client_kind, client_name from auth_sessions where user_id = ${owner.userId} order by created_at asc limit 1`;
    expect(browserRow).toEqual({ client_kind: 'browser', client_name: null });
  });

  it('client name: trimmed, at most 60 characters, "tagave CLI" when absent', async () => {
    const long = await sessionRow(await c.signInTerminal(owner, `   ${'x'.repeat(80)}   `));
    expect(long!.client_name).toBe('x'.repeat(60));
    const none = await sessionRow(await c.signInTerminal(owner));
    expect(none!.client_name).toBe('tagave CLI');
    const blank = await sessionRow(await c.signInTerminal(owner, '   '));
    expect(blank!.client_name).toBe('tagave CLI');
  });

  it('sliding expiry: a terminal session moves to a year again, at most once a day', async () => {
    const token = await c.signInTerminal(owner, 'slide');
    await sql`update auth_sessions set expires_at = now() + interval '200 days' where token = ${rowToken(token)}`;
    expect((await c.me(token)).statusCode).toBe(200);
    const moved = (await sessionRow(token))!.expires_at.getTime();
    expect(moved).toBeGreaterThan(Date.now() + 364 * DAY_MS);

    // within the day: left alone
    await sql`update auth_sessions set expires_at = now() + interval '364 days 12 hours' where token = ${rowToken(token)}`;
    const before = (await sessionRow(token))!.expires_at.getTime();
    expect((await c.me(token)).statusCode).toBe(200);
    expect((await sessionRow(token))!.expires_at.getTime()).toBe(before);
  });

  it('approve needs a fresh step-up', async () => {
    const stale = await createTestUser(handle, { role: 'listener', name: 'Stale' });
    await sql`update auth_sessions set created_at = now() - interval '10 minutes' where user_id = ${stale.userId}`;
    const code = await c.newCode('tagave on laptop');
    expect((await c.claim(stale, code.user_code)).statusCode).toBe(200);
    const res = await c.approve(stale, code.user_code);
    expect(res.statusCode).toBe(403);
    expect(res.json().title).toBe(STEP_UP_REQUIRED);
    const [row] = await sql<Array<{ status: string }>>`select status from auth_device_codes where device_code = ${rowToken(code.device_code)}`;
    expect(row!.status).toBe('pending');
  });

  it('a code claimed by someone else is refused before Better Auth', async () => {
    const other = await createTestUser(handle, { role: 'listener', name: 'Other' });
    const code = await c.newCode();
    expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
    expect((await c.approve(other, code.user_code)).statusCode).toBe(403);
    expect((await c.deny(other, code.user_code)).statusCode).toBe(403);
    const [row] = await sql<Array<{ status: string }>>`select status from auth_device_codes where device_code = ${rowToken(code.device_code)}`;
    expect(row!.status).toBe('pending');
  });

  it('deny: the token call answers access_denied', async () => {
    const code = await c.newCode('tagave on denied');
    expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
    expect((await c.deny(owner, code.user_code)).statusCode).toBe(200);
    const res = await c.poll(code.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('access_denied');
  });

  it('expired: after 10 minutes the token call answers expired_token', async () => {
    const code = await c.newCode();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const res = await c.poll(code.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('expired_token');
  });

  it('expired codes are deleted when a code is issued', async () => {
    const old = await c.newCode();
    await sql`update auth_device_codes set expires_at = now() - interval '2 minutes' where device_code = ${rowToken(old.device_code)}`;
    await c.newCode();
    expect(await sql`select 1 from auth_device_codes where device_code = ${rowToken(old.device_code)}`).toHaveLength(0);
  });

  it('unknown client is 400', async () => {
    const res = await c.requestCode({ client_id: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_client');
  });

  it('a code cannot be bound to someone up front', async () => {
    const res = await c.requestCode({ client_id: 'tagave-cli', user_id: owner.userId });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
  });

  it('a field sent twice in a form body is 400 (tagave and Better Auth would read different values)', async () => {
    const form = (payload: string) =>
      app.inject({ method: 'POST', url: '/api/auth/device/code', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload });
    const codes = async () => (await sql<Array<{ n: number }>>`select count(*)::int as n from auth_device_codes`)[0]!.n;
    const before = await codes();
    for (const body of [
      `client_id=tagave-cli&user_id=${owner.userId}&user_id=`,
      `client_id=tagave-cli&user_id=&user_id=${owner.userId}`,
      'client_id=tagave-cli&client_id=other',
    ]) {
      const res = await form(body);
      expect(res.statusCode, body).toBe(400);
      expect(res.json().error, body).toBe('invalid_request');
    }
    // no code was issued for any of them
    expect(await codes()).toBe(before);
    // once each: a code
    const ok = await form('client_id=tagave-cli&client_name=form');
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('form-encoded from the code to the token (RFC 8628)', async () => {
    const form = (path: string, fields: Record<string, string>) =>
      app.inject({ method: 'POST', url: `/api/auth${path}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(fields).toString() });
    const issued = await form('/device/code', { client_id: 'tagave-cli', client_name: 'tagave on form' });
    expect(issued.statusCode, issued.body).toBe(200);
    const code = issued.json() as { device_code: string; user_code: string };
    const poll = () => form('/device/token', { grant_type: DEVICE_GRANT, device_code: code.device_code, client_id: 'tagave-cli', extra: 'dropped' });
    const waiting = await poll();
    expect(waiting.statusCode, waiting.body).toBe(400);
    expect(waiting.json().error).toBe('authorization_pending');
    expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
    await c.freshen(owner);
    expect((await c.approve(owner, code.user_code)).statusCode).toBe(200);
    await sql`update auth_device_codes set last_polled_at = null where device_code = ${rowToken(code.device_code)}`;
    const res = await poll();
    expect(res.statusCode, res.body).toBe(200);
    const token = (res.json() as { access_token: string }).access_token;
    expect((await c.me(token)).statusCode).toBe(200);
    expect(await sessionRow(token)).toMatchObject({ client_kind: 'terminal', client_name: 'tagave on form' });
    // a missing field is still the request's fault
    const missing = await form('/device/token', { grant_type: DEVICE_GRANT, client_id: 'tagave-cli' });
    expect([missing.statusCode, missing.json().error]).not.toEqual([400, 'invalid_grant']);
    expect(missing.statusCode).toBe(400);
  });

  it('the stored device code does not redeem: it needs its signature, made for device codes with this secret', async () => {
    const code = await c.newCode('tagave on stolen');
    expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
    await c.freshen(owner);
    expect((await c.approve(owner, code.user_code)).statusCode).toBe(200);
    const [row] = await sql<Array<{ device_code: string }>>`select device_code from auth_device_codes where user_code = ${code.user_code}`;
    const stored = row!.device_code;
    const unknown = await c.poll(deviceCredential(handle.env, 'x'.repeat(40)));
    expect(unknown.json().error).toBe('invalid_grant');
    for (const [name, presented] of [
      ['as stored', stored],
      ['another secret', deviceCredential({ appSecret: 'z'.repeat(48) }, stored)],
      ['a session signature', await terminalCredential(handle.env, stored)],
      ['an empty signature', `${stored}.`],
      ['signed twice', `${code.device_code}.${rowToken(code.device_code)}`],
    ] as const) {
      const res = await c.poll(presented);
      expect([res.statusCode, res.body], name).toEqual([unknown.statusCode, unknown.body]);
    }
    // and a device signature never makes a session credential
    const token = await c.signInTerminal(owner, 'tagave on cross');
    expect((await c.me(deviceCredential(handle.env, rowToken(token)))).statusCode).toBe(401);
    // the code itself was not touched by any of them
    expect((await c.poll(code.device_code)).statusCode).toBe(200);
  });

  it('a claim needs a session (401, nothing claimed), and no claim answer is cached', async () => {
    const code = await c.newCode();
    const anonymous = await app.inject({ method: 'GET', url: `/api/auth/device?user_code=${code.user_code}` });
    const mine = await c.claim(owner, code.user_code);
    const unknown = await c.claim(owner, 'NOSUCHCD');
    expect([anonymous.statusCode, mine.statusCode, unknown.statusCode]).toEqual([401, 200, 400]);
    expect(mine.json()).toMatchObject({ client_id: 'tagave-cli', account: owner.email });
    for (const res of [anonymous, mine, unknown]) expect(res.headers['cache-control']).toBe('private, no-store');
  });

  describe('a decision and its audit row are one change', () => {
    const status = async (userCode: string) =>
      (await sql<Array<{ id: string; status: string }>>`select id, status from auth_device_codes where user_code = ${userCode}`)[0]!;
    const audits = (id: string) => sql<Array<{ action: string }>>`select action from audit_log where subject_type = 'device_code' and subject_id = ${id}`;

    it.each(['approve', 'deny'] as const)('%s: an audit row the database refuses leaves the code pending', async (decision) => {
      const code = await c.newCode();
      expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
      await c.freshen(owner);
      await sql.unsafe(`
        create function refuse_audit() returns trigger language plpgsql as $$ begin raise exception 'no audit'; end $$;
        create trigger refuse_audit before insert on audit_log for each row execute function refuse_audit();`);
      try {
        expect((await c[decision](owner, code.user_code)).statusCode).toBe(500);
      } finally {
        await sql.unsafe('drop trigger refuse_audit on audit_log; drop function refuse_audit();');
      }
      expect((await status(code.user_code)).status).toBe('pending');
      expect((await c[decision](owner, code.user_code)).statusCode).toBe(200);
    });

    it.each(['signed out', 'expired', 'someone else’s'])('a session %s since it was checked decides nothing', async (how) => {
      const person = await createTestUser(handle, { role: 'listener', name: 'Late Decider' });
      const [session] = await sql<Array<{ id: string }>>`select id from auth_sessions where user_id = ${person.userId}`;
      let sessionId = session!.id;
      // a revocation ran, then the claim that had passed its own check landed
      if (how === 'signed out') await handle.auth.api.setPasswordAndSignIn({ body: { userId: person.userId, password: 'another twelve+', clearSecondFactors: false }, headers: new Headers() });
      else if (how === 'expired') await sql`update auth_sessions set expires_at = now() - interval '1 minute' where id = ${sessionId}`;
      else sessionId = (await sql<Array<{ id: string }>>`select id from auth_sessions where user_id = ${owner.userId} and client_kind = 'browser' limit 1`)[0]!.id;
      const code = await c.newCode();
      await sql`update auth_device_codes set user_id = ${person.userId} where user_code = ${code.user_code}`;
      for (const to of ['approved', 'denied'] as const) {
        expect(await decideDeviceCode(sql, { userId: person.userId, sessionId, userCode: code.user_code, status: to })).toBe('signed_out');
      }
      const row = await status(code.user_code);
      expect(row.status).toBe('pending');
      expect(await audits(row.id)).toHaveLength(0);
    });

    it('a revocation between the session check and the decision: 401, the code stays undecided', async () => {
      const person = await createTestUser(handle, { role: 'listener', name: 'Raced Decider' });
      const code = await c.newCode();
      expect((await c.claim(person, code.user_code)).statusCode).toBe(200);
      const { id } = await status(code.user_code);
      // holds the person's row as a revocation does, until the approval waits for it
      let waiting: Promise<{ statusCode: number }> | undefined;
      await sql.begin(async (tx) => {
        await tx`update users set updated_at = clock_timestamp() where id = ${person.userId}`;
        waiting = c.approve(person, code.user_code);
        for (let i = 0; i < 100; i++) {
          const [w] = await admin`select 1 from pg_stat_activity where datname = ${db.name} and wait_event_type = 'Lock'`;
          if (w) break;
          await new Promise((res) => setTimeout(res, 20));
        }
        await tx`delete from auth_sessions where user_id = ${person.userId}`;
      });
      expect((await waiting!).statusCode).toBe(401);
      expect((await status(code.user_code)).status).toBe('pending');
      expect(await audits(id)).toHaveLength(0);
    });

    it('approve and deny at once: one wins, and only it is audited', async () => {
      await c.freshen(owner);
      for (let i = 0; i < 4; i++) {
        const code = await c.newCode();
        expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
        resetDeviceDecisionLimits();
        const [yes, no] = await Promise.all([c.approve(owner, code.user_code), c.deny(owner, code.user_code)]);
        expect([yes.statusCode, no.statusCode].sort()).toEqual([200, 400]);
        const lost = yes.statusCode === 200 ? no : yes;
        expect(lost.json()).toMatchObject({ error: 'invalid_request', error_description: 'Device code already processed' });
        const row = await status(code.user_code);
        expect(row.status).toBe(yes.statusCode === 200 ? 'approved' : 'denied');
        expect((await audits(row.id)).map((a) => a.action)).toEqual([`device_auth.${row.status}`]);
      }
    });

    it('unclaimed, expired, already decided, no code, or from another origin: refused, nothing changes', async () => {
      await c.freshen(owner);
      for (const decision of ['approve', 'deny'] as const) {
        resetDeviceDecisionLimits();
        const unclaimed = await c.newCode();
        const a = await c[decision](owner, unclaimed.user_code);
        expect([a.statusCode, a.json().error]).toEqual([400, 'invalid_request']);

        const expired = await c.newCode();
        expect((await c.claim(owner, expired.user_code)).statusCode).toBe(200);
        await sql`update auth_device_codes set expires_at = now() - interval '5 seconds' where user_code = ${expired.user_code}`;
        const b = await c[decision](owner, expired.user_code);
        expect([b.statusCode, b.json().error]).toEqual([400, 'expired_token']);

        const foreign = await c.newCode();
        expect((await c.claim(owner, foreign.user_code)).statusCode).toBe(200);
        // Better Auth leaves its origin check out under test: on for this request
        const ctx = await handle.auth.$context;
        ctx.skipOriginCheck = false;
        const d = await app.inject({
          method: 'POST', url: `/api/auth/device/${decision}`, payload: { userCode: foreign.user_code },
          headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie: owner.cookie },
        });
        ctx.skipOriginCheck = true;
        expect(d.statusCode).toBe(403);

        for (const { user_code } of [unclaimed, expired, foreign]) {
          const row = await status(user_code);
          expect(row.status).toBe('pending');
          expect(await audits(row.id)).toHaveLength(0);
        }
        // typed with a dash and in lower case it is the same code; a second decision is refused
        const typed = `${foreign.user_code.slice(0, 4)}-${foreign.user_code.slice(4)}`.toLowerCase();
        expect((await c[decision](owner, typed)).statusCode).toBe(200);
        expect((await c[decision](owner, foreign.user_code)).json().error_description).toBe('Device code already processed');
        for (const userCode of ['NOSUCHCD', '', 7 as unknown as string]) expect((await c[decision](owner, userCode)).statusCode).toBe(400);
      }
    });
  });

  it('disabled person: their terminal session goes, the token is then 401', async () => {
    const person = await createTestUser(handle, { role: 'listener', name: 'Turned Off' });
    const token = await c.signInTerminal(person, 'tagave on pi');
    expect((await c.me(token)).statusCode).toBe(200);
    await changeUser(sql, owner.userId, person.userId, { disabled: true });
    expect(await sessionRow(token)).toBeUndefined();
    expect((await c.me(token)).statusCode).toBe(401);
  });

  it('disabled between approval and redemption: no token', async () => {
    const person = await createTestUser(handle, { role: 'listener', name: 'Off Before Token' });
    const code = await c.newCode('tagave on late');
    expect((await c.claim(person, code.user_code)).statusCode).toBe(200);
    await c.freshen(person);
    expect((await c.approve(person, code.user_code)).statusCode).toBe(200);
    await changeUser(sql, owner.userId, person.userId, { disabled: true });
    const res = await c.poll(code.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
    expect(res.json()).not.toHaveProperty('access_token');
    expect(await sql`select 1 from auth_sessions where user_id = ${person.userId}`).toHaveLength(0);
  });

  it('a person turned off after approving cannot redeem even if the code survives', async () => {
    const person = await createTestUser(handle, { role: 'listener', name: 'Raced' });
    const code = await c.newCode();
    expect((await c.claim(person, code.user_code)).statusCode).toBe(200);
    await c.freshen(person);
    expect((await c.approve(person, code.user_code)).statusCode).toBe(200);
    // the account goes off without the sign-out sweep (a race)
    await sql`update users set disabled_at = now() where id = ${person.userId}`;
    const res = await c.poll(code.device_code);
    expect(res.statusCode).not.toBe(200);
    expect(res.json()).not.toHaveProperty('access_token');
    expect(await sql`select 1 from auth_sessions where user_id = ${person.userId} and client_kind = 'terminal'`).toHaveLength(0);
  });

  describe('revocation ends the codes too', () => {
    const NEW_PASSWORD = 'another twelve+';
    const approved = async (person: TestUser) => {
      const code = await c.newCode('tagave on approved');
      expect((await c.claim(person, code.user_code)).statusCode).toBe(200);
      await c.freshen(person);
      expect((await c.approve(person, code.user_code)).statusCode).toBe(200);
      return code;
    };
    const reset = (person: TestUser) =>
      handle.auth.api.setPasswordAndSignIn({ body: { userId: person.userId, password: NEW_PASSWORD, clearSecondFactors: false }, headers: new Headers() });
    const changePassword = (person: TestUser, revokeOtherSessions: boolean) =>
      app.inject({
        method: 'POST', url: '/api/auth/change-password', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: person.cookie },
        payload: { currentPassword: person.password, newPassword: NEW_PASSWORD, revokeOtherSessions },
      });
    const revokeOthers = (person: TestUser) =>
      app.inject({ method: 'POST', url: '/api/auth/revoke-other-sessions', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: person.cookie }, payload: {} });
    const refused = async (person: TestUser, deviceCode: string) => {
      const res = await c.poll(deviceCode);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toBe('invalid_grant');
      expect(res.json()).not.toHaveProperty('access_token');
      expect(await sql`select 1 from auth_sessions where user_id = ${person.userId} and client_name is not null`).toHaveLength(0);
    };
    const audited = (person: TestUser) => sql<Array<{ actor_user_id: string; subject_id: string; payload: object }>>`
      select actor_user_id, subject_id, payload from audit_log
       where action = 'device_session.revoked' and payload->>'clientName' = ${`tagave of ${person.userId}`}`;

    it.each(['a set-password link', 'a password change that signs out others', 'sign out other sessions'])('%s: an approved code gives no token, and the terminal signed out is audited once', async (how) => {
      const person = await createTestUser(handle, { role: 'listener', name: 'Recovering' });
      const id = (await sessionRow(await c.signInTerminal(person, `tagave of ${person.userId}`)))!.id;
      const code = await approved(person);
      if (how === 'a set-password link') await reset(person);
      else {
        const res = how === 'sign out other sessions' ? await revokeOthers(person) : await changePassword(person, true);
        expect(res.statusCode, res.body).toBe(200);
      }
      await refused(person, code.device_code);
      expect(await audited(person)).toEqual([{ actor_user_id: person.userId, subject_id: id, payload: { clientName: `tagave of ${person.userId}`, current: false } }]);
      // the person's own browser is signed in
      expect(await sql`select 1 from auth_sessions where user_id = ${person.userId} and client_kind = 'browser'`).toHaveLength(1);
    });

    it('a password change that keeps other devices, or a wrong password, leaves codes and terminals alone', async () => {
      const person = await createTestUser(handle, { role: 'listener', name: 'Keeping' });
      const token = await c.signInTerminal(person, 'tagave on kept');
      const code = await approved(person);
      const wrong = await app.inject({
        method: 'POST', url: '/api/auth/change-password', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: person.cookie },
        payload: { currentPassword: 'not the password', newPassword: NEW_PASSWORD, revokeOtherSessions: true },
      });
      expect(wrong.statusCode).toBe(400);
      expect((await changePassword(person, false)).statusCode).toBe(200);
      expect((await c.poll(code.device_code)).statusCode).toBe(200);
      expect((await c.me(token)).statusCode).toBe(200);
    });

    it('turning a person off audits each terminal, by the owner who did it', async () => {
      const person = await createTestUser(handle, { role: 'listener', name: 'Audited Off' });
      const id = (await sessionRow(await c.signInTerminal(person, `tagave of ${person.userId}`)))!.id;
      await changeUser(sql, owner.userId, person.userId, { disabled: true });
      expect(await audited(person)).toEqual([{ actor_user_id: owner.userId, subject_id: id, payload: { clientName: `tagave of ${person.userId}`, current: false } }]);
    });

    // the exchange has taken the code; the revocation runs whole before its session exists, or just after
    it.each([
      ['a set-password link', 'before'], ['a set-password link', 'after'],
      ['a password change', 'before'], ['a password change', 'after'],
      ['off and on again', 'before'], ['off and on again', 'after'],
    ] as const)('an exchange in flight does not survive %s (%s its session is made)', async (how, when) => {
      const person = await createTestUser(handle, { role: 'listener', name: 'In Flight' });
      const code = await approved(person);
      const revoke = async () => {
        if (how === 'a set-password link') await reset(person);
        else if (how === 'a password change') expect((await changePassword(person, true)).statusCode).toBe(200);
        else {
          await changeUser(sql, owner.userId, person.userId, { disabled: true });
          await changeUser(sql, owner.userId, person.userId, { disabled: false });
        }
      };
      const adapter = (await handle.auth.$context).internalAdapter;
      const create = adapter.createSession.bind(adapter);
      let made = '';
      const spy = vi.spyOn(adapter, 'createSession').mockImplementationOnce(async (...args) => {
        if (when === 'before') await revoke();
        const session = await create(...args);
        made = session.id;
        if (when === 'after') await revoke();
        return session;
      });
      try {
        await refused(person, code.device_code);
      } finally {
        spy.mockRestore();
      }
      expect(made).not.toBe('');
      expect(await sql`select 1 from auth_sessions where id = ${made}`).toHaveLength(0);
    });
  });

  it('audit: an approval and a denial each write a row naming the code', async () => {
    const auditor = await createTestUser(handle, { role: 'listener', name: 'Auditor' });
    const yes = await c.newCode('tagave on yes');
    const no = await c.newCode('tagave on no');
    const [yesRow] = await sql<Array<{ id: string }>>`select id from auth_device_codes where device_code = ${rowToken(yes.device_code)}`;
    const [noRow] = await sql<Array<{ id: string }>>`select id from auth_device_codes where device_code = ${rowToken(no.device_code)}`;
    expect((await c.claim(auditor, yes.user_code)).statusCode).toBe(200);
    expect((await c.claim(auditor, no.user_code)).statusCode).toBe(200);
    await c.freshen(auditor);
    expect((await c.approve(auditor, yes.user_code)).statusCode).toBe(200);
    expect((await c.deny(auditor, no.user_code)).statusCode).toBe(200);
    const rows = await sql<Array<{ action: string; subject_type: string; subject_id: string; payload: { clientName?: string } }>>`
      select action, subject_type, subject_id, payload from audit_log
       where actor_user_id = ${auditor.userId} and action like 'device_auth.%' order by at`;
    expect(rows).toEqual([
      { action: 'device_auth.approved', subject_type: 'device_code', subject_id: yesRow!.id, payload: { clientName: 'tagave on yes' } },
      { action: 'device_auth.denied', subject_type: 'device_code', subject_id: noRow!.id, payload: { clientName: 'tagave on no' } },
    ]);
  });

  describe('terminals never pass step-up by being new', () => {
    const putSetting = (token: string) =>
      app.inject({ method: 'PUT', url: '/api/v1/settings/similar-artists', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: { enabled: false } });

    it('a new terminal session has no verification and is refused; an explicit re-verification counts', async () => {
      const token = await c.signInTerminal(owner, 'tagave on new');
      const session = await sessionRow(token);
      expect(await lastVerifiedAt(sql, session!.id)).toBeNull();
      const refused = await putSetting(token);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().title).toBe(WEB_STEP_UP_TITLE);

      const at = new Date();
      await sql`insert into auth_step_ups (session_id, user_id, method, verified_at) values (${session!.id}, ${owner.userId}, 'password', ${at})`;
      expect((await lastVerifiedAt(sql, session!.id))!.getTime()).toBe(at.getTime());
      const ok = await putSetting(token);
      expect(ok.statusCode, ok.body).toBe(200);
    });

    it('a browser sign-in still counts as a verification', async () => {
      // a new sign-in with no re-verification on record
      const fresh = await createTestUser(handle, { role: 'listener', name: 'Just Signed In' });
      const [row] = await sql<Array<{ id: string; created_at: Date }>>`
        select id, created_at from auth_sessions where user_id = ${fresh.userId} and client_kind = 'browser'`;
      expect((await lastVerifiedAt(sql, row!.id))!.getTime()).toBe(row!.created_at.getTime());
    });
  });

  describe('approve and deny over a real socket', () => {
    const post = (path: string, headers: Record<string, string>, userCode: string) =>
      raw(port, 'POST', path, { origin: TEST_PUBLIC_URL, ...headers }, { userCode });

    it('a dot-segment, doubled-slash or encoded-dot path is 400 and approves nothing', async () => {
      const code = await c.newCode();
      expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
      // a path that only looks like /api/auth is not one (404 from routing, not the auth guard)
      expect((await post('/api/authx/./device/approve', { cookie: owner.cookie }, code.user_code)).status).toBe(404);
      for (const path of [
        '/api/auth/./device/approve',
        '/api/auth/x/../device/approve',
        '/api/auth//device/approve',
        '/api/auth/%2e/device/approve',
        '/api/x/../auth/device/approve',
      ]) {
        const res = await post(path, { cookie: owner.cookie }, code.user_code);
        expect(res.status, path).toBe(400);
      }
      const [row] = await sql<Array<{ id: string; status: string }>>`select id, status from auth_device_codes where device_code = ${rowToken(code.device_code)}`;
      expect(row!.status).toBe('pending');
      expect(await sql`select 1 from audit_log where subject_id = ${row!.id}`).toHaveLength(0);
    });

    it('a terminal bearer reaches only get-session and sign-out on /api/auth', async () => {
      const token = await c.signInTerminal(owner, 'tagave on narrow');
      const bearer = { authorization: `Bearer ${token}` };
      const code = await c.newCode();
      const refused: Array<[string, string, object | undefined]> = [
        ['GET', '/api/auth/passkey/generate-register-options', undefined],
        ['POST', '/api/auth/passkey/verify-registration', { response: {} }],
        ['POST', '/api/auth/passkey/delete-passkey', { id: 'x' }],
        ['POST', '/api/auth/two-factor/enable', { password: 'x' }],
        ['POST', '/api/auth/change-password', { currentPassword: 'x', newPassword: 'y'.repeat(12) }],
        ['POST', '/api/auth/update-user', { name: 'Taken Over' }],
        ['POST', '/api/auth/revoke-other-sessions', {}],
        ['GET', '/api/auth/list-sessions', undefined],
        ['GET', `/api/auth/device?user_code=${code.user_code}`, undefined],
      ];
      for (const [method, path, body] of refused) {
        const res = await raw(port, method, path, { origin: TEST_PUBLIC_URL, ...bearer }, body);
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      // the code was not claimed, the name not changed
      const [row] = await sql<Array<{ user_id: string | null }>>`select user_id from auth_device_codes where device_code = ${rowToken(code.device_code)}`;
      expect(row!.user_id).toBeNull();
      const [person] = await sql<Array<{ display_name: string }>>`select display_name from users where id = ${owner.userId}`;
      expect(person!.display_name).toBe('Ada Owner');

      const session = await raw(port, 'GET', '/api/auth/get-session', bearer);
      expect(session.status).toBe(200);
      expect(JSON.parse(session.body).user).toMatchObject({ id: owner.userId });

      const out = await raw(port, 'POST', '/api/auth/sign-out', { origin: TEST_PUBLIC_URL, ...bearer }, {});
      expect(out.status, out.body).toBe(200);
      expect(await sql`select 1 from auth_sessions where token = ${rowToken(token)}`).toHaveLength(0);
    });

    it('a bearer that is not exactly `Bearer <token>` is 400 everywhere, before Better Auth reads it', async () => {
      const token = await c.signInTerminal(owner, 'tagave on padded');
      const line = (v: string | Buffer) => Buffer.concat([Buffer.from('Authorization: '), Buffer.isBuffer(v) ? v : Buffer.from(v, 'latin1')]);
      const variants: Array<[string, Buffer[]]> = [
        ['trailing 0xA0', [line(Buffer.concat([Buffer.from(`Bearer ${token}`), Buffer.from([0xa0])]))]],
        ['tab after the scheme', [line(`Bearer\t${token}`)]],
        ['lower case, two spaces', [line(`bearer  ${token}`)]],
        ['two spaces', [line(`Bearer  ${token}`)]],
        ['sent twice', [line(`Bearer ${token}`), line(`Bearer ${token}`)]],
      ];
      for (const [name, lines] of variants) {
        for (const path of ['/api/auth/passkey/generate-register-options', '/api/v1/auth/me']) {
          const res = await rawBytes(port, path, lines);
          expect(res.status, `${name} ${path}`).toBe(400);
        }
        // with a cookie as well: 400, and no cookie issued
        for (const path of ['/api/auth/get-session', '/api/v1/auth/me']) {
          const res = await rawBytes(port, path, [...lines, Buffer.from(`Cookie: ${owner.cookie}`)]);
          expect(res.status, `${name} + cookie ${path}`).toBe(400);
          expect(res.setCookie, `${name} + cookie ${path}`).toEqual([]);
        }
      }
      // Node drops a leading tab before the value: what reaches the gate is the exact form, gated as such
      const leadingTab = [line(`\tBearer ${token}`)];
      expect((await rawBytes(port, '/api/auth/passkey/generate-register-options', leadingTab)).status).toBe(403);
      expect((await rawBytes(port, '/api/v1/auth/me', leadingTab)).status).toBe(200);

      // another scheme (a proxy's HTTP Basic sign-in) passes everywhere; Better Auth never sees it
      const basic = line('Basic dXNlcjpwdw==');
      const anon = await raw(port, 'GET', '/api/auth/get-session', { authorization: 'Basic dXNlcjpwdw==' });
      expect(anon.status).toBe(200);
      expect(JSON.parse(anon.body)).toBeNull();
      const withCookie = await raw(port, 'GET', '/api/auth/get-session', { authorization: 'Basic dXNlcjpwdw==', cookie: owner.cookie });
      expect(withCookie.status).toBe(200);
      expect(JSON.parse(withCookie.body).user).toMatchObject({ id: owner.userId });
      expect((await rawBytes(port, '/api/v1/auth/me', [basic])).status).toBe(401);
      expect((await rawBytes(port, '/api/v1/auth/me', [basic, Buffer.from(`Cookie: ${owner.cookie}`)])).status).toBe(200);

      // the exact form still works, the scheme in any case (RFC 7235)
      for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
        expect((await rawBytes(port, '/api/auth/get-session', [line(`${scheme} ${token}`)])).status, scheme).toBe(200);
        expect((await rawBytes(port, '/api/v1/auth/me', [line(`${scheme} ${token}`)])).status, scheme).toBe(200);
      }
    });

    it('anonymous → 401; stale → 403 Step-up required; a terminal bearer → 403; fresh → ok', async () => {
      const code = await c.newCode();
      expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);

      expect((await post('/api/auth/device/approve', {}, code.user_code)).status).toBe(401);

      const stale = await createTestUser(handle, { role: 'listener', name: 'Stale Socket' });
      await sql`update auth_sessions set created_at = now() - interval '10 minutes' where user_id = ${stale.userId}`;
      const staleCode = await c.newCode();
      expect((await c.claim(stale, staleCode.user_code)).statusCode).toBe(200);
      const staleRes = await post('/api/auth/device/approve', { cookie: stale.cookie }, staleCode.user_code);
      expect(staleRes.status).toBe(403);
      expect(JSON.parse(staleRes.body)).toMatchObject({ status: 403, title: WEB_STEP_UP_TITLE });

      const terminal = await c.signInTerminal(owner, 'tagave on bearer');
      const viaBearer = await post('/api/auth/device/approve', { authorization: `Bearer ${terminal}` }, code.user_code);
      expect(viaBearer.status).toBe(403);
      const viaBoth = await post('/api/auth/device/approve', { cookie: owner.cookie, authorization: `Bearer ${terminal}` }, code.user_code);
      expect(viaBoth.status).toBe(400);
      const [pending] = await sql<Array<{ status: string }>>`select status from auth_device_codes where device_code = ${rowToken(code.device_code)}`;
      expect(pending!.status).toBe('pending');

      await c.freshen(owner);
      const ok = await post('/api/auth/device/approve', { cookie: owner.cookie }, code.user_code);
      expect(ok.status, ok.body).toBe(200);
      const [approved] = await sql<Array<{ status: string }>>`select status from auth_device_codes where device_code = ${rowToken(code.device_code)}`;
      expect(approved!.status).toBe('approved');
    });
  });
});

describe.skipIf(!url)('device-code sign-in with the rate limiter on (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let sql: postgres.Sql;
  let owner: TestUser;
  const savedEnv: Record<string, string | undefined> = {};
  const c = client(() => app, () => sql);

  beforeAll(async () => {
    for (const [k, v] of Object.entries(PLAYER_ENV)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    handle = createAuth({
      env: readAuthEnv({ APP_SECRET: TEST_APP_SECRET, PUBLIC_URL: TEST_PUBLIC_URL }),
      databaseUrl: db.url,
      rateLimit: true,
      maxConnections: 4,
    });
    sql = handle.sql;
    app = await buildAuthApp(handle);
    owner = await createTestUser(handle, { role: 'owner', name: 'Limited Owner' });
  }, 60_000);

  beforeEach(() => {
    resetDeviceDecisionLimits();
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it('code issue: three per ten seconds per address', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await c.requestCode({ client_id: 'tagave-cli' }, '10.1.0.1')).statusCode).toBe(200);
    }
    expect((await c.requestCode({ client_id: 'tagave-cli' }, '10.1.0.1')).statusCode).toBe(429);
    // another address is not held up
    expect((await c.requestCode({ client_id: 'tagave-cli' }, '10.1.0.2')).statusCode).toBe(200);
  });

  it('approve and deny: ten decisions per person, from any address', async () => {
    const person = await createTestUser(handle, { role: 'listener', name: 'Decider' });
    await c.freshen(person);
    for (let i = 0; i < DEVICE_DECISIONS_PER_PERSON; i++) {
      const ip = `10.2.0.${i + 1}`;
      const res = i % 2 === 0 ? await c.approve(person, 'NOSUCHCD', ip) : await c.deny(person, 'NOSUCHCD', ip);
      expect(res.statusCode, `try ${i + 1}`).toBe(400);
    }
    expect((await c.approve(person, 'NOSUCHCD', '10.2.1.1')).statusCode).toBe(429);
    expect((await c.deny(person, 'NOSUCHCD', '10.2.1.2')).statusCode).toBe(429);
    // someone else is not held up
    expect((await c.deny(owner, 'NOSUCHCD', '10.2.1.3')).statusCode).toBe(400);
  });

  it('a stale approval (403) does not use up a try', async () => {
    const stale = await createTestUser(handle, { role: 'listener', name: 'Stale Decider' });
    await sql`update auth_sessions set created_at = now() - interval '10 minutes' where user_id = ${stale.userId}`;
    for (let i = 0; i < DEVICE_DECISIONS_PER_PERSON + 2; i++) {
      const res = await c.approve(stale, 'NOSUCHCD', `10.3.0.${i + 1}`);
      expect(res.statusCode, `try ${i + 1}`).toBe(403);
    }
    await c.freshen(stale);
    expect((await c.approve(stale, 'NOSUCHCD', '10.3.1.1')).statusCode).toBe(400);
  });

  it('faster than the interval: slow_down', async () => {
    const code = await c.newCode();
    expect((await c.poll(code.device_code)).json().error).toBe('authorization_pending');
    expect((await c.poll(code.device_code)).json().error).toBe('slow_down');
  });

  it('polling every 5 s for the whole 10 minutes is never limited, and ends with the token', async () => {
    const code = await c.newCode('tagave on patient');
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    let polls = 0;
    for (let t = 0; t <= 590_000; t += 5_000) {
      vi.setSystemTime(start + t);
      const res = await c.poll(code.device_code);
      polls++;
      expect(res.statusCode, `poll at ${t / 1000}s`).toBe(400);
      expect(res.json().error, `poll at ${t / 1000}s`).toBe('authorization_pending');
    }
    expect(polls).toBe(119);

    vi.setSystemTime(start + 592_000);
    expect((await c.claim(owner, code.user_code)).statusCode).toBe(200);
    const [session] = await sql<Array<{ id: string }>>`
      select id from auth_sessions where user_id = ${owner.userId} and client_kind = 'browser' order by created_at limit 1`;
    // the owner re-verifies just now (fake clock)
    await sql`insert into auth_step_ups (session_id, user_id, method, verified_at) values (${session!.id}, ${owner.userId}, 'password', ${new Date()})
              on conflict (session_id) do update set verified_at = excluded.verified_at`;
    const ok = await c.approve(owner, code.user_code);
    expect(ok.statusCode, ok.body).toBe(200);

    vi.setSystemTime(start + 595_000);
    const res = await c.poll(code.device_code);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().access_token).toEqual(expect.any(String));
  }, 120_000);
});
