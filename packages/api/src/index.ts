import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import pino from 'pino';
import path from 'path';
import { fileURLToPath } from 'url';

import { makeDb, syncInstalledModules } from '@tagave/db';
import { APPS, ledgerEntries } from '@tagave/core/facets';
import { turnOffDisallowedDevApps } from './lib/devApps.js';
import { AuthConfigError, fastifyTrustProxy, parseTrustProxy, createAuth, ensureCredentialAccounts, passkeysCanWork, readAuthEnv } from '@tagave/auth';
import { readBuildInfo } from '@tagave/core';
import { clearSetupCode, ensureSetupCode } from '@tagave/core/setup-code';
import { setupCodeDir, setupCodeLogLine } from './lib/setupCode.js';
import { createForwardedObserver, migrateOnBoot } from '@tagave/doctor';
import { startUpdateChecks } from './routes/core/updates.js';
import { startPlayerScanWorker } from './lib/player.js';
import { startPlayerPeopleWorker } from './lib/playerSync.js';
import { closeDb, getSql } from './db.js';
import { BackupService, backupCron, startBackupScheduler } from './lib/backupService.js';
import { startMaintenanceQueue } from './lib/maintenance.js';
import { getBoss, setBossLogger, stopBoss } from './boss.js';
import { initAuth } from './middleware/auth.js';
import { apiDocsEnabled, registerApiRoutes } from './app.js';
import { requestSerializer } from './lib/logRedact.js';
import { registerWebApp } from './lib/appShell.js';
import { registerCors } from './lib/cors.js';
import { closeAllJobStreams } from './routes/core/jobs.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize logger
const loggerConfig = {
  level: process.env.LOG_LEVEL || 'info',
  ...(process.env.NODE_ENV !== 'production' && {
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
      },
    },
  }),
};

const logger = pino(loggerConfig);
setBossLogger(logger);

// Last-resort loggers: a stray rejected promise (a pool error surfacing
// through an un-awaited call) is logged instead of taking the process down
// unnoticed; an uncaught exception is logged, then the process exits as
// Node would (Docker restarts it).
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled promise rejection');
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception; exiting');
  process.exit(1);
});

// Which hops may name the client in X-Forwarded-For: unset, any proxy on a
// private network (the Docker network, another stack through the gateway, the LAN).
const trustProxyRaw = process.env.TRUST_PROXY ?? '';

// Create Fastify app
const app = Fastify({
  // LOG_LEVEL applies to request logs too (was always info).
  // the request log never carries one-time link tokens or the Last.fm token (lib/logRedact.ts)
  logger: { level: process.env.LOG_LEVEL || 'info', serializers: { req: requestSerializer } },
  requestIdHeader: 'x-request-id',
  requestIdLogLabel: 'requestId',
  // request.ip is then the client for every limiter (never every hop)
  trustProxy: fastifyTrustProxy(parseTrustProxy(trustProxyRaw)),
});

// X-Forwarded-For this setting could not use (a proxy on a public address,
// or one missing from TRUST_PROXY): noted for the reverse proxy check
// (Settings › System, tagave-doctor), which names the fix.
const noteForwarded = createForwardedObserver({ cacheDir: process.env.CACHE_DIR || undefined, trustProxyRaw });
app.addHook('onRequest', async (request) => {
  if (request.headers['x-forwarded-for'] !== undefined) void noteForwarded(request.socket.remoteAddress, request.ip, true);
});

// Validate APP_SECRET (required for credential encryption)
const appSecret = process.env.APP_SECRET;
if (!appSecret) {
  logger.error('APP_SECRET environment variable is required (see .env.example)');
  process.exit(1);
}

// APP_SECRET length: refuse anything under 32 characters; a hex-only value
// under 64 characters carries fewer than 32 bytes of entropy, which is a
// warning (existing installs keep booting) with the rotation path spelled out.
const isHex = /^[0-9a-fA-F]+$/.test(appSecret);
if (appSecret.length < 32) {
  logger.error(`APP_SECRET too short: ${appSecret.length} < 32 characters. Generate with: openssl rand -hex 32`);
  process.exit(1);
}
if (isHex && appSecret.length < 64) {
  logger.warn(`APP_SECRET is ${appSecret.length} hex characters (< 32 bytes); rotate with \`openssl rand -hex 32\` + \`tagave-doctor reseal\` (README › Security)`);
}

// Sign-in settings: PUBLIC_URL is required (Better Auth base URL, trusted
// origin, passkey relying-party ID).
let authEnv: ReturnType<typeof readAuthEnv>;
try {
  authEnv = readAuthEnv(process.env);
} catch (err) {
  if (err instanceof AuthConfigError) {
    logger.error(err.message);
    process.exit(1);
  }
  throw err;
}
if (!passkeysCanWork(authEnv.publicUrl)) {
  logger.warn(`PUBLIC_URL is ${authEnv.publicUrl.origin}: browsers allow passkeys and security keys only on https or localhost. Password and authenticator-app sign-in still work.`);
}

// Initialize database
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  logger.error('DATABASE_URL environment variable is required');
  process.exit(1);
}

let db: Awaited<ReturnType<typeof makeDb>>;
let authHandle: ReturnType<typeof createAuth>;
try {
  // Advisory lock, newer-schema refusal, verified pg_dump, then migrations.
  // Any refusal exits here with a plain message before the app listens.
  try {
    const result = await migrateOnBoot({
      databaseUrl,
      appVersion: readBuildInfo().version,
      log: (msg) => logger.info(msg),
    });
    if (result.applied.length > 0) {
      logger.info({ applied: result.applied, backup: result.backup?.path ?? null }, 'Migrations applied');
    }
  } catch (err) {
    logger.error((err as Error).message);
    logger.error('The app did not start. Run `tagave-doctor doctor` (or read GET /api/v1/health once it is up) for the full check list.');
    process.exit(1);
  }
  const { initDb } = await import('./db.js');
  db = await initDb(databaseUrl);
  authHandle = createAuth({ env: authEnv, databaseUrl });
  initAuth(authHandle);
  // Sign in with your login service (Settings › Users): built from the database, bounded wait
  const oidc = await authHandle.reload();
  if (oidc.configured) logger.info({ active: oidc.active }, `Sign in with ${oidc.name}: ${oidc.active ? 'ready' : 'the issuer did not answer; retried on use'}`);
  // Rollback-and-return: users written by 0.6.x get their credential account.
  const healed = await ensureCredentialAccounts(authHandle.sql);
  if (healed > 0) logger.info(`Created the sign-in account for ${healed} user(s) written by an older version`);
  logger.info('Database initialized successfully');

  // A fresh install: the setup code that creating the owner from outside the
  // network (or through a proxy) asks for. The same check setup makes.
  try {
    const anyUser = await authHandle.sql`select 1 from users limit 1`;
    if (anyUser.length === 0) {
      const code = await ensureSetupCode(setupCodeDir());
      logger.info(setupCodeLogLine(code));
    } else {
      // An owner exists: a code left from an earlier start is no longer pending.
      await clearSetupCode(setupCodeDir());
    }
  } catch (err) {
    logger.error({ err }, 'Could not write the setup code: make CACHE_DIR writable and restart');
  }

  // The module ledger: a row for every app and in-process module this build
  // carries (new ones at their default switch), versions brought up to date.
  // A switch the owner set is never changed here.
  try {
    const added = await syncInstalledModules(db.client, ledgerEntries());
    if (added.length > 0) logger.info({ modules: added }, 'Module ledger: new modules recorded');
    // An app in development that TAGAVE_DEV_APPS no longer names is turned
    // off (its data stays): the worker, which follows the ledger, stops too.
    await turnOffDisallowedDevApps(db.client, APPS, (app) => logger.warn({ app }, 'Module ledger: an app in development is off without TAGAVE_DEV_APPS'));
  } catch (err) {
    logger.error({ err }, 'Module ledger sync failed (non-fatal)');
  }

  // One-time boot migration: seal plaintext credentials (PLT-5)
  try {
    const { sealPlaintextLibraryCredentials } = await import('./lib/bootSeal.js');
    const sealed = await sealPlaintextLibraryCredentials(db.client, appSecret);

    if (sealed > 0) {
      logger.info(`Sealed ${sealed} library credential(s) during boot migration`);
    }
  } catch (migrationErr) {
    logger.error({ err: migrationErr }, 'Boot migration failed (non-fatal)');
  }
} catch (err) {
  logger.error({ err }, 'Failed to initialize database');
  process.exit(1);
}

// Database backups: automatic schedule + Settings › Backups (the app image
// ships pg_dump and mounts the backups folder).
const backupService = new BackupService({ databaseUrl });

// Register plugins
await app.register(fastifyCookie);

// Root-level CORS hook (B-26): explicit allowlist only for credentialed requests,
// never '*' with Access-Control-Allow-Credentials: true.
registerCors(app);

// OpenAPI and its docs page are registered with the API routes (app.ts).

// Static file serving (web frontend) and the SPA fallback; no HTML page is
// ever framed (lib/appShell.ts).
const webDistPath = path.join(__dirname, '../../web/dist');
await registerWebApp(app, webDistPath, (err) => logger.warn({ err }, 'Web frontend not found; running API-only mode'));

// Error handler, session + permission hooks and every /api route (app.ts):
// the same wiring the route-permission tests build.
await registerApiRoutes(app, { backupService, cacheDir: process.env.CACHE_DIR || undefined });

const stopHooks: Array<() => void> = [];
let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down API server gracefully');
  const forceExit = setTimeout(() => {
    logger.error('Graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  for (const stop of stopHooks) {
    try { stop(); } catch { /* ignore */ }
  }
  closeAllJobStreams();

  try {
    await app.close();
  } catch (err) {
    logger.error({ err }, 'Error closing Fastify server');
  }
  try {
    await stopBoss();
  } catch (err) {
    logger.error({ err }, 'Error stopping pg-boss');
  }
  try {
    await authHandle?.close();
  } catch (err) {
    logger.error({ err }, 'Error closing auth DB pool');
  }
  try {
    await closeDb(5);
  } catch (err) {
    logger.error({ err }, 'Error closing DB pool');
  }

  clearTimeout(forceExit);
  logger.info('API shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

// Start server
const start = async () => {
  try {
    const port = parseInt(process.env.PORT || '3000', 10);
    const host = process.env.HOST || '0.0.0.0';

    await app.listen({ port, host });
    stopHooks.push(startMaintenanceQueue(app.log));
    // Release feed: checked in the background at most every 12 hours.
    stopHooks.push(startUpdateChecks(app.log));
    logger.info(`Server running at http://${host}:${port}`);
    if (apiDocsEnabled()) {
      logger.info(`API docs at http://${host}:${port}/api/v1/docs`);
    }

    // After listen: a slow pg-boss start must not hold up the health check.
    try {
      await startBackupScheduler(await getBoss(), backupService, logger);
      const s = await backupService.settings();
      logger.info({ dir: backupService.dir, cron: s.enabled ? backupCron(s) : null, tz: backupService.timeZone }, 'backup schedule applied');
    } catch (err) {
      logger.error({ err }, 'could not start the backup schedule');
    }
    // The player module's scans: the API works this queue itself, so the
    // player credentials never leave the app.
    try {
      await startPlayerScanWorker(await getBoss(), getSql(), logger);
    } catch (err) {
      logger.error({ err }, 'could not start the player scan worker');
    }
    // Plays → listens, accounts on the player server, scrobbles, ratings out.
    stopHooks.push(startPlayerPeopleWorker({ sql: getSql(), log: logger }));
  } catch (err) {
    logger.error(err);
    process.exit(1);
  }
};

start();

export default app;
