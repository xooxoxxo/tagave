/**
 * First-run and status endpoints: GET /auth/setup-required and
 * GET /system/checks, run against TEST_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { eq, inArray } from 'drizzle-orm';
import { libraries, scanRoots, users } from '@tagave/db';
import type { SessionUser } from '@tagave/shared/auth';
import { initDb, getDb } from '../../db.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { createAuthRoutes } from './auth.js';
import { createHealthRoutes, resetHealthCache } from './health.js';
import { createSystemRoutes, expectedWorkers } from './system.js';

describe('expectedWorkers', () => {
  it('defaults to one worker', () => {
    expect(expectedWorkers(undefined)).toBe(1);
    expect(expectedWorkers('')).toBe(1);
    expect(expectedWorkers('two')).toBe(1);
    expect(expectedWorkers('-1')).toBe(1);
    expect(expectedWorkers('1.5')).toBe(1);
  });

  it('reads a whole number, zero included', () => {
    expect(expectedWorkers('2')).toBe(2);
    expect(expectedWorkers('0')).toBe(0);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('first-run and system check routes (integration)', () => {
  let app: FastifyInstance;
  let as: SessionUser | undefined;
  const createdUsers: string[] = [];

  beforeAll(async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL!;
    process.env.DATABASE_URL = databaseUrl;
    process.env.CACHE_DIR = path.join(os.tmpdir(), `tagave-system-test-${process.pid}`);
    await initDb(databaseUrl);

    app = Fastify();
    await app.register(fastifyCookie);
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      request.user = as;
    });
    await app.register(createAuthRoutes, { prefix: '/api/v1/auth' });
    await app.register(createHealthRoutes, { prefix: '/api/v1' });
    await app.register(createSystemRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    for (const id of createdUsers) await getDb().delete(users).where(eq(users.id, id));
    await app?.close();
  });

  async function addUser(role: 'owner' | 'listener'): Promise<SessionUser> {
    const id = randomUUID();
    const email = `system-test-${id}@test.com`;
    await getDb().insert(users).values({ id, email, displayName: 'System test', passwordHash: 'x', role, createdAt: new Date() });
    createdUsers.push(id);
    return { id, email, displayName: 'System test', role, createdAt: new Date().toISOString() };
  }

  it('setup-required answers from the users table without a session', async () => {
    as = undefined;
    const before = await getDb().select({ id: users.id }).from(users).limit(1);
    const first = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ setupRequired: before.length === 0 });

    await addUser('owner');
    const second = await app.inject({ method: 'GET', url: '/api/v1/auth/setup-required' });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ setupRequired: false, setupCodeRequired: false });
  });

  it('system checks need a signed-in owner', async () => {
    as = undefined;
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/system/checks' });
    expect(anonymous.statusCode).toBe(401);

    as = await addUser('listener');
    const viewer = await app.inject({ method: 'GET', url: '/api/v1/system/checks' });
    expect(viewer.statusCode).toBe(403);
  });

  it('system checks return every doctor check with a fix for each one that did not pass', async () => {
    as = await addUser('owner');
    const res = await app.inject({ method: 'GET', url: '/api/v1/system/checks' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ok: boolean;
      checkedAt: string;
      checks: Array<{ id: string; title: string; status: string; detail: string; remediation: string | null }>;
    };
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
    const ids = body.checks.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['database', 'migrations', 'workerHeartbeat', 'scanRoots', 'cacheDir']));
    expect(body.checks.find((c) => c.id === 'database')?.status).toBe('pass');
    // Local checks only: the page must not spend provider budget.
    expect(body.checks.find((c) => c.id === 'providers')?.status).toBe('skip');
    for (const c of body.checks) {
      if (c.status === 'pass' || c.status === 'skip') expect(c.remediation).toBeNull();
      else expect(c.remediation, c.id).toMatch(/\w+/);
    }
    expect(body.ok).toBe(body.checks.every((c) => c.status !== 'fail'));
  });

  it('system checks ask the tunnel connector (Settings › Status); /health does not', async () => {
    let answer = 200;
    let asked = 0;
    const ready = http.createServer((req, res) => {
      if (req.url === '/ready') asked += 1;
      res.statusCode = req.url === '/ready' ? answer : 404;
      res.end();
    });
    await new Promise<void>((resolve) => ready.listen(0, '127.0.0.1', resolve));
    const { port } = ready.address() as AddressInfo;
    const saved = { PUBLIC_URL: process.env.PUBLIC_URL, TAGAVE_TUNNEL_URL: process.env.TAGAVE_TUNNEL_URL };
    process.env.PUBLIC_URL = 'https://music.example.com';
    process.env.TAGAVE_TUNNEL_URL = `http://127.0.0.1:${port}`;
    try {
      as = await addUser('owner');
      const tunnel = async () =>
        ((await app.inject({ method: 'GET', url: '/api/v1/system/checks' })).json() as { checks: Array<{ id: string; status: string; detail: string }> })
          .checks.find((c) => c.id === 'tunnel');
      expect(await tunnel()).toMatchObject({ status: 'pass', detail: 'Connected' });
      answer = 503;
      expect(await tunnel()).toMatchObject({ status: 'fail' });
      expect(asked).toBe(2);
      resetHealthCache();
      const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(health.statusCode).toBeLessThan(600);
      expect(asked).toBe(2);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetHealthCache();
      await new Promise<void>((resolve) => ready.close(() => resolve()));
    }
  });

  it('scopes music folders to the library asked for, in plain words', async () => {
    const owner = await addUser('owner');
    const other = await addUser('owner');
    const mine = randomUUID();
    const theirs = randomUUID();
    await getDb().insert(libraries).values([
      { id: mine, name: 'Mine', ownerUserId: owner.id, settings: {} },
      { id: theirs, name: 'Theirs', ownerUserId: other.id, settings: {} },
    ]);
    try {
      await getDb().insert(scanRoots).values([
        { libraryId: mine, path: `/mine-${mine}`, displayName: 'mine', writable: false, validationStatus: 'ok', validatedAt: new Date() },
        { libraryId: theirs, path: `/theirs-${theirs}`, displayName: 'theirs', writable: false, validationStatus: 'pending' },
      ]);

      as = owner;
      const res = await app.inject({ method: 'GET', url: `/api/v1/system/checks?libraryId=${mine}` });
      expect(res.statusCode).toBe(200);
      const checks = (res.json() as { checks: Array<{ id: string; status: string; detail: string }> }).checks;
      const folders = checks.find((c) => c.id === 'scanRoots')!;
      expect(folders).toMatchObject({ status: 'pass', detail: '1 music folder OK' });
      for (const c of checks) {
        expect(c.detail, c.id).not.toMatch(/\(s\)|--offline|not mounted on this host/);
      }

      // every library on the install is shared (0043); an unknown one is not a scope
      expect((await app.inject({ method: 'GET', url: `/api/v1/system/checks?libraryId=${theirs}` })).statusCode).toBe(200);
      const unknown = await app.inject({ method: 'GET', url: `/api/v1/system/checks?libraryId=${randomUUID()}` });
      expect(unknown.statusCode).toBe(404);

      // a malformed id is a bad request, not a database error
      for (const bad of ['not-a-uuid', '1234', `${mine}x`]) {
        const res400 = await app.inject({ method: 'GET', url: `/api/v1/system/checks?libraryId=${encodeURIComponent(bad)}` });
        expect(res400.statusCode, bad).toBe(400);
      }
    } finally {
      await getDb().delete(scanRoots).where(inArray(scanRoots.libraryId, [mine, theirs]));
      await getDb().delete(libraries).where(inArray(libraries.id, [mine, theirs]));
    }
  });

  it('unauthenticated health returns minimal { status } once set up; owner health keeps sanitized disk status and never 503s on full disk', async () => {
    resetHealthCache();
    as = undefined;
    const anon = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(anon.statusCode).toBe(200);
    expect(anon.json()).toEqual({ status: 'ok' });

    as = await addUser('owner');
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    type Body = { disk: string; checks: Array<Record<string, unknown> & { id: string; status: string }> };
    const body = res.json() as Body;
    const check = body.checks.find((c) => c.id === 'disk')!;
    expect(check).toBeDefined();
    expect(body.disk).toBe(check.status === 'pass' ? 'ok' : check.status === 'warn' ? 'warn' : 'error');
    const noHostDetails = (c: Record<string, unknown>) => {
      expect(Object.keys(c).sort()).toEqual(['detail', 'id', 'remediation', 'status', 'title']);
      // a trailing link to the public docs is not a host detail; nothing else may hold a '/'
      const withoutDocsLink = (v: string) => v.replace(/ https:\/\/tagave\.app\/docs\/[\w-]+\/(#[\w-]+)?$/, '');
      for (const v of Object.values(c)) if (typeof v === 'string') expect(withoutDocsLink(v), String(c.id)).not.toContain('/');
      expect(JSON.stringify(c)).not.toMatch(/Bytes|unmeasured|filesystems/);
    };
    noHostDetails(check);

    // past the warn level: the check warns with a fix, the probe still answers 200
    process.env.TAGAVE_DISK_WARN_PCT = '0.1';
    resetHealthCache();
    try {
      const warned = await app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(warned.statusCode).toBe(200);
      const w = warned.json() as Body;
      const disk = w.checks.find((c) => c.id === 'disk')!;
      expect(disk).toMatchObject({ status: 'warn', detail: 'A disk is filling up (0.1% or more used)' });
      expect(w.disk).toBe('warn');
      expect(disk.remediation).toMatch(/docker image prune -f/);
      noHostDetails(disk);
    } finally {
      delete process.env.TAGAVE_DISK_WARN_PCT;
      resetHealthCache();
    }
  });

  it('system checks give the owner the disk numbers per filesystem, paths included', async () => {
    as = await addUser('owner');
    const res = await app.inject({ method: 'GET', url: '/api/v1/system/checks' });
    expect(res.statusCode).toBe(200);
    const check = (res.json() as { checks: Array<{ id: string; detail: string; disk?: { warnPct: number; failPct: number; filesystems: Array<{ totalBytes: number; freeBytes: number; usedPct: number; paths: Array<{ key: string; path: string }> }> } }> })
      .checks.find((c) => c.id === 'disk')!;
    expect(check.disk).toMatchObject({ warnPct: 85, failPct: 95 });
    const fs = check.disk!.filesystems;
    expect(fs.length).toBeGreaterThan(0);
    expect(fs.flatMap((f) => f.paths.map((p) => p.key))).toEqual(expect.arrayContaining(['backups', 'cache']));
    expect(fs.flatMap((f) => f.paths.map((p) => p.path))).toContain(process.env.CACHE_DIR);
    for (const f of fs) expect(f.totalBytes).toBeGreaterThan(0);
    expect(check.detail).toMatch(/% used, .* free of /);
  });

  it('the unauthenticated path probe and system/health are gone', async () => {
    as = undefined;
    const res = await app.inject({ method: 'POST', url: '/api/v1/system/test-path', payload: { path: '/etc' } });
    expect(res.statusCode).toBe(404);
    const health = await app.inject({ method: 'GET', url: '/api/v1/system/health' });
    expect(health.statusCode).toBe(404);
  });
});
