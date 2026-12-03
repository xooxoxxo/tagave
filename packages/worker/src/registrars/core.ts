import { booksGroupJob, type BooksGroupJobData } from '../jobs/books/booksGroup.js';
import { clusterBackfillLooseJob, type ClusterBackfillLooseJobData } from '../jobs/cluster/clusterBackfillLoose.js';
import { clusterDirJob, type ClusterDirJobData } from '../jobs/cluster/clusterDir.js';
import { clusterRepairDiscsJob, type ClusterRepairDiscsJobData } from '../jobs/cluster/clusterRepairDiscs.js';
import { cachePurgeJob, type CachePurgeJobData } from '../jobs/music/cachePurge.js';
import { filterCountsRefreshJob, type FilterCountsRefreshJobData } from '../jobs/music/filterCountsRefresh.js';
import { ripLogParseJob, type RipLogParseJobData } from '../jobs/files/ripLogParse.js';
import { filesBackfillDigestJob, type FilesBackfillDigestJobData } from '../jobs/scan/filesBackfillDigest.js';
import { rootsValidateJob, type RootsValidateJobData } from '../jobs/scan/rootsValidate.js';
import { scanDirJob, type ScanDirJobData } from '../jobs/scan/scanDir.js';
import { scanParseJob, type ScanParseJobData } from '../jobs/scan/scanParse.js';
import { scanRootJob, type ScanRootJobData } from '../jobs/scan/scanRoot.js';
import { scanSweepJob, type ScanSweepJobData } from '../jobs/scan/scanSweep.js';
import { groupingSingletonKey } from '../lib/appFiles.js';
import { startFolderWatch } from '../lib/folderWatch/watch.js';
import { NO_ROOT, rootOfAlbum, rootOfFile, rootOfSidecar } from '../lib/parking.js';
import { tracked } from '../lib/watchdog.js';
import type { QueueRegistration, RegistrarDeps } from './types.js';

const scanKey = (d: { scanRootId: string }) => `scan:${d.scanRootId}`;

/** Core platform queues: scanning, root validation, clustering, books grouping, facets & cache maintenance. */
export function coreWorkerRegistrations({ ctx, setFolderWatch }: RegistrarDeps): QueueRegistration[] {
  const { logger } = ctx;
  return [
    {
      queue: 'scan.root',
      options: { batchSize: 1 },
      park: { rootOf: (d: ScanRootJobData) => d.scanRootId, singletonKey: scanKey },
      run: async (job) => {
        logger.info({ jobId: job.id, data: job.data }, 'scan.root start');
        return tracked('scan.root', job.id, job.data.scanRootId, () => scanRootJob(ctx, job.data));
      },
      onStart: () => {
        // Each music folder's status, every 30 s (vault "tagave - Offline Library Spec", "The folder watch").
        setFolderWatch(startFolderWatch(ctx));
      },
    },
    {
      queue: 'roots.validate',
      gate: 'scan.root',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: RootsValidateJobData) => d.scanRootId ?? null,
        singletonKey: (d: RootsValidateJobData) => (d.scanRootId ? `roots.validate:${d.scanRootId}` : null),
      },
      run: async (job) => {
        logger.info({ jobId: job.id, data: job.data }, 'roots.validate start');
        return rootsValidateJob(ctx, job.data);
      },
      // Boot enqueue + every 10 minutes validate all roots (spec LIB-1)
      bootSends: [{ data: {}, options: { singletonKey: 'roots.validate:all' } }],
      schedules: [{ cron: '*/10 * * * *', data: {}, options: {} }],
    },
    // One folder at a time (the album page's "Rescan this folder"); shares the walker with scan.root.
    {
      queue: 'scan.dir',
      options: { batchSize: 1 },
      // one parked per root: the return's scan of the root covers every folder
      park: { rootOf: (d: ScanDirJobData) => d.scanRootId, singletonKey: scanKey },
      run: async (job) => {
        logger.info({ jobId: job.id, data: job.data }, 'scan.dir start');
        return scanDirJob(ctx, job.data);
      },
    },
    // Per-root poll (spec LIB-4): quick scans at each root's interval, a full scan weekly; checked every 10 minutes.
    {
      queue: 'scan.sweep',
      options: { batchSize: 1 },
      park: { rootOf: NO_ROOT, singletonKey: () => null },
      returnOutput: false,
      run: async (job) => scanSweepJob(ctx, job.data as ScanSweepJobData),
      schedules: [{ cron: '*/10 * * * *', data: {}, options: { singletonKey: 'scan.sweep' } }],
    },
    {
      queue: 'scan.parse',
      options: { batchSize: 4, pollingIntervalSeconds: 1 },
      settle: true,
      park: {
        rootOf: (d: ScanParseJobData) => (d.audioFileIds[0] ? rootOfFile(ctx, d.audioFileIds[0]) : null),
        singletonKey: () => null,
      },
      run: async (job) => scanParseJob(ctx, job.data),
    },
    // core_tags_digest for rows parsed before 0052 (move-safe scanning §3)
    {
      queue: 'files.backfillDigest',
      gate: 'scan.parse',
      options: { batchSize: 1 },
      run: async (job) => filesBackfillDigestJob(ctx, (job.data ?? {}) as FilesBackfillDigestJobData),
      bootSends: [{ data: {}, options: { singletonKey: 'files.backfillDigest' } }],
    },
    // AccurateRip rip log parser (Track 4 §4.1): rides with scan.parse on worker-files
    {
      queue: 'riplog.parse',
      gate: 'scan.parse',
      options: { batchSize: 4, pollingIntervalSeconds: 2 },
      settle: true,
      park: {
        rootOf: (d: RipLogParseJobData) =>
          d.sidecarFileId ? rootOfSidecar(ctx, d.sidecarFileId) : d.albumId ? rootOfAlbum(ctx, d.albumId) : null,
        singletonKey: (d: RipLogParseJobData) =>
          d.sidecarFileId
            ? `riplog:${d.sidecarFileId}`
            : d.albumId
              ? `riplog:album:${d.albumId}`
              : 'riplog.parse:sweep',
      },
      run: async (job) => ripLogParseJob(ctx, (job.data ?? {}) as RipLogParseJobData),
      schedules: [{ cron: '*/30 * * * *', data: { sweep: true }, options: { singletonKey: 'riplog.parse:sweep' } }],
    },
    {
      queue: 'cluster.dir',
      options: { batchSize: 6 },
      settle: true,
      park: {
        rootOf: (d: ClusterDirJobData) => d.scanRootId,
        singletonKey: (d: ClusterDirJobData) => groupingSingletonKey('cluster.dir', d.scanRootId, d.dirPath),
      },
      run: async (job) => clusterDirJob(ctx, job.data),
    },
    // folders of loose files clustered before untagged files formed albums (QA Q-05)
    {
      queue: 'cluster.backfillLoose',
      gate: 'cluster.dir',
      options: { batchSize: 1 },
      returnOutput: true,
      run: async (job) => clusterBackfillLooseJob(ctx, (job.data ?? {}) as ClusterBackfillLooseJobData),
      bootSends: [{ data: {}, options: { singletonKey: 'cluster.backfillLoose' } }],
    },
    // the books app's grouping job (the spike, TAGAVE_DEV_APPS): rides with cluster.dir on the file worker
    {
      queue: 'books.group',
      gate: 'cluster.dir',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: BooksGroupJobData) => d.scanRootId,
        singletonKey: (d: BooksGroupJobData) => groupingSingletonKey('books.group', d.scanRootId, d.dirPath),
      },
      run: async (job) => booksGroupJob(ctx, job.data),
    },
    // Run by hand after the disc-aware clustering ships
    {
      queue: 'cluster.repairDiscs',
      options: { batchSize: 1 },
      returnOutput: true,
      run: async (job) => {
        logger.info({ jobId: job.id, data: job.data }, 'cluster.repairDiscs start');
        return clusterRepairDiscsJob(ctx, job.data as ClusterRepairDiscsJobData);
      },
    },
    {
      queue: 'facets.refresh',
      options: { batchSize: 1 },
      run: async (job) => filterCountsRefreshJob(ctx, job.data as FilterCountsRefreshJobData),
      // Every minute; a no-op unless albums, gaps or the collection changed (XO-363). Boot send fills an empty table.
      schedules: [{ cron: '* * * * *', data: {}, options: { singletonKey: 'facets.refresh' } }],
      bootSends: [{ data: { force: true }, options: { singletonKey: 'facets.refresh:boot' } }],
    },
    // Nightly provider_cache cleanup (rides with facets.refresh: database upkeep, no provider calls). 04:45.
    {
      queue: 'cache.purge',
      gate: 'facets.refresh',
      options: { batchSize: 1 },
      run: async (job) => cachePurgeJob(ctx, job.data as CachePurgeJobData),
      schedules: [{ cron: '45 4 * * *', data: {}, options: { singletonKey: 'cache.purge' } }],
    },
  ];
}
