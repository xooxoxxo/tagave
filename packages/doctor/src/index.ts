import postgres from 'postgres';
import {
  checkDatabase,
  checkMigrations,
  checkContactString,
  checkWorkerHeartbeat,
  checkWorkerVersions,
  checkScanRoots,
  checkCacheDir,
  checkProviders,
  checkAppSecret,
  type Check,
} from './checks.js';
import { checkBackups } from './backupCheck.js';
import { checkPublicUrl } from './authCheck.js';
import { checkDisk } from './diskCheck.js';
import { checkForwardedHeaders } from './proxyCheck.js';
import { checkPlayerBind, checkPublicHttps, checkSecondFactor, checkTunnel } from './publicChecks.js';

export type { Check, CheckStatus } from './checks.js';
export { remediationFor } from './remediation.js';
export { checkPublicUrl } from './authCheck.js';
export { checkPlayerBind, checkPublicHttps, checkSecondFactor, checkTunnel } from './publicChecks.js';
export { checkForwardedHeaders, createForwardedObserver } from './proxyCheck.js';
export {
  checkDisk,
  diskSpace,
  publicDiskCheck,
  readDiskThresholds,
  resetDiskCache,
  resetDiskStateForTests,
  DEFAULT_DISK_WARN_PCT,
  DEFAULT_DISK_FAIL_PCT,
  type DiskSpaceOptions,
} from './diskCheck.js';
export {
  migrateOnBoot,
  preMigrationBackup,
  backupFolderProblem,
  preMigrationKeep,
  skipPreMigrationBackup,
  allowSchemaSkew,
  PREMIGRATE_KIND,
} from './premigrate.js';
export {
  BACKUP_KINDS,
  CLI_BACKUP_KINDS,
  KEEP_PRE_UPDATE_DEFAULT,
  EXCLUDED_TABLE_DATA,
  excludedTableData,
  SETTINGS_LIMITS,
  applyRetention,
  kindDeletes,
  nextNightlyRun,
  parseCliBackupKind,
  pruneKind,
  summarizeKinds,
  defaultBackupDir,
  defaultBackupSettings,
  deleteBackup,
  isSafeBackupName,
  listBackups,
  pgDumpBin,
  pgRestoreBin,
  readBackupSettings,
  readBackupStatus,
  retentionDeletes,
  runBackup,
  runRecordedBackup,
  writeBackupSettings,
  type BackupEntry,
  type BackupKind,
  type BackupKindSummary,
  type BackupRunRecord,
  type BackupSettings,
  type BackupStatusFile,
  type RetentionPolicy,
} from './backup.js';
export { inferBackupVersions, readUpdateHistory, type UpdateHistoryRow } from './backupVersions.js';
export { runRestore, type RestoreOptions, type RestoreResult } from './restore.js';
export { MODULE_DATA, PurgeRefused, describePurge, purgeModuleData, type ModuleData, type PurgeResult } from './modulePurge.js';

export interface DoctorOptions {
  databaseUrl: string;
  cacheDir?: string;
  /** Pre-migration backup folder; BACKUP_DIR (then CACHE_DIR/backups) when absent. */
  backupDir?: string;
  expectWorkers?: number;
  offline?: boolean;
  /** What the skipped provider check says when offline (the CLI names its flag). */
  offlineDetail?: string;
  /**
   * Ask the local tunnel connector whether it is connected (its /ready, a
   * 2-second probe inside the install). Defaults to !offline: Settings ›
   * Status turns it on while staying offline for metadata providers; /health
   * and `--offline` leave it off.
   */
  tunnelProbe?: boolean;
  timeoutMs?: number;
  /** Only this library's music folders; every library's when absent. */
  libraryId?: string;
  /** Look for each music folder on this host too (default true). */
  probeHost?: boolean;
  /** Optional shared postgres.js pool to reuse across all checks instead of opening fresh connections. */
  sql?: postgres.Sql;
}

export interface DoctorResult {
  ok: boolean;
  checks: Check[];
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorResult> {
  const {
    databaseUrl,
    cacheDir,
    expectWorkers = 1,
    offline = false,
    offlineDetail,
    tunnelProbe = !offline,
    timeoutMs = 10000,
    libraryId,
    probeHost,
    backupDir,
    sql: sharedSql,
  } = opts;

  const ownSql = sharedSql ? undefined : postgres(databaseUrl, { max: 1, connect_timeout: 5, onnotice: () => undefined });
  const sql = sharedSql ?? ownSql!;

  try {
    const checks: Check[] = [];

    // Run all checks in sequence, sharing one Postgres pool/connection
    checks.push(await checkDatabase(databaseUrl, sql));
    checks.push(await checkMigrations(databaseUrl, undefined, sql));
    checks.push(await checkContactString(databaseUrl, sql));
    checks.push(await checkWorkerHeartbeat(databaseUrl, expectWorkers, sql));
    checks.push(await checkWorkerVersions(databaseUrl, sql));
    checks.push(await checkScanRoots(databaseUrl, {
      ...(libraryId ? { libraryId } : {}),
      ...(probeHost !== undefined ? { probeHost } : {}),
      sql,
    }));
    checks.push(await checkCacheDir(cacheDir));
    checks.push(await checkBackups(databaseUrl, { ...(backupDir ? { backupDir } : {}), sql }));
    checks.push(await checkDisk({
      databaseUrl,
      ...(cacheDir ? { cacheDir } : {}),
      ...(backupDir ? { backupDir } : {}),
      sql,
    }));
    checks.push(await checkProviders(databaseUrl, offline, timeoutMs, offlineDetail, sql));
    checks.push(await checkAppSecret(databaseUrl, sql));
    checks.push(await checkPublicUrl(databaseUrl, process.env, sql));
    checks.push(checkPublicHttps(process.env));
    checks.push(await checkSecondFactor(sql, process.env));
    checks.push(checkPlayerBind(process.env));
    checks.push(await checkTunnel(process.env, fetch, { offline: !tunnelProbe }));
    checks.push(await checkForwardedHeaders(cacheDir));

    // Determine if all checks passed (warnings are not failures)
    const ok = checks.every((c) => c.status !== 'fail');

    return { ok, checks };
  } finally {
    if (ownSql) await ownSql.end({ timeout: 2 }).catch(() => undefined);
  }
}
