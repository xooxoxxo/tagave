import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { runDoctor, remediationFor, publicDiskCheck, type DoctorResult } from '@tagave/doctor';
import { readBuildInfo } from '@tagave/core';
import { tryGetSql } from '../../db.js';
import { callerCan } from '../../permissions/guard.js';
import { expectedWorkers } from './system.js';

/** Cache /health doctor results for 5 seconds with single-flight coalescing (B-05). */
export const HEALTH_CACHE_TTL_MS = 5_000;

interface CachedHealth {
  at: number;
  down: boolean;
  detailed: Record<string, unknown>;
}

let healthCache: CachedHealth | null = null;
let inflightHealth: Promise<CachedHealth> | null = null;
let hasRegisteredUser: boolean | null = null;

/** Reset cached health probe state (tests and post-setup). */
export function resetHealthCache(): void {
  healthCache = null;
  inflightHealth = null;
  hasRegisteredUser = null;
}

async function isSetupPending(): Promise<boolean> {
  if (hasRegisteredUser === true) return false;
  const sql = tryGetSql();
  if (!sql) return false;
  try {
    const rows = await sql`select 1 from users limit 1`;
    if (rows.length > 0) {
      hasRegisteredUser = true;
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function buildDetailedHealth(result: DoctorResult): { down: boolean; detailed: Record<string, unknown> } {
  // Extract individual check results. A warn (e.g. a migration the
  // workers applied that this app build does not carry yet, or a worker
  // short) is reported as such; only a failed database or migration
  // ledger makes the endpoint 503.
  const checkMap = new Map(result.checks.map((c) => [c.id, c]));
  const level = (id: string): 'ok' | 'warn' | 'error' => {
    const status = checkMap.get(id)?.status;
    return status === 'pass' ? 'ok' : status === 'warn' ? 'warn' : 'error';
  };

  const database = level('database');
  const migrations = level('migrations');
  const cacheDir = level('cacheDir');
  const workerHeartbeat = level('workerHeartbeat');
  const workerRoles = checkMap.get('workerHeartbeat')?.workerRoles;
  // a full disk is a warn or a fail of its own; it never makes the probe 503
  const disk = level('disk');
  const down = database === 'error' || migrations === 'error';

  const detailed: Record<string, unknown> = {
    status: down ? 'error' : 'ok',
    timestamp: new Date().toISOString(),
    database,
    migrations,
    cacheDir,
    workerHeartbeat,
    ...(workerRoles ? { workerRoles } : {}),
    disk,
    // Disk check says ok / filling up / almost full only.
    // Its paths and sizes are for the owner (GET /storage, /system/checks).
    checks: result.checks.map((full) => {
      const c = full.id === 'disk' ? publicDiskCheck(full) : full;
      return { id: c.id, title: c.title, status: c.status, detail: c.detail, remediation: remediationFor(c) };
    }),
  };

  return { down, detailed };
}

async function computeHealth(databaseUrl: string): Promise<CachedHealth> {
  const now = Date.now();
  if (healthCache && now - healthCache.at < HEALTH_CACHE_TTL_MS) {
    return healthCache;
  }
  if (inflightHealth) return inflightHealth;

  const sharedSql = tryGetSql();
  const run: Promise<CachedHealth> = runDoctor({
    databaseUrl,
    ...(sharedSql ? { sql: sharedSql } : {}),
    ...(process.env.CACHE_DIR ? { cacheDir: process.env.CACHE_DIR } : {}),
    expectWorkers: expectedWorkers(process.env.EXPECT_WORKERS),
    offline: true,
  })
    .then((result) => {
      const { down, detailed } = buildDetailedHealth(result);
      const entry: CachedHealth = { at: Date.now(), down, detailed };
      healthCache = entry;
      return entry;
    })
    .finally(() => {
      if (inflightHealth === run) inflightHealth = null;
    });

  inflightHealth = run;
  return run;
}

export async function createHealthRoutes(fastify: FastifyInstance) {
  // Health check endpoint
  // Docker and uptime probes call this every few seconds (39,959 of 103k
  // prod log lines in 8 days); its request/response lines go out at debug.
  fastify.get('/health', { logLevel: 'warn' }, async (request: FastifyRequest, reply: FastifyReply) => {
    const canSeeDetails = callerCan(request, 'system.manage') || (await isSetupPending());
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      if (!canSeeDetails) return reply.status(503).send({ status: 'error' });
      return reply.status(503).send({
        status: 'error',
        timestamp: new Date().toISOString(),
        database: 'error',
        error: 'DATABASE_URL not set',
      });
    }

    try {
      // Local checks only, cached with single-flight coalescing on the shared SQL pool.
      const entry = await computeHealth(databaseUrl);
      const code = entry.down ? 503 : 200;
      if (!canSeeDetails) {
        return reply.status(code).send({ status: entry.down ? 'error' : 'ok' });
      }
      return reply.status(code).send(entry.detailed);
    } catch (err) {
      // public: a fixed message; what failed goes to the server log
      request.log.error({ err }, 'health check failed');
      if (!canSeeDetails) {
        return reply.status(503).send({ status: 'error' });
      }
      return reply.status(503).send({
        status: 'error',
        timestamp: new Date().toISOString(),
        database: 'error',
        error: 'Health check failed',
      });
    }
  });

  // Version endpoint: build identity from the image's build args, the
  // DEPLOYED file or git (XO-313).
  fastify.get('/version', async (request: FastifyRequest, reply: FastifyReply) => {
    const build = readBuildInfo();
    reply.status(200).send({
      version: build.version,
      sha: build.sha,
      builtAt: build.builtAt,
      buildSource: build.source,
      nodeVersion: process.version,
      environment: process.env.NODE_ENV || 'development',
    });
  });
}
