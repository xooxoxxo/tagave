import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { DECIDER_ACCEPT_EXPIRE_SECONDS, DECIDER_RUN_EXPIRE_SECONDS, autotaggerEnabled, failStaleBatches, listMigrationChain, maintenanceSender, makeDb, pauseStaleRuns, recoverMaintenanceTasks } from '@tagave/db';
import { readBuildInfo, WORKER_QUEUES, workedWith } from '@tagave/core';
import { setCooldownObserver } from './lib/pacer.js';
import { fileGate } from './lib/fileGate.js';
import { startWatchdog, tracked, withTimeout, JobTimeoutError } from './lib/watchdog.js';
import { LONG_JOB_QUEUES, prepareWorkerQueues } from './lib/queueSetup.js';
import type { WorkerContext } from './lib/context.js';
import { isManualRequest, plainFailure, recordIdentifyOutcome } from './lib/identifyRuns.js';
import { scanRootJob, type ScanRootJobData } from './jobs/scanRoot.js';
import { scanDirJob, type ScanDirJobData } from './jobs/scanDir.js';
import { scanSweepJob, type ScanSweepJobData } from './jobs/scanSweep.js';
import { rootsValidateJob, type RootsValidateJobData } from './jobs/rootsValidate.js';
import { startFolderWatch, type FolderWatch } from './lib/folderWatch/watch.js';
import { scanParseJob, type ScanParseJobData } from './jobs/scanParse.js';
import { filesBackfillDigestJob, type FilesBackfillDigestJobData } from './jobs/filesBackfillDigest.js';
import { clusterDirJob, type ClusterDirJobData } from './jobs/clusterDir.js';
import { clusterRepairDiscsJob, type ClusterRepairDiscsJobData } from './jobs/clusterRepairDiscs.js';
import { clusterBackfillLooseJob, type ClusterBackfillLooseJobData } from './jobs/clusterBackfillLoose.js';
import { booksGroupJob, type BooksGroupJobData } from './jobs/booksGroup.js';
import { identifyAlbumJob, type IdentifyAlbumJobData } from './jobs/identifyAlbum.js';
import { identifySweepJob, type IdentifySweepJobData } from './jobs/identifySweep.js';
import { enrichReleaseJob, type EnrichReleaseJobData } from './jobs/enrichRelease.js';
import { enrichSweepJob, type EnrichSweepJobData } from './jobs/enrichSweep.js';
import { editionsFetchJob, type EditionsFetchJobData } from './jobs/editionsFetch.js';
import { artFetchTask, artRefreshKey, artSweepJob, type ArtFetchJobData, type ArtSweepJobData } from './jobs/artFetch.js';
import { artThumbJob, artThumbSweepJob, type ArtThumbJobData, type ArtThumbSweepJobData } from './jobs/artThumb.js';
import { gapsRecomputeJob, type GapsRecomputeJobData } from './jobs/gapsRecompute.js';
import { filterCountsRefreshJob, type FilterCountsRefreshJobData } from './jobs/filterCountsRefresh.js';
import { cachePurgeJob, type CachePurgeJobData } from './jobs/cachePurge.js';
import { mcPurgeJob, type McPurgeJobData } from './jobs/mcPurge.js';
import { connectionsPullJob, type ConnectionsPullJobData } from './jobs/connectionsPull.js';
import { listenLinksResolveJob, type ListenLinksResolveJobData } from './jobs/listenLinksResolve.js';
import { similarArtistsFetchJob, type SimilarArtistsFetchJobData } from './jobs/similarArtistsFetch.js';
import { DJ_PRIORITY, djAnalyzeJob, type DjAnalyzeJobData } from './jobs/djAnalyze.js';
import { lidarrGetJob, lidarrPollJob, type LidarrGetJobData, type LidarrPollJobData } from './jobs/lidarr.js';
import { poolScanJob } from './jobs/poolScan.js';
import type { PoolScanJobData } from '@tagave/shared';
import { fingerprintAlbumJob, type FingerprintAlbumJobData } from './jobs/fingerprintAlbum.js';
import { fingerprintSweepJob, type FingerprintSweepJobData } from './jobs/fingerprintSweep.js';
import { acoustidLookupJob, type AcoustidLookupJobData } from './jobs/acoustidLookup.js';
import { queueAutoAcceptJob, type QueueAutoAcceptJobData } from './jobs/queueAutoAccept.js';
import { addEditionJob, type AddEditionJobData } from './jobs/addEdition.js';
import { evidenceBackfillJob, type EvidenceBackfillJobData } from './jobs/evidenceBackfill.js';
import { deciderAcceptJob, type DeciderAcceptJobData } from './jobs/deciderAccept.js';
import { deciderRunJob, type DeciderRunJobData } from './jobs/deciderRun.js';
import { deciderTrainJob, type DeciderTrainJobData } from './jobs/deciderTrain.js';
import { collectionSyncJob, collectionPushJob, collectionRemoveJob, type CollectionSyncJobData, type CollectionPushJobData, type CollectionRemoveJobData } from './jobs/collectionSync.js';
import { reviewsFetchJob, type ReviewsFetchJobData } from './jobs/reviewsFetch.js';
import { artistsResolveJob, type ArtistsResolveJobData } from './jobs/artistsResolve.js';
import { artistsEnrichJob, type ArtistsEnrichJobData } from './jobs/artistsEnrich.js';
import { artistsRefreshSweepJob, type ArtistsRefreshSweepJobData } from './jobs/artistsRefreshSweep.js';
import { tagsPreviewJob } from './jobs/tagsPreview.js';
import { tagsApplyJob, type TagsApplyJobData } from './jobs/tagsApply.js';
import { filesTrashJob, type FilesTrashJobData } from './lib/deletions.js';
import { filesUpgradeJob, type FilesUpgradeJobData } from './jobs/filesUpgrade.js';
import { embedCoverJob, type EmbedCoverJobData } from './jobs/embedCover.js';
import { filesSplitJob } from './jobs/filesSplit.js';
import type { FilesSplitJobData } from '@tagave/shared';
import { filesMoveJob } from './jobs/filesMove.js';
import type { FilesMoveJobData } from '@tagave/shared';
import { tagsRevertJob, type TagsRevertJobData } from './jobs/tagsRevert.js';
import { artistRefreshJob, type ArtistRefreshJobData } from './jobs/artistRefresh.js';
import { tracksLinkJob, type TracksLinkJobData } from './jobs/tracksLink.js';
import { libraryIdsFor, pinnedLibraryId } from './lib/libraries.js';
import { groupingSingletonKey } from './lib/appFiles.js';
import { NO_ROOT, batchOutput, parkable, settleBatch, rootOfAlbum, rootOfFile, rootOfPlan, rootOfTrack } from './lib/parking.js';
import { newerMessage, schemaVerdict, schemaWaitMs, waitForCompatibleSchema } from './lib/schemaGuard.js';
import { tagaveEnv } from '@tagave/shared/env';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  logger.error('DATABASE_URL environment variable not set');
  process.exit(1);
}

const M1_PLACEHOLDER_QUEUES: string[] = [];

/** Provider waits are paced at ~1 req/s and capped at 3 lookups; 5 min is far past any honest run. */
const IDENTIFY_JOB_TIMEOUT_MS = 5 * 60_000;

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

  // TAGAVE_QUEUES=identify.album,identify.sweep,artists.resolve,artists.enrich
  // restricts which queues this process works — lets an identify-only worker
  // run beside the file worker. Default: all queues. For identify worker, add
  // artists.resolve,artists.enrich to include artist enrichment jobs.
  const queueList = tagaveEnv('QUEUES');
  const only = queueList ? new Set(queueList.split(',').map((q) => q.trim())) : null;
  const wants = (q: string) => !only || only.has(q);

  // Before any handler claims work: tasks a stopped worker left behind (an
  // update, a restart) on the queues this worker serves. pg-boss would hold
  // their jobs 'active' for hours; cut points and cover lookups run again,
  // a split or Tag Plan waits for the owner's Continue.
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

  // The park rule (vault "tagave - Offline Library Spec", section 4): each
  // handler of a queue that reads the music folder (MUSIC_FOLDER_QUEUES, and
  // books.group) runs its jobs through parkable(), so a job that meets an
  // offline folder waits in parked_jobs, completed with { parked: true }, and
  // the folder watch sends it again when the folder is back. Not the owner's
  // file actions (files.split, files.move, files.upgrade, files.trash): they
  // stop and wait for the owner's Continue (Decision 2).
  const scanKey = (d: { scanRootId: string }) => `scan:${d.scanRootId}`;
  let folderWatch: FolderWatch | null = null;
  if (wants('scan.root')) {
    await boss.work<ScanRootJobData>('scan.root', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        logger.info({ jobId: job.id, data: job.data }, 'scan.root start');
        results.push(await parkable<ScanRootJobData>(ctx, 'scan.root', (d) => d.scanRootId, scanKey, ({ id, data }) =>
          tracked('scan.root', id, data.scanRootId, () => scanRootJob(ctx, data)))(job));
      }
      return batchOutput(results);
    });

    await boss.work<RootsValidateJobData>('roots.validate', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        logger.info({ jobId: job.id, data: job.data }, 'roots.validate start');
        results.push(await parkable<RootsValidateJobData>(ctx, 'roots.validate', (d) => d.scanRootId ?? null,
          (d) => (d.scanRootId ? `roots.validate:${d.scanRootId}` : null), ({ data }) => rootsValidateJob(ctx, data))(job));
      }
      return batchOutput(results);
    });

    // Boot enqueue validation of all roots (spec LIB-1)
    await boss.send('roots.validate', {}, { singletonKey: 'roots.validate:all' });
    // Every 10 minutes validate all roots (spec LIB-1)
    await boss.schedule('roots.validate', '*/10 * * * *', {}, {});
    // Each music folder's status, every 30 s (vault "tagave - Offline Library Spec", "The folder watch").
    folderWatch = startFolderWatch(ctx);
  }

  // One folder at a time (the album page's "Rescan this folder"); shares the
  // walker with scan.root, so it lives on the same worker.
  if (wants('scan.dir')) await boss.work<ScanDirJobData>('scan.dir', { batchSize: 1 }, async (jobs) => {
    const results = [];
    for (const job of jobs) {
      logger.info({ jobId: job.id, data: job.data }, 'scan.dir start');
      // one parked per root: the return's scan of the root covers every folder
      results.push(await parkable<ScanDirJobData>(ctx, 'scan.dir', (d) => d.scanRootId, scanKey, ({ data }) => scanDirJob(ctx, data))(job));
    }
    return batchOutput(results);
  });

  // Per-root poll (spec LIB-4): quick scans at each root's interval, a full
  // scan weekly; checked every 10 minutes.
  if (wants('scan.sweep')) {
    await boss.work<ScanSweepJobData>('scan.sweep', { batchSize: 1 }, async (jobs) => {
      // a sweep over every root: no root of its own to park on, it skips an offline root itself
      for (const job of jobs) await parkable<ScanSweepJobData>(ctx, 'scan.sweep', NO_ROOT, () => null, ({ data }) => scanSweepJob(ctx, data))(job);
    });
    await boss.schedule('scan.sweep', '*/10 * * * *', {}, { singletonKey: 'scan.sweep' });
  }

  if (wants('scan.parse')) {
    await boss.work<ScanParseJobData>('scan.parse', { batchSize: 4, pollingIntervalSeconds: 1 }, async (jobs) => {
      return settleBatch(ctx, 'scan.parse', jobs, (job) => parkable<ScanParseJobData>(ctx, 'scan.parse',
        (d) => (d.audioFileIds[0] ? rootOfFile(ctx, d.audioFileIds[0]) : null), () => null, ({ data }) => scanParseJob(ctx, data))(job));
    });
    // core_tags_digest for rows parsed before 0052 (move-safe scanning §3)
    await boss.work<FilesBackfillDigestJobData>('files.backfillDigest', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await filesBackfillDigestJob(ctx, job.data ?? {});
    });
    await boss.send('files.backfillDigest', {}, { singletonKey: 'files.backfillDigest' });
  }

  if (wants('cluster.dir')) {
    await boss.work<ClusterDirJobData>('cluster.dir', { batchSize: 6 }, async (jobs) => {
      return settleBatch(ctx, 'cluster.dir', jobs, (job) => parkable<ClusterDirJobData>(ctx, 'cluster.dir', (d) => d.scanRootId,
        (d) => groupingSingletonKey('cluster.dir', d.scanRootId, d.dirPath), ({ data }) => clusterDirJob(ctx, data))(job));
    });
    // folders of loose files clustered before untagged files formed albums (QA Q-05)
    await boss.work<ClusterBackfillLooseJobData>('cluster.backfillLoose', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) results.push(await clusterBackfillLooseJob(ctx, job.data ?? {}));
      return results.length === 1 ? results[0] : results;
    });
    await boss.send('cluster.backfillLoose', {}, { singletonKey: 'cluster.backfillLoose' });
    // the books app's grouping job (the spike, TAGAVE_DEV_APPS): it reads covers from the files, so it
    // rides with cluster.dir on the file worker; it does nothing while the books app is off
    await boss.work<BooksGroupJobData>('books.group', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        results.push(await parkable<BooksGroupJobData>(ctx, 'books.group', (d) => d.scanRootId,
          (d) => groupingSingletonKey('books.group', d.scanRootId, d.dirPath), ({ data }) => booksGroupJob(ctx, data))(job));
      }
      return batchOutput(results);
    });
  }

  // Run by hand after the disc-aware clustering ships: sweeps the library for
  // the multi-disc layouts, re-clusters them and re-identifies what changed.
  // The handler's return value becomes the job's output, so the counts a
  // dryRun pass reports are readable from pgboss.job.output.
  if (wants('cluster.repairDiscs')) await boss.work<ClusterRepairDiscsJobData>('cluster.repairDiscs', { batchSize: 1 }, async (jobs) => {
    const results = [];
    for (const job of jobs) {
      logger.info({ jobId: job.id, data: job.data }, 'cluster.repairDiscs start');
      results.push(await clusterRepairDiscsJob(ctx, job.data));
    }
    return results.length === 1 ? results[0] : results;
  });

  // Three albums in flight: provider calls still go one at a time through
  // the shared pacer, but DB work, Discogs and scoring overlap instead of
  // leaving MusicBrainz idle (measured 2/min at batchSize 1, p50 12 s/job).
  // Each job is bounded on its own (XO-318): one that hangs is failed alone
  // through boss.fail() and pg-boss retries it later; the batch completes
  // the rest as usual.
  // XO-379: independent pollers, one job each (a single work() with batchSize
  // N fetches the next batch only after the whole batch returns). Two queues
  // run the same job: identify.album (sweep/manual/triage; the Discogs-only
  // first pass takes ~2 s) and identify.acoustid (fingerprint-backed, always
  // MusicBrainz-bound: ~1–3 min each while MB is busy). Separate pollers keep
  // the MB-bound jobs from occupying every slot; provider calls still
  // serialise through the shared pacers, so this adds no traffic.
  const identifyHandler = (queue: 'identify.album' | 'identify.acoustid') => async (jobs: Array<{ id: string; data: IdentifyAlbumJobData }>) => {
    const results = await Promise.allSettled(jobs.map((job) =>
      tracked(queue, job.id, job.data.localAlbumId, () =>
        withTimeout(IDENTIFY_JOB_TIMEOUT_MS, `${queue} ${job.data.localAlbumId}`, () => identifyAlbumJob(ctx, job.data, { jobId: job.id })))));
    for (const [i, r] of results.entries()) {
      if (r.status !== 'rejected') continue;
      const job = jobs[i]!;
      const err = r.reason as Error;
      // A run that threw has recorded its own failure; a timed-out one is
      // still in flight, so the owner's request says so here.
      if (err instanceof JobTimeoutError && isManualRequest(job.data)) {
        await recordIdentifyOutcome(ctx, job.data, job.id, { outcome: 'failed', message: plainFailure(err) });
      }
      logger.error({ queue, jobId: job.id, localAlbumId: job.data.localAlbumId, err: err.message, timedOut: err instanceof JobTimeoutError }, 'identify job failed');
      await boss.fail(queue, job.id, { message: err.message });
    }
  };
  const IDENTIFY_WORKERS = Number(process.env['IDENTIFY_CONCURRENCY'] ?? 5);
  const ACOUSTID_IDENTIFY_WORKERS = Number(process.env['ACOUSTID_IDENTIFY_CONCURRENCY'] ?? 3);
  if (wants('identify.album')) for (let w = 0; w < IDENTIFY_WORKERS; w++) {
    await boss.work<IdentifyAlbumJobData>('identify.album', { batchSize: 1, pollingIntervalSeconds: 1 }, identifyHandler('identify.album'));
  }
  // Review matches › "Not listed?": rides with identify.album (same providers,
  // same pacers). The handler's return value is the job output the API reads.
  if (wants('identify.album')) {
    await boss.work<AddEditionJobData>('edition.add', { batchSize: 1, pollingIntervalSeconds: 1 }, async (jobs) => {
      const job = jobs[0]!;
      return withTimeout(IDENTIFY_JOB_TIMEOUT_MS, `edition.add ${job.data.localAlbumId}`, () => addEditionJob(ctx, job.data));
    });
  }
  // Matching evidence for albums identified before it was kept: re-scored
  // from stored candidates (no network); albums in review whose release data
  // was never stored are re-identified. Rides with identify.album. Only while
  // the autotagger is on (its deciders read the evidence): an install that
  // never turns it on keeps its stored distances as they are. Turning it on
  // sends the sweep (api › routes/autotagger.ts); every boot while on resumes it.
  if (wants('identify.album')) {
    await boss.work<EvidenceBackfillJobData>('evidence.backfill', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        if (!(await autotaggerEnabled(ctx.sql))) {
          ctx.logger.info('evidence backfill: autotagger off, nothing done');
          continue;
        }
        results.push(await evidenceBackfillJob(ctx, job.data ?? {}));
      }
      return results.length === 1 ? results[0] : results;
    });
    try {
      if (await autotaggerEnabled(ctx.sql)) await boss.send('evidence.backfill', {}, { singletonKey: 'evidence.backfill' });
    } catch (err) {
      ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'evidence backfill not queued');
    }
  }
  // Accept batches (the owner's rules, a decider run) and their undo: rides
  // with identify.album, database-only, one batch at a time.
  if (wants('identify.album')) {
    await boss.work<DeciderAcceptJobData>('decider.accept', { batchSize: 1 }, async (jobs) => {
      // the batch fails only when no retry follows; until then a retry resumes it
      const retryLimit = LONG_JOB_QUEUES['decider.accept']!.retryLimit;
      for (const job of jobs) await deciderAcceptJob(ctx, job.data, { lastAttempt: job.retryCount >= retryLimit });
    });
    // Decider runs (owner-started only): one per library at a time, so the
    // monthly cap check before each call sees every earlier call's cost.
    await boss.work<DeciderRunJobData>('decider.run', { batchSize: 1 }, async (jobs) => {
      // the run fails only when no retry follows; until then a retry resumes it
      const retryLimit = LONG_JOB_QUEUES['decider.run']!.retryLimit;
      for (const job of jobs) await deciderRunJob(ctx, job.data, { lastAttempt: job.retryCount >= retryLimit, signal: job.signal });
    });
    // Local decider training (owner-started): database-only, one per library at a time;
    // a refusal (module off, too few owner decisions) is a result, not a retry.
    await boss.work<DeciderTrainJobData>('decider.train', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await deciderTrainJob(ctx, job.data);
    });
    // A batch whose run died with the last worker (job expired after its last
    // retry) reads failed from boot on; enrich.sweep repeats this nightly.
    try {
      const stale = await failStaleBatches(ctx.sql);
      if (stale.length > 0) ctx.logger.warn({ batches: stale }, 'accept batches with no run left marked failed');
    } catch (err) {
      ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'stale accept batch check failed');
    }
    // likewise a decider run left running with no job: paused, so the owner can resume it
    try {
      const stopped = await pauseStaleRuns(ctx.sql);
      if (stopped.length > 0) ctx.logger.warn({ runs: stopped }, 'decider runs with no job left paused as stopped');
    } catch (err) {
      ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'stale decider run check failed');
    }
  }
  // Music Connections pulls from linked apps (Settings › Modules › Music Connections), on the
  // identify worker (spec §4). The tick every 15 minutes queues each due link;
  // Sync now and backoff retries send a link's own job.
  if (wants('identify.album')) {
    await boss.work<ConnectionsPullJobData>('connections.pull', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      for (const job of jobs) await connectionsPullJob(ctx, job.data);
    });
    await boss.schedule('connections.pull', '*/15 * * * *', {}, { singletonKey: 'connections.pull:tick' });
  }
  // Listen elsewhere's link lookups (the listen-links module), on the identify
  // worker: MusicBrainz shares identify's pacer. Pages send one album's or
  // artist's job when opened; a nightly sweep looks up a few followed
  // artists' missing albums. Off (Settings › Modules), every run skips.
  if (wants('identify.album')) {
    await boss.work<ListenLinksResolveJobData>('listenLinks.resolve', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      for (const job of jobs) await listenLinksResolveJob(ctx, job.data);
    });
    await boss.schedule('listenLinks.resolve', '40 3 * * *', { sweep: true }, { singletonKey: 'listen:sweep' });
  }
  // Similar artists (the similar-artists module), on the identify worker
  // with the other outside lookups. An artist page sends its artist's job
  // when the list is missing or a week old; a daily sweep fetches again the
  // lists that are a week old. Off (Settings › Modules), every run skips.
  if (wants('identify.album')) {
    await boss.work<SimilarArtistsFetchJobData>('similarArtists.fetch', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      for (const job of jobs) await similarArtistsFetchJob(ctx, job.data);
    });
    await boss.schedule('similarArtists.fetch', '10 4 * * *', { sweep: true }, { singletonKey: 'similar:sweep' });
  }
  // Get missing albums through Lidarr (the lidarr module), on the identify
  // worker: calls to the owner's Lidarr. The poll every 5 minutes asks
  // nothing while no request is open; a Get sends one soon after.
  if (wants('identify.album')) {
    await boss.work<LidarrPollJobData>('lidarr.poll', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      for (const job of jobs) {
        const out = await lidarrPollJob(ctx, job.data ?? {});
        if (!('skipped' in out) || out.skipped !== 'nothing open') logger.info({ jobId: job.id, ...out }, 'lidarr.poll');
      }
    });
    await boss.schedule('lidarr.poll', '*/5 * * * *', {}, { singletonKey: 'lidarr.poll' });
    await boss.work<LidarrGetJobData>('lidarr.get', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      for (const job of jobs) logger.info({ jobId: job.id, artistId: job.data.artistId, ...(await lidarrGetJob(ctx, job.data)) }, 'lidarr.get');
    });
  }
  if (wants('identify.acoustid')) for (let w = 0; w < ACOUSTID_IDENTIFY_WORKERS; w++) {
    await boss.work<IdentifyAlbumJobData>('identify.acoustid', { batchSize: 1, pollingIntervalSeconds: 1 }, identifyHandler('identify.acoustid'));
  }

  if (wants('identify.sweep')) {
    await boss.work<IdentifySweepJobData>('identify.sweep', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await identifySweepJob(ctx, job.data);
    });
    // Keep the sweep fed and its status row fresh (XO-309): every 5 minutes
    // top up the identify queue from pending albums and refresh coverage/ETA.
    await boss.schedule('identify.sweep', '*/5 * * * *', { topUp: true }, {});
  }

  if (wants('enrich.release')) {
    await boss.work<EnrichReleaseJobData>('enrich.release', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await enrichReleaseJob(ctx, job.data);
    });

    await boss.work<EditionsFetchJobData>('editions.fetch', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await editionsFetchJob(ctx, job.data);
    });

    // The daily schedule sends no libraryId: the sync then runs per library.
    await boss.work<Partial<CollectionSyncJobData>>('collection.sync', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        for (const libraryId of await libraryIdsFor(ctx, job.data.libraryId)) {
          await collectionSyncJob(ctx, { ...job.data, libraryId });
        }
      }
    });

    await boss.work<CollectionPushJobData>('collection.push', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await collectionPushJob(ctx, job.data);
    });

    await boss.work<CollectionRemoveJobData>('collection.remove', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await collectionRemoveJob(ctx, job.data);
    });

    // Daily collection.sync at 04:15 (spec COL-1), for every library unless
    // TAGAVE_LIBRARY_ID pins one.
    const syncLibrary = pinnedLibraryId();
    await boss.schedule('collection.sync', '15 4 * * *', syncLibrary ? { libraryId: syncLibrary } : {}, {});
  }

  if (wants('enrich.sweep')) {
    // XO-379 pass 2: the MusicBrainz bridge runs at night, hourly 02:00–06:00,
    // Discogs-only releases first (url-rels, then barcode / catalogue number).
    // 400 per run ≈ 2,000 releases a night at MB's pace.
    await boss.schedule('enrich.sweep', '0 2-6 * * *', { limit: 400 }, { singletonKey: 'enrich.sweep' });
  }
  if (wants('enrich.sweep')) await boss.work<EnrichSweepJobData>('enrich.sweep', { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) await enrichSweepJob(ctx, job.data);
  });

  if (wants('art.fetch')) {
    await boss.work<ArtFetchJobData>('art.fetch', { batchSize: 4 }, async (jobs) => {
      // a task's lookup parks as its task (runMaintenance); a plain one as its job
      return settleBatch(ctx, 'art.fetch', jobs, (job) => parkable<ArtFetchJobData>(ctx, 'art.fetch', (d) => rootOfAlbum(ctx, d.localAlbumId),
        (d) => (d.maintenance ? null : d.refresh ? artRefreshKey(d.localAlbumId) : `art:${d.localAlbumId}`), ({ data }) => artFetchTask(ctx, data))(job));
    });
    // Cover thumbnails are not in backups (0046): rebuild missing ones from
    // the originals on this worker's cache volume. Swept at start (after a
    // restore every one is missing), nightly, and when the api serves a
    // placeholder for one.
    await boss.work<ArtThumbJobData>('art.thumb', { batchSize: 4 }, async (jobs) => {
      await Promise.all(jobs.map((job) => artThumbJob(ctx, job.data)));
    });
    // A worker pinned to one library (TAGAVE_LIBRARY_ID) sweeps only that
    // library's covers. Either way only originals under this worker's own
    // CACHE_DIR are used, so a worker-files on another computer never takes
    // a cover it does not hold for lost.
    const thumbLibrary = pinnedLibraryId();
    await boss.work<ArtThumbSweepJobData>('art.thumbSweep', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        await artThumbSweepJob(ctx, { ...(thumbLibrary ? { libraryId: thumbLibrary } : {}), ...(job.data ?? {}) });
      }
    });
    await boss.send('art.thumbSweep', {}, { singletonKey: 'art.thumbSweep' });
    await boss.schedule('art.thumbSweep', '30 4 * * *', {}, { singletonKey: 'art.thumbSweep' });
  }

  if (wants('art.sweep')) {
    // Albums without a cover get one lookup each (embedded art, the folder's
    // cover.jpg, then online art), so a scan's local covers show within
    // minutes. Nothing else queues art.fetch for a newly scanned album.
    const artLibrary = pinnedLibraryId();
    await boss.work<ArtSweepJobData>('art.sweep', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        await artSweepJob(ctx, { ...(artLibrary ? { libraryId: artLibrary } : {}), ...(job.data ?? {}) });
      }
    });
    await boss.schedule('art.sweep', '*/5 * * * *', {}, { singletonKey: 'art.sweep' });
  }

  if (wants('queue.autoaccept')) await boss.work<QueueAutoAcceptJobData>('queue.autoaccept', { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) await queueAutoAcceptJob(ctx, job.data);
  });

  // Per opened album only — never swept (spec REV-1); shares the MB pacer.
  if (wants('reviews.fetch')) await boss.work<ReviewsFetchJobData>('reviews.fetch', { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) await reviewsFetchJob(ctx, job.data);
  });

  if (wants('artists.resolve')) {
    await boss.work<ArtistsResolveJobData>('artists.resolve', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await artistsResolveJob(ctx, job.data);
    });
    // Schedule every 10 minutes, ~2 req/min (20 RGs per run at 30s TTL each)
    await boss.schedule('artists.resolve', '*/10 * * * *', {}, { singletonKey: 'artists.resolve' });
  }

  if (wants('artists.enrich')) {
    await boss.work<ArtistsEnrichJobData>('artists.enrich', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await artistsEnrichJob(ctx, job.data);
    });
  }

  if (wants('artists.refresh')) {
    await boss.work<ArtistsRefreshSweepJobData>('artists.refresh', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await artistsRefreshSweepJob(ctx, job.data);
    });
    // Weekly sweep every Monday at 05:00 (spec: weekly, gated by discographyRefreshEnabled)
    await boss.schedule('artists.refresh', '0 5 * * 1', {}, { singletonKey: 'artists.refresh' });
  }

  if (wants('artist.refresh')) {
    await boss.work<ArtistRefreshJobData>('artist.refresh', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await artistRefreshJob(ctx, job.data);
    });
  }

  if (wants('tracks.link')) {
    await boss.work<TracksLinkJobData>('tracks.link', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        logger.info({ jobId: job.id, data: job.data }, 'tracks.link start');
        await tracksLinkJob(ctx, job.data);
      }
    });
    // Sweep every 5 minutes to link unlinked albums, and once at boot: after
    // an upgrade that asks for a relink (0077) the work starts right away and
    // each pass queues the next until nothing is left (jobs/tracksLink.ts).
    await boss.schedule('tracks.link', '*/5 * * * *', { sweep: true }, { singletonKey: 'tracks.link:sweep' });
    await boss.send('tracks.link', { sweep: true }, { singletonKey: 'tracks.link:sweep' });
  }

  // IDN-5 (XO-372): fingerprints on the file worker (needs the mount and fpcalc),
  // AcoustID lookups on the identify worker (shares the provider budget).
  if (wants('fingerprint.album')) {
    await boss.work<FingerprintAlbumJobData>('fingerprint.album', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        results.push(await parkable<FingerprintAlbumJobData>(ctx, 'fingerprint.album', (d) => rootOfAlbum(ctx, d.localAlbumId),
          (d) => `fingerprint:${d.localAlbumId}`, ({ data }) => fingerprintAlbumJob(ctx, data))(job));
      }
      return batchOutput(results);
    });
  }
  if (wants('fingerprint.sweep')) {
    await boss.work<FingerprintSweepJobData>('fingerprint.sweep', { batchSize: 1 }, async (jobs) => {
      // a sweep over every root: no root of its own to park on, it skips an offline root itself
      for (const job of jobs) await parkable<FingerprintSweepJobData>(ctx, 'fingerprint.sweep', NO_ROOT, () => null, ({ data }) => fingerprintSweepJob(ctx, data))(job);
    });
    // a no-op unless a library opted in (settings.fingerprintingEnabled) and has an AcoustID key
    // 30 albums every 10 min ≈ 180/h: about what identify.album clears under
    // MusicBrainz's "server busy" ceiling, so AcoustID candidates (priority 50)
    // neither starve nor pile up ahead of it
    await boss.schedule('fingerprint.sweep', '*/10 * * * *', {}, { singletonKey: 'fingerprint.sweep' });
  }
  // DJ analysis (the dj module), on the file worker beside the fingerprints:
  // ffmpeg decodes each track once at nice 15, one job at a time. The
  // hourly sweep sends the next tracks that need it as their own jobs (the
  // player's asks run ahead of them) and chains the next sweep behind them
  // while there is more. Off (Settings › Modules), every run skips.
  if (wants('fingerprint.album')) {
    await boss.work<DjAnalyzeJobData>('dj.analyze', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        results.push(await parkable<DjAnalyzeJobData>(ctx, 'dj.analyze', (d) => (d?.localTrackId ? rootOfTrack(ctx, d.localTrackId) : null),
          (d) => (d?.localTrackId ? `dj:${d.localTrackId}` : null),
          ({ id, data }) => tracked('dj.analyze', id, data?.localTrackId ?? 'sweep', () => djAnalyzeJob(ctx, data)))(job));
      }
      return batchOutput(results);
    });
    await boss.schedule('dj.analyze', '23 * * * *', { sweep: true }, { singletonKey: 'dj:sweep', priority: DJ_PRIORITY.sweep });
  }
  if (wants('acoustid.lookup')) {
    await boss.work<AcoustidLookupJobData>('acoustid.lookup', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await acoustidLookupJob(ctx, job.data);
    });
  }

  if (wants('facets.refresh')) {
    await boss.work<FilterCountsRefreshJobData>('facets.refresh', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await filterCountsRefreshJob(ctx, job.data);
    });
    // Every minute; a no-op unless albums, gaps or the collection changed since
    // the last build (XO-363). The boot send fills an empty table right away.
    await boss.schedule('facets.refresh', '* * * * *', {}, { singletonKey: 'facets.refresh' });
    await boss.send('facets.refresh', { force: true }, { singletonKey: 'facets.refresh:boot' });

    // Nightly provider_cache cleanup (rides with facets.refresh: database
    // upkeep, no provider calls). 04:45, after the enrich and gaps runs.
    await boss.work<CachePurgeJobData>('cache.purge', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await cachePurgeJob(ctx, job.data);
    });
    await boss.schedule('cache.purge', '45 4 * * *', {}, { singletonKey: 'cache.purge' });

    // Daily Music Connections tombstone cleanup (90 days), same worker: 04:50.
    await boss.work<McPurgeJobData>('mc.purge', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await mcPurgeJob(ctx, job.data);
    });
    await boss.schedule('mc.purge', '50 4 * * *', {}, { singletonKey: 'mc.purge' });
  }

  if (wants('gaps.recompute')) {
    // The nightly schedule sends no libraryId: the recompute then runs per library.
    await boss.work<Partial<GapsRecomputeJobData>>('gaps.recompute', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        for (const libraryId of await libraryIdsFor(ctx, job.data.libraryId)) {
          await gapsRecomputeJob(ctx, { ...job.data, libraryId });
        }
      }
    });
    // nightly at 03:15 (spec: nightly + after identification batches), for
    // every library unless TAGAVE_LIBRARY_ID pins one.
    const gapsLibrary = pinnedLibraryId();
    await boss.schedule('gaps.recompute', '15 3 * * *', gapsLibrary ? { libraryId: gapsLibrary } : {}, {});
    // At every boot (an update included), the album-level gaps of every
    // library: puts right what an operation left stale before album changes
    // rechecked their own gaps (rr85: a merged album still "3 songs missing").
    await boss.send('gaps.recompute', { ...(gapsLibrary ? { libraryId: gapsLibrary } : {}), albumGapsOnly: true },
      { singletonKey: 'gaps.recompute:boot' });
  }

  if (wants('tags.preview')) {
    await boss.work('tags.preview', { batchSize: 1 }, async (jobs: any[]) => {
      const results = [];
      for (const job of jobs) {
        const planId = (job.data as { planId: string }).planId;
        logger.info({ jobId: job.id, planId }, 'tags.preview start');
        results.push(await parkable<{ planId: string }>(ctx, 'tags.preview', (d) => rootOfPlan(ctx, d.planId), (d) => `tag_plan:${d.planId}`,
          ({ id, data }) => tagsPreviewJob(ctx, data.planId, { pgbossId: id }))(job));
      }
      return batchOutput(results);
    });
  }

  if (wants('tags.apply')) {
    await boss.work<TagsApplyJobData>('tags.apply', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        logger.info({ jobId: job.id, planId: job.data.planId }, 'tags.apply start');
        results.push(await parkable<TagsApplyJobData>(ctx, 'tags.apply', (d) => rootOfPlan(ctx, d.planId),
          (d) => (d.maintenance ? null : `tags.apply:${d.planId}`), ({ data }) => tagsApplyJob(ctx, data))(job));
      }
      return batchOutput(results);
    });
    // Deleting (0073): moves into and out of the trash, Empty trash, and the daily
    // run that deletes what has been in the trash for 30 days
    await boss.work<FilesTrashJobData>('files.trash', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) results.push(await filesTrashJob(ctx, job.data ?? {}));
      return results.length === 1 ? results[0] : results;
    });
    await boss.schedule('files.trash', '17 4 * * *', { action: 'sweep' }, {});
    // Whole album in one file (0078): the cut points, then the split itself
    await boss.work<FilesSplitJobData>('files.split', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        logger.info({ jobId: job.id, splitId: job.data.splitId, action: job.data.action }, 'files.split start');
        results.push(await filesSplitJob(ctx, job.data));
      }
      return results.length === 1 ? results[0] : results;
    });
    await boss.work<FilesUpgradeJobData>('files.upgrade', { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) await filesUpgradeJob(ctx, job.data);
    });
    await boss.work<EmbedCoverJobData>('files.embedCover', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        results.push(await parkable<EmbedCoverJobData>(ctx, 'files.embedCover', (d) => rootOfAlbum(ctx, d.albumId), () => null, ({ data }) => embedCoverJob(ctx, data))(job));
      }
      return batchOutput(results);
    });
    // Move to album (0080): the release search, the plan, the move and its undo
    await boss.work<FilesMoveJobData>('files.move', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        logger.info({ jobId: job.id, moveId: job.data.moveId, action: job.data.action }, 'files.move start');
        results.push(await filesMoveJob(ctx, job.data));
      }
      return results.length === 1 ? results[0] : results;
    });
    // The drop pool (0081): every two minutes its folder is read, still albums
    // identified, the confident ones imported (files.move), the rest to Inbox.
    // On the file worker: it reads and makes folders in the music folder. Its
    // MusicBrainz calls share identify's 1 req/s through provider_state.
    await boss.work<PoolScanJobData>('pool.scan', { batchSize: 1, pollingIntervalSeconds: 5 }, async (jobs) => {
      const results = [];
      // the pool is scanned across every root: no root of its own to park on, it skips an offline root itself
      for (const job of jobs) results.push(await parkable<PoolScanJobData>(ctx, 'pool.scan', NO_ROOT, () => null, ({ data }) => poolScanJob(ctx, data ?? {}))(job));
      return results.length === 1 ? results[0] : results;
    });
    await boss.schedule('pool.scan', '*/2 * * * *', {}, { singletonKey: 'pool.scan' });
  }

  if (wants('tags.revert')) {
    await boss.work<TagsRevertJobData>('tags.revert', { batchSize: 1 }, async (jobs) => {
      const results = [];
      for (const job of jobs) {
        logger.info({ jobId: job.id, planId: job.data.planId }, 'tags.revert start');
        results.push(await parkable<TagsRevertJobData>(ctx, 'tags.revert', (d) => rootOfPlan(ctx, d.planId), (d) => `tags.revert:${d.planId}`,
          ({ data }) => tagsRevertJob(ctx, data))(job));
      }
      return batchOutput(results);
    });
  }

  for (const q of M1_PLACEHOLDER_QUEUES) {
    await boss.work(q, async (jobs) => {
      for (const job of jobs) logger.info({ jobId: job.id, queue: q }, 'queue not implemented yet (M1+)');
    });
  }
  logger.info({ queues: queues.length }, 'job handlers registered');

  // Heartbeat: the API's /health reads the live worker_heartbeats rows.
  // It carries the build identity and the served queues so Settings › Updates
  // can show a worker lagging the app (XO-313), plus the worst event-loop lag
  // of the last interval (XO-318).
  const servedQueues = only ? [...only] : ['*'];
  // Written to worker_heartbeats, not job_runs: it must work before the
  // first library exists (a fresh install, before the owner account).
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
    // The app may have been updated under this worker: stop rather than run
    // old code on a newer schema. Restarting then refuses with the same message.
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
  // Beat once now, so the system check sees a worker as soon as it is ready
  // rather than 30 s later.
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
    // A stopped worker must not count as live for two more minutes: after a
    // deploy the system check would report old and new builds side by side.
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
