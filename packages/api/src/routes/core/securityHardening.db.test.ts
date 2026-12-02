/**
 * Postgres integration tests for PR-B security, auth, health pool, JSONB atomicity,
 * pagination clamping, O-06 lock-free HTTP exchange, and O-16 step-up enforcement.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import type { AuthHandle } from '@tagave/auth';
import { refreshLinkTokensLocked } from '@tagave/db';
import { runDoctor } from '@tagave/doctor';

vi.mock('../../boss.js', () => ({
  getBoss: async () => ({
    send: async () => 'job',
    createQueue: async () => undefined,
  }),
}));

vi.mock('@tagave/core/scrobble', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tagave/core/scrobble')>()),
  lastfmCheckApp: async () => ({ ok: true }),
}));

const { registerApiRoutes } = await import('../../app.js');
const { initAuth } = await import('../../middleware/auth.js');
const { initDb } = await import('../../db.js');
const { BackupService } = await import('../../lib/backupService.js');
const { TEST_APP_SECRET, TEST_PUBLIC_URL, createScratchDb, migrateAll, testAuth } = await import('../../testkit/authApp.js');
const { createTestUser } = await import('../../testkit/users.js');
const { close, fakeNavidrome, listen } = await import('../../testkit/playerFakes.js');
const { ACCOUNT_SIGN_IN_LIMITED, SIGN_IN_FAILURES_PER_ACCOUNT, resetAccountSignInLimits } = await import('./betterAuth.js');
const { resetHealthCache } = await import('./health.js');
const { serverMutationLimit } = await import('../extensions/player.js');
type TestUser = Awaited<ReturnType<typeof createTestUser>>;

const adminUrl = process.env.TEST_DATABASE_URL;
const NAV_PASSWORD = 'super-secret-subsonic-pw';

describe.skipIf(!adminUrl)('PR-B security & reliability hardening (Postgres integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let sql: postgres.Sql;
  let handle: AuthHandle;
  let app: FastifyInstance;
  let backupDir = '';
  let owner: TestUser;
  let editor: TestUser;
  let libraryId = '';
  let rootId = '';
  const nav = fakeNavidrome(NAV_PASSWORD);
  let navBase = '';
  let attackerHits = 0;
  let attackerBase = '';
  const attackerServer = createServer((_req, res) => {
    attackerHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1' } }));
  });
  let savedSecret: string | undefined;
  let savedDbUrl: string | undefined;

  const call = (u: TestUser, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      headers: { cookie: u.cookie, origin: TEST_PUBLIC_URL },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });

  beforeAll(async () => {
    savedSecret = process.env['APP_SECRET'];
    savedDbUrl = process.env['DATABASE_URL'];
    process.env['APP_SECRET'] = TEST_APP_SECRET;
    delete process.env['TAGAVE_PLAYER_URL'];
    delete process.env['TAGAVE_PLAYER_USER'];
    delete process.env['TAGAVE_PLAYER_PASSWORD'];

    navBase = await listen(nav.server);
    await new Promise<void>((r) => attackerServer.listen(0, '127.0.0.1', () => r()));
    attackerBase = `http://127.0.0.1:${(attackerServer.address() as AddressInfo).port}`;

    backupDir = await mkdtemp(join(tmpdir(), 'tagave-sec-backups-'));
    await writeFile(join(backupDir, 'tagave-2026-10-01T00-00-00Z.pgdump'), 'PGDMP-secret');

    admin = postgres(adminUrl!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(adminUrl!, admin);
    process.env['DATABASE_URL'] = db.url;
    await migrateAll(db.url);
    await initDb(db.url);
    handle = testAuth(db.url);
    initAuth(handle);
    sql = postgres(db.url, { max: 4, onnotice: () => undefined });

    owner = await createTestUser(handle, { role: 'owner', password: 'owner-initial-password' });
    editor = await createTestUser(handle, { role: 'editor', password: 'editor-initial-password' });

    const [lib] = await sql<Array<{ id: string }>>`
      insert into libraries (owner_user_id, name, settings)
      values (${owner.userId}, 'SecLib', ${JSON.stringify({
        contactString: 'owner-secret@example.com',
        discogsTokenHint: '9999',
        acoustidKeyHint: '8888',
        updates: { enabled: true },
      })}::text::jsonb)
      returning id::text as id`;
    libraryId = lib!.id;

    const [root] = await sql<Array<{ id: string }>>`
      insert into scan_roots (library_id, path, display_name, validation_status, writable, probe_writable)
      values (${libraryId}, '/mnt/music', 'Music', 'ok', true, true)
      returning id::text as id`;
    rootId = root!.id;

    const backupService = new BackupService({ databaseUrl: db.url, env: { BACKUP_DIR: backupDir } });
    app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await registerApiRoutes(app, { backupService });
    await app.ready();
  });

  beforeEach(() => {
    attackerHits = 0;
    resetAccountSignInLimits();
    resetHealthCache();
    serverMutationLimit.reset();
  });

  afterAll(async () => {
    await app?.close();
    await close(nav.server).catch(() => undefined);
    await close(attackerServer).catch(() => undefined);
    await handle?.close();
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
    if (backupDir) await rm(backupDir, { recursive: true, force: true });
    if (savedSecret === undefined) delete process.env['APP_SECRET'];
    else process.env['APP_SECRET'] = savedSecret;
    if (savedDbUrl === undefined) delete process.env['DATABASE_URL'];
    else process.env['DATABASE_URL'] = savedDbUrl;
  });

  it('B-05: runDoctor reuses the passed shared sql handle without spawning extra Postgres backends', async () => {
    const before = await sql<Array<{ n: number }>>`
      select count(*)::int as n from pg_stat_activity where datname = current_database()`;
    const result = await runDoctor({ databaseUrl: db.url, sql, offline: true, probeHost: false });
    const after = await sql<Array<{ n: number }>>`
      select count(*)::int as n from pg_stat_activity where datname = current_database()`;
    expect(result.checks.find((c) => c.id === 'database')?.status).toBe('pass');
    // No 10-connection spike from opening fresh postgres() handles per check
    expect(after[0]!.n).toBeLessThanOrEqual(before[0]!.n + 2);
  });

  it('B-07: prevents Subsonic saved password exfiltration on URL swap while allowing same-URL saves', async () => {
    const save = await call(owner, 'PUT', `/libraries/${libraryId}/player/server`, {
      url: `${navBase}/`,
      username: 'admin',
      password: NAV_PASSWORD,
    });
    expect(save.statusCode, save.body).toBe(200);

    // Omitting password with the SAME normalized URL succeeds
    const sameUrl = await call(owner, 'PUT', `/libraries/${libraryId}/player/server`, {
      url: navBase,
      username: 'admin',
    });
    expect(sameUrl.statusCode, sameUrl.body).toBe(200);

    // Swapping URL to an attacker host without providing password MUST fail before contacting attacker
    const swap = await call(owner, 'PUT', `/libraries/${libraryId}/player/server`, {
      url: attackerBase,
      username: 'admin',
    });
    expect(swap.statusCode).toBe(400);
    expect(attackerHits).toBe(0);

    // Cross-origin request is refused by sameSite()
    const crossOrigin = await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/server`,
      headers: { cookie: owner.cookie, origin: 'https://evil.example' },
      payload: { url: navBase, username: 'admin', password: NAV_PASSWORD },
    });
    expect(crossOrigin.statusCode).toBe(403);
  });

  it('B-08 & B-09: enforces per-account lockout on /api/auth/change-password and legacy /api/v1/auth/login', async () => {
    // B-08: /api/auth/change-password with valid session cookie + wrong currentPassword trips 429
    for (let i = 0; i < SIGN_IN_FAILURES_PER_ACCOUNT; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: editor.cookie, origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
        payload: JSON.stringify({ currentPassword: `wrong-${i}`, newPassword: 'editor-new-password-123' }),
      });
      expect(res.statusCode, `change-password try ${i}`).toBe(400);
    }
    const cpLocked = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { cookie: editor.cookie, origin: TEST_PUBLIC_URL, 'content-type': 'application/json' },
      payload: JSON.stringify({ currentPassword: 'editor-initial-password', newPassword: 'editor-new-password-123' }),
    });
    expect(cpLocked.statusCode).toBe(429);
    expect(cpLocked.json()).toMatchObject({ code: ACCOUNT_SIGN_IN_LIMITED });

    // B-09: legacy POST /api/v1/auth/login shares accountTries lockout
    resetAccountSignInLimits();
    for (let i = 0; i < SIGN_IN_FAILURES_PER_ACCOUNT; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: TEST_PUBLIC_URL },
        payload: { email: editor.email, password: `bad-password-${i}` },
      });
      expect(res.statusCode, `legacy login try ${i}`).toBe(401);
    }
    const loginLocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: TEST_PUBLIC_URL },
      payload: { email: editor.email, password: 'editor-initial-password' },
    });
    expect(loginLocked.statusCode).toBe(429);
    expect(loginLocked.json()).toMatchObject({ code: ACCOUNT_SIGN_IN_LIMITED });
  });

  it('B-25: PATCH /:libraryId/settings masks owner-only hints for editor users', async () => {
    const asEditor = await call(editor, 'PATCH', `/libraries/${libraryId}/settings`, {
      discographyRefreshEnabled: true,
    });
    expect(asEditor.statusCode, asEditor.body).toBe(200);
    const editorBody = asEditor.json();
    expect(editorBody.contactString).toBeNull();
    expect(editorBody.discogsTokenSet).toBe(true);
    expect(editorBody.discogsTokenHint).toBeNull();
    expect(editorBody.acoustidKeySet).toBe(true);
    expect(editorBody.acoustidKeyHint).toBeNull();

    const asOwner = await call(owner, 'PATCH', `/libraries/${libraryId}/settings`, {
      discographyRefreshEnabled: false,
    });
    expect(asOwner.statusCode, asOwner.body).toBe(200);
    const ownerBody = asOwner.json();
    expect(ownerBody.contactString).toBe('owner-secret@example.com');
    expect(ownerBody.discogsTokenHint).toBe('9999');
    expect(ownerBody.acoustidKeyHint).toBe('8888');
  });

  it('B-27: atomic libraries.settings JSONB updates preserve concurrent edits to unrelated keys', async () => {
    // Seed an unrelated key in libraries.settings, then mutate player server, scrobbling, and folderLinks
    await sql`update libraries set settings = coalesce(settings, '{}'::jsonb) || '{"concurrentMarker":"keep-me"}'::jsonb where id = ${libraryId}`;

    expect((await call(owner, 'PUT', `/libraries/${libraryId}/player/scrobbling`, {
      apiKey: 'a'.repeat(32),
      secret: 'b'.repeat(32),
    })).statusCode).toBe(200);

    expect((await call(owner, 'PATCH', `/libraries/${libraryId}/scan-roots/${rootId}`, {
      folderLink: 'smb://nas.local/music/',
    })).statusCode).toBe(200);

    expect((await call(owner, 'PATCH', `/libraries/${libraryId}/settings`, {
      tagWritesEnabled: true,
    })).statusCode).toBe(200);

    const [row] = await sql<Array<{ settings: Record<string, unknown> }>>`select settings from libraries where id = ${libraryId}`;
    expect(row!.settings['concurrentMarker']).toBe('keep-me');
    expect(row!.settings['tagWritesEnabled']).toBe(true);
    expect(row!.settings['lastfmApiKey']).toBeTruthy();
    expect((row!.settings['folderLinks'] as Record<string, string>)[rootId]).toBe('smb://nas.local/music/');
  });

  it('B-29: negative and NaN limit/offset on albums, gaps, and queue clamp cleanly without 500 errors', async () => {
    for (const path of [
      `/libraries/${libraryId}/albums?limit=-5&offset=-1`,
      `/libraries/${libraryId}/albums?limit=abc&offset=xyz`,
      `/libraries/${libraryId}/gaps?limit=-10&offset=-5`,
      `/libraries/${libraryId}/gaps?limit=notanumber&offset=nan`,
      `/libraries/${libraryId}/queue?limit=-3&offset=-2`,
      `/libraries/${libraryId}/queue?limit=abc&offset=-99`,
    ]) {
      const res = await call(owner, 'GET', path);
      expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
    }
  });

  it('O-06: refreshLinkTokensLocked runs exchange() outside any DB transaction/FOR UPDATE lock and serializes concurrent refreshers', async () => {
    const linkId = randomUUID();
    const remoteUrl = 'https://remote.example';
    await sql`
      insert into mc_links (id, user_id, remote_url, manifest, client_id, scopes, sealed_tokens, state)
      values (${linkId}, ${owner.userId}, ${remoteUrl}, '{}'::jsonb, 'cid', ARRAY['collection:read']::text[], 'tok-v1', 'active')`;

    let releaseExchange!: () => void;
    let exchangeStarted!: () => void;
    const startedP = new Promise<void>((r) => { exchangeStarted = r; });
    const waitP = new Promise<void>((r) => { releaseExchange = r; });
    let exchangeCalls = 0;

    const first = refreshLinkTokensLocked(sql, { id: linkId, remoteUrl }, 'tok-v1', async () => {
      exchangeCalls++;
      exchangeStarted();
      await waitP;
      return 'tok-v2';
    });

    await startedP;

    // While exchange() is paused, there must be NO FOR UPDATE row lock blocking independent updates on mc_links!
    const independentUpdate = await sql`
      update mc_links set last_error = 'probe-ok' where id = ${linkId} returning last_error`;
    expect(independentUpdate[0]?.['last_error']).toBe('probe-ok');

    // A second concurrent refresher must wait on the lock, see tok-v2, and NOT call exchange() again
    const second = refreshLinkTokensLocked(sql, { id: linkId, remoteUrl }, 'tok-v1', async () => {
      exchangeCalls++;
      return 'tok-should-not-run';
    });

    releaseExchange();
    const [r1, r2] = await Promise.all([first, second]);
    expect(exchangeCalls).toBe(1);
    expect(r1).toEqual({ sealed: 'tok-v2', refreshed: true });
    expect(r2).toEqual({ sealed: 'tok-v2', refreshed: false });

    await sql`delete from mc_links where id = ${linkId}`;
  });

  it('O-16: requires fresh step-up on backup, deletions, scan-roots, player server/scrobbling, and updates feed endpoints', async () => {
    // Age the owner's session so step-up is stale (>5 minutes ago)
    const staleAt = new Date(Date.now() - 10 * 60 * 1000);
    await handle.sql`update auth_sessions set created_at = ${staleAt}, updated_at = ${staleAt} where user_id = ${owner.userId}`;
    await handle.sql`delete from auth_step_ups where user_id = ${owner.userId}`;

    const cases: Array<['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string, unknown?]> = [
      ['GET', '/backups/tagave-2026-10-01T00-00-00Z.pgdump/download'],
      ['DELETE', '/backups/tagave-2026-10-01T00-00-00Z.pgdump'],
      ['PUT', '/backups/settings', { enabled: false, hour: 2, keepDaily: 7, keepWeekly: 4 }],
      ['PUT', `/libraries/${libraryId}/deletions/mode`, { mode: 'trash' }],
      ['POST', `/libraries/${libraryId}/deletions/empty-trash`, {}],
      ['POST', `/libraries/${libraryId}/scan-roots`, { path: '/mnt/other', displayName: 'Other' }],
      ['PATCH', `/libraries/${libraryId}/scan-roots/${rootId}`, { displayName: 'Renamed' }],
      ['DELETE', `/libraries/${libraryId}/scan-roots/${rootId}`],
      ['PUT', `/libraries/${libraryId}/player/server`, { url: navBase, username: 'admin', password: NAV_PASSWORD }],
      ['DELETE', `/libraries/${libraryId}/player/server`],
      ['PUT', `/libraries/${libraryId}/player/scrobbling`, { apiKey: 'a'.repeat(32), secret: 'b'.repeat(32) }],
      ['DELETE', `/libraries/${libraryId}/player/scrobbling`],
      ['PUT', `/libraries/${libraryId}/updates/feed`, { enabled: false }],
    ];

    for (const [method, path, payload] of cases) {
      const res = await call(owner, method, path, payload);
      expect(res.statusCode, `${method} ${path}: ${res.body}`).toBe(403);
      expect(res.json().title, `${method} ${path}`).toBe('Step-up required');
    }
  });
});
