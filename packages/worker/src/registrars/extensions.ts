import { autotaggerEnabled, failStaleBatches, pauseStaleRuns } from '@tagave/db';
import { similarArtistsFetchJob, type SimilarArtistsFetchJobData } from '../jobs/enrich/similarArtistsFetch.js';
import { collectionPushJob, collectionRemoveJob, collectionSyncJob, type CollectionPushJobData, type CollectionRemoveJobData, type CollectionSyncJobData } from '../jobs/extensions/collectionSync.js';
import { connectionsPullJob, type ConnectionsPullJobData } from '../jobs/extensions/connectionsPull.js';
import { deciderAcceptJob, type DeciderAcceptJobData } from '../jobs/extensions/deciderAccept.js';
import { deciderRunJob, type DeciderRunJobData } from '../jobs/extensions/deciderRun.js';
import { deciderTrainJob, type DeciderTrainJobData } from '../jobs/extensions/deciderTrain.js';
import { DJ_PRIORITY, djAnalyzeJob, type DjAnalyzeJobData } from '../jobs/extensions/djAnalyze.js';
import { lidarrGetJob, lidarrPollJob, type LidarrGetJobData, type LidarrPollJobData } from '../jobs/extensions/lidarr.js';
import { listenLinksResolveJob, type ListenLinksResolveJobData } from '../jobs/extensions/listenLinksResolve.js';
import { mcPurgeJob, type McPurgeJobData } from '../jobs/extensions/mcPurge.js';
import { nspSyncJob, nspSyncRootOf, type NspSyncJobData } from '../jobs/extensions/nspSync.js';
import { evidenceBackfillJob, type EvidenceBackfillJobData } from '../jobs/identify/evidenceBackfill.js';
import { libraryIdsFor, pinnedLibraryId } from '../lib/libraries.js';
import { rootOfTrack } from '../lib/parking.js';
import { LONG_JOB_QUEUES } from '../lib/queueSetup.js';
import { tracked } from '../lib/watchdog.js';
import type { QueueRegistration, RegistrarDeps } from './types.js';

/** Extension & module queues: autotagger/decider, Music Connections, Listen links, Similar artists, Lidarr, Collection, DJ. */
export function extensionWorkerRegistrations({ ctx }: RegistrarDeps): QueueRegistration[] {
  const { boss, logger } = ctx;
  const syncLibrary = pinnedLibraryId();

  return [
    // Matching evidence backfill: only while autotagger is on; resumes on boot while on.
    {
      queue: 'evidence.backfill',
      gate: 'identify.album',
      options: { batchSize: 1 },
      work: async (jobs) => {
        const results = [];
        for (const job of jobs) {
          if (!(await autotaggerEnabled(ctx.sql))) {
            ctx.logger.info('evidence backfill: autotagger off, nothing done');
            continue;
          }
          results.push(await evidenceBackfillJob(ctx, (job.data ?? {}) as EvidenceBackfillJobData));
        }
        return results.length === 1 ? results[0] : results;
      },
      onStart: async () => {
        try {
          if (await autotaggerEnabled(ctx.sql)) await boss.send('evidence.backfill', {}, { singletonKey: 'evidence.backfill' });
        } catch (err) {
          ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'evidence backfill not queued');
        }
      },
    },
    // Accept batches and their undo: rides with identify.album, database-only, one batch at a time.
    {
      queue: 'decider.accept',
      gate: 'identify.album',
      options: { batchSize: 1 },
      run: async (job) => {
        const retryLimit = LONG_JOB_QUEUES['decider.accept']!.retryLimit;
        await deciderAcceptJob(ctx, job.data as DeciderAcceptJobData, { lastAttempt: job.retryCount >= retryLimit });
      },
      onStart: async () => {
        try {
          const stale = await failStaleBatches(ctx.sql);
          if (stale.length > 0) ctx.logger.warn({ batches: stale }, 'accept batches with no run left marked failed');
        } catch (err) {
          ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'stale accept batch check failed');
        }
        try {
          const stopped = await pauseStaleRuns(ctx.sql);
          if (stopped.length > 0) ctx.logger.warn({ runs: stopped }, 'decider runs with no job left paused as stopped');
        } catch (err) {
          ctx.logger.error({ err: err instanceof Error ? err.message : String(err) }, 'stale decider run check failed');
        }
      },
    },
    // Decider runs (owner-started only — never scheduled): one per library at a time.
    {
      queue: 'decider.run',
      gate: 'identify.album',
      options: { batchSize: 1 },
      run: async (job) => {
        const retryLimit = LONG_JOB_QUEUES['decider.run']!.retryLimit;
        await deciderRunJob(ctx, job.data as DeciderRunJobData, { lastAttempt: job.retryCount >= retryLimit, signal: job.signal });
      },
    },
    // Local decider training (owner-started): database-only, one per library at a time.
    {
      queue: 'decider.train',
      gate: 'identify.album',
      options: { batchSize: 1 },
      run: async (job) => deciderTrainJob(ctx, job.data as DeciderTrainJobData),
    },
    // Music Connections pulls from linked apps: tick every 15 minutes, on the identify worker.
    {
      queue: 'connections.pull',
      gate: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      run: async (job) => connectionsPullJob(ctx, job.data as ConnectionsPullJobData),
      schedules: [{ cron: '*/15 * * * *', data: {}, options: { singletonKey: 'connections.pull:tick' } }],
    },
    // Listen elsewhere link lookups: nightly sweep + on-demand, on the identify worker.
    {
      queue: 'listenLinks.resolve',
      gate: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      run: async (job) => listenLinksResolveJob(ctx, job.data as ListenLinksResolveJobData),
      schedules: [{ cron: '40 3 * * *', data: { sweep: true }, options: { singletonKey: 'listen:sweep' } }],
    },
    // Similar artists: daily sweep + on-demand, on the identify worker.
    {
      queue: 'similarArtists.fetch',
      gate: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      run: async (job) => similarArtistsFetchJob(ctx, job.data as SimilarArtistsFetchJobData),
      schedules: [{ cron: '10 4 * * *', data: { sweep: true }, options: { singletonKey: 'similar:sweep' } }],
    },
    // Lidarr: poll every 5 minutes + on-demand Get, on the identify worker.
    {
      queue: 'lidarr.poll',
      gate: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      run: async (job) => {
        const out = await lidarrPollJob(ctx, (job.data ?? {}) as LidarrPollJobData);
        if (!('skipped' in out) || out.skipped !== 'nothing open') logger.info({ jobId: job.id, ...out }, 'lidarr.poll');
      },
      schedules: [{ cron: '*/5 * * * *', data: {}, options: { singletonKey: 'lidarr.poll' } }],
    },
    {
      queue: 'lidarr.get',
      gate: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      run: async (job) => {
        const data = job.data as LidarrGetJobData;
        logger.info({ jobId: job.id, artistId: data.artistId, ...(await lidarrGetJob(ctx, data)) }, 'lidarr.get');
      },
    },
    // Physical collection sync/push/remove (spec COL-1): rides with enrich.release.
    {
      queue: 'collection.sync',
      gate: 'enrich.release',
      options: { batchSize: 1 },
      run: async (job) => {
        const data = job.data as Partial<CollectionSyncJobData>;
        for (const libraryId of await libraryIdsFor(ctx, data.libraryId)) {
          await collectionSyncJob(ctx, { ...data, libraryId });
        }
      },
      schedules: [{ cron: '15 4 * * *', data: syncLibrary ? { libraryId: syncLibrary } : {}, options: {} }],
    },
    {
      queue: 'collection.push',
      gate: 'enrich.release',
      options: { batchSize: 1 },
      run: async (job) => collectionPushJob(ctx, job.data as CollectionPushJobData),
    },
    {
      queue: 'collection.remove',
      gate: 'enrich.release',
      options: { batchSize: 1 },
      run: async (job) => collectionRemoveJob(ctx, job.data as CollectionRemoveJobData),
    },
    // DJ analysis: on the file worker beside fingerprints; hourly sweep + on-demand player asks.
    {
      queue: 'dj.analyze',
      gate: 'fingerprint.album',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      park: {
        rootOf: (d: DjAnalyzeJobData) => (d?.localTrackId ? rootOfTrack(ctx, d.localTrackId) : null),
        singletonKey: (d: DjAnalyzeJobData) => (d?.localTrackId ? `dj:${d.localTrackId}` : null),
      },
      run: async (job) => tracked('dj.analyze', job.id, job.data?.localTrackId ?? 'sweep', () => djAnalyzeJob(ctx, job.data)),
      schedules: [{ cron: '23 * * * *', data: { sweep: true }, options: { singletonKey: 'dj:sweep', priority: DJ_PRIORITY.sweep } }],
    },
    // Navidrome .nsp smart playlist writes: rides with tags.apply on the file worker, parks when the root is offline.
    {
      queue: 'nsp.sync',
      gate: 'tags.apply',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      park: {
        rootOf: (d: NspSyncJobData) => nspSyncRootOf(ctx, d),
        singletonKey: (d: NspSyncJobData) => (d?.viewId ? `nsp.sync:${d.viewId}` : d?.libraryId ? `nsp.sync:lib:${d.libraryId}` : null),
      },
      run: async (job) => tracked('nsp.sync', job.id, job.data?.viewId ?? job.data?.libraryId ?? 'nsp', () => nspSyncJob(ctx, job.data as NspSyncJobData)),
    },
    // Daily Music Connections tombstone cleanup (90 days), rides with facets.refresh: 04:50.
    {
      queue: 'mc.purge',
      gate: 'facets.refresh',
      options: { batchSize: 1 },
      run: async (job) => mcPurgeJob(ctx, job.data as McPurgeJobData),
      schedules: [{ cron: '50 4 * * *', data: {}, options: { singletonKey: 'mc.purge' } }],
    },
  ];
}
