/**
 * Device-code sign-in (RFC 8628) for the tagave CLI: the terminal asks for a
 * code, a signed-in person with a fresh step-up approves it in the browser,
 * and the terminal's poll returns a session token. Those sessions are marked
 * `terminal`, carry the name the terminal sent, and last 365 days, sliding.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from '@tagave/auth';
import { TEST_PUBLIC_URL, buildAuthApp, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { createTestUser, type TestUser } from '../../testkit/users.js';
import { changeUser } from '../../lib/users.js';
import { STEP_UP_REQUIRED } from './stepUp.js';

const url = process.env.TEST_DATABASE_URL;

const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const DAY_MS = 24 * 60 * 60 * 1000;

const PLAYER_ENV = {
  TAGAVE_PLAYER_URL: 'http://127.0.0.1:9',
  TAGAVE_PLAYER_USER: 'admin',
  TAGAVE_PLAYER_PASSWORD: 'nav-admin-pw',
  APP_SECRET: 'test-app-secret-'.padEnd(48, 'g'),
  ALLOW_INSECURE_HTTP: 'true',
} as const;

interface CodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

describe.skipIf(!url)('device-code sign-in (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let sql: postgres.Sql;
  let owner: TestUser;
  const savedEnv: Record<string, string | undefined> = {};

  const json = { 'content-type': 'application/json' };
  const browser = (u: TestUser) => ({ ...json, origin: TEST_PUBLIC_URL, cookie: u.cookie });

  const requestCode = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/auth/device/code', headers: json, payload });
  const claim = (u: TestUser, userCode: string) =>
    app.inject({ method: 'GET', url: `/api/auth/device?user_code=${encodeURIComponent(userCode)}`, headers: { origin: TEST_PUBLIC_URL, cookie: u.cookie } });
  const approve = (u: TestUser, userCode: string) =>
    app.inject({ method: 'POST', url: '/api/auth/device/approve', headers: browser(u), payload: { userCode } });
  const deny = (u: TestUser, userCode: string) =>
    app.inject({ method: 'POST', url: '/api/auth/device/deny', headers: browser(u), payload: { userCode } });
  const poll = (deviceCode: string, clientId = 'tagave-cli') =>
    app.inject({ method: 'POST', url: '/api/auth/device/token', headers: json, payload: { grant_type: GRANT, device_code: deviceCode, client_id: clientId } });
  const me = (token: string) =>
    app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });

  async function newCode(clientName?: string): Promise<CodeResponse> {
    const res = await requestCode({ client_id: 'tagave-cli', ...(clientName !== undefined ? { client_name: clientName } : {}) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as CodeResponse;
  }

  /** code → claim → approve → token, as `u`; returns the access token. */
  async function signInTerminal(u: TestUser, clientName?: string): Promise<string> {
    const code = await newCode(clientName);
    expect((await claim(u, code.user_code)).statusCode).toBe(200);
    const ok = await approve(u, code.user_code);
    expect(ok.statusCode, ok.body).toBe(200);
    const res = await poll(code.device_code);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { access_token: string }).access_token;
  }

  const sessionRow = async (token: string) =>
    (await sql<Array<{ id: string; client_kind: string; client_name: string | null; expires_at: Date }>>`
      select id, client_kind, client_name, expires_at from auth_sessions where token = ${token}`)[0];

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
    app = await buildAuthApp(handle);
    owner = await createTestUser(handle, { role: 'owner', name: 'Ada Owner' });
  }, 60_000);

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
    const code = await newCode('tagave on studio');
    expect(code).toMatchObject({ expires_in: 600, interval: 5 });
    expect(code.verification_uri).toBe(`${TEST_PUBLIC_URL}/device`);
    expect(code.verification_uri_complete).toBe(`${TEST_PUBLIC_URL}/device?user_code=${code.user_code}`);

    // before approval the terminal waits
    const pending = await poll(code.device_code);
    expect(pending.statusCode).toBe(400);
    expect(pending.json().error).toBe('authorization_pending');

    const seen = await claim(owner, code.user_code);
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toMatchObject({ status: 'pending', client_id: 'tagave-cli', client_name: 'tagave on studio' });
    expect((await approve(owner, code.user_code)).statusCode).toBe(200);

    // the next poll comes after the interval
    await sql`update auth_device_codes set last_polled_at = now() - interval '10 seconds' where device_code = ${code.device_code}`;
    const res = await poll(code.device_code);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { access_token: string; token_type: string; expires_in: number };
    expect(body.access_token).toMatch(/\S{20,}/);
    expect(body.token_type).toBe('Bearer');
    expect(body.expires_in).toBeGreaterThan(364 * 24 * 60 * 60);
    // the token only ever travels in the body
    expect(res.headers['set-auth-token']).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();

    const who = await me(body.access_token);
    expect(who.statusCode).toBe(200);
    expect(who.json().user).toMatchObject({ id: owner.userId });

    // one use only
    const again = await poll(code.device_code);
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe('invalid_grant');
  });

  it('terminal session marked: kind, name, a year', async () => {
    const token = await signInTerminal(owner, 'tagave on studio');
    const row = await sessionRow(token);
    expect(row).toMatchObject({ client_kind: 'terminal', client_name: 'tagave on studio' });
    expect(row!.expires_at.getTime()).toBeGreaterThan(Date.now() + 364 * DAY_MS);
    // a browser sign-in stays a browser session
    const [browserRow] = await sql<Array<{ client_kind: string; client_name: string | null }>>`
      select client_kind, client_name from auth_sessions where user_id = ${owner.userId} order by created_at asc limit 1`;
    expect(browserRow).toEqual({ client_kind: 'browser', client_name: null });
  });

  it('client name: trimmed, at most 60 characters, "tagave CLI" when absent', async () => {
    const long = await sessionRow(await signInTerminal(owner, `   ${'x'.repeat(80)}   `));
    expect(long!.client_name).toBe('x'.repeat(60));
    const none = await sessionRow(await signInTerminal(owner));
    expect(none!.client_name).toBe('tagave CLI');
    const blank = await sessionRow(await signInTerminal(owner, '   '));
    expect(blank!.client_name).toBe('tagave CLI');
  });

  it('sliding expiry: a terminal session moves to a year again, at most once a day', async () => {
    const token = await signInTerminal(owner, 'slide');
    await sql`update auth_sessions set expires_at = now() + interval '200 days' where token = ${token}`;
    expect((await me(token)).statusCode).toBe(200);
    const moved = (await sessionRow(token))!.expires_at.getTime();
    expect(moved).toBeGreaterThan(Date.now() + 364 * DAY_MS);

    // within the day: left alone
    await sql`update auth_sessions set expires_at = now() + interval '364 days 12 hours' where token = ${token}`;
    const before = (await sessionRow(token))!.expires_at.getTime();
    expect((await me(token)).statusCode).toBe(200);
    expect((await sessionRow(token))!.expires_at.getTime()).toBe(before);
  });

  it('approve needs a fresh step-up', async () => {
    const stale = await createTestUser(handle, { role: 'listener', name: 'Stale' });
    await sql`update auth_sessions set created_at = now() - interval '10 minutes' where user_id = ${stale.userId}`;
    const code = await newCode('tagave on laptop');
    expect((await claim(stale, code.user_code)).statusCode).toBe(200);
    const res = await approve(stale, code.user_code);
    expect(res.statusCode).toBe(403);
    expect(res.json().title).toBe(STEP_UP_REQUIRED);
    const [row] = await sql<Array<{ status: string }>>`select status from auth_device_codes where device_code = ${code.device_code}`;
    expect(row!.status).toBe('pending');
  });

  it('approve without a session is 401', async () => {
    const code = await newCode();
    const res = await app.inject({ method: 'POST', url: '/api/auth/device/approve', headers: { ...json, origin: TEST_PUBLIC_URL }, payload: { userCode: code.user_code } });
    expect(res.statusCode).toBe(401);
  });

  it('deny: the token call answers access_denied', async () => {
    const code = await newCode('tagave on denied');
    expect((await claim(owner, code.user_code)).statusCode).toBe(200);
    expect((await deny(owner, code.user_code)).statusCode).toBe(200);
    const res = await poll(code.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('access_denied');
  });

  it('expired: after 10 minutes the token call answers expired_token', async () => {
    const code = await newCode();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const res = await poll(code.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('expired_token');
  });

  it('unknown client is 400', async () => {
    const res = await requestCode({ client_id: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_client');
  });

  it('a code cannot be bound to someone up front', async () => {
    const res = await requestCode({ client_id: 'tagave-cli', user_id: owner.userId });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
  });

  it('disabled person: their terminal session goes, the token is then 401', async () => {
    const person = await createTestUser(handle, { role: 'listener', name: 'Turned Off' });
    const token = await signInTerminal(person, 'tagave on pi');
    expect((await me(token)).statusCode).toBe(200);
    await changeUser(sql, owner.userId, person.userId, { disabled: true });
    expect(await sessionRow(token)).toBeUndefined();
    expect((await me(token)).statusCode).toBe(401);
  });

  it('audit: approvals and denials are written', async () => {
    const rows = await sql<Array<{ action: string; actor_user_id: string; payload: { clientName?: string } }>>`
      select action, actor_user_id, payload from audit_log where action like 'device_auth.%' order by at`;
    const approved = rows.filter((r) => r.action === 'device_auth.approved');
    const denied = rows.filter((r) => r.action === 'device_auth.denied');
    expect(approved.length).toBeGreaterThan(0);
    expect(denied).toHaveLength(1);
    expect(approved[0]).toMatchObject({ actor_user_id: owner.userId, payload: { clientName: 'tagave on studio' } });
    expect(denied[0]).toMatchObject({ actor_user_id: owner.userId, payload: { clientName: 'tagave on denied' } });
  });
});
