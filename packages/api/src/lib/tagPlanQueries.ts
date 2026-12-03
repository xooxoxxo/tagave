import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  tagPlanItems,
  files,
  artists,
  images,
  releaseGroupArtists,
} from '@tagave/db';
import {
  displayArtistName,
  type TagPlanResultAlbum,
  type TagPlanResults,
  type TagPlanPreviewJob,
  type TagPlanScope,
  type TagPolicies,
  can,
} from '@tagave/shared';
import type { getDb, getSql } from '../db.js';
import { getBoss } from '../boss.js';

/**
 * 0089: whether a plan with this policy splits its one-file albums first:
 * on unless the owner turned it off, never for typed values or a revert,
 * and only for the owner (a split writes the music folder, as Split does).
 */
export function splitsFirst(policy: Pick<TagPolicies, 'preset' | 'split'>, role: string | null | undefined): boolean {
  return policy.split !== false && policy.preset !== 'manual' && policy.preset !== 'revert' && policy.preset !== 'replaygain' && can(role, 'system.manage');
}

/** Raw rows read timestamps (and sometimes jsonb) as strings on the shared client; accept both. */
const isoOf = (v: unknown): string | undefined => (v == null ? undefined : new Date(v as string | Date).toISOString());

/**
 * The newest tags.preview job for a plan: pg-boss says whether it is queued,
 * running or done; the worker's job_runs row (matched by pg-boss id) says
 * what it is doing and how many files it has compared.
 */
export async function latestPreviewJob(db: ReturnType<typeof getDb>, planId: string): Promise<TagPlanPreviewJob | undefined> {
  const rows = (await db.execute(sql`
    select j.id::text as job_id, j.state as boss_state, j.created_on, j.started_on, j.completed_on,
           r.id::text as run_id, r.progress, r.error
      from pgboss.job j
      left join job_runs r on r.pgboss_id = j.id::text and r.type = 'tags.preview'
     where j.name = 'tags.preview' and j.data->>'planId' = ${planId}
     order by j.created_on desc, r.created_at desc nulls last
     limit 1`)) as unknown as Array<{
    job_id: string; boss_state: string; created_on: unknown; started_on: unknown; completed_on: unknown;
    run_id: string | null; progress: unknown; error: string | null;
  }>;
  const row = rows[0];
  if (!row) return undefined;
  const state: TagPlanPreviewJob['state'] =
    row.boss_state === 'completed' ? 'completed'
    : row.boss_state === 'failed' || row.boss_state === 'cancelled' ? 'failed'
    : row.boss_state === 'active' ? 'running'
    : 'queued'; // created, retry
  const raw = typeof row.progress === 'string' ? JSON.parse(row.progress) : row.progress;
  const progress = (raw ?? {}) as { done?: unknown; total?: unknown; message?: unknown };
  const startedAt = isoOf(row.started_on);
  const finishedAt = isoOf(row.completed_on);
  return {
    jobId: row.job_id,
    state,
    queuedAt: isoOf(row.created_on)!,
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(row.run_id ? { jobRunId: row.run_id } : {}),
    ...(typeof progress.message === 'string' && progress.message ? { message: progress.message } : {}),
    ...(typeof progress.done === 'number' ? { done: progress.done } : {}),
    ...(typeof progress.total === 'number' && progress.total > 0 ? { total: progress.total } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

/**
 * Readable scope per plan: artist name for artist scopes (one query for the
 * page), album counts otherwise. The raw scope keeps the ids.
 */
export async function scopeLabels(db: ReturnType<typeof getDb>, scopes: TagPlanScope[]): Promise<string[]> {
  const artistIds = Array.from(new Set(scopes.flatMap((s) => (s.type === 'artist' ? [s.artistId] : []))));
  const names = new Map<string, string>();
  if (artistIds.length > 0) {
    const rows = await db.select({ id: artists.id, name: artists.name }).from(artists).where(inArray(artists.id, artistIds));
    for (const r of rows) names.set(r.id, r.name);
  }
  return scopes.map((s) => {
    switch (s.type) {
      case 'library': return 'Entire library';
      case 'artist': return names.get(s.artistId) ?? 'One artist';
      case 'albumIds': return s.albumIds.length === 1 ? '1 album' : `${s.albumIds.length} albums`;
      case 'filterQuery': return 'Filtered albums';
      case 'folder': return `Folder ${s.dirPath}`;
      default: return 'Unknown scope';
    }
  });
}

/** Plans that can still change: nothing has been written to disk yet. */
export const OPEN_PLAN_STATUSES: string[] = ['draft', 'previewed'];
export const PLAN_CLOSED = 'This plan has already been applied or is being applied. Start a new plan instead.';
/** Statuses a plan can have after writing at least one file. */
export const WROTE_STATUSES: string[] = ['applying', 'paused', 'waiting', 'applied', 'partially_failed', 'cancelled', 'reverted'];

/**
 * The plan's apply job parked for its offline music folder (parked_jobs,
 * singleton key `tags.apply:<plan>`): gone when the owner pauses or cancels
 * the plan, so it never comes back on its own when the folder does.
 */
export async function dropParkedApply(sqlClient: ReturnType<typeof getSql>, planId: string): Promise<void> {
  await sqlClient`delete from parked_jobs where queue = 'tags.apply' and singleton_key = ${`tags.apply:${planId}`}`;
}

/**
 * Why a plan cannot be deleted, or null when it can. A plan that wrote files
 * holds the journal (the tags each file had before) that Revert restores
 * from; deleting it would make those writes permanent. Once it has been
 * reverted the old tags are back, and it can go.
 */
export function deleteRefusal(status: string, filesWritten: number): string | null {
  if (status === 'applying') return 'This plan is writing tags right now. Wait for it to finish, or cancel it first.';
  if (filesWritten > 0 && status !== 'reverted') {
    const files = filesWritten === 1 ? '1 file' : `${filesWritten.toLocaleString('en-US')} files`;
    return `This plan wrote tags to ${files}, and it holds the old tags that Revert puts back, so it is kept. Revert it first if you want it gone.`;
  }
  return null;
}

/** Most albums the results list; a whole-library plan names the first ones. */
const RESULT_ALBUMS_MAX = 60;

const relDir = (relPath: string) => {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? '' : relPath.slice(0, i);
};

/** `in (...)` over text values; drizzle would turn a bare JS array into a record. */
const textList = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/**
 * The albums that hold a plan's written files now, for the results section.
 * `updating` stays true while tags.apply is still writing or a cluster.dir
 * job for one of the plan's folders is queued or running (the worker queues
 * one per folder when an apply finishes).
 */
export async function planResults(
  db: ReturnType<typeof getDb>,
  planId: string,
  status: string,
  rawStats: unknown,
): Promise<TagPlanResults> {
  const stats = (typeof rawStats === 'string' ? JSON.parse(rawStats) : rawStats) as { albumsBefore?: unknown } | null;
  const counts = await db
    .select({ status: tagPlanItems.status, n: sql<number>`count(*)::int` })
    .from(tagPlanItems)
    .where(and(eq(tagPlanItems.tagPlanId, planId), inArray(tagPlanItems.status, ['applied', 'failed'])))
    .groupBy(tagPlanItems.status);
  const filesWritten = counts.find((c) => c.status === 'applied')?.n ?? 0;
  const filesFailed = counts.find((c) => c.status === 'failed')?.n ?? 0;
  // What tags.apply counted before it wrote anything: the albums the plan
  // really started from (not the scope, which may name albums a merge has
  // since removed, nor a merge that happened before this plan).
  const albumsBefore = typeof stats?.albumsBefore === 'number' && Number.isInteger(stats.albumsBefore) && stats.albumsBefore >= 0
    ? stats.albumsBefore : null;
  if (filesWritten === 0) {
    return { filesWritten, filesFailed, albumsBefore, albumCount: 0, albums: [], looseFiles: 0, updating: status === 'applying' };
  }

  const albumRows = (await db.execute(sql`
    select la.id, la.title_guess, la.artist_guess, la.year_guess, la.track_count, la.release_group_id,
           count(distinct i.audio_file_id)::int as plan_files
      from tag_plan_items i
      join local_tracks lt on lt.audio_file_id = i.audio_file_id
      join local_albums la on la.id = lt.local_album_id
     where i.tag_plan_id = ${planId} and i.status = 'applied'
     group by la.id
     order by plan_files desc, lower(coalesce(la.title_guess, '')), la.id
     limit ${RESULT_ALBUMS_MAX}`)) as unknown as Array<{
    id: string; title_guess: string | null; artist_guess: string | null; year_guess: number | null;
    track_count: number | null; release_group_id: string | null; plan_files: number;
  }>;
  const [countRow] = (await db.execute(sql`
    select count(distinct lt.local_album_id)::int as n
      from tag_plan_items i
      join local_tracks lt on lt.audio_file_id = i.audio_file_id
     where i.tag_plan_id = ${planId} and i.status = 'applied' and lt.local_album_id is not null`)) as unknown as Array<{ n: number }>;
  const albumCount = countRow?.n ?? albumRows.length;

  const [loose] = (await db.execute(sql`
    select count(distinct i.audio_file_id)::int as n
      from tag_plan_items i
     where i.tag_plan_id = ${planId} and i.status = 'applied'
       and not exists (
         select 1 from local_tracks lt
          where lt.audio_file_id = i.audio_file_id and lt.local_album_id is not null)`)) as unknown as Array<{ n: number }>;

  const albumIds = albumRows.map((r) => r.id);
  const withArt = new Set(
    albumIds.length
      ? (await db.select({ id: images.localAlbumId }).from(images)
          .where(and(eq(images.kind, 'front'), inArray(images.localAlbumId, albumIds)))).map((r) => r.id)
      : [],
  );
  const rgIds = [...new Set(albumRows.map((r) => r.release_group_id).filter((x): x is string => !!x))];
  const leadArtist = new Map<string, string>();
  if (rgIds.length) {
    const rows = await db
      .select({ rg: releaseGroupArtists.releaseGroupId, artistId: releaseGroupArtists.artistId })
      .from(releaseGroupArtists)
      .where(inArray(releaseGroupArtists.releaseGroupId, rgIds))
      .orderBy(releaseGroupArtists.position);
    for (const r of rows) if (r.artistId && !leadArtist.has(r.rg)) leadArtist.set(r.rg, r.artistId);
  }

  const albums: TagPlanResultAlbum[] = albumRows.map((r) => ({
    id: r.id,
    title: r.title_guess ?? 'Unknown Album',
    artistCredit: displayArtistName(r.artist_guess) ?? 'Unknown Artist',
    artistId: (r.release_group_id && leadArtist.get(r.release_group_id)) || null,
    year: r.year_guess ?? null,
    coverUrl: withArt.has(r.id) ? `/api/v1/images/album/${r.id}` : null,
    trackCount: r.track_count ?? 0,
    planFiles: r.plan_files,
  }));

  let updating = status === 'applying';
  if (!updating) {
    const dirs = await db
      .selectDistinct({ scanRootId: files.scanRootId, relPath: files.relPath })
      .from(tagPlanItems)
      .innerJoin(files, eq(files.id, tagPlanItems.audioFileId))
      .where(and(eq(tagPlanItems.tagPlanId, planId), eq(tagPlanItems.status, 'applied')));
    const rootIds = [...new Set(dirs.map((d) => d.scanRootId))];
    const dirPaths = [...new Set(dirs.map((d) => relDir(d.relPath)))];
    if (rootIds.length && dirPaths.length) {
      const pending = (await db.execute(sql`
        select 1 from pgboss.job
         where name = 'cluster.dir'
           and state in ('created', 'retry', 'active')
           and data->>'scanRootId' in (${textList(rootIds)})
           and data->>'dirPath' in (${textList(dirPaths)})
         limit 1`)) as unknown as unknown[];
      updating = pending.length > 0;
    }
  }

  return { filesWritten, filesFailed, albumsBefore, albumCount, albums, looseFiles: loose?.n ?? 0, updating };
}

/**
 * Queue cluster.dir for every folder a plan wrote to (the worker does the
 * same when an apply finishes or stops). Best effort: a failure is logged,
 * never shown, since the plan itself is already in its new state.
 */
export async function queueReclusterOfWrittenDirs(
  db: ReturnType<typeof getDb>,
  log: { warn: (obj: object, msg: string) => void },
  libraryId: string,
  planId: string,
): Promise<void> {
  try {
    const rows = await db
      .selectDistinct({ scanRootId: files.scanRootId, relPath: files.relPath })
      .from(tagPlanItems)
      .innerJoin(files, eq(files.id, tagPlanItems.audioFileId))
      .where(and(eq(tagPlanItems.tagPlanId, planId), eq(tagPlanItems.status, 'applied')));
    const dirs = new Map<string, { scanRootId: string; dirPath: string }>();
    for (const r of rows) {
      const dirPath = relDir(r.relPath);
      dirs.set(`${r.scanRootId}\n${dirPath}`, { scanRootId: r.scanRootId, dirPath });
    }
    if (dirs.size === 0) return;
    const boss = await getBoss();
    for (const d of dirs.values()) {
      await boss.send('cluster.dir', { libraryId, scanRootId: d.scanRootId, dirPath: d.dirPath },
        { singletonKey: `cluster:${d.scanRootId}:${d.dirPath}`, singletonSeconds: 30 });
    }
  } catch (error) {
    log.warn({ planId, error: String(error) }, 'tag plan cancel: could not queue re-cluster');
  }
}
