/**
 * cache.purge: nightly database upkeep on the facets.refresh worker:
 *  1. Drop provider_cache rows expired more than a week ago, keeping MusicBrainz
 *     release payloads of releases still in the catalogue (tracks.link reads them).
 *  2. Bounded retention pruning for append-only log tables (O-18):
 *     - job_runs (finished rows older than 30 days)
 *     - audit_log (rows older than 180 days)
 *     - player_events (processed rows older than 90 days)
 *     - scans (finished rows older than 90 days, keeping each root's latest scan)
 *
 * Deletes in bounded batches so no statement holds locks or bloats WAL for long.
 */
import type { WorkerContext } from '../../lib/context.js';
import { CACHE_VERSION } from '../../lib/providerCache.js';

export const DEFAULT_LOG_RETENTION_DAYS = {
  jobRuns: 30,
  auditLog: 180,
  playerEvents: 90,
  scans: 90,
} as const;

export interface LogRetentionOptions {
  /** rows per delete statement (default 5000) */
  batchSize?: number;
  /** max delete batches per table per run (default 20 = 100k rows/table/night) */
  maxBatchesPerTable?: number;
  /** days to retain finished job_runs (default 30) */
  jobRunsDays?: number;
  /** days to retain audit_log entries (default 180) */
  auditLogDays?: number;
  /** days to retain processed player_events (default 90) */
  playerEventsDays?: number;
  /** days to retain finished scans (default 90; latest per root always kept) */
  scansDays?: number;
}

export interface LogPruneResult {
  jobRuns: number;
  auditLog: number;
  playerEvents: number;
  scans: number;
}

export interface CachePurgeJobData extends LogRetentionOptions {
  /** days past expires_at before a provider_cache row goes (default 7) */
  graceDays?: number;
}

async function deleteInBatches(
  batchSize: number,
  maxBatches: number,
  runBatch: () => Promise<number>,
): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = await runBatch();
    total += n;
    if (n < batchSize) break;
  }
  return total;
}

/**
 * Bounded retention pruning for append-only log tables (O-18).
 * Never prunes active/running jobs, unprocessed player events, running scans,
 * or the most recent scan of any scan root.
 */
export async function pruneLogTables(
  ctx: Pick<WorkerContext, 'sql' | 'logger'>,
  opts: LogRetentionOptions = {},
): Promise<LogPruneResult> {
  const batchSize = Math.max(1, opts.batchSize ?? 5000);
  const maxBatches = Math.max(1, opts.maxBatchesPerTable ?? 20);
  const jobRunsDays = Math.max(1, opts.jobRunsDays ?? DEFAULT_LOG_RETENTION_DAYS.jobRuns);
  const auditLogDays = Math.max(1, opts.auditLogDays ?? DEFAULT_LOG_RETENTION_DAYS.auditLog);
  const playerEventsDays = Math.max(1, opts.playerEventsDays ?? DEFAULT_LOG_RETENTION_DAYS.playerEvents);
  const scansDays = Math.max(1, opts.scansDays ?? DEFAULT_LOG_RETENTION_DAYS.scans);

  const jobRuns = await deleteInBatches(batchSize, maxBatches, async () => {
    const res = await ctx.sql`
      delete from job_runs
       where id in (
         select id from job_runs
          where state not in ('created', 'active', 'running')
            and created_at < now() - make_interval(days => ${jobRunsDays})
          limit ${batchSize}
       )`;
    return res.count;
  });

  const auditLog = await deleteInBatches(batchSize, maxBatches, async () => {
    const res = await ctx.sql`
      delete from audit_log
       where id in (
         select id from audit_log
          where at < now() - make_interval(days => ${auditLogDays})
          limit ${batchSize}
       )`;
    return res.count;
  });

  const playerEvents = await deleteInBatches(batchSize, maxBatches, async () => {
    const res = await ctx.sql`
      delete from player_events
       where id in (
         select id from player_events
          where processed_at is not null
            and occurred_at < now() - make_interval(days => ${playerEventsDays})
          limit ${batchSize}
       )`;
    return res.count;
  });

  const scans = await deleteInBatches(batchSize, maxBatches, async () => {
    const res = await ctx.sql`
      delete from scans
       where id in (
         select s.id from scans s
          where s.status <> 'running'
            and s.started_at < now() - make_interval(days => ${scansDays})
            and s.id not in (
              select distinct on (s2.scan_root_id) s2.id
                from scans s2
               order by s2.scan_root_id, s2.started_at desc
            )
          limit ${batchSize}
       )`;
    return res.count;
  });

  const result: LogPruneResult = { jobRuns, auditLog, playerEvents, scans };
  if (jobRuns + auditLog + playerEvents + scans > 0) {
    ctx.logger.info(result, 'cache.purge: pruned old log rows');
  }
  return result;
}

export async function cachePurgeJob(
  ctx: WorkerContext,
  data: CachePurgeJobData = {},
): Promise<{ deleted: number; pruned: LogPruneResult }> {
  const graceDays = data.graceDays ?? 7;
  const batchSize = data.batchSize ?? 5000;
  const releasePrefix = `${CACHE_VERSION}:release:`;
  let deleted = 0;
  for (;;) {
    const rows = await ctx.sql`
      delete from provider_cache
       where id in (
         select pc.id from provider_cache pc
          where pc.expires_at < now() - make_interval(days => ${graceDays})
            and not (pc.provider = 'musicbrainz'
                     and pc.cache_key like ${releasePrefix + '%'}
                     and exists (select 1 from releases r
                                  where r.mbid = substr(pc.cache_key, ${releasePrefix.length + 1})))
          limit ${batchSize})
      returning 1`;
    deleted += rows.length;
    if (rows.length < batchSize) break;
  }
  ctx.logger.info({ deleted, graceDays }, 'cache.purge: expired provider_cache rows deleted');
  const pruned = await pruneLogTables(ctx, data);
  return { deleted, pruned };
}
