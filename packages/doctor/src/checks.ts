import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { ensureDir } from './ensureDir.js';
import postgres from 'postgres';
import type { DiskSpaceView } from '@tagave/shared';
import { MIGRATIONS_DIR, classifySkew, compareVersions, listMigrationChain, readLedger, readSchemaState } from '@tagave/db';
import { MusicBrainzProvider, DiscogsProvider, defaultCacheDir, isSealed, openSecret, unservedWork, MUSIC_FOLDER_QUEUES, workerServesQueue } from '@tagave/core';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';
type WorkerRoleStatus = 'available' | 'partial' | 'unavailable';

export interface Check {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  durationMs: number;
  /** The disk check's numbers per filesystem (only on id 'disk'). */
  disk?: DiskSpaceView;
  workerRoles?: { files: WorkerRoleStatus; identify: WorkerRoleStatus };
}

/** "1 worker", "2 workers": details are read by people, not parsed. */
export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// Helper to format duration for display
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Every migration this build carries: the core chain, then each app's and
 * module's own. Throws when the folder cannot be listed (a folder that is not
 * a module id, two folders for one id) or holds no file, so the check fails
 * with the reason instead of passing on "0 migrations".
 */
export async function getMigrationFiles(dir: string = MIGRATIONS_DIR): Promise<string[]> {
  const files = await listMigrationChain(dir);
  if (files.length === 0) throw new Error(`this build carries no migration files (${dir})`);
  return files;
}

// Helper to get applied migrations from database
export async function getAppliedMigrations(sql: postgres.Sql): Promise<Set<string>> {
  try {
    return new Set(await readLedger(sql));
  } catch {
    return new Set();
  }
}

export async function withDoctorSql<T>(
  databaseUrl: string,
  sharedSql: postgres.Sql | undefined,
  fn: (sql: postgres.Sql) => Promise<T>,
  connectOpts: postgres.Options<Record<string, postgres.PostgresType>> = {},
): Promise<T> {
  if (sharedSql) return fn(sharedSql);
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined, ...connectOpts });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// Check 1: Database connectivity and server version
export async function checkDatabase(databaseUrl: string, sharedSql?: postgres.Sql): Promise<Check> {
  const start = Date.now();
  try {
    return await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
      const result = await sql`select version() as version`;
      const version = (result[0]?.['version'] as string) || 'unknown';
      // Extract Postgres version (e.g., "PostgreSQL 16.1 (Debian 16.1-1.pgdg120+1) on x86_64-pc-linux-gnu...")
      const versionMatch = version.match(/PostgreSQL (\d+)/);
      const majorVersion = versionMatch ? `${versionMatch[1]}.x` : version.split(' ')[1] || 'unknown';

      return {
        id: 'database',
        title: 'Database',
        status: 'pass' as const,
        detail: `Postgres ${majorVersion}, ${Date.now() - start}ms`,
        durationMs: Date.now() - start,
      };
    });
  } catch (err) {
    return {
      id: 'database',
      title: 'Database',
      status: 'fail',
      detail: `Connection failed: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

// Check 2: Migrations status, and whether this build may run on this schema
export async function checkMigrations(databaseUrl: string, ownVersion?: string, sharedSql?: postgres.Sql): Promise<Check> {
  const start = Date.now();
  try {
    return await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
      const allFiles = await getMigrationFiles();
      const state = await readSchemaState(sql, allFiles);
      const version = ownVersion ?? (await import('@tagave/core')).readBuildInfo().version;

      // A newer app migrated this database: this build must not run on it.
      const skew = classifySkew(state, version);
      if (skew.verdict === 'newer' && compareVersions(state.schemaAppVersion, version) === 1) {
        return {
          id: 'migrations',
          title: 'Migrations',
          status: 'fail' as const,
          detail: `Database is newer than this build: ${skew.detail}`,
          durationMs: Date.now() - start,
        };
      }

      // Check for pending migrations
      const pending = state.pending;
      if (pending.length > 0) {
        return {
          id: 'migrations',
          title: 'Migrations',
          status: 'fail' as const,
          detail: `${pending.length} pending: ${pending.slice(0, 3).join(', ')}${pending.length > 3 ? '...' : ''}`,
          durationMs: Date.now() - start,
        };
      }

      // Check for unknown ledger rows
      const unknownRows = state.unknown;
      if (unknownRows.length > 0) {
        return {
          id: 'migrations',
          title: 'Migrations',
          status: 'warn' as const,
          detail: `${unknownRows.length} unknown in ledger (rolled back?): ${unknownRows.slice(0, 2).join(', ')}${unknownRows.length > 2 ? '...' : ''}`,
          durationMs: Date.now() - start,
        };
      }

      return {
        id: 'migrations',
        title: 'Migrations',
        status: 'pass' as const,
        detail: `${allFiles.length} applied${state.schemaAppVersion ? `, schema from tagave ${state.schemaAppVersion}` : ''}`,
        durationMs: Date.now() - start,
      };
    });
  } catch (err) {
    return {
      id: 'migrations',
      title: 'Migrations',
      status: 'fail',
      detail: `Failed to check: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

// Check 3: Contact string set in settings
export async function checkContactString(databaseUrl: string, sharedSql?: postgres.Sql): Promise<Check> {
  const start = Date.now();
  try {
    return await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
      const result = await sql`
        select settings->>'contactString' as contact_string
        from libraries
        limit 1
      `;

      const contactString = result[0]?.['contact_string'] as string | null;

      if (!contactString) {
        return {
          id: 'contactString',
          title: 'Contact String',
          status: 'fail' as const,
          detail: 'Not set in library settings (providers require it)',
          durationMs: Date.now() - start,
        };
      }

      return {
        id: 'contactString',
        title: 'Contact String',
        status: 'pass' as const,
        detail: `Set to: ${contactString.substring(0, 50)}${contactString.length > 50 ? '...' : ''}`,
        durationMs: Date.now() - start,
      };
    });
  } catch (err) {
    return {
      id: 'contactString',
      title: 'Contact String',
      status: 'fail',
      detail: `Failed to check: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

/** The worker check from the live workers and the queues they serve. */
export function workerCoverageCheck(liveWorkers: number, served: ReadonlyArray<readonly string[]>, durationMs = 0): Check {
  const coverage = (queues: readonly string[]): WorkerRoleStatus => {
    const covered = queues.filter((queue) => served.some((worker) => workerServesQueue(worker, queue))).length;
    return covered === queues.length ? 'available' : covered > 0 ? 'partial' : 'unavailable';
  };
  const workerRoles = {
    files: coverage(MUSIC_FOLDER_QUEUES),
    identify: coverage(['identify.album', 'identify.acoustid', 'identify.sweep']),
  };
  if (liveWorkers === 0) {
    return {
      id: 'workerHeartbeat',
      title: 'Worker Heartbeat',
      status: 'fail',
      detail: 'No worker has checked in during the last two minutes',
      durationMs,
      workerRoles,
    };
  }
  const unserved = unservedWork(served);
  const running = `${plural(liveWorkers, 'worker')} running`;
  if (unserved.length > 0) {
    return {
      id: 'workerHeartbeat',
      title: 'Worker Heartbeat',
      status: 'warn',
      detail: `${running}, but none handles ${joinWords(unserved)} (file worker ${workerRoles.files}, identify worker ${workerRoles.identify})`,
      durationMs,
      workerRoles,
    };
  }
  return { id: 'workerHeartbeat', title: 'Worker Heartbeat', status: 'pass', detail: `${running}, handling all work`, durationMs, workerRoles };
}

const joinWords = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

// Check 4: Worker heartbeat. expectWorkers 0 is an install that runs no
// workers on purpose; any other value only means workers are expected, and
// whether there are enough is judged by the work they cover.
export async function checkWorkerHeartbeat(
  databaseUrl: string,
  expectWorkers: number = 1,
  sharedSql?: postgres.Sql,
): Promise<Check> {
  const start = Date.now();
  try {
    return await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
      // Live workers (a heartbeat within the last 120 seconds) and the
      // queues each serves. A heartbeat without a queue list (an older
      // build) served every queue.
      const result = await sql`
        select worker_id, info->'queues' as queues
        from worker_heartbeats
        where seen_at > now() - interval '120 seconds'
      `;

      const workerIds = new Set(result.map((r) => r['worker_id'] as string).filter(Boolean));
      const liveWorkers = workerIds.size;
      const served = result.map((r) => {
        const q = r['queues'];
        return Array.isArray(q) ? q.map(String) : ['*'];
      });

      if (expectWorkers === 0) {
        return {
          id: 'workerHeartbeat',
          title: 'Worker Heartbeat',
          status: liveWorkers === 0 ? ('skip' as const) : ('pass' as const),
          detail: liveWorkers === 0 ? 'This install is set to run without workers' : `${plural(liveWorkers, 'worker')} running`,
          durationMs: Date.now() - start,
        };
      }
      // Enough workers means every kind of work has one: the same answer
      // for one worker that does everything and for a split install.
      return workerCoverageCheck(liveWorkers, served, Date.now() - start);
    });
  } catch (err) {
    return {
      id: 'workerHeartbeat',
      title: 'Worker Heartbeat',
      status: 'fail',
      detail: `Failed to check: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

// Check 5: Scan roots validation
export interface ScanRootsCheckOptions {
  /** Only this library's folders (the status page of one library); all when absent (the CLI). */
  libraryId?: string;
  /**
   * Also look for each path on the host running the check. Right for the CLI
   * on a worker host; wrong for the web app, whose container usually has no
   * music mounted (the workers read the folders, not the app).
   */
  probeHost?: boolean;
  /** Optional shared postgres.js pool to reuse instead of opening a fresh connection. */
  sql?: postgres.Sql;
}

export async function checkScanRoots(databaseUrl: string, opts: ScanRootsCheckOptions = {}): Promise<Check> {
  const start = Date.now();
  const probeHost = opts.probeHost ?? true;
  try {
    return await withDoctorSql(databaseUrl, opts.sql, async (sql) => {
      const result = await sql`
        select path, writable, validation_status, validation_message, validated_at, probe_writable
        from scan_roots
        where enabled = true
          ${opts.libraryId ? sql`and library_id = ${opts.libraryId}` : sql``}
        order by path
      `;

      if (result.length === 0) {
        return {
          id: 'scanRoots',
          title: 'Scan Roots',
          status: 'warn',
          detail: 'No music folder is set up yet',
          durationMs: Date.now() - start,
        };
      }

      const issues: string[] = [];
      const warnings: string[] = [];

      for (const row of result) {
        const rootPath = row['path'] as string;
        const writable = row['writable'] as boolean;
        const status = row['validation_status'] as string;
        const message = row['validation_message'] as string | null;
        const validatedAt = row['validated_at'] as Date | null;
        const probeWritable = row['probe_writable'] as boolean | null;

        // Check if path exists on this host
        let hostProbe: string | undefined;
        if (probeHost) {
          try {
            await fs.stat(rootPath);
            try {
              const dir = await fs.opendir(rootPath);
              await dir.close();
              hostProbe = 'readable here';
            } catch {
              hostProbe = 'present here but not readable';
            }
          } catch {
            hostProbe = 'not mounted on this host';
          }
        }
        const where = hostProbe ? ` [${hostProbe}]` : '';

        // Evaluate status. validated_at is a string on some clients.
        if (status === 'ok') {
          const ageMinutes = validatedAt ? (Date.now() - new Date(validatedAt).getTime()) / 60000 : Infinity;
          if (ageMinutes > 60) {
            warnings.push(`${rootPath}: last checked ${ageText(ageMinutes)}${where}`);
          } else if (writable && !probeWritable) {
            warnings.push(`${rootPath}: set to allow tag writes, but the last check could not write there${where}`);
          }
        } else if (status === 'pending') {
          warnings.push(`${rootPath}: not checked yet${where}`);
        } else if (status === 'missing' || status === 'not_directory' || status === 'unreadable') {
          const why = status === 'missing' ? 'not found' : status === 'not_directory' ? 'not a folder' : 'cannot be read';
          issues.push(`${rootPath}: ${why}${message ? ` (${message})` : ''}`);
        }
      }

      if (issues.length > 0) {
        return {
          id: 'scanRoots',
          title: 'Scan Roots',
          status: 'fail',
          detail: `${plural(issues.length, 'folder')} failed: ${issues.slice(0, 2).join('; ')}${issues.length > 2 ? `; and ${issues.length - 2} more` : ''}`,
          durationMs: Date.now() - start,
        };
      }

      if (warnings.length > 0) {
        return {
          id: 'scanRoots',
          title: 'Scan Roots',
          status: 'warn',
          detail: `${plural(warnings.length, 'folder')} to look at: ${warnings.slice(0, 2).join('; ')}${warnings.length > 2 ? `; and ${warnings.length - 2} more` : ''}`,
          durationMs: Date.now() - start,
        };
      }

      return {
        id: 'scanRoots',
        title: 'Scan Roots',
        status: 'pass' as const,
        detail: `${plural(result.length, 'music folder')} OK`,
        durationMs: Date.now() - start,
      };
    });
  } catch (err) {
    return {
      id: 'scanRoots',
      title: 'Scan Roots',
      status: 'fail',
      detail: `Failed to check: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

/** "5 hours ago", "3 days ago", "never" for a folder that was never checked. */
function ageText(minutes: number): string {
  if (!Number.isFinite(minutes)) return 'never';
  if (minutes < 120) return `${plural(Math.round(minutes), 'minute')} ago`;
  const hours = minutes / 60;
  if (hours < 48) return `${plural(Math.round(hours), 'hour')} ago`;
  return `${plural(Math.round(hours / 24), 'day')} ago`;
}

// Check 6: Cache directory writability
export async function checkCacheDir(cacheDir?: string): Promise<Check> {
  const start = Date.now();
  const dir = cacheDir || defaultCacheDir(os.homedir());

  try {
    // Ensure directory exists
    await ensureDir(dir);

    // Write and delete a temp file
    const testFile = path.join(dir, `.tagave-doctor-${Date.now()}.tmp`);
    try {
      await fs.writeFile(testFile, 'test', 'utf-8');
      await fs.unlink(testFile);

      return {
        id: 'cacheDir',
        title: 'Cache Directory',
        status: 'pass',
        detail: `${dir} (writable)`,
        durationMs: Date.now() - start,
      };
    } catch (writeErr) {
      return {
        id: 'cacheDir',
        title: 'Cache Directory',
        status: 'fail',
        detail: `${dir} (not writable: ${(writeErr as Error).message})`,
        durationMs: Date.now() - start,
      };
    } finally {
      try {
        await fs.unlink(testFile);
      } catch {
        // Ignore cleanup errors
      }
    }
  } catch (err) {
    return {
      id: 'cacheDir',
      title: 'Cache Directory',
      status: 'fail',
      detail: `Failed to access ${dir}: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

// Check 7: Provider connectivity
/**
 * Every process on this network shares one MusicBrainz / Discogs budget
 * through provider_state (see the worker's pacer). A diagnostic request
 * that skips the queue would race the identify worker and read as a 503.
 */
async function claimProviderSlot(sql: postgres.Sql, provider: string, intervalMs: number): Promise<void> {
  const secs = intervalMs / 1000;
  const rows = await sql`
    insert into provider_state (provider, window_started_at, requests_used, next_slot_at)
    values (${provider}, now(), 1, now() + make_interval(secs => ${secs}))
    on conflict (provider) do update set
      next_slot_at = greatest(
        coalesce(provider_state.next_slot_at, now()), now(),
        coalesce(provider_state.circuit_open_until, now())
      ) + make_interval(secs => ${secs}),
      requests_used = coalesce(provider_state.requests_used, 0) + 1
    returning extract(epoch from (next_slot_at - make_interval(secs => ${secs}) - now())) * 1000 as wait_ms`;
  const waitMs = Math.max(0, Math.round(Number(rows[0]?.['wait_ms'] ?? 0)));
  if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 120_000)));
}

export async function checkProviders(
  databaseUrl: string,
  offline: boolean = false,
  timeoutMs: number = 10000,
  offlineDetail: string = 'Skipped (--offline)',
  sharedSql?: postgres.Sql,
): Promise<Check> {
  const start = Date.now();

  if (offline) {
    return {
      id: 'providers',
      title: 'Providers',
      status: 'skip',
      detail: offlineDetail,
      durationMs: Date.now() - start,
    };
  }

  try {
    return await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
      const result = await sql`
        select settings->>'contactString' as contact_string,
               settings->>'discogsToken' as discogs_token,
               settings->>'acoustidKey' as acoustid_key
        from libraries
        limit 1
      `;

      const contactString = result[0]?.['contact_string'] as string | null;
      const acoustidKey = result[0]?.['acoustid_key'] as string | null;
      // Credentials are sealed at rest (XO-299): open the box with this host's
      // APP_SECRET, otherwise probe unauthenticated and say why.
      const storedToken = result[0]?.['discogs_token'] as string | null;
      let discogsToken: string | null = storedToken;
      let tokenNote = '';
      if (storedToken && isSealed(storedToken)) {
        const appSecret = process.env.APP_SECRET;
        if (!appSecret) {
          discogsToken = null;
          tokenNote = ' (sealed token; APP_SECRET missing here)';
        } else {
          try {
            discogsToken = openSecret(storedToken, appSecret);
          } catch {
            discogsToken = null;
            tokenNote = ' (sealed token does not open with this APP_SECRET)';
          }
        }
      }

      const checks: { name: string; status: CheckStatus; detail: string }[] = [];

      // MusicBrainz — UA format per their policy: App/version (contact)
      const userAgent = contactString ? `tagave-doctor/0.1 (+${contactString})` : 'tagave-doctor/0.1';
      try {
        await claimProviderSlot(sql, 'musicbrainz', 1100);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        const mbResponse = await fetch(
          'https://musicbrainz.org/ws/2/release-group/082c6aff-a7cc-36e0-a960-35a578ecd937?fmt=json',
          {
            headers: {
              'User-Agent': userAgent,
              Accept: 'application/json',
            },
            signal: controller.signal,
          },
        );

        clearTimeout(timeoutId);

        if (mbResponse.ok) {
          checks.push({ name: 'MusicBrainz', status: 'pass', detail: 'OK' });
        } else if (mbResponse.status === 503) {
          // MusicBrainz answers 503 whenever the shared per-IP budget is busy
          // (the workers pace and retry); reachable, just throttled right now.
          checks.push({
            name: 'MusicBrainz',
            status: 'warn',
            detail: 'HTTP 503 (rate limited right now; workers are pacing — retry in a minute)',
          });
        } else {
          checks.push({
            name: 'MusicBrainz',
            status: 'fail',
            detail: `HTTP ${mbResponse.status}`,
          });
        }
      } catch (err) {
        checks.push({
          name: 'MusicBrainz',
          status: 'fail',
          detail: `Network error: ${(err as Error).message}`,
        });
      }

      // Discogs
      try {
        await claimProviderSlot(sql, 'discogs', discogsToken ? 1091 : 2400);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        const discogsUrl = new URL('https://api.discogs.com/database/search');
        discogsUrl.searchParams.set('q', 'nevermind');
        discogsUrl.searchParams.set('per_page', '1');
        // Header auth like the worker's provider (a query-string token leaks into logs).
        const dcHeaders: Record<string, string> = { 'User-Agent': userAgent, Accept: 'application/json' };
        if (discogsToken) dcHeaders['Authorization'] = `Discogs token=${discogsToken}`;

        const dcResponse = await fetch(discogsUrl.toString(), { headers: dcHeaders, signal: controller.signal });

        clearTimeout(timeoutId);

        if (dcResponse.ok) {
          const rateLimit = dcResponse.headers.get('x-discogs-ratelimit-remaining');
          const limit = dcResponse.headers.get('x-discogs-ratelimit');
          // A token that Discogs rejects silently drops to the 25/min bucket.
          const isAuth = discogsToken ? (limit === '60' ? ' (authenticated)' : ' (token NOT accepted — unauthenticated bucket)') : '';
          checks.push({
            name: 'Discogs',
            status: discogsToken && limit !== '60' ? 'warn' : 'pass',
            detail: `OK${isAuth}${tokenNote}${rateLimit ? `, ${rateLimit}/${limit ?? '?'} remaining` : ''}`,
          });
        } else {
          checks.push({
            name: 'Discogs',
            status: 'warn',
            detail: `HTTP ${dcResponse.status} (optional)`,
          });
        }
      } catch (err) {
        checks.push({
          name: 'Discogs',
          status: 'warn',
          detail: `Network error (optional): ${(err as Error).message}`,
        });
      }

      // AcoustID
      if (acoustidKey) {
        checks.push({
          name: 'AcoustID',
          status: 'skip',
          detail: 'Key stored; fingerprinting not enabled yet',
        });
      }

      // Wikidata
      checks.push({
        name: 'Wikidata',
        status: 'skip',
        detail: 'No credential',
      });

      // Determine overall status
      const failures = checks.filter((c) => c.status === 'fail');
      const warnings = checks.filter((c) => c.status === 'warn');

      if (failures.length > 0) {
        return {
          id: 'providers',
          title: 'Providers',
          status: 'fail',
          detail: `${failures.map((c) => `${c.name}: ${c.detail}`).join('; ')}`,
          durationMs: Date.now() - start,
        };
      }

      if (warnings.length > 0) {
        return {
          id: 'providers',
          title: 'Providers',
          status: 'warn',
          detail: checks.filter((c) => c.status !== 'skip').map((c) => `${c.name}: ${c.detail}`).join('; '),
          durationMs: Date.now() - start,
        };
      }

      const checkDetails = checks
        .filter((c) => c.status !== 'skip')
        .map((c) => `${c.name}: ${c.detail}`)
        .join('; ');

      return {
        id: 'providers',
        title: 'Providers',
        status: 'pass' as const,
        detail: `${checkDetails} OK`,
        durationMs: Date.now() - start,
      };
    });
  } catch (err) {
    return {
      id: 'providers',
      title: 'Providers',
      status: 'fail',
      detail: `Failed to check: ${(err as Error).message}`,
      durationMs: Date.now() - start,
    };
  }
}

// Check 8: App secret (only on app host where APP_SECRET is set)
export async function checkAppSecret(databaseUrl?: string, sharedSql?: postgres.Sql): Promise<Check> {
  const start = Date.now();
  const secret = process.env.APP_SECRET;

  if (!secret) {
    // On a worker host without APP_SECRET, check if there are sealed credentials
    if (databaseUrl) {
      try {
        const warnCheck = await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
          // libraries.settings, and the autotagger's TypeSafe key in its own
          // table when the module's tables were made; a library is counted once
          const [mod] = await sql<Array<{ ok: boolean }>>`select to_regclass('public.decider_library_settings') is not null as ok`;
          const result = mod?.ok
            ? await sql<Array<{ sealed_count: string }>>`
                select count(*) as sealed_count from (
                  select id from libraries
                   where settings->>'discogsToken' like 'enc:%' or settings->>'acoustidKey' like 'enc:%'
                  union
                  select library_id from decider_library_settings where sealed_key like 'enc:%'
                ) sealed`
            : await sql<Array<{ sealed_count: string }>>`
                select count(*) as sealed_count from libraries
                 where settings->>'discogsToken' like 'enc:%' or settings->>'acoustidKey' like 'enc:%'`;
          const sealedCount = Number(result[0]?.['sealed_count'] ?? 0);
          if (sealedCount > 0) {
            return {
              id: 'appSecret',
              title: 'App Secret',
              status: 'warn' as const,
              detail: `${sealedCount === 1 ? 'A library keeps' : `${sealedCount} libraries keep`} an encrypted Discogs token, AcoustID key or TypeSafe key, but the secret that unlocks them is not set here`,
              durationMs: Date.now() - start,
            };
          }
          return null;
        });
        if (warnCheck) return warnCheck;
      } catch (err) {
        // Ignore DB errors; just skip the check
      }
    }

    return {
      id: 'appSecret',
      title: 'App Secret',
      status: 'skip',
      detail: 'Not needed here: no encrypted provider keys to unlock',
      durationMs: Date.now() - start,
    };
  }

  // Same rule as the api boot: under 32 characters fails; a hex-only value
  // under 64 characters (< 32 bytes of entropy) warns and names the rotation path.
  const isHex = /^[0-9a-fA-F]+$/.test(secret);
  if (secret.length < 32) {
    return {
      id: 'appSecret',
      title: 'App Secret',
      status: 'fail',
      detail: `The secret is too short: ${plural(secret.length, 'character')}, it needs at least 32`,
      durationMs: Date.now() - start,
    };
  }
  if (isHex && secret.length < 64) {
    return {
      id: 'appSecret',
      title: 'App Secret',
      status: 'warn',
      detail: `The secret is ${plural(secret.length, 'hex character')}; 64 or more makes it hard to guess`,
      durationMs: Date.now() - start,
    };
  }

  return {
    id: 'appSecret',
    title: 'App Secret',
    status: 'pass',
    detail: 'Set and long enough',
    durationMs: Date.now() - start,
  };
}

// Check 9: build identity across processes (XO-313). The heartbeat rows carry
// each worker's sha; this process's own sha comes from readBuildInfo(), so
// run from the app container the check compares app vs workers, and run from
// a dev checkout it simply reports what the workers are on.
export async function checkWorkerVersions(databaseUrl: string, sharedSql?: postgres.Sql): Promise<Check> {
  const start = Date.now();
  try {
    const { readBuildInfo } = await import('@tagave/core');
    const me = readBuildInfo();
    return await withDoctorSql(databaseUrl, sharedSql, async (sql) => {
      const rows = await sql`
        select worker_id, info->>'sha' as sha
        from worker_heartbeats
        where seen_at > now() - interval '120 seconds'`;
      if (rows.length === 0) {
        return { id: 'versions', title: 'Build Versions', status: 'skip' as const, detail: `No worker is running to compare with; the app runs ${me.version}${me.sha ? ` (${me.sha})` : ''}`, durationMs: Date.now() - start };
      }
      const shas = new Map<string, number>();
      for (const r of rows) {
        const sha = (r['sha'] as string | null) ?? 'unknown';
        shas.set(sha, (shas.get(sha) ?? 0) + 1);
      }
      const summary = [...shas.entries()].map(([sha, n]) => `${sha} (${plural(n, 'worker')})`).join(', ');
      const mine = me.sha ?? 'unknown';
      const allMatch = shas.size === 1 && shas.has(mine);
      return {
        id: 'versions',
        title: 'Build Versions',
        status: allMatch ? ('pass' as const) : ('warn' as const),
        detail: allMatch
          ? `The app and ${plural(rows.length, 'worker')} run the same build (${mine})`
          : `The app runs ${mine} but the workers run ${summary}; deploy again so they match`,
        durationMs: Date.now() - start,
      };
    });
  } catch (err) {
    return { id: 'versions', title: 'Build Versions', status: 'fail', detail: `Failed to check: ${(err as Error).message}`, durationMs: Date.now() - start };
  }
}
