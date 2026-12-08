/**
 * Settings › Remote access from the app's side, against a stand-in updater
 * that checks the app's signatures: owner only; Turn on and Turn off need a
 * step-up re-proved in this session (R5); a new address needs a sign-in and a
 * re-verification that work there (R2); the token reaches the updater and
 * nothing else (no response, no log line); confirm needs a new browser
 * sign-in at the return address; an old updater (404) and one that
 * does not answer are told apart (R11); without the updater the view comes
 * from the environment.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { createAuth, readAuthEnv, stepUpMethods, type AuthHandle } from '@tagave/auth';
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
  startedAt: '2026-12-06T10:00:00.000Z', finishedAt: null, steps: [], log: [], reason: null, leftChanged: false, confirmBy: null, ...over,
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
  /** The addresses of the compose service `tunnel`, as the confirm route looks them up. */
  let tunnelAddresses: () => Promise<string[]>;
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
      await instance.register(createTunnelRoutes, { prefix: '/api/v1', tunnelAddresses: () => tunnelAddresses() });
    }, undefined, { logger: { level: 'trace', stream, serializers: { req: requestSerializer } } });
    const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { origin: TEST_PUBLIC_URL }, payload: { email: EMAIL, password: PASSWORD, displayName: 'Owner', contactString: EMAIL } });
    expect(setup.statusCode).toBe(201);
    const [owner] = await handle.sql<Array<{ id: string }>>`select id from users where email = ${EMAIL}`;
    ownerId = owner!.id;
  });

  beforeEach(async () => {
    received = [];
    refuse = null;
    tunnelAddresses = async () => [];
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
    // no choice for the player's port: left out to the updater too
    expect((await post('enable', { publicUrl: 'https://music.example.com' })).statusCode).toBe(202);
    expect(JSON.parse(posts()[1]!.body)).toEqual({ publicUrl: 'https://music.example.com' });
    // an empty token is refused, not taken as none (R3: the page leaves it out)
    expect((await post('enable', { publicUrl: 'https://music.example.com', token: '', playerLocalOnly: false })).json()).toMatchObject({ status: 400, field: 'token' });
    expect(posts()).toHaveLength(2);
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
    expect((await post('enable', { publicUrl: 'https://music.example.com', playerLocalOnly: 'yes' })).json()).toMatchObject({ status: 400, field: 'playerLocalOnly' });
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
    expect(res.json()).toMatchObject({ status: 422, title: 'Release refused', detail: expect.stringMatching(/[^.]\. Nothing was changed\.$/) });
    expect(posts()).toEqual([]);
  });

  it('turn off asks for no manifest', async () => {
    await reprove();
    modulesView = { version: '0.9.2', verified: false, problem: 'the signed manifest of 0.9.2 is not here yet' };
    tunnelBody = { ...tunnelBody, on: true, publicUrl: 'https://music.example.com' };
    expect((await post('disable', { publicUrl: 'http://192.168.1.10:3100', deleteToken: false })).statusCode).toBe(202);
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

  describe('moving to another address', () => {
    const dropPassword = () => handle.sql`delete from auth_accounts where user_id = ${ownerId} and provider_id = 'credential'`;
    const addPasskey = (rpId: string | null = 'localhost') => handle.sql`
      insert into auth_passkeys (public_key, user_id, credential_id, device_type, rp_id) values ('k', ${ownerId}, ${randomUUID()}, 'singleDevice', ${rpId})`;
    const addApp = async () => {
      await handle.sql`insert into auth_two_factors (user_id, secret, backup_codes, verified) values (${ownerId}, 's', 'b', true)`;
      await handle.sql`update users set two_factor_enabled = true where id = ${ownerId}`;
    };
    const linkOidc = () => handle.sql`insert into auth_accounts (user_id, account_id, provider_id) values (${ownerId}, ${randomUUID()}, 'oidc')`;
    const on = (publicUrl: string) => post('enable', { publicUrl, token: TOKEN, playerLocalOnly: false });
    const off = (publicUrl: string) => post('disable', { publicUrl, deleteToken: false });
    const LAN = 'http://192.168.1.10:3100';
    let saved: Array<Record<string, unknown>> = [];

    beforeEach(async () => {
      saved = await handle.sql`select * from auth_accounts where user_id = ${ownerId} and provider_id = 'credential'`;
      await reprove();
    });
    afterEach(async () => {
      await handle.sql`delete from auth_accounts where user_id = ${ownerId}`;
      for (const row of saved) await handle.sql`insert into auth_accounts ${handle.sql(row as Record<string, string>)}`;
      await handle.sql`delete from auth_passkeys where user_id = ${ownerId}`;
      await handle.sql`delete from auth_two_factors where user_id = ${ownerId}`;
      await handle.sql`update users set two_factor_enabled = false where id = ${ownerId}`;
    });

    it('passkeys only: 409 at a new host name, for turn on and turn off', async () => {
      await dropPassword();
      await addPasskey();
      const res = await on('https://music.example.com');
      expect(res.json()).toMatchObject({ status: 409, title: 'Add a password first', detail: 'Your passkeys only work at localhost.' });
      expect(res.body).not.toContain(TOKEN);
      expect((await off(LAN)).json()).toMatchObject({ status: 409, title: 'Add a password first', detail: 'Your passkeys only work at localhost.' });
      expect(posts()).toEqual([]);
    });

    it('a passkey is enough while the host name stays and the address is https or localhost', async () => {
      await dropPassword();
      await addPasskey();
      expect((await on('https://localhost')).statusCode).toBe(202);
      expect((await off('http://localhost:8080')).statusCode).toBe(202);
      // one made at an earlier host name does not work here
      await handle.sql`update auth_passkeys set rp_id = 'old.example.com' where user_id = ${ownerId}`;
      expect((await on('https://localhost')).json()).toMatchObject({ status: 409, title: 'Add a password first' });
    });

    it('the same host name over plain http: passkeys do not work there', async () => {
      await dropPassword();
      await addPasskey('music.example.com');
      const url0 = handle.env.publicUrl;
      (handle.env as { publicUrl: typeof url0 }).publicUrl = { origin: 'https://music.example.com', hostname: 'music.example.com', secure: true };
      try {
        expect((await off('http://music.example.com')).json()).toMatchObject({ status: 409, title: 'Add a password first', detail: 'Passkeys do not work at http://music.example.com: it is plain http.' });
      } finally {
        (handle.env as { publicUrl: typeof url0 }).publicUrl = url0;
      }
    });

    it('a login-service link does not count, at the same host name either', async () => {
      await dropPassword();
      await linkOidc();
      for (const url of ['https://music.example.com', 'https://localhost']) {
        expect((await on(url)).json()).toMatchObject({ status: 409, title: 'Add a password first', detail: `The login service may refuse ${url}.` });
      }
      expect(posts()).toEqual([]);
    });

    it('no password, passkey or login service: the detail says only that', async () => {
      await dropPassword();
      expect((await on('https://music.example.com')).json()).toMatchObject({ status: 409, title: 'Add a password first', detail: 'You have no password.' });
    });

    it('the same address: no guard; turn off to it is refused under the field, as an origin', async () => {
      await dropPassword();
      process.env.PUBLIC_URL = TEST_PUBLIC_URL;
      for (const url of [TEST_PUBLIC_URL, 'http://LOCALHOST:3100/']) expect((await off(url)).json()).toMatchObject({ status: 400, field: 'publicUrl', detail: expect.stringMatching(/^tagave already uses that address\. .*disable-tunnel/) });
      const url0 = handle.env.publicUrl;
      (handle.env as { publicUrl: typeof url0 }).publicUrl = { origin: 'https://music.example.com', hostname: 'music.example.com', secure: true };
      try {
        expect((await off('https://music.example.com:443')).json()).toMatchObject({ status: 400, field: 'publicUrl' });
        expect((await on('https://music.example.com:443')).statusCode).toBe(202);
      } finally {
        (handle.env as { publicUrl: typeof url0 }).publicUrl = url0;
      }
    });

    it('an IPv6 return address goes through', async () => {
      expect((await off('http://[fd00::10]:3100')).statusCode).toBe(202);
      expect(JSON.parse(posts()[0]!.body)).toEqual({ publicUrl: 'http://[fd00::10]:3100', deleteToken: false });
    });

    it('a password and a passkey, no authenticator app: 409 where the passkey stops working, both ways', async () => {
      await addPasskey();
      for (const [res, target] of [[await on('https://music.example.com'), 'https://music.example.com'], [await off(LAN), LAN]] as const) {
        expect(res.json()).toMatchObject({ status: 409, title: 'Add an authenticator app first', detail: `Your passkeys do not work at ${target}, and an account with a passkey cannot confirm with its password.` });
        expect(res.body).not.toContain(TOKEN);
      }
      expect(posts()).toEqual([]);
      // the passkey still works there
      expect((await on('https://localhost')).statusCode).toBe(202);
      await addApp();
      expect((await on('https://music.example.com')).statusCode).toBe(202);
      expect((await off(LAN)).statusCode).toBe(202);
    });

    it('such an owner can sign in with the password at a plain http address, but has nothing to confirm with there', async () => {
      await addPasskey();
      const lan = createAuth({ env: readAuthEnv({ APP_SECRET: TEST_APP_SECRET, PUBLIC_URL: LAN }), databaseUrl: db.url, rateLimit: false, maxConnections: 2 });
      try {
        const res = await lan.auth.handler(new Request(`${LAN}/api/auth/sign-in/email`, { method: 'POST', headers: { origin: LAN, 'content-type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) }));
        expect(res.status).toBe(200);
        expect(res.headers.getSetCookie().some((c) => c.includes('session_token=') && !/;\s*secure/i.test(c))).toBe(true);
        expect(await stepUpMethods(lan.sql, ownerId, false)).toEqual([]);
      } finally {
        await lan.close();
      }
    });
  });

  describe('confirm (R3): a new browser sign-in at the return address, during the run', () => {
    const switchedAt = (msFromNow: number, over: Partial<TunnelRun> = {}) => {
      const at = new Date(Date.now() + msFromNow).toISOString();
      tunnelBody = {
        ...tunnelBody, on: true,
        run: run({ id: 'off1', action: 'disable', publicUrl: TEST_PUBLIC_URL, confirmBy: '2026-12-06T10:10:00.000Z', steps: [{ id: 'switch', label: 'Switch', status: 'done', startedAt: at, finishedAt: at }], ...over }),
      };
    };
    // each test's session was made in beforeEach, a moment ago
    beforeEach(() => switchedAt(-60_000));
    const again = { status: 403, title: 'Sign in again', detail: `Sign in again at ${TEST_PUBLIC_URL}` };

    it('a new browser sign-in: no step-up, the updater confirms', async () => {
      const res = await post('confirm', { runId: 'off1' });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { run: TunnelRun }).run.id).toBe('off1');
      expect(posts()).toEqual([expect.objectContaining({ path: '/v1/tunnel/confirm', body: '{"runId":"off1"}' })]);
    });

    it('a browser session from before the switch: refused, a re-verification does not change it', async () => {
      switchedAt(1000);
      expect((await post('confirm', { runId: 'off1' })).json()).toMatchObject(again);
      await reprove();
      expect((await post('confirm', { runId: 'off1' })).json()).toMatchObject(again);
      expect(posts()).toEqual([]);
    });

    it("a browser's session sent as a bearer: refused, with or without a cookie next to it", async () => {
      const token = decodeURIComponent(Object.entries(jar).find(([k]) => k.includes('session_token'))![1]);
      expect((await post('confirm', { runId: 'off1' }, { authorization: `Bearer ${token}` })).statusCode).toBe(400);
      const alone = await app.inject({ method: 'POST', url: '/api/v1/tunnel/confirm', headers: { origin: TEST_PUBLIC_URL, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: { runId: 'off1' } });
      expect(alone.statusCode).toBe(401);
      expect(posts()).toEqual([]);
    });

    it("a new terminal's session, held as a cookie: refused, re-verified too", async () => {
      await handle.sql`update auth_sessions set client_kind = 'terminal' where id = ${sessionId}`;
      expect((await post('confirm', { runId: 'off1' })).json()).toMatchObject(again);
      await reprove();
      expect((await post('confirm', { runId: 'off1' })).json()).toMatchObject(again);
      expect(posts()).toEqual([]);
    });

    it('a missing or null Origin, or another address: refused, whatever host it names', async () => {
      const bare = { host: 'localhost:3100', 'x-forwarded-host': 'localhost:3100', cookie: cookieHeader(jar), 'content-type': 'application/json' };
      for (const h of [bare, { ...bare, origin: 'null' }, { ...bare, origin: 'https://music.example.com' }]) {
        expect((await app.inject({ method: 'POST', url: '/api/v1/tunnel/confirm', headers: h, payload: { runId: 'off1' } })).json()).toMatchObject(again);
      }
      expect(posts()).toEqual([]);
    });

    // Codex r2: a sign-in through the connector that is about to stop proves nothing
    it('through the tunnel itself: refused for good, by the socket and not a forwarded address', async () => {
      const from = (remoteAddress: string, extra: Record<string, string> = {}) =>
        app.inject({ method: 'POST', url: '/api/v1/tunnel/confirm', remoteAddress, headers: headers(extra), payload: { runId: 'off1' } });
      tunnelAddresses = async () => ['172.18.0.7', 'fd00:18::7'];
      for (const peer of ['172.18.0.7', '::ffff:172.18.0.7', '::FFFF:172.18.0.7', 'FD00:18::7']) {
        const res = await from(peer, { 'x-forwarded-for': '192.168.1.5' });
        expect(res.json()).toMatchObject({ status: 403, title: 'Forbidden', detail: `${TEST_PUBLIC_URL} goes through the tunnel you are turning off. Use an address that works without it.` });
      }
      tunnelAddresses = async () => ['::ffff:172.18.0.7'];
      expect((await from('172.18.0.7')).statusCode).toBe(403);
      // Docker did not say: the page tries again
      tunnelAddresses = async () => { throw Object.assign(new Error('queryA EAI_AGAIN tunnel'), { code: 'EAI_AGAIN' }); };
      expect((await from('172.18.0.1')).json()).toMatchObject({ status: 502 });
      expect(posts()).toEqual([]);
      // no such name: cloudflared is not there
      tunnelAddresses = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND tunnel'), { code: 'ENOTFOUND' }); };
      expect((await from('172.18.0.7')).statusCode).toBe(200);
      tunnelAddresses = async () => ['172.18.0.7'];
      expect((await from('172.18.0.1', { 'x-forwarded-for': '172.18.0.7' })).statusCode).toBe(200);
    });

    it('another run, a turn-on run, or one still switching: 409', async () => {
      expect((await post('confirm', { runId: 'other' })).statusCode).toBe(409);
      switchedAt(-60_000, { id: 'on1', action: 'enable' });
      expect((await post('confirm', { runId: 'on1' })).statusCode).toBe(409);
      switchedAt(-60_000, { steps: [{ id: 'switch', label: 'Switch', status: 'running', startedAt: null, finishedAt: null }] });
      expect((await post('confirm', { runId: 'off1' })).statusCode).toBe(409);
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
      const PLAYER = { TAGAVE_PLAYER_URL: 'http://player:4533', TAGAVE_PLAYER_USER: 'admin', TAGAVE_PLAYER_PASSWORD: 'x' };
      Object.assign(process.env, PLAYER);
      await handle.sql`insert into player_users (user_id, server_key, username, password_sealed, source, phone_password, state) values
        (${ids.oidc}, 'external:old', 'oi', 'x', 'managed', true, 'active'),
        (${ids.phone}, 'bundled', 'ph', 'x', 'managed', true, 'active'),
        (${ids.pw}, 'bundled', 'pw', 'x', 'managed', false, 'active'),
        (${ids.gone}, 'bundled', 'gone', 'x', 'managed', true, 'active')`;
      await handle.sql`insert into auth_oidc_config (name, issuer, client_id, enabled, join_enabled) values ('Zitadel', 'https://auth.example.com', 'c', true, true)`;
      try {
        const view = (await get()).json() as TunnelView;
        expect(view).toMatchObject({
          updater: true, on: true, publicUrl: 'https://music.example.com', tokenSavedAt: '2026-12-06T09:00:00.000Z',
          connection: 'connected', passkeyOnlyPeople: 1, oidcOnlyPeople: 2, phonePeople: 1, oidc: true, openJoining: true, joinGroup: null, problem: null,
        });
        await handle.sql`update auth_oidc_config set join_group = 'family'`;
        expect((await get()).json()).toMatchObject({ openJoining: true, joinGroup: 'family' });
        // without the bundled player no phone app signs in here, whatever passwords are kept
        delete process.env.TAGAVE_PLAYER_URL;
        expect((await get()).json()).toMatchObject({ phonePeople: 0 });
        readyStatus = 503;
        expect((await get()).json()).toMatchObject({ connection: 'not_connected' });
        await handle.sql`update auth_oidc_config set join_enabled = false`;
        expect((await get()).json()).toMatchObject({ oidc: true, openJoining: false });
      } finally {
        for (const k of Object.keys(PLAYER)) delete process.env[k];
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
