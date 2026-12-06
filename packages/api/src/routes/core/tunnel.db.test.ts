/**
 * Settings › Remote access from the app's side, against a stand-in updater
 * that checks the app's signatures: owner only; Turn on and Turn off need a
 * step-up re-proved in this session (R5); the sign-in guard refuses a new
 * host name to an owner without a password (R2); the token reaches the
 * updater and nothing else (no response, no log line); confirm needs the
 * return address as the request's origin; an old updater (404) and one that
 * does not answer are told apart (R11); without the updater the view comes
 * from the environment.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from '@tagave/auth';
import type { TunnelRun, TunnelView, UpdaterTunnel } from '@tagave/shared/tunnel';
import { SignatureVerifier, SIGNATURE_HEADER, TIME_HEADER } from '@tagave/updater/token';
import { TEST_APP_SECRET, TEST_PUBLIC_URL, buildAuthApp, cookieHeader, cookieJar, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { initDb } from '../../db.js';
import { requestSerializer } from '../../lib/logRedact.js';
import { createTunnelRoutes } from './tunnel.js';
import { resetStepUpFailures } from './stepUp.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery';
/** A token shaped like Cloudflare's; it must reach the updater and nowhere else. */
const TOKEN = `eyJhIjoiTUNTECRET${'Q'.repeat(30)}tunnelSecretTail`;
const PASTED = `sudo cloudflared service install ${TOKEN}\r\n`;

const run = (over: Partial<TunnelRun> = {}): TunnelRun => ({
  id: 't1', kind: 'tunnel', action: 'enable', publicUrl: 'https://music.example.com', status: 'running',
  startedAt: '2026-12-06T10:00:00.000Z', finishedAt: null, steps: [], log: [], reason: null, confirmBy: null, ...over,
});

describe.skipIf(!url)('tunnel routes (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let fake: Server;
  let base: string;
  let jar: Record<string, string>;
  let sessionId: string;
  let ownerId: string;
  const logs: string[] = [];
  let received: Array<{ method: string; path: string; body: string }> = [];
  /** What the stand-in answers at GET /v1/tunnel. */
  let tunnelStatus = 200;
  let tunnelBody: UpdaterTunnel;
  let readyStatus = 200;
  let refuse: { status: number; body: Record<string, unknown> } | null = null;
  /** What the stand-in answers at GET /v1/modules (null: 404, an updater that never asks for a manifest). */
  let modulesView: { version: string; verified: boolean; problem: string | null } | null = null;
  const MANIFEST = '{"version":"0.9.2"}';
  const SIGNATURE = 'sig-0.9.2';

  const headers = (extra: Record<string, string> = {}) => ({ origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: cookieHeader(jar), ...extra });
  const get = () => app.inject({ method: 'GET', url: '/api/v1/tunnel', headers: { cookie: cookieHeader(jar) } });
  const post = (action: string, payload: unknown, extra: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `/api/v1/tunnel/${action}`, headers: headers(extra), payload: payload as object });
  /** The session re-proves (R5): an auth_step_ups row of its own. */
  const reprove = (minsAgo = 0) => handle.sql`
    insert into auth_step_ups (session_id, user_id, method, verified_at)
    values (${sessionId}, ${ownerId}, 'password', now() - make_interval(mins => ${minsAgo}))
    on conflict (session_id) do update set verified_at = excluded.verified_at`;
  const posts = () => received.filter((r) => r.method === 'POST');

  beforeAll(async () => {
    process.env.ALLOW_INSECURE_HTTP = 'true';
    process.env.APP_SECRET = TEST_APP_SECRET;
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    await initDb(db.url);
    handle = testAuth(db.url);

    const verifier = new SignatureVerifier(TEST_APP_SECRET);
    fake = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        // cloudflared's metrics port, as checkTunnel asks it (no signature)
        if (req.url === '/ready') { res.writeHead(readyStatus).end(); return; }
        // the release assets (TAGAVE_RELEASE_ASSETS_URL), no signature
        const asset = /^\/v0\.9\.2\/(release-manifest\.json(?:\.sig)?)$/.exec(req.url ?? '');
        if (asset) { res.writeHead(200).end(asset[1]!.endsWith('.sig') ? SIGNATURE : MANIFEST); return; }
        const h = (n: string) => req.headers[n] as string | undefined;
        if (!verifier.verify({ method: req.method!, path: req.url!, body, time: h(TIME_HEADER), signature: h(SIGNATURE_HEADER) }).ok) {
          res.writeHead(401).end('{"error":"bad signature"}');
          return;
        }
        received.push({ method: req.method!, path: req.url!, body });
        const send = (status: number, b: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(b));
        if (req.method === 'GET' && req.url === '/v1/tunnel') return send(tunnelStatus, tunnelStatus === 200 ? tunnelBody : { error: `answered ${tunnelStatus}` });
        if (req.method === 'GET' && req.url === '/v1/modules') return modulesView ? send(200, { ...modulesView, modules: [], run: null }) : send(404, { error: 'not found' });
        if (req.method === 'POST' && req.url === '/v1/release') {
          const b = JSON.parse(body) as { manifest: string; signature: string };
          if (!modulesView || b.manifest !== MANIFEST || b.signature !== SIGNATURE) return send(422, { error: 'not the manifest' });
          modulesView = { ...modulesView, verified: true, problem: null };
          return send(200, { ...modulesView, modules: [], run: null });
        }
        if (req.method === 'POST' && refuse) return send(refuse.status, refuse.body);
        if (req.method === 'POST' && req.url === '/v1/tunnel/enable') return send(202, { run: run() });
        if (req.method === 'POST' && req.url === '/v1/tunnel/disable') return send(202, { run: run({ action: 'disable', publicUrl: 'http://192.168.1.10:3100' }) });
        if (req.method === 'POST' && req.url === '/v1/tunnel/confirm') return send(200, { run: tunnelBody.run });
        return send(404, { error: 'not found' });
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

    const stream = new Writable({ write(chunk, _enc, done) { logs.push(String(chunk)); done(); } });
    app = await buildAuthApp(handle, async (instance) => {
      await instance.register(createTunnelRoutes, { prefix: '/api/v1' });
    }, undefined, { logger: { level: 'trace', stream, serializers: { req: requestSerializer } } });
    const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { origin: TEST_PUBLIC_URL }, payload: { email: EMAIL, password: PASSWORD, displayName: 'Owner', contactString: EMAIL } });
    expect(setup.statusCode).toBe(201);
    const [owner] = await handle.sql<Array<{ id: string }>>`select id from users where email = ${EMAIL}`;
    ownerId = owner!.id;
  });

  beforeEach(async () => {
    received = [];
    refuse = null;
    modulesView = null;
    tunnelStatus = 200;
    readyStatus = 200;
    tunnelBody = { on: false, publicUrl: 'http://localhost:3100', preTunnelUrl: null, tokenSavedAt: null, playerBind: null, playerOn: false, run: null };
    resetStepUpFailures();
    process.env.TAGAVE_UPDATER_URL = base;
    process.env.TAGAVE_RELEASE_ASSETS_URL = base;
    delete process.env.TAGAVE_TUNNEL_URL;
    process.env.PUBLIC_URL = TEST_PUBLIC_URL;
    await handle.sql`update users set role = 'owner' where id = ${ownerId}`;
    const res = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' }, payload: { email: EMAIL, password: PASSWORD } });
    jar = cookieJar(res.headers['set-cookie']);
    sessionId = ((await app.inject({ method: 'GET', url: '/api/v1/probe', headers: { cookie: cookieHeader(jar) } })).json() as { sessionId: string }).sessionId;
  });

  afterAll(async () => {
    for (const k of ['TAGAVE_UPDATER_URL', 'TAGAVE_RELEASE_ASSETS_URL', 'TAGAVE_TUNNEL_URL', 'PUBLIC_URL']) delete process.env[k];
    await app?.close();
    await handle?.close();
    await new Promise((r) => fake?.close(r));
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  it('refuses a non-owner on every route', async () => {
    await reprove();
    for (const role of ['editor', 'listener']) {
      await handle.sql`update users set role = ${role} where id = ${ownerId}`;
      expect((await get()).statusCode).toBe(403);
      expect((await post('enable', { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false })).statusCode).toBe(403);
      expect((await post('disable', { publicUrl: 'http://192.168.1.10:3100', deleteToken: false })).statusCode).toBe(403);
      expect((await post('confirm', { runId: 't1' })).statusCode).toBe(403);
    }
    expect(posts()).toEqual([]);
  });

  it('turn on: a fresh sign-in is not enough, a re-proof in this session is (R5)', async () => {
    const body = { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false };
    const fresh = await post('enable', body);
    expect(fresh.statusCode).toBe(403);
    expect(fresh.json().title).toBe('Step-up required');
    await reprove(6);
    expect((await post('enable', body)).json().title).toBe('Step-up required');
    expect((await post('disable', { publicUrl: 'http://192.168.1.10:3100', deleteToken: false })).json().title).toBe('Step-up required');
    expect(posts()).toEqual([]);
    await reprove();
    expect((await post('enable', body)).statusCode).toBe(202);
  });

  it('turn on with a password: 202 with the run, the token reaches the updater and no response or log line', async () => {
    await reprove();
    logs.length = 0;
    const res = await post('enable', { publicUrl: ' HTTPS://Music.Example.com/ ', token: PASTED, playerLocalOnly: true });
    expect(res.statusCode).toBe(202);
    expect((res.json() as { run: TunnelRun }).run.id).toBe('t1');
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.path).toBe('/v1/tunnel/enable');
    expect(JSON.parse(posts()[0]!.body)).toEqual({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true });
    expect(res.body).not.toContain(TOKEN);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('')).not.toContain(TOKEN);
    expect(logs.join('')).not.toContain('cloudflared service install');
  });

  it('a token left out is not sent: the updater keeps the saved one', async () => {
    await reprove();
    expect((await post('enable', { publicUrl: 'https://music.example.com', playerLocalOnly: false })).statusCode).toBe(202);
    expect(JSON.parse(posts()[0]!.body)).toEqual({ publicUrl: 'https://music.example.com', playerLocalOnly: false });
    // an empty token is refused, not taken as none (R3: the page leaves it out)
    expect((await post('enable', { publicUrl: 'https://music.example.com', token: '', playerLocalOnly: false })).json()).toMatchObject({ status: 400, field: 'token' });
    expect(posts()).toHaveLength(1);
  });

  it('a bad address or token: 400 naming the field, the token never echoed or logged', async () => {
    await reprove();
    logs.length = 0;
    const badToken = `x ${TOKEN.slice(0, 10)}!!${TOKEN.slice(10)}`;
    const t = await post('enable', { publicUrl: 'https://music.example.com', token: badToken, playerLocalOnly: false });
    expect(t.statusCode).toBe(400);
    expect(t.json()).toMatchObject({ status: 400, field: 'token' });
    expect(t.body).not.toContain(TOKEN.slice(10));
    const a = await post('enable', { publicUrl: 'https://x.com/tagave', token: TOKEN, playerLocalOnly: false });
    expect(a.json()).toMatchObject({ status: 400, field: 'publicUrl' });
    expect(a.body).not.toContain(TOKEN);
    const d = await post('disable', { publicUrl: 'ftp://x', deleteToken: false });
    expect(d.json()).toMatchObject({ status: 400, field: 'publicUrl' });
    expect((await post('enable', { publicUrl: 'https://music.example.com' })).json()).toMatchObject({ status: 400, field: 'playerLocalOnly' });
    expect(logs.join('')).not.toContain(TOKEN.slice(10));
    expect(posts()).toEqual([]);
  });

  // M7: an address the regex lets through but that is no host: 400 under Address, never a 500
  it('a malformed host: 400 naming publicUrl, for turn on and turn off', async () => {
    await reprove();
    for (const publicUrl of ['https://..', 'https://a..b', 'https://1.2.3.4.5', 'https://x.com:99999']) {
      const r = await post('enable', { publicUrl, token: TOKEN, playerLocalOnly: false });
      expect(r.statusCode, publicUrl).toBe(400);
      expect(r.json()).toMatchObject({ status: 400, field: 'publicUrl' });
      expect(r.body).not.toContain(TOKEN);
    }
    const d = await post('disable', { publicUrl: 'http://1.2.3.4.5', deleteToken: false });
    expect(d.statusCode).toBe(400);
    expect(d.json()).toMatchObject({ status: 400, field: 'publicUrl' });
    expect(posts()).toEqual([]);
  });

  // M1: as Settings › Modules does, the running release's signed manifest goes to an updater without one
  it('turn on hands the release manifest to an updater that has none, then turns on', async () => {
    await reprove();
    modulesView = { version: '0.9.2', verified: false, problem: 'the signed manifest of 0.9.2 is not here yet' };
    const res = await post('enable', { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false });
    expect(res.statusCode).toBe(202);
    expect(received.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /v1/modules', 'POST /v1/release', 'POST /v1/tunnel/enable']);
    expect(received[1]!.body).not.toContain(TOKEN);
  });

  it('turn on with a manifest that cannot be brought: 422, nothing started', async () => {
    await reprove();
    modulesView = { version: '9.9.9', verified: false, problem: 'the signed manifest of 9.9.9 is not here yet' };
    const res = await post('enable', { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false });
    expect(res.json()).toMatchObject({ status: 422, title: 'Release refused' });
    expect(posts()).toEqual([]);
  });

  it('turn off asks for no manifest', async () => {
    await reprove();
    modulesView = { version: '0.9.2', verified: false, problem: 'the signed manifest of 0.9.2 is not here yet' };
    tunnelBody = { ...tunnelBody, on: true, publicUrl: 'https://music.example.com' };
    expect((await post('disable', { publicUrl: 'http://localhost:3100', deleteToken: false })).statusCode).toBe(202);
    expect(received.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /v1/tunnel/disable']);
  });

  it("passes the updater's refusals on: busy 409, its 400 with the field, 422 manifest", async () => {
    await reprove();
    const body = { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false };
    refuse = { status: 409, body: { error: 'an update is running' } };
    expect((await post('enable', body)).json()).toMatchObject({ status: 409, detail: 'an update is running' });
    refuse = { status: 400, body: { error: 'Paste the tunnel token or the install command from Cloudflare', field: 'token' } };
    const r400 = await post('enable', body);
    expect(r400.json()).toMatchObject({ status: 400, field: 'token' });
    expect(r400.body).not.toContain(TOKEN);
    refuse = { status: 422, body: { error: 'no signed release pins cloudflared' } };
    expect((await post('enable', body)).json()).toMatchObject({ status: 422, title: 'Release refused' });
  });

  describe('the sign-in guard (R2)', () => {
    const dropPassword = () => handle.sql`delete from auth_accounts where user_id = ${ownerId} and provider_id = 'credential'`;
    let saved: Array<Record<string, unknown>> = [];

    beforeEach(async () => {
      saved = await handle.sql`select * from auth_accounts where user_id = ${ownerId} and provider_id = 'credential'`;
      await reprove();
    });
    const restore = async () => {
      await handle.sql`delete from auth_accounts where user_id = ${ownerId}`;
      for (const row of saved) await handle.sql`insert into auth_accounts ${handle.sql(row as Record<string, string>)}`;
    };

    it('an owner with passkeys only: 409 at a new host name, for turn on and turn off', async () => {
      await dropPassword();
      try {
        const on = await post('enable', { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false });
        expect(on.statusCode).toBe(409);
        expect(on.json()).toMatchObject({ title: 'Add a password first', detail: 'Your passkeys only work at localhost.' });
        expect(on.body).not.toContain(TOKEN);
        const off = await post('disable', { publicUrl: 'http://192.168.1.10:3100', deleteToken: false });
        expect(off.json()).toMatchObject({ status: 409, title: 'Add a password first' });
        expect(posts()).toEqual([]);
      } finally {
        await restore();
      }
    });

    it('a login-service link does not count', async () => {
      await dropPassword();
      await handle.sql`insert into auth_accounts (user_id, account_id, provider_id) values (${ownerId}, ${randomUUID()}, 'oidc')`;
      try {
        expect((await post('enable', { publicUrl: 'https://music.example.com', playerLocalOnly: false })).json()).toMatchObject({ status: 409, title: 'Add a password first' });
      } finally {
        await restore();
      }
    });

    it('no guard at the same host name', async () => {
      await dropPassword();
      try {
        expect((await post('enable', { publicUrl: 'https://localhost', token: TOKEN, playerLocalOnly: false })).statusCode).toBe(202);
        expect((await post('disable', { publicUrl: 'http://localhost:3100', deleteToken: true })).statusCode).toBe(202);
        expect(JSON.parse(posts()[1]!.body)).toEqual({ publicUrl: 'http://localhost:3100', deleteToken: true });
      } finally {
        await restore();
      }
    });
  });

  describe('confirm (R3)', () => {
    beforeEach(() => {
      tunnelBody = { ...tunnelBody, on: true, run: run({ id: 'off1', action: 'disable', publicUrl: TEST_PUBLIC_URL, confirmBy: '2026-12-06T10:10:00.000Z' }) };
    });

    it('from the return address: no step-up, the updater confirms', async () => {
      const res = await post('confirm', { runId: 'off1' });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { run: TunnelRun }).run.id).toBe('off1');
      expect(posts()).toEqual([expect.objectContaining({ path: '/v1/tunnel/confirm', body: '{"runId":"off1"}' })]);
    });

    it('without an Origin header: the host and protocol the app sees', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/tunnel/confirm', headers: { host: 'localhost:3100', cookie: cookieHeader(jar), 'content-type': 'application/json' }, payload: { runId: 'off1' } });
      expect(res.statusCode).toBe(200);
    });

    it('from another address: refused, nothing confirmed', async () => {
      tunnelBody = { ...tunnelBody, run: run({ id: 'off1', action: 'disable', publicUrl: 'http://192.168.1.10:3100' }) };
      const res = await post('confirm', { runId: 'off1' });
      expect(res.statusCode).toBe(403);
      expect(res.json().detail).toContain('http://192.168.1.10:3100');
      expect(posts()).toEqual([]);
    });

    it('another run, or a turn-on run: 409', async () => {
      expect((await post('confirm', { runId: 'other' })).statusCode).toBe(409);
      tunnelBody = { ...tunnelBody, run: run({ id: 'on1', action: 'enable', publicUrl: TEST_PUBLIC_URL }) };
      expect((await post('confirm', { runId: 'on1' })).statusCode).toBe(409);
      expect((await post('confirm', {})).statusCode).toBe(400);
      expect(posts()).toEqual([]);
    });

    it("the updater's 409 (still switching) reaches the page", async () => {
      refuse = { status: 409, body: { error: 'that run is not waiting for a sign-in' } };
      expect((await post('confirm', { runId: 'off1' })).json()).toMatchObject({ status: 409, detail: 'that run is not waiting for a sign-in' });
    });
  });

  describe('the view', () => {
    it('with the updater: its tunnel, the connection, and who is affected', async () => {
      process.env.PUBLIC_URL = 'https://music.example.com';
      process.env.TAGAVE_TUNNEL_URL = base;
      tunnelBody = { ...tunnelBody, on: true, publicUrl: 'https://music.example.com', tokenSavedAt: '2026-12-06T09:00:00.000Z' };
      const ids = { passkey: randomUUID(), oidc: randomUUID(), both: randomUUID(), pw: randomUUID(), gone: randomUUID(), phone: randomUUID() };
      await handle.sql`insert into users (id, email, role) values
        (${ids.passkey}, 'pk@example.com', 'listener'), (${ids.oidc}, 'oi@example.com', 'listener'),
        (${ids.both}, 'both@example.com', 'listener'), (${ids.pw}, 'pw@example.com', 'listener'),
        (${ids.gone}, 'gone@example.com', 'listener'), (${ids.phone}, 'ph@example.com', 'listener')`;
      await handle.sql`update users set disabled_at = now() where id = ${ids.gone}`;
      for (const id of [ids.passkey, ids.both, ids.gone, ownerId]) {
        await handle.sql`insert into auth_passkeys (public_key, user_id, credential_id, device_type) values ('k', ${id}, ${randomUUID()}, 'singleDevice')`;
      }
      for (const id of [ids.oidc, ids.both]) await handle.sql`insert into auth_accounts (user_id, account_id, provider_id) values (${id}, ${randomUUID()}, 'oidc')`;
      for (const id of [ids.pw, ids.phone]) await handle.sql`insert into auth_accounts (user_id, account_id, provider_id, password) values (${id}, ${randomUUID()}, 'credential', 'hash')`;
      await handle.sql`insert into player_users (user_id, server_key, username, password_sealed, source, phone_password, state) values
        (${ids.phone}, 'bundled', 'ph', 'x', 'managed', true, 'active'),
        (${ids.pw}, 'bundled', 'pw', 'x', 'managed', false, 'active'),
        (${ids.gone}, 'bundled', 'gone', 'x', 'managed', true, 'active')`;
      await handle.sql`insert into auth_oidc_config (name, issuer, client_id, enabled, join_enabled) values ('Zitadel', 'https://auth.example.com', 'c', true, true)`;
      try {
        const view = (await get()).json() as TunnelView;
        expect(view).toMatchObject({
          updater: true, on: true, publicUrl: 'https://music.example.com', tokenSavedAt: '2026-12-06T09:00:00.000Z',
          connection: 'connected', passkeyOnlyPeople: 1, oidcOnlyPeople: 2, phonePeople: 1, oidc: true, openJoining: true, problem: null,
        });
        readyStatus = 503;
        expect((await get()).json()).toMatchObject({ connection: 'not_connected' });
        await handle.sql`update auth_oidc_config set join_enabled = false`;
        expect((await get()).json()).toMatchObject({ oidc: true, openJoining: false });
      } finally {
        await handle.sql`delete from auth_oidc_config`;
        await handle.sql`delete from users where id in ${handle.sql(Object.values(ids))}`;
        await handle.sql`delete from auth_passkeys where user_id = ${ownerId}`;
      }
    });

    it('a tunnel that is off: connection off', async () => {
      expect((await get()).json()).toMatchObject({ updater: true, connection: 'off', passkeyOnlyPeople: 0, oidcOnlyPeople: 0, phonePeople: 0, oidc: false, openJoining: false });
    });

    it('without the updater: on and the address from the environment', async () => {
      delete process.env.TAGAVE_UPDATER_URL;
      expect((await get()).json()).toMatchObject({ updater: false, on: false, publicUrl: TEST_PUBLIC_URL });
      process.env.TAGAVE_TUNNEL_URL = 'http://tunnel:2000';
      process.env.PUBLIC_URL = 'https://music.example.com';
      expect((await get()).json()).toMatchObject({ updater: false, on: true, publicUrl: 'https://music.example.com' });
      await reprove();
      const res = await post('enable', { publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: false });
      expect(res.statusCode).toBe(409);
      expect(res.body).not.toContain(TOKEN);
    });

    it("an updater older than the tunnel (404): 'old'; one that does not answer: 'unreachable' (R11)", async () => {
      tunnelStatus = 404;
      expect((await get()).json()).toMatchObject({ updater: 'old' });
      tunnelStatus = 502;
      expect((await get()).json()).toMatchObject({ updater: 'unreachable' });
      const closed = createServer();
      await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
      const port = (closed.address() as AddressInfo).port;
      await new Promise((r) => closed.close(r));
      process.env.TAGAVE_UPDATER_URL = `http://127.0.0.1:${port}`;
      const view = (await get()).json() as TunnelView;
      expect(view).toMatchObject({ updater: 'unreachable' });
      expect(view.problem).toBeTruthy();
    });
  });
});
