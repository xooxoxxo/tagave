/**
 * GET /api/v1/health (B-05):
 * - minimal public { status } for unauthenticated callers (no internal details)
 * - fixed error message when the doctor throws (real error logged only)
 * - passes shared sql pool into runDoctor
 * - caches results with 5s TTL and single-flight coalescing
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { SessionUser } from '@tagave/shared/auth';

const fakeSql = Object.assign(
  async () => [{ '?column?': 1 }],
  { __tag: 'shared-pool' },
);
const runDoctorMock = vi.fn();

vi.mock('@tagave/doctor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tagave/doctor')>()),
  runDoctor: (...args: unknown[]) => runDoctorMock(...args),
}));
vi.mock('../../db.js', () => ({ getDb: () => ({}), tryGetSql: () => fakeSql }));

const owner: SessionUser = { id: 'u-owner', email: 'o@example.com', displayName: 'Owner', role: 'owner', createdAt: new Date().toISOString() };
const listener: SessionUser = { ...owner, id: 'u-listener', role: 'listener' };

const okDoctorResult = () => ({
  ok: true,
  checks: [
    { id: 'database', title: 'Database', status: 'pass', detail: 'Postgres 16.x, 1ms', durationMs: 1 },
    { id: 'migrations', title: 'Migrations', status: 'pass', detail: '87 applied', durationMs: 1 },
    { id: 'cacheDir', title: 'Cache Directory', status: 'pass', detail: '/var/cache/tagave (writable)', durationMs: 1 },
    { id: 'workerHeartbeat', title: 'Worker Heartbeat', status: 'pass', detail: '2 workers running', durationMs: 1 },
    { id: 'disk', title: 'Disk Space', status: 'pass', detail: '10% used', durationMs: 1 },
  ],
});

describe('GET /health (B-05)', () => {
  let app: FastifyInstance;
  let resetHealthCache: () => void;
  let as: SessionUser | undefined;
  const logged: unknown[] = [];
  const saved = process.env.DATABASE_URL;

  beforeAll(async () => {
    process.env.DATABASE_URL = 'postgres://u:p@postgres:5432/tagave';
    const mod = await import('./health.js');
    resetHealthCache = mod.resetHealthCache;
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.user = as;
      const error = request.log.error.bind(request.log);
      request.log.error = ((obj: unknown, ...rest: unknown[]) => { logged.push(obj); return (error as (...a: unknown[]) => void)(obj, ...rest); }) as typeof request.log.error;
    });
    await app.register(mod.createHealthRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  beforeEach(() => {
    as = undefined;
    logged.length = 0;
    runDoctorMock.mockReset();
    resetHealthCache();
  });

  afterAll(async () => {
    await app?.close();
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it('answers 503 with minimal { status: "error" } unauthenticated and logs what failed', async () => {
    runDoctorMock.mockRejectedValueOnce(new Error("EACCES: permission denied, statfs '/srv/secret/backups'"));
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'error' });
    expect(res.body).not.toContain('/srv/secret');
    expect(logged).toEqual([expect.objectContaining({ err: expect.objectContaining({ message: expect.stringContaining('/srv/secret/backups') }) })]);
  });

  it('returns minimal { status: "ok" } unauthenticated and to non-owners, full details to owners', async () => {
    runDoctorMock.mockResolvedValue(okDoctorResult());

    const anon = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(anon.statusCode).toBe(200);
    expect(anon.json()).toEqual({ status: 'ok' });

    as = listener;
    const viewer = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(viewer.statusCode).toBe(200);
    expect(viewer.json()).toEqual({ status: 'ok' });

    as = owner;
    const admin = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toMatchObject({ status: 'ok', database: 'ok', migrations: 'ok', disk: 'ok' });
    expect(Array.isArray(admin.json().checks)).toBe(true);
    // All three calls hit the 5s cache and passed the shared sql pool
    expect(runDoctorMock).toHaveBeenCalledTimes(1);
    expect(runDoctorMock).toHaveBeenCalledWith(expect.objectContaining({ sql: fakeSql, offline: true }));
    // the health route never waits on the tunnel connector
    expect(runDoctorMock.mock.calls[0]![0]).not.toHaveProperty('tunnelProbe', true);
  });

  it('coalesces concurrent /health probes into a single runDoctor execution', async () => {
    let resolveDoctor!: (val: ReturnType<typeof okDoctorResult>) => void;
    runDoctorMock.mockImplementationOnce(() => new Promise((resolve) => { resolveDoctor = resolve; }));

    const pending = Array.from({ length: 10 }, () => app.inject({ method: 'GET', url: '/api/v1/health' }));
    await vi.waitFor(() => expect(runDoctorMock).toHaveBeenCalledTimes(1));
    resolveDoctor(okDoctorResult());

    const responses = await Promise.all(pending);
    expect(runDoctorMock).toHaveBeenCalledTimes(1);
    for (const r of responses) {
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ status: 'ok' });
    }
  });
});
