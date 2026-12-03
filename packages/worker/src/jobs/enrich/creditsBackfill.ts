/**
 * credits.backfill: gently paced background backfill of release credits and
 * normalized labels for matched releases whose `credits_fetched_at IS NULL`
 * (Track 4 §3.3). Rides with `enrich.release` on `worker-identify`.
 */
import type { WorkerContext } from '../../lib/context.js';
import { upsertReleaseCredits, upsertReleaseLabels } from '../../lib/canonical.js';
import { cached, cacheKey, TTLs, stripDiscogs } from '../../lib/providerCache.js';
import { discogsCall, getProviders, libraryProviderSettings, mbCall, type Providers } from '../../lib/providers.js';
import { reportProgress } from '../identify/progress.js';
import { enrichErrorIsRetryable } from './enrichRelease.js';

export interface CreditsBackfillJobData {
  /** Scope to one library, or all libraries when omitted. */
  libraryId?: string;
  /** Batch size per run (default 25, max 100). */
  limit?: number;
}

const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 100;
const bg = { priority: 'background' as const };

export interface CreditsBackfillResult {
  processed: number;
  creditsWritten: number;
  skippedRetryable: number;
}

export async function creditsBackfillJob(
  ctx: WorkerContext,
  data: CreditsBackfillJobData = {},
  opts?: { getProviders?: (settings: Awaited<ReturnType<typeof libraryProviderSettings>>) => Providers },
): Promise<CreditsBackfillResult> {
  const limit = Math.max(1, Math.min(MAX_BATCH_SIZE, data.limit ?? DEFAULT_BATCH_SIZE));

  const libIds = data.libraryId
    ? [data.libraryId]
    : ((await ctx.sql`select id::text as id from libraries order by created_at, id`) as unknown as Array<{ id: string }>).map(
        (r) => r.id,
      );

  let processed = 0;
  let creditsWritten = 0;
  let skippedRetryable = 0;

  for (const libraryId of libIds) {
    const remaining = limit - processed;
    if (remaining <= 0) break;

    const rows = (await ctx.sql`
      select r.id::text as id, r.mbid, r.discogs_release_id
        from releases r
       where r.credits_fetched_at is null
         and (r.mbid is not null or r.discogs_release_id is not null)
         and exists (
           select 1 from local_albums la
            where la.release_id = r.id
              and la.library_id = ${libraryId}::uuid
              and la.state = 'matched'
         )
       order by (r.mbid is not null) desc, r.fetched_at asc nulls first, r.id
       limit ${remaining}
    `) as unknown as Array<{ id: string; mbid: string | null; discogs_release_id: number | null }>;

    if (rows.length === 0) continue;

    const settings = await libraryProviderSettings(ctx, libraryId);
    let providers: Providers;
    try {
      providers = (opts?.getProviders ?? getProviders)(settings);
    } catch (err) {
      ctx.logger.warn({ libraryId, err }, 'credits.backfill: providers unavailable');
      continue;
    }

    let libProcessed = 0;
    for (const row of rows) {
      try {
        let written = 0;
        let fetched = false;

        if (row.mbid) {
          const mbRel = await cached(
            ctx.sql,
            'musicbrainz',
            cacheKey('release', row.mbid),
            TTLs.mbRelease,
            () => mbCall(ctx, () => providers.mb.getRelease(row.mbid!, bg)),
            { bypass: true },
          );
          await upsertReleaseLabels(ctx, row.id, mbRel.labels, mbRel.label);
          written += await upsertReleaseCredits(ctx, row.id, mbRel.credits ?? [], { stampFetched: false });
          fetched = true;
        }

        if (row.discogs_release_id && (providers.discogs.authenticated || !row.mbid)) {
          try {
            const dgRel = await cached(
              ctx.sql,
              'discogs',
              cacheKey('release', row.discogs_release_id),
              TTLs.discogsEntity,
              () => discogsCall(ctx, providers, () => providers.discogs.getRelease(String(row.discogs_release_id!), bg)),
              { strip: stripDiscogs, bypass: true },
            );
            await upsertReleaseLabels(ctx, row.id, dgRel.labels, dgRel.label);
            written += await upsertReleaseCredits(ctx, row.id, dgRel.credits ?? [], { stampFetched: false });
            fetched = true;
          } catch (dgErr) {
            if (!fetched) throw dgErr;
            ctx.logger.debug(
              { releaseId: row.id, discogsReleaseId: row.discogs_release_id, err: dgErr instanceof Error ? dgErr.message : String(dgErr) },
              'credits.backfill: discogs supplement skipped',
            );
          }
        }

        if (fetched) {
          await ctx.sql`update releases set credits_fetched_at = now() where id = ${row.id}::uuid`;
          processed += 1;
          libProcessed += 1;
          creditsWritten += written;
        }
      } catch (err) {
        if (enrichErrorIsRetryable(err)) {
          skippedRetryable += 1;
          ctx.logger.warn(
            { releaseId: row.id, err: err instanceof Error ? err.message : String(err) },
            'credits.backfill: transient failure, stopping batch early',
          );
          break;
        }
        // Permanent failure (e.g. 404): stamp so we do not spin on the same release
        ctx.logger.warn(
          { releaseId: row.id, err: err instanceof Error ? err.message : String(err) },
          'credits.backfill: permanent provider failure, marking fetched',
        );
        await ctx.sql`update releases set credits_fetched_at = now() where id = ${row.id}::uuid`;
        processed += 1;
        libProcessed += 1;
      }
    }

    if (libProcessed > 0) {
      await reportProgress(ctx, null, {
        libraryId,
        type: 'credits.backfill',
        state: 'completed',
        done: libProcessed,
        total: rows.length,
        message: `backfilled credits for ${libProcessed} releases`,
      });
    }
  }

  ctx.logger.info({ processed, creditsWritten, skippedRetryable }, 'credits.backfill done');
  return { processed, creditsWritten, skippedRetryable };
}
