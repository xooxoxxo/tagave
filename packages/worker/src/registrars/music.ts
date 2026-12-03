import type { FilesMoveJobData, FilesSplitJobData, PoolScanJobData } from '@tagave/shared';
import { artistRefreshJob, type ArtistRefreshJobData } from '../jobs/enrich/artistRefresh.js';
import { artistsEnrichJob, type ArtistsEnrichJobData } from '../jobs/enrich/artistsEnrich.js';
import { artistsRefreshSweepJob, type ArtistsRefreshSweepJobData } from '../jobs/enrich/artistsRefreshSweep.js';
import { artistsResolveJob, type ArtistsResolveJobData } from '../jobs/enrich/artistsResolve.js';
import { creditsBackfillJob, type CreditsBackfillJobData } from '../jobs/enrich/creditsBackfill.js';
import { editionsFetchJob, type EditionsFetchJobData } from '../jobs/enrich/editionsFetch.js';
import { enrichReleaseJob, type EnrichReleaseJobData } from '../jobs/enrich/enrichRelease.js';
import { enrichSweepJob, type EnrichSweepJobData } from '../jobs/enrich/enrichSweep.js';
import { reviewsFetchJob, type ReviewsFetchJobData } from '../jobs/enrich/reviewsFetch.js';
import { artFetchTask, artRefreshKey, artSweepJob, type ArtFetchJobData, type ArtSweepJobData } from '../jobs/files/artFetch.js';
import { artThumbJob, artThumbSweepJob, type ArtThumbJobData, type ArtThumbSweepJobData } from '../jobs/files/artThumb.js';
import { embedCoverJob, type EmbedCoverJobData } from '../jobs/files/embedCover.js';
import { filesMoveJob } from '../jobs/files/filesMove.js';
import { filesSplitJob } from '../jobs/files/filesSplit.js';
import { filesUpgradeJob, type FilesUpgradeJobData } from '../jobs/files/filesUpgrade.js';
import { gapsRecomputeJob, type GapsRecomputeJobData } from '../jobs/files/gapsRecompute.js';
import { poolScanJob } from '../jobs/files/poolScan.js';
import { qualityAuditJob, type QualityAuditJobData } from '../jobs/files/qualityAudit.js';
import { qualityIntegrityJob, type QualityIntegrityJobData } from '../jobs/files/qualityIntegrity.js';
import { sidecarStageJob, type SidecarStageJobData } from '../jobs/files/sidecarStage.js';
import { acoustidLookupJob, type AcoustidLookupJobData } from '../jobs/identify/acoustidLookup.js';
import { addEditionJob, type AddEditionJobData } from '../jobs/identify/addEdition.js';
import { fingerprintAlbumJob, type FingerprintAlbumJobData } from '../jobs/identify/fingerprintAlbum.js';
import { fingerprintSweepJob, type FingerprintSweepJobData } from '../jobs/identify/fingerprintSweep.js';
import { identifyAlbumJob, type IdentifyAlbumJobData } from '../jobs/identify/identifyAlbum.js';
import { identifySweepJob, type IdentifySweepJobData } from '../jobs/identify/identifySweep.js';
import { queueAutoAcceptJob, type QueueAutoAcceptJobData } from '../jobs/identify/queueAutoAccept.js';
import { tracksLinkJob, type TracksLinkJobData } from '../jobs/identify/tracksLink.js';
import { tagsApplyJob, type TagsApplyJobData } from '../jobs/tags/tagsApply.js';
import { tagsPreviewJob } from '../jobs/tags/tagsPreview.js';
import { tagsRevertJob, type TagsRevertJobData } from '../jobs/tags/tagsRevert.js';
import { filesTrashJob, type FilesTrashJobData } from '../lib/deletions.js';
import { isManualRequest, plainFailure, recordIdentifyOutcome } from '../lib/identifyRuns.js';
import { libraryIdsFor, pinnedLibraryId } from '../lib/libraries.js';
import { NO_ROOT, rootOfAlbum, rootOfFile, rootOfPlan, rootOfSidecar } from '../lib/parking.js';
import { JobTimeoutError, tracked, withTimeout } from '../lib/watchdog.js';
import type { QueueRegistration, RegistrarDeps } from './types.js';

/** Provider waits are paced at ~1 req/s and capped at 3 lookups; 5 min is far past any honest run. */
const IDENTIFY_JOB_TIMEOUT_MS = 5 * 60_000;

/** Music catalog queues: identify, enrich, art, artists, track linking, fingerprinting, gaps, tags, and file actions. */
export function musicWorkerRegistrations({ ctx }: RegistrarDeps): QueueRegistration[] {
  const { boss, logger } = ctx;

  // XO-379: independent pollers, one job each. Two queues run identifyAlbumJob:
  // identify.album (sweep/manual/triage) and identify.acoustid (fingerprint-backed, MB-bound).
  const identifyHandler = (queue: 'identify.album' | 'identify.acoustid') => async (jobs: Array<{ id: string; data: IdentifyAlbumJobData }>) => {
    const results = await Promise.allSettled(jobs.map((job) =>
      tracked(queue, job.id, job.data.localAlbumId, () =>
        withTimeout(IDENTIFY_JOB_TIMEOUT_MS, `${queue} ${job.data.localAlbumId}`, () => identifyAlbumJob(ctx, job.data, { jobId: job.id })))));
    for (const [i, r] of results.entries()) {
      if (r.status !== 'rejected') continue;
      const job = jobs[i]!;
      const err = r.reason as Error;
      if (err instanceof JobTimeoutError && isManualRequest(job.data)) {
        await recordIdentifyOutcome(ctx, job.data, job.id, { outcome: 'failed', message: plainFailure(err) });
      }
      logger.error({ queue, jobId: job.id, localAlbumId: job.data.localAlbumId, err: err.message, timedOut: err instanceof JobTimeoutError }, 'identify job failed');
      await boss.fail(queue, job.id, { message: err.message });
    }
  };

  const IDENTIFY_WORKERS = Number(process.env['IDENTIFY_CONCURRENCY'] ?? 5);
  const ACOUSTID_IDENTIFY_WORKERS = Number(process.env['ACOUSTID_IDENTIFY_CONCURRENCY'] ?? 3);
  const pinnedLibrary = pinnedLibraryId();

  return [
    {
      queue: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 1 },
      concurrency: IDENTIFY_WORKERS,
      work: identifyHandler('identify.album'),
    },
    // Review matches › "Not listed?": rides with identify.album (same providers, same pacers).
    {
      queue: 'edition.add',
      gate: 'identify.album',
      options: { batchSize: 1, pollingIntervalSeconds: 1 },
      work: async (jobs) => {
        const job = jobs[0]! as { id: string; data: AddEditionJobData };
        return withTimeout(IDENTIFY_JOB_TIMEOUT_MS, `edition.add ${job.data.localAlbumId}`, () => addEditionJob(ctx, job.data));
      },
    },
    {
      queue: 'identify.acoustid',
      options: { batchSize: 1, pollingIntervalSeconds: 1 },
      concurrency: ACOUSTID_IDENTIFY_WORKERS,
      work: identifyHandler('identify.acoustid'),
    },
    {
      queue: 'identify.sweep',
      options: { batchSize: 1 },
      run: async (job) => identifySweepJob(ctx, job.data as IdentifySweepJobData),
      // Keep the sweep fed and its status row fresh (XO-309): every 5 minutes
      schedules: [{ cron: '*/5 * * * *', data: { topUp: true }, options: {} }],
    },
    {
      queue: 'enrich.release',
      options: { batchSize: 1 },
      run: async (job) => enrichReleaseJob(ctx, job.data as EnrichReleaseJobData),
    },
    {
      queue: 'editions.fetch',
      gate: 'enrich.release',
      options: { batchSize: 1 },
      run: async (job) => editionsFetchJob(ctx, job.data as EditionsFetchJobData),
    },
    // Living Liner (Track 4 §3.3): gently paced credits backfill riding with enrich.release
    {
      queue: 'credits.backfill',
      gate: 'enrich.release',
      options: { batchSize: 1 },
      run: async (job) => creditsBackfillJob(ctx, (job.data ?? {}) as CreditsBackfillJobData),
      schedules: [{ cron: '*/15 * * * *', data: { limit: 25 }, options: { singletonKey: 'credits.backfill' } }],
    },
    {
      queue: 'enrich.sweep',
      options: { batchSize: 1 },
      run: async (job) => enrichSweepJob(ctx, job.data as EnrichSweepJobData),
      // XO-379 pass 2: MusicBrainz bridge runs at night, hourly 02:00–06:00.
      schedules: [{ cron: '0 2-6 * * *', data: { limit: 400 }, options: { singletonKey: 'enrich.sweep' } }],
    },
    {
      queue: 'art.fetch',
      options: { batchSize: 4 },
      settle: true,
      park: {
        rootOf: (d: ArtFetchJobData) => rootOfAlbum(ctx, d.localAlbumId),
        singletonKey: (d: ArtFetchJobData) => (d.maintenance ? null : d.refresh ? artRefreshKey(d.localAlbumId) : `art:${d.localAlbumId}`),
      },
      run: async (job) => artFetchTask(ctx, job.data),
    },
    // Living Liner (Track 4 §3.5): stage PDF booklets & secondary sleeve scans on worker-files
    {
      queue: 'sidecar.stage',
      gate: 'art.fetch',
      options: { batchSize: 2, pollingIntervalSeconds: 1 },
      settle: true,
      park: {
        rootOf: (d: SidecarStageJobData) => rootOfSidecar(ctx, d.sidecarFileId),
        singletonKey: (d: SidecarStageJobData) => `sidecar:${d.sidecarFileId}`,
      },
      run: async (job) => sidecarStageJob(ctx, job.data as SidecarStageJobData),
    },
    // Cover thumbnails are not in backups (0046): rebuild missing ones from originals on this worker's cache volume.
    {
      queue: 'art.thumb',
      gate: 'art.fetch',
      options: { batchSize: 4 },
      work: async (jobs) => {
        await Promise.all(jobs.map((job) => artThumbJob(ctx, job.data as ArtThumbJobData)));
      },
    },
    {
      queue: 'art.thumbSweep',
      gate: 'art.fetch',
      options: { batchSize: 1 },
      run: async (job) => artThumbSweepJob(ctx, { ...(pinnedLibrary ? { libraryId: pinnedLibrary } : {}), ...((job.data ?? {}) as ArtThumbSweepJobData) }),
      bootSends: [{ data: {}, options: { singletonKey: 'art.thumbSweep' } }],
      schedules: [{ cron: '30 4 * * *', data: {}, options: { singletonKey: 'art.thumbSweep' } }],
    },
    {
      queue: 'art.sweep',
      options: { batchSize: 1 },
      run: async (job) => artSweepJob(ctx, { ...(pinnedLibrary ? { libraryId: pinnedLibrary } : {}), ...((job.data ?? {}) as ArtSweepJobData) }),
      schedules: [{ cron: '*/5 * * * *', data: {}, options: { singletonKey: 'art.sweep' } }],
    },
    {
      queue: 'queue.autoaccept',
      options: { batchSize: 1 },
      run: async (job) => queueAutoAcceptJob(ctx, job.data as QueueAutoAcceptJobData),
    },
    // Per opened album only — never swept (spec REV-1); shares the MB pacer.
    {
      queue: 'reviews.fetch',
      options: { batchSize: 1 },
      run: async (job) => reviewsFetchJob(ctx, job.data as ReviewsFetchJobData),
    },
    {
      queue: 'artists.resolve',
      options: { batchSize: 1 },
      run: async (job) => artistsResolveJob(ctx, job.data as ArtistsResolveJobData),
      // Schedule every 10 minutes, ~2 req/min (20 RGs per run at 30s TTL each)
      schedules: [{ cron: '*/10 * * * *', data: {}, options: { singletonKey: 'artists.resolve' } }],
    },
    {
      queue: 'artists.enrich',
      options: { batchSize: 1 },
      run: async (job) => artistsEnrichJob(ctx, job.data as ArtistsEnrichJobData),
    },
    {
      queue: 'artists.refresh',
      options: { batchSize: 1 },
      run: async (job) => artistsRefreshSweepJob(ctx, job.data as ArtistsRefreshSweepJobData),
      // Weekly sweep every Monday at 05:00 (spec: weekly, gated by discographyRefreshEnabled)
      schedules: [{ cron: '0 5 * * 1', data: {}, options: { singletonKey: 'artists.refresh' } }],
    },
    {
      queue: 'artist.refresh',
      options: { batchSize: 1 },
      run: async (job) => artistRefreshJob(ctx, job.data as ArtistRefreshJobData),
    },
    {
      queue: 'tracks.link',
      options: { batchSize: 1 },
      run: async (job) => {
        logger.info({ jobId: job.id, data: job.data }, 'tracks.link start');
        await tracksLinkJob(ctx, job.data as TracksLinkJobData);
      },
      schedules: [{ cron: '*/5 * * * *', data: { sweep: true }, options: { singletonKey: 'tracks.link:sweep' } }],
      bootSends: [{ data: { sweep: true }, options: { singletonKey: 'tracks.link:sweep' } }],
    },
    // IDN-5 (XO-372): fingerprints on the file worker (needs the mount and fpcalc), AcoustID lookups on identify worker.
    {
      queue: 'fingerprint.album',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: FingerprintAlbumJobData) => rootOfAlbum(ctx, d.localAlbumId),
        singletonKey: (d: FingerprintAlbumJobData) => `fingerprint:${d.localAlbumId}`,
      },
      run: async (job) => fingerprintAlbumJob(ctx, job.data),
    },
    {
      queue: 'fingerprint.sweep',
      options: { batchSize: 1 },
      park: { rootOf: NO_ROOT, singletonKey: () => null },
      returnOutput: false,
      run: async (job) => fingerprintSweepJob(ctx, job.data as FingerprintSweepJobData),
      schedules: [{ cron: '*/10 * * * *', data: {}, options: { singletonKey: 'fingerprint.sweep' } }],
    },
    {
      queue: 'acoustid.lookup',
      options: { batchSize: 1 },
      run: async (job) => acoustidLookupJob(ctx, job.data as AcoustidLookupJobData),
    },
    {
      queue: 'gaps.recompute',
      options: { batchSize: 1 },
      run: async (job) => {
        const data = job.data as Partial<GapsRecomputeJobData>;
        for (const libraryId of await libraryIdsFor(ctx, data.libraryId)) {
          await gapsRecomputeJob(ctx, { ...data, libraryId });
        }
      },
      // nightly at 03:15 + boot album-level gap check
      schedules: [{ cron: '15 3 * * *', data: pinnedLibrary ? { libraryId: pinnedLibrary } : {}, options: {} }],
      bootSends: [{
        data: { ...(pinnedLibrary ? { libraryId: pinnedLibrary } : {}), albumGapsOnly: true },
        options: { singletonKey: 'gaps.recompute:boot' },
      }],
    },
    {
      queue: 'tags.preview',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: { planId: string }) => rootOfPlan(ctx, d.planId),
        singletonKey: (d: { planId: string }) => `tag_plan:${d.planId}`,
      },
      run: async (job) => {
        const planId = (job.data as { planId: string }).planId;
        logger.info({ jobId: job.id, planId }, 'tags.preview start');
        return tagsPreviewJob(ctx, planId, { pgbossId: job.id });
      },
    },
    {
      queue: 'tags.apply',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: TagsApplyJobData) => rootOfPlan(ctx, d.planId),
        singletonKey: (d: TagsApplyJobData) => (d.maintenance ? null : `tags.apply:${d.planId}`),
      },
      run: async (job) => {
        logger.info({ jobId: job.id, planId: job.data.planId }, 'tags.apply start');
        return tagsApplyJob(ctx, job.data);
      },
    },
    // Deleting (0073): moves into and out of the trash, Empty trash, and the daily 30-day sweep (owner Continue, not parked)
    {
      queue: 'files.trash',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      returnOutput: true,
      run: async (job) => filesTrashJob(ctx, (job.data ?? {}) as FilesTrashJobData),
      schedules: [{ cron: '17 4 * * *', data: { action: 'sweep' }, options: {} }],
    },
    // Whole album in one file (0078): the cut points, then the split itself (owner Continue, not parked)
    {
      queue: 'files.split',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      returnOutput: true,
      run: async (job) => {
        const data = job.data as FilesSplitJobData;
        logger.info({ jobId: job.id, splitId: data.splitId, action: data.action }, 'files.split start');
        return filesSplitJob(ctx, data);
      },
    },
    {
      queue: 'files.upgrade',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      run: async (job) => filesUpgradeJob(ctx, job.data as FilesUpgradeJobData),
    },
    {
      queue: 'files.embedCover',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: EmbedCoverJobData) => rootOfAlbum(ctx, d.albumId),
        singletonKey: () => null,
      },
      run: async (job) => embedCoverJob(ctx, job.data),
    },
    // Move to album (0080): the release search, the plan, the move and its undo (owner Continue, not parked)
    {
      queue: 'files.move',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      returnOutput: true,
      run: async (job) => {
        const data = job.data as FilesMoveJobData;
        logger.info({ jobId: job.id, moveId: data.moveId, action: data.action }, 'files.move start');
        return filesMoveJob(ctx, data);
      },
    },
    // The drop pool (0081): every two minutes its folder is read, still albums identified, confident ones imported.
    {
      queue: 'pool.scan',
      gate: 'tags.apply',
      options: { batchSize: 1, pollingIntervalSeconds: 5 },
      park: { rootOf: NO_ROOT, singletonKey: () => null },
      run: async (job) => poolScanJob(ctx, (job.data ?? {}) as PoolScanJobData),
      schedules: [{ cron: '*/2 * * * *', data: {}, options: { singletonKey: 'pool.scan' } }],
    },
    // Audiophile Integrity & Mastering Lab (Track 4 §4.1): single streaming ffmpeg PCM pass for EBU R128, DR14 & spectral cutoff
    {
      queue: 'quality.audit',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: QualityAuditJobData) => (d.fileId ? rootOfFile(ctx, d.fileId) : d.albumId ? rootOfAlbum(ctx, d.albumId) : null),
        singletonKey: (d: QualityAuditJobData) =>
          d.fileId
            ? `quality.audit:file:${d.fileId}`
            : d.albumId
              ? `quality.audit:album:${d.albumId}`
              : d.libraryId
                ? `quality.audit:sweep:${d.libraryId}`
                : 'quality.audit:sweep:all',
      },
      run: async (job) => qualityAuditJob(ctx, (job.data ?? {}) as QualityAuditJobData),
    },
    // Audiophile Integrity & Mastering Lab (Track 4 §4.1): nightly low-priority flac -t / ffmpeg decode check (100 files / 180d)
    {
      queue: 'quality.integrity',
      gate: 'tags.apply',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: QualityIntegrityJobData) => (d.fileId ? rootOfFile(ctx, d.fileId) : d.albumId ? rootOfAlbum(ctx, d.albumId) : null),
        singletonKey: (d: QualityIntegrityJobData) =>
          d.fileId
            ? `quality.integrity:file:${d.fileId}`
            : d.albumId
              ? `quality.integrity:album:${d.albumId}`
              : d.libraryId
                ? `quality.integrity:sweep:${d.libraryId}`
                : 'quality.integrity:nightly',
      },
      run: async (job) => qualityIntegrityJob(ctx, (job.data ?? {}) as QualityIntegrityJobData),
      schedules: [{ cron: '45 3 * * *', data: { sweep: true, limit: 100 }, options: { singletonKey: 'quality.integrity:nightly' } }],
    },
    {
      queue: 'tags.revert',
      options: { batchSize: 1 },
      park: {
        rootOf: (d: TagsRevertJobData) => rootOfPlan(ctx, d.planId),
        singletonKey: (d: TagsRevertJobData) => `tags.revert:${d.planId}`,
      },
      run: async (job) => {
        logger.info({ jobId: job.id, planId: job.data.planId }, 'tags.revert start');
        return tagsRevertJob(ctx, job.data);
      },
    },
  ];
}
