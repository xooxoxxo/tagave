/**
 * The opt-in updater from the app's side: step-up (fresh sign-in or a
 * re-verification within five minutes, enforced by the server), the owner
 * routes that talk to a (fake) updater with signed calls, the internal
 * versions route the updater calls back, and Repair: the owner starts it
 * (no step-up) and the updater reports how it ended, each an audit entry
 * with fixed codes.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from '@tagave/auth';
import { SIGNATURE_HEADER, SignatureVerifier, TIME_HEADER, signRequest } from '@tagave/updater/token';
import {
  TEST_APP_SECRET,
  TEST_PUBLIC_URL,
  buildAuthApp,
  cookieHeader,
  cookieJar,
  createScratchDb,
  migrateAll,
  testAuth,
  totpFromUri,
} from '../../testkit/authApp.js';
import { readBuildInfo } from '@tagave/core';
import type { UpdateRun } from '@tagave/shared';
import type { RepairCause, RepairStatus } from '@tagave/shared/updater';
import { REPAIR_CAUSES, REPAIR_STATUSES } from '@tagave/db';
import { initDb } from '../../db.js';
import { createUpdaterInternalRoutes, createUpdaterRoutes, runSettled } from './updater.js';
import { resetStepUpFailures } from './stepUp.js';
import { createTestUser } from '../../testkit/users.js';

const url = process.env.TEST_DATABASE_URL;
const EMAIL = 'owner@example.com';
const PASSWORD = 'correct horse battery';

type Jar = Record<string, string>;

describe.skipIf(!url)('updater routes and step-up (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let app: FastifyInstance;
  let fake: Server;
  let received: Array<{ method: string; path: string; body: string; verified: boolean }> = [];
  let jar: Jar;
  /** The stand-in answers POST /v1/update the way an updater replacing itself does. */
  let restarting = false;
  let busy = false;
  let refuseRelease = false;
  /** The run GET /v1/status reports. */
  let statusRun: Partial<UpdateRun> | null = null;

  const json = (j: Jar = jar) => ({ origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: cookieHeader(j) });
  const get = (path: string, j: Jar = jar) => app.inject({ method: 'GET', url: path, headers: { cookie: cookieHeader(j) } });
  const post = (path: string, payload: unknown, j: Jar = jar) => app.inject({ method: 'POST', url: path, headers: json(j), payload: payload as object });
  const signedPost = (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    return app.inject({ method: 'POST', url: path, headers: { ...signRequest(TEST_APP_SECRET, 'POST', path, text), 'content-type': 'application/json' }, payload: text });
  };
  const repairAudit = () => handle.sql<Array<{ action: string; actor_user_id: string | null; library_id: string | null; payload: unknown }>>`
    select action, actor_user_id, library_id, payload from audit_log where action like 'updater.repair%' order by at`;
  const age = (minutes: number) => handle.sql`update auth_sessions set created_at = now() - make_interval(mins => ${minutes})`;

  beforeAll(async () => {
    process.env.ALLOW_INSECURE_HTTP = 'true';
    process.env.APP_SECRET = TEST_APP_SECRET;
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    await initDb(db.url);
    handle = testAuth(db.url);

    // A stand-in updater: checks the app's signature like the real one.
    const verifier = new SignatureVerifier(TEST_APP_SECRET);
    fake = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        // The release's signed files, as the release page publishes them.
        const asset = /^\/v([^/]+)\/(release-manifest\.json(?:\.sig)?)$/.exec(req.url ?? '');
        if (asset) {
          if (asset[1] === '0.9.9') { res.writeHead(404).end('Not Found'); return; }
          res.writeHead(200).end(asset[2]!.endsWith('.sig') ? `sig of ${asset[1]}\n` : `{"version":"${asset[1]}"}\n`);
          return;
        }
        if (refuseRelease && req.method === 'POST') {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'the release manifest does not match its signature: it was changed after tagave signed it (key 0123456789abcdef). Nothing was changed.', check: 'signature' }));
          return;
        }
        const h = (n: string) => req.headers[n] as string | undefined;
        const verified = verifier.verify({ method: req.method!, path: req.url!, body, time: h(TIME_HEADER), signature: h(SIGNATURE_HEADER) }).ok;
        received.push({ method: req.method!, path: req.url!, body, verified });
        if (!verified) { res.writeHead(401).end('{"error":"bad signature"}'); return; }
        if (restarting && req.method === 'POST') {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'the updater is restarting itself on version 0.8.0; try again in a minute', selfReplace: { expectedVersion: '0.8.0', fromVersion: '0.7.0', runId: 'r0', since: new Date().toISOString() } }));
          return;
        }
        if (busy && req.method === 'POST') {
          res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"an update is already running"}');
          return;
        }
        res.writeHead(req.method === 'POST' ? 202 : 200, { 'content-type': 'application/json' });
        res.end(req.url === '/v1/repair'
          ? JSON.stringify({ run: { kind: 'repair', id: 'p1', trigger: 'owner', status: 'running' } })
          : req.method === 'POST'
          ? JSON.stringify({ run: { id: 'r1', from: '0.7.0', target: JSON.parse(body).version, status: 'running' } })
          : JSON.stringify({ version: '0.7.0', configuredVersion: '0.7.0', role: 'all', services: ['postgres', 'app'], run: statusRun }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    process.env.TAGAVE_UPDATER_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    process.env.TAGAVE_RELEASE_ASSETS_URL = process.env.TAGAVE_UPDATER_URL;

    app = await buildAuthApp(handle, async (instance) => {
      await instance.register(createUpdaterRoutes, { prefix: '/api/v1' });
    }, async (root) => {
      await root.register(createUpdaterInternalRoutes, { prefix: '/api/v1' });
    });
    const setup = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      headers: { origin: TEST_PUBLIC_URL },
      payload: { email: EMAIL, password: PASSWORD, displayName: 'Owner', contactString: EMAIL },
    });
    expect(setup.statusCode).toBe(201);
  });

  beforeEach(async () => {
    received = [];
    restarting = false;
    busy = false;
    refuseRelease = false;
    statusRun = null;
    resetStepUpFailures();
    await handle.sql`delete from audit_log where action like 'updater.repair%'`;
    const res = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json' }, payload: { email: EMAIL, password: PASSWORD } });
    jar = cookieJar(res.headers['set-cookie']);
  });

  afterAll(async () => {
    delete process.env.TAGAVE_UPDATER_URL;
    delete process.env.TAGAVE_RELEASE_ASSETS_URL;
    await app?.close();
    await handle?.close();
    await new Promise((r) => fake?.close(r));
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  it('shows the updater as installed and reachable, through a signed call', async () => {
    const res = await get('/api/v1/updater');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ installed: true, reachable: true, updater: { configuredVersion: '0.7.0' } });
    expect(received).toEqual([{ method: 'GET', path: '/v1/status', body: '', verified: true }]);
  });

  it('marks a run settled once it succeeded and the app runs its target, for every browser', async () => {
    const app_ = readBuildInfo().version;
    expect((await get('/api/v1/updater')).json()).toMatchObject({ runSettled: false });
    statusRun = { id: 'r9', from: '0.0.1', target: app_, status: 'succeeded' };
    expect((await get('/api/v1/updater')).json()).toMatchObject({ runSettled: true, updater: { run: { id: 'r9' } } });
    for (const status of ['failed', 'rolled_back', 'rollback_failed', 'interrupted', 'running'] as const) {
      statusRun = { id: 'r9', from: '0.0.1', target: app_, status };
      expect((await get('/api/v1/updater')).json()).toMatchObject({ runSettled: false });
    }
    // succeeded, but the app does not run the target (yet, or it went back)
    statusRun = { id: 'r9', from: app_, target: '99.0.0', status: 'succeeded' };
    expect((await get('/api/v1/updater')).json()).toMatchObject({ runSettled: false });
  });

  it('counts a fresh sign-in as a strong verification', async () => {
    const status = (await get('/api/v1/auth/step-up')).json();
    expect(status).toMatchObject({ fresh: true, methods: ['password'] });
    const res = await post('/api/v1/updater/update', { version: '0.8.0' });
    expect(res.statusCode).toBe(202);
    expect(received.at(-1)).toMatchObject({ method: 'POST', path: '/v1/update', verified: true });
    expect(JSON.parse(received.at(-1)!.body)).toEqual({ version: '0.8.0', manifest: '{"version":"0.8.0"}\n', signature: 'sig of 0.8.0\n' });
  });

  it('passes on the updater refusing the signed manifest, and a release without one', async () => {
    refuseRelease = true;
    const refused = await post('/api/v1/updater/update', { version: '0.8.0' });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ title: 'Release refused', detail: expect.stringMatching(/changed after tagave signed it/) });
    refuseRelease = false;
    const missing = await post('/api/v1/updater/update', { version: '0.9.9' });
    expect(missing.statusCode).toBe(502);
    expect(missing.json().detail).toMatch(/signed manifest of 0\.9\.9 could not be downloaded.*publishes no signed manifest. Nothing was changed\./);
  });

  it('refuses to start an update on a sign-in older than five minutes, until the owner re-verifies', async () => {
    await age(6);
    expect((await get('/api/v1/auth/step-up')).json()).toMatchObject({ fresh: false });
    const refused = await post('/api/v1/updater/update', { version: '0.8.0' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().title).toBe('Step-up required');
    expect(received).toHaveLength(0);

    expect((await post('/api/v1/auth/step-up/password', { password: 'wrong wrong wrong' })).statusCode).toBe(401);
    expect((await post('/api/v1/updater/update', { version: '0.8.0' })).statusCode).toBe(403);

    const ok = await post('/api/v1/auth/step-up/password', { password: PASSWORD });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ fresh: true });
    expect((await post('/api/v1/updater/update', { version: '0.8.0' })).statusCode).toBe(202);

    // the re-verification also goes stale after five minutes
    await handle.sql`update auth_step_ups set verified_at = now() - interval '6 minutes'`;
    expect((await post('/api/v1/updater/update', { version: '0.8.0' })).statusCode).toBe(403);
  });

  it('pauses re-verification after five wrong answers', async () => {
    await age(6);
    for (let i = 0; i < 5; i++) expect((await post('/api/v1/auth/step-up/password', { password: `wrong ${i} wrong wrong` })).statusCode).toBe(401);
    expect((await post('/api/v1/auth/step-up/password', { password: PASSWORD })).statusCode).toBe(429);
  });

  it('passes the updater restarting itself on as a 409 the page can tell apart', async () => {
    restarting = true;
    const res = await post('/api/v1/updater/update', { version: '0.8.0' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ status: 409, title: 'Updater restarting', detail: 'the updater is restarting itself on version 0.8.0; try again in a minute' });
    restarting = false;
    busy = true;
    const other = await post('/api/v1/updater/update', { version: '0.8.0' });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ title: 'Conflict', detail: 'an update is already running' });
  });

  it('validates the version before anything else', async () => {
    expect((await post('/api/v1/updater/update', { version: 'latest' })).statusCode).toBe(400);
    expect(received).toHaveLength(0);
  });

  it('hides the internal routes from proxied or public requests, before any signature check', async () => {
    const routes: Array<['GET' | 'POST', string, unknown]> = [
      ['GET', '/api/v1/internal/updater/versions', undefined],
      ['POST', '/api/v1/internal/updater/repair', { status: 'repaired', cause: null }],
    ];
    for (const [method, path, body] of routes) {
      const text = body === undefined ? '' : JSON.stringify(body);
      const signed = { ...signRequest(TEST_APP_SECRET, method, path, text), ...(text ? { 'content-type': 'application/json' } : {}) };
      const send = (extra: { headers?: Record<string, string>; remoteAddress?: string }) =>
        app.inject({ method, url: path, headers: { ...signed, ...extra.headers }, ...(text ? { payload: text } : {}), ...(extra.remoteAddress ? { remoteAddress: extra.remoteAddress } : {}) });
      const proxied = await send({ headers: { 'x-forwarded-for': '203.0.113.7' } });
      expect(proxied.statusCode, `${method} ${path} proxied`).toBe(404);
      expect((await send({ headers: { 'cf-connecting-ip': '203.0.113.7' } })).statusCode, `${method} ${path} cf`).toBe(404);
      expect((await send({ headers: { 'x-forwarded-proto': 'https' } })).statusCode, `${method} ${path} proto only`).toBe(404);
      expect((await send({ headers: { 'x-real-ip': '203.0.113.7' } })).statusCode, `${method} ${path} real-ip only`).toBe(404);
      expect((await send({ remoteAddress: '203.0.113.7' })).statusCode, `${method} ${path} public`).toBe(404);
      // unsigned and public: still 404, not 401
      expect((await app.inject({ method, url: path, remoteAddress: '203.0.113.7' })).statusCode).toBe(404);
    }
  });

  it('still answers a direct private request with a valid signature', async () => {
    const path = '/api/v1/internal/updater/versions';
    const res = await app.inject({ method: 'GET', url: path, remoteAddress: '172.18.0.5', headers: signRequest(TEST_APP_SECRET, 'GET', path) });
    expect(res.statusCode).toBe(200);
  });

  it('answers the updater on the internal route only with its signature', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/internal/updater/versions' })).statusCode).toBe(401);
    const path = '/api/v1/internal/updater/versions';
    const res = await app.inject({ method: 'GET', url: path, headers: signRequest(TEST_APP_SECRET, 'GET', path) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ app: expect.any(String), workers: [] });
    const wrong = await app.inject({ method: 'GET', url: path, headers: signRequest('0'.repeat(64), 'GET', path) });
    expect(wrong.statusCode).toBe(401);
  });

  it('owner starts a repair (202), a listener gets 403', async () => {
    const res = await post('/api/v1/updater/repair', {});
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ run: { kind: 'repair', id: 'p1', status: 'running' } });
    expect(received).toEqual([{ method: 'POST', path: '/v1/repair', body: '', verified: true }]);

    const listener = await createTestUser(handle, { role: 'listener' });
    const refused = await app.inject({ method: 'POST', url: '/api/v1/updater/repair', headers: { origin: TEST_PUBLIC_URL, 'content-type': 'application/json', cookie: listener.cookie }, payload: {} });
    expect(refused.statusCode).toBe(403);
    expect(received).toHaveLength(1);
  });

  it('no step-up is asked', async () => {
    await age(6);
    expect((await get('/api/v1/auth/step-up')).json()).toMatchObject({ fresh: false });
    expect((await post('/api/v1/updater/repair', {})).statusCode).toBe(202);
    expect(received.at(-1)).toMatchObject({ method: 'POST', path: '/v1/repair', verified: true });
  });

  it('passes on the updater being busy or restarting as /updater/update does', async () => {
    busy = true;
    const other = await post('/api/v1/updater/repair', {});
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ title: 'Conflict', detail: 'an update is already running' });
    busy = false;
    restarting = true;
    const self = await post('/api/v1/updater/repair', {});
    expect(self.statusCode).toBe(409);
    expect(self.json()).toMatchObject({ title: 'Updater restarting' });
    // a refused start is not a repair
    expect(await repairAudit()).toEqual([]);
  });

  it('the start and the end write fixed audit entries', async () => {
    const [owner] = await handle.sql<Array<{ id: string }>>`select id from users where email = ${EMAIL}`;
    expect((await post('/api/v1/updater/repair', {})).statusCode).toBe(202);
    const path = '/api/v1/internal/updater/repair';
    expect((await app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/json' }, payload: { status: 'repaired', cause: null } })).statusCode).toBe(401);
    expect((await signedPost(path, { status: 'waiting', cause: 'music_unreachable' })).statusCode).toBe(200);
    expect((await signedPost(path, { status: 'repaired', cause: null })).statusCode).toBe(200);
    expect(await repairAudit()).toEqual([
      { action: 'updater.repair.start', actor_user_id: owner!.id, library_id: null, payload: {} },
      { action: 'updater.repair', actor_user_id: null, library_id: null, payload: { status: 'waiting', cause: 'music_unreachable' } },
      { action: 'updater.repair', actor_user_id: null, library_id: null, payload: { status: 'repaired', cause: null } },
    ]);
  });

  it('host text in cause is refused (400)', async () => {
    const path = '/api/v1/internal/updater/repair';
    for (const body of [
      { status: 'failed', cause: 'mount.nfs: 192.0.2.10:/music timed out' },
      { status: 'running', cause: null },
      { status: 'failed: disk /srv/tagave full', cause: 'disk_full' },
      { status: 'failed' },
      {},
    ]) expect((await signedPost(path, body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(await repairAudit()).toEqual([]);
  });

  it('with the authenticator app on, re-verifies with a code and no longer with the password', async () => {
    const enable = await post('/api/auth/two-factor/enable', { password: PASSWORD });
    const totpUri = enable.json().totpURI as string;
    const verify = await post('/api/auth/two-factor/verify-totp', { code: totpFromUri(totpUri) });
    jar = cookieJar(verify.headers['set-cookie'], jar);
    await age(6);
    expect((await get('/api/v1/auth/step-up')).json()).toMatchObject({ fresh: false, methods: ['totp'] });
    expect((await post('/api/v1/auth/step-up/password', { password: PASSWORD })).statusCode).toBe(400);
    expect((await post('/api/v1/auth/step-up/totp', { code: '000000' === totpFromUri(totpUri) ? '111111' : '000000' })).statusCode).toBe(401);
    expect((await post('/api/v1/auth/step-up/totp', { code: totpFromUri(totpUri) })).statusCode).toBe(200);
    expect((await post('/api/v1/updater/update', { version: '0.8.0' })).statusCode).toBe(202);
  });
});

describe('runSettled', () => {
  const run = (status: UpdateRun['status'], target = '0.10.1') => ({ id: 'r1', from: '0.10.0', target, status }) as UpdateRun;
  it('settles a success on the version the app runs, nothing else', () => {
    expect(runSettled(run('succeeded'), '0.10.1')).toBe(true);
    expect(runSettled(run('succeeded'), '0.10.0')).toBe(false);
    expect(runSettled(run('succeeded', '0.10.1'), '0.11.0')).toBe(false);
    for (const s of ['running', 'failed', 'rolled_back', 'rollback_failed', 'interrupted'] as const) expect(runSettled(run(s), '0.10.1')).toBe(false);
    expect(runSettled(null, '0.10.1')).toBe(false);
  });
});

describe('updater routes without the updater', () => {
  it('report it as not installed', async () => {
    const { updaterUrl } = await import('./updater.js');
    expect(updaterUrl({})).toBeNull();
    expect(updaterUrl({ TAGAVE_UPDATER_URL: 'http://updater:8080/' })).toBe('http://updater:8080');
  });
});

describe('repair audit codes', () => {
  // shared exports the unions as types only: a Record over each union fails
  // the typecheck when a key is missing or extra, and the test compares keys
  const STATUSES = { running: true, repaired: true, waiting: true, needs_you: true, failed: true } satisfies Record<RepairStatus, true>;
  const CAUSES = {
    music_unreachable: true, music_unmounted: true, not_in_fstab: true, stuck_stop: true, crash_loop: true, disk_full: true, oom: true,
    port_conflict: true, app_unhealthy: true, db_recovering: true, docker_unresponsive: true, migration_refused: true, missing: true,
  } satisfies Record<RepairCause, true>;
  const typed: { statuses: readonly RepairStatus[]; causes: readonly RepairCause[] } = { statuses: REPAIR_STATUSES, causes: REPAIR_CAUSES };

  it('copy the shared unions: every end status (running is no end) and every cause', () => {
    expect([...typed.statuses].sort()).toEqual(Object.keys(STATUSES).filter((s) => s !== 'running').sort());
    expect([...typed.causes].sort()).toEqual(Object.keys(CAUSES).sort());
  });
});
