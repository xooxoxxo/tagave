import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { listMigrationChain, maintenanceSender, makeDb, recoverMaintenanceTasks } from '@tagave/db';
import { readBuildInfo, WORKER_QUEUES, workedWith } from '@tagave/core';
import { tagaveEnv } from '@tagave/shared/env';
import type { WorkerContext } from './lib/context.js';
import { fileGate } from './lib/fileGate.js';
import type { FolderWatch } from './lib/folderWatch/watch.js';
import { setCooldownObserver } from './lib/pacer.js';
import { prepareWorkerQueues } from './lib/queueSetup.js';
import { newerMessage, schemaVerdict, schemaWaitMs, waitForCompatibleSchema } from './lib/schemaGuard.js';
import { startWatchdog } from './lib/watchdog.js';
import { allWorkerRegistrations, applyQueueRegistrations } from './registrars/index.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  logger.error('DATABASE_URL environment variable not set');
  process.exit(1);
}

const M1_PLACEHOLDER_QUEUES: string[] = [];

async function main() {
  const { db, client } = await makeDb(databaseUrl as string);
  const build = readBuildInfo();

  // Version skew (split installs update hosts separately): wait for the app
  // to apply migrations this worker needs; refuse a database a newer app
  // migrated. Before pg-boss starts, so nothing is claimed meanwhile.
  const migrationFiles = await listMigrationChain();
  const allowSkew = /^(1|true|yes|on)$/i.test(tagaveEnv('ALLOW_SCHEMA_SKEW') ?? '');
  await waitForCompatibleSchema(client, {
    version: build.version,
    files: migrationFiles,
    log: logger,
    maxWaitMs: schemaWaitMs(process.env),
    allowSkew,
  });

  const boss = new PgBoss(databaseUrl as string);
  boss.on('error', (error: Error) => logger.error({ err: error }, 'pg-boss error'));
  await boss.start();

  const ctx: WorkerContext = { db, sql: client, boss, logger };
  setCooldownObserver((provider, ms, attempt, reason) => logger.warn({ provider, ms, attempt, reason: reason.slice(0, 200) }, 'provider cooldown opened'));
  const workerId = `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  logger.info({ workerId, version: build.version, sha: build.sha, buildSource: build.source }, 'worker connected');
  const watchdog = startWatchdog(logger);

  await prepareWorkerQueues(boss, client, M1_PLACEHOLDER_QUEUES);
  const queues = [...WORKER_QUEUES, ...M1_PLACEHOLDER_QUEUES];

  // TAGAVE_QUEUES restricts which queues this process works — lets an
  // identify-only worker run beside the file worker. Default: all queues.
  const queueList = tagaveEnv('QUEUES');
  const only = queueList ? new Set(queueList.split(',').map((q) => q.trim())) : null;
  const wants = (q: string) => !only || only.has(q);

  // Before any handler claims work: recover maintenance tasks left behind by a
  // stopped worker on the queues this worker serves.
  try {
    const recovered = await recoverMaintenanceTasks(client, {
      serves: (queue) => wants(workedWith(queue)),
      send: maintenanceSender(boss),
      cancel: (queue, id) => boss.cancel(queue, id),
    });
    if (recovered.requeued.length + recovered.interrupted.length + recovered.legacy.length > 0) {
      logger.info(recovered, 'maintenance tasks a stopped worker left behind recovered');
    }
  } catch (err) {
    logger.warn({ err }, 'could not recover maintenance tasks at start');
  }

  let folderWatch: FolderWatch | null = null;
  const registrations = allWorkerRegistrations({
    ctx,
    setFolderWatch: (watch) => {
      folderWatch = watch;
    },
  });
  await applyQueueRegistrations(ctx, registrations, wants);

  for (const q of M1_PLACEHOLDER_QUEUES) {
    await boss.work(q, async (jobs) => {
      for (const job of jobs) logger.info({ jobId: job.id, queue: q }, 'queue not implemented yet (M1+)');
    });
  }
  logger.info({ queues: queues.length }, 'job handlers registered');

  // Heartbeat: the API's /health reads the live worker_heartbeats rows.
  const servedQueues = only ? [...only] : ['*'];
  const beat = async () => {
    try {
      const loopLagMs = watchdog.maxLagMs();
      if (loopLagMs > 5_000) logger.warn({ loopLagMs }, 'event loop lag');
      const info = JSON.stringify({
        workerId, at: new Date().toISOString(),
        version: build.version, sha: build.sha, builtAt: build.builtAt,
        queues: servedQueues, host: process.env['HOSTNAME'] ?? null, loopLagMs,
      });
      await ctx.sql`
        insert into worker_heartbeats (worker_id, seen_at, info)
        values (${workerId}, now(), ${info}::jsonb)
        on conflict (worker_id) do update set seen_at = excluded.seen_at, info = excluded.info`;
      await ctx.sql`delete from worker_heartbeats where seen_at < now() - interval '10 minutes'`;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'heartbeat failed');
    }
    if (!allowSkew && migrationFiles.length > 0) {
      try {
        const verdict = await schemaVerdict(ctx.sql, migrationFiles, build.version);
        if (verdict.verdict === 'newer') {
          logger.error(newerMessage(verdict.detail, build.version));
          void shutdown(1);
        }
      } catch {
        /* a transient read error is the heartbeat's problem, not a skew */
      }
    }
  };
  void beat();
  const heartbeat = setInterval(() => void beat(), 30_000);

  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down...');
    clearInterval(heartbeat);
    await watchdog.stop().catch(() => undefined);
    folderWatch?.stop();
    try {
      await boss.stop({ graceful: true, timeout: 30_000 });
    } catch (err) {
      logger.error({ err }, 'error stopping pg-boss');
    }
    // Close FileGate helpers and their Mutagen Python sidecars cleanly on shutdown (B-33)
    await fileGate().close().catch(() => undefined);
    try {
      await ctx.sql`delete from worker_heartbeats where worker_id = ${workerId}`;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'could not clear heartbeat');
    }
    try {
      await client.end({ timeout: 5 });
    } catch {
      /* closing */
    }
    process.exit(exitCode);
  };
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));

  logger.info({ workerId }, 'worker ready');
}

main().catch((err) => {
  if ((err as Error).name === 'WorkerSchemaError') {
    logger.error((err as Error).message);
    process.exit(1);
  }
  logger.error({ err }, 'worker failed to start');
  process.exit(1);
});
