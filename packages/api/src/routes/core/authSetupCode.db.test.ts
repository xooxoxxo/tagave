/**
 * The setup code: a fresh install reached through a proxy, or from a public
 * address, needs the code from the server log (or `tagave-doctor
 * setup-code`) before it creates the owner. A direct private client sets up
 * as before.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from '@tagave/auth';
import { clearSetupCode, ensureSetupCode, readSetupCode } from '@tagave/core/setup-code';
import { TEST_PUBLIC_URL, buildAuthApp, createScratchDb, migrateAll, testAuth } from '../../testkit/authApp.js';
import { setGatewayLookup } from '../../lib/setupCode.js';

/** Docker's default gateway in these tests (the real one is read from /proc). */
const GATEWAY = '172.18.0.1';

const url = process.env.TEST_DATABASE_URL;

const owner = {
  email: 'code-owner@example.com',
  password: 'twelve chars+',
  displayName: 'Code Owner',
  contactString: 'code-owner@example.com',
};

const PROXIED = { origin: TEST_PUBLIC_URL, 'x-forwarded-for': '203.0.113.7' };

describe.skipIf(!url)('setup code (integration)', () => {
  let admin: postgres.Sql;
  let cacheDir: string;
  let savedCacheDir: string | undefined;
  const dbs: string[] = [];
  const handles: AuthHandle[] = [];
  const apps: FastifyInstance[] = [];

  async function freshApp(): Promise<{ app: FastifyInstance; sql: postgres.Sql }> {
    const db = await createScratchDb(url!, admin);
    dbs.push(db.name);
    await migrateAll(db.url);
    const handle = testAuth(db.url);
    handles.push(handle);
    const app = await buildAuthApp(handle);
    apps.push(app);
    return { app, sql: handle.sql };
  }

  const setup = (app: FastifyInstance, remoteAddress: string, headers: Record<string, string>, body: object = owner) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/setup', remoteAddress, headers, payload: body });

  beforeAll(async () => {
    process.env.ALLOW_INSECURE_HTTP = 'true';
    savedCacheDir = process.env.CACHE_DIR;
    cacheDir = await mkdtemp(join(tmpdir(), 'tagave-setup-code-db-'));
    process.env.CACHE_DIR = cacheDir;
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    setGatewayLookup(() => [GATEWAY]);
  });

  afterAll(async () => {
    for (const app of apps) await app.close();
    for (const h of handles) await h.close();
    for (const name of dbs) await admin.unsafe(`drop database if exists ${name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
    setGatewayLookup();
    if (savedCacheDir === undefined) delete process.env.CACHE_DIR;
    else process.env.CACHE_DIR = savedCacheDir;
    await rm(cacheDir, { recursive: true, force: true });
  });

  it('refuses a proxied setup without the code with 403', async () => {
    const { app, sql } = await freshApp();
    await ensureSetupCode(cacheDir);
    const res = await setup(app, '127.0.0.1', PROXIED);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ title: 'Setup code required', detail: 'Enter the setup code' });
    expect(await sql`select count(*)::int as n from users`).toEqual([{ n: 0 }]);
  });

  it('creates the owner through a proxy with the right code, then removes the code file', async () => {
    const { app, sql } = await freshApp();
    const code = await ensureSetupCode(cacheDir);
    const typed = `${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`;
    const res = await setup(app, '127.0.0.2', PROXIED, { ...owner, setupCode: typed });
    expect(res.statusCode).toBe(201);
    expect(await sql`select count(*)::int as n from users`).toEqual([{ n: 1 }]);
    expect(await readSetupCode(cacheDir)).toBeNull();
  });

  it('asks a proxy that sends only X-Forwarded-Proto or X-Real-IP for the code (private PUBLIC_URL, private peer)', async () => {
    const { app, sql } = await freshApp();
    await ensureSetupCode(cacheDir);
    const proto = await setup(app, '172.18.0.9', { origin: TEST_PUBLIC_URL, 'x-forwarded-proto': 'https' });
    expect(proto.statusCode).toBe(403);
    expect(proto.json()).toMatchObject({ title: 'Setup code required' });
    const realIp = await setup(app, '172.18.0.9', { origin: TEST_PUBLIC_URL, 'x-real-ip': '203.0.113.7' });
    expect(realIp.statusCode).toBe(403);
    const required = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', remoteAddress: '172.18.0.9', headers: { 'x-forwarded-proto': 'https' } });
    expect(required.json()).toEqual({ setupRequired: true, setupCodeRequired: true });
    expect(await sql`select count(*)::int as n from users`).toEqual([{ n: 0 }]);
  });

  it('answers 409 (not 403) to a second proxied setup once an owner exists', async () => {
    const { app } = await freshApp();
    const code = await ensureSetupCode(cacheDir);
    expect((await setup(app, '127.0.0.5', PROXIED, { ...owner, setupCode: code })).statusCode).toBe(201);
    const second = await setup(app, '127.0.0.6', PROXIED, { ...owner, email: 'late@example.com', setupCode: code });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ title: 'Conflict' });
    // and no code is written again for an install that already has an owner
    expect(await readSetupCode(cacheDir)).toBeNull();
  });

  it('lets a direct private client set up without a code, as before', async () => {
    const { app } = await freshApp();
    await ensureSetupCode(cacheDir);
    const res = await setup(app, '192.168.1.20', { origin: TEST_PUBLIC_URL });
    expect(res.statusCode).toBe(201);
  });

  it('asks a client arriving from Docker\'s gateway for the code (Docker Desktop, rootless, IPv6)', async () => {
    const { app, sql } = await freshApp();
    await ensureSetupCode(cacheDir);
    const required = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', remoteAddress: GATEWAY });
    expect(required.json()).toEqual({ setupRequired: true, setupCodeRequired: true });
    const res = await setup(app, GATEWAY, { origin: TEST_PUBLIC_URL });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ title: 'Setup code required' });
    expect(await sql`select count(*)::int as n from users`).toEqual([{ n: 0 }]);
  });

  it('asks every non-loopback client for the code when the gateway cannot be read', async () => {
    const { app } = await freshApp();
    setGatewayLookup(() => null);
    try {
      const lan = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', remoteAddress: '192.168.1.20' });
      expect(lan.json()).toEqual({ setupRequired: true, setupCodeRequired: true });
      const local = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', remoteAddress: '127.0.0.1' });
      expect(local.json()).toEqual({ setupRequired: true, setupCodeRequired: false });
    } finally {
      setGatewayLookup(() => [GATEWAY]);
    }
  });

  it('answers the 11th wrong code within 15 minutes from one address with 429', async () => {
    const { app, sql } = await freshApp();
    await ensureSetupCode(cacheDir);
    const from = '10.9.9.9';
    for (let i = 0; i < 10; i++) {
      const res = await setup(app, from, PROXIED, { ...owner, setupCode: 'WRONG-CODE' });
      expect(res.statusCode).toBe(403);
    }
    const eleventh = await setup(app, from, PROXIED, { ...owner, setupCode: 'WRONG-CODE' });
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.headers['retry-after']).toBeDefined();
    expect(await sql`select count(*)::int as n from users`).toEqual([{ n: 0 }]);
  });

  it('reports setupCodeRequired on setup-required', async () => {
    const { app } = await freshApp();
    const proxied = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', headers: { 'x-forwarded-for': '203.0.113.7' } });
    expect(proxied.json()).toEqual({ setupRequired: true, setupCodeRequired: true });
    const direct = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', remoteAddress: '192.168.1.20' });
    expect(direct.json()).toEqual({ setupRequired: true, setupCodeRequired: false });
  });

  it('writes a new code when the file is gone while no owner exists', async () => {
    const { app } = await freshApp();
    await ensureSetupCode(cacheDir);
    await clearSetupCode(cacheDir);
    const required = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required', headers: { 'x-forwarded-for': '203.0.113.7' } });
    expect(required.json()).toEqual({ setupRequired: true, setupCodeRequired: true });
    const code = await readSetupCode(cacheDir);
    expect(code).not.toBeNull();
    const res = await setup(app, '127.0.0.3', PROXIED, { ...owner, setupCode: code! });
    expect(res.statusCode).toBe(201);
  });

  it('a setup that finds no code writes one (and still refuses this try)', async () => {
    const { app } = await freshApp();
    await clearSetupCode(cacheDir);
    const res = await setup(app, '127.0.0.4', PROXIED, { ...owner, setupCode: 'ABCD-EFGH' });
    expect(res.statusCode).toBe(403);
    expect(await readSetupCode(cacheDir)).not.toBeNull();
  });
});
