/**
 * tags.preview (spec §9.5 TAG-3): for every file in the plan's scope, compare
 * the tags the scanner read (files.tags_raw.common, mapped to the
 * canonical field set) with the canonical values resolved from the album's
 * matched release, apply the policy, and store one tag_plan_items row per
 * file with its diff. No disk writes. Ends by setting the plan to
 * 'previewed' with the aggregate.
 *
 * The manual preset (bulk edit) compares against the values the owner typed
 * (policy.values) instead of a matched release, so it works for identified
 * and unidentified albums alike; locks still win.
 *
 * Rules that keep the preview honest:
 * - a file whose album is not identified is skipped under a canonical
 *   policy (nothing canonical to write), and says so with its album id;
 * - stats say why nothing changed: files already correct, files whose only
 *   changes a lock blocked, files skipped and why;
 * - a field whose canonical value is unknown is never changed — no policy
 *   blanks a tag because the provider had no data;
 * - arrays compare as sets (genre order or a duplicate is not a change).
 */
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import {
  files,
  fieldLocks,
  localAlbums,
  localTracks,
  releaseGroupArtists,
  scanRoots,
  tagPlanItems,
  tagPlans,
} from '@tagave/db';
import { aggregateAlbumReplayGain, replayGainTagValue, type ReplayGainMeasurement } from '@tagave/core';
import {
  CanonicalField, MANUAL_TAG_FIELDS, isReplayGainField,
  type ManualTagValues, type TagPlanScope, type TagPolicies, type TagDiffEntry, type TagPlanStats,
} from '@tagave/shared';
import type { WorkerContext } from '../../lib/context.js';
import { MUSIC_HANDLERS } from '../../lib/musicFiles.js';
import { errorMessage } from '../../lib/dbErrors.js';
import { loadLibraryGenreMap, resolveMetadataForFilesBatch } from '../../lib/resolvedMetadata.js';
import { currentFieldsFrom } from '../../lib/canonicalTags.js';
import { linkAlbumTracks, ensureTrackMbids } from '../../lib/trackLinks.js';
import { reportProgress, type ProgressUpdate } from '../identify/progress.js';
import { namingRulesFor } from '../../lib/naming.js';
import { previewPaths, type PreviewFile, type PreviewPath } from '../files/organize.js';
import { FolderOfflineError } from '../../lib/folderOffline.js';
import { WAITING_STAGE } from '../../lib/parking.js';

export { currentFieldsFrom };

type Value = string | string[] | null;
type FieldPolicy = 'overwrite' | 'fill' | 'never';

const OVERWRITE_IN_CANONICAL_PRESET = new Set<string>([
  'musicbrainz_albumid', 'musicbrainz_releasegroupid', 'musicbrainz_albumartistid', 'musicbrainz_artistid',
  'musicbrainz_recordingid', 'musicbrainz_releasetrackid', 'discogs_release_id', 'discogs_master_id',
  'album', 'albumartist', 'albumartistsort', 'date', 'originaldate',
  'tracknumber', 'totaltracks', 'discnumber', 'totaldiscs',
  'label', 'catalognumber', 'barcode', 'media', 'releasecountry', 'releasestatus', 'releasetype',
]);
const FILL_IN_CANONICAL_PRESET = new Set<string>(['title', 'artist', 'artistsort', 'genre', 'compilation', 'isrc']);

/**
 * Field policy from the preset (M2 plan Q5). Comments, lyrics, ratings and
 * anything outside the canonical set are never touched by any preset.
 */
export function presetPolicy(preset: TagPolicies['preset'], field: string): FieldPolicy {
  // ReplayGain 2.0 is opt-in (Track 4 §4.1): only its own preset writes those
  // tags, and that preset writes nothing else
  if (isReplayGainField(field)) return preset === 'replaygain' ? 'overwrite' : 'never';
  switch (preset) {
    case 'canonical_ids_and_fill':
      if (OVERWRITE_IN_CANONICAL_PRESET.has(field)) return 'overwrite';
      if (FILL_IN_CANONICAL_PRESET.has(field)) return 'fill';
      return 'never';
    case 'fill_blanks_only':
      return 'fill';
    case 'overwrite_all':
      return 'overwrite';
    case 'manual':
      // only the fields the owner filled in; see manualCanonical
      return (MANUAL_TAG_FIELDS as readonly string[]).includes(field) ? 'overwrite' : 'never';
    case 'replaygain':
    case 'custom':
    default:
      return 'never';
  }
}

/**
 * The "canonical" value per field for a manual plan: exactly what the owner
 * typed, nothing for fields left out (so they are never touched). A
 * compilation flag of '0' means "not a compilation": a file with no flag
 * already says that, so it compares equal to a blank.
 */
export function manualCanonical(values: ManualTagValues | undefined, field: string, before: Value): Value {
  if (!values) return null;
  const v = (values as Record<string, string | string[] | undefined>)[field];
  if (v === undefined) return null;
  if (field === 'compilation' && v === '0' && (isBlank(before) || before === '0')) return before;
  return v;
}

export function fieldPolicyFor(policy: TagPolicies, field: string): FieldPolicy {
  const override = policy.overrides ? (policy.overrides as Record<string, FieldPolicy | undefined>)[field] : undefined;
  return override ?? presetPolicy(policy.preset, field);
}

const isBlank = (v: Value | undefined): boolean =>
  v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/** Comparable form: trimmed strings, arrays as sorted sets, numbers as strings. */
export function valueKey(v: Value | undefined): string {
  if (isBlank(v)) return '';
  if (Array.isArray(v)) return JSON.stringify([...new Set(v.map((x) => String(x).trim()))].sort());
  return String(v).trim();
}

/**
 * Decide the after-value for one field. Returns the reason the diff carries;
 * 'no-change' rows are not stored.
 */
export function decideField(
  policy: FieldPolicy,
  before: Value,
  canonical: Value,
  locked: boolean,
): { after: Value; reason: TagDiffEntry['reason'] } {
  if (locked) return { after: before, reason: 'locked' };
  if (policy === 'never') return { after: before, reason: 'no-change' };
  if (isBlank(canonical)) return { after: before, reason: 'no-change' }; // never blank a tag from missing data
  if (valueKey(before) === valueKey(canonical)) return { after: before, reason: 'no-change' };
  if (policy === 'fill') {
    return isBlank(before) ? { after: canonical, reason: 'policy:fill' } : { after: before, reason: 'no-change' };
  }
  return { after: canonical, reason: 'policy:overwrite' };
}

/** ReplayGain fields an Opus file cannot carry (tagave_tagwriter.py OPUS_SKIPPED) */
const OPUS_UNWRITABLE: ReadonlySet<CanonicalField> = new Set(['replaygain_track_peak', 'replaygain_album_peak']);


/**
 * quality.audit's ReplayGain measurements per file, fresh ones only (a tag
 * write that keeps the audio carries a measurement forward). Track values
 * come from the file's own row; any of them may be missing (a track too
 * short to gate has a peak but no gain) and only that field is skipped.
 *
 * Album gain and peak are recomputed here from the album's current members,
 * as quality.audit does, and only when every present member not marked for
 * deletion has a fresh measurement: the stored album values can predate a
 * merge, a regroup or a removed track. Otherwise the album fields are left
 * alone.
 */
export async function loudnessForFiles(ctx: WorkerContext, audioFileIds: readonly string[]): Promise<Map<string, ReplayGainMeasurement>> {
  const out = new Map<string, ReplayGainMeasurement>();
  if (audioFileIds.length === 0) return out;
  // fresh: the file is still the one quality.audit measured (size and mtime;
  // its audio hash is a different hash from files.audio_hash)
  const FRESH = ctx.sql`faa.file_size_bytes = f.size_bytes and faa.file_mtime = f.mtime`;
  // a file marked for deletion is out of the album's measurements and of the plan
  const ACTIVE = ctx.sql`f.status = 'present' and not exists (select 1 from file_deletions fd where fd.file_id = f.id)`;
  const rows = (await ctx.sql`
    select faa.file_id::text as "fileId",
           faa.rg_track_gain_db::float8 as "trackGainDb", faa.rg_track_peak::float8 as "trackPeak",
           (select lt.local_album_id::text from local_tracks lt where lt.audio_file_id = f.id order by lt.local_album_id limit 1) as "albumId"
      from file_audio_analysis faa
      join files f on f.id = faa.file_id
     where faa.file_id = any(${[...audioFileIds]}::uuid[])
       and ${FRESH} and ${ACTIVE}
       and (faa.rg_track_gain_db is not null or faa.rg_track_peak is not null)`) as unknown as Array<{ fileId: string; trackGainDb: number | null; trackPeak: number | null; albumId: string | null }>;

  const albumIds = [...new Set(rows.map((r) => r.albumId).filter((x): x is string => !!x))];
  const albums = new Map<string, { albumGainDb: number | null; albumPeak: number | null }>();
  if (albumIds.length > 0) {
    const members = (await ctx.sql`
      select distinct on (lt.local_album_id, f.id)
             lt.local_album_id::text as "albumId", f.duration_ms::float8 as "durationMs",
             faa.lufs_integrated::float8 as "lufs", faa.rg_track_peak::float8 as "peak",
             (faa.file_id is not null and ${FRESH}) as "fresh"
        from local_tracks lt
        join files f on f.id = lt.audio_file_id and ${ACTIVE}
        left join file_audio_analysis faa on faa.file_id = f.id
       where lt.local_album_id = any(${albumIds}::uuid[])
       order by lt.local_album_id, f.id`) as unknown as Array<{ albumId: string; durationMs: number | null; lufs: number | null; peak: number | null; fresh: boolean }>;
    const byAlbum = new Map<string, typeof members>();
    for (const m of members) byAlbum.set(m.albumId, [...(byAlbum.get(m.albumId) ?? []), m]);
    for (const [albumId, list] of byAlbum) {
      if (!list.every((m) => m.fresh)) continue;
      const rg = aggregateAlbumReplayGain(list.map((m) => ({ lufsIntegrated: m.lufs, rgTrackPeak: m.peak, durationMs: m.durationMs })));
      albums.set(albumId, { albumGainDb: rg.rgAlbumGainDb, albumPeak: rg.rgAlbumPeak });
    }
  }
  for (const r of rows) {
    const album = (r.albumId && albums.get(r.albumId)) || { albumGainDb: null, albumPeak: null };
    out.set(r.fileId, { trackGainDb: r.trackGainDb, trackPeak: r.trackPeak, ...album });
  }
  return out;
}

const likeEscape = (s: string) => s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');

/** Audio file ids in scope; only present files, and (for albums) only tracks of those albums. */
export async function enumerateFilesForScope(ctx: WorkerContext, libraryId: string, scope: TagPlanScope): Promise<string[]> {
  const db = ctx.db;
  // Library and folder scopes start from file rows: only files whose handler
  // music claims (its manifest) take its tags. Album scopes go through tracks.
  const music = inArray(files.handler, [...MUSIC_HANDLERS]);
  if (scope.type === 'library') {
    const rows = await db.select({ id: files.id }).from(files)
      .where(and(eq(files.libraryId, libraryId), eq(files.status, 'present'), music));
    return rows.map((f) => f.id);
  }
  if (scope.type === 'folder') {
    // Exactly the files under the folder, loose files included and files of
    // the same albums that live elsewhere left out.
    const dir = scope.dirPath.replace(/\/+$/, '');
    const rows = await db.select({ id: files.id }).from(files)
      .where(and(
        eq(files.libraryId, libraryId),
        eq(files.status, 'present'),
        music,
        scope.scanRootId ? eq(files.scanRootId, scope.scanRootId) : undefined,
        like(files.relPath, `${likeEscape(dir)}/%`),
      ));
    return rows.map((f) => f.id);
  }
  let albumIds: string[] = [];
  if (scope.type === 'albumIds') {
    albumIds = scope.albumIds;
  } else if (scope.type === 'artist') {
    const rows = await db
      .select({ id: localAlbums.id })
      .from(localAlbums)
      .where(and(
        eq(localAlbums.libraryId, libraryId),
        sql`${localAlbums.releaseGroupId} in (select release_group_id from release_group_artists where artist_id = ${scope.artistId})`,
      ));
    albumIds = rows.map((r) => r.id);
  } else {
    // filterQuery: the API resolves it to albumIds when the plan is created
    return [];
  }
  if (albumIds.length === 0) return [];
  const rows = await db
    .select({ audioFileId: localTracks.audioFileId })
    .from(localTracks)
    .innerJoin(files, eq(files.id, localTracks.audioFileId))
    .where(and(inArray(localTracks.localAlbumId, albumIds), eq(files.status, 'present')));
  return [...new Set(rows.map((r) => r.audioFileId))];
}

void releaseGroupArtists; // referenced via raw SQL above; keeps the import meaningful for readers

/**
 * Batch lookup of locked fields for a chunk of files under a manual plan (O-02):
 * file- and track-level locks plus album-level locks of each file's album.
 */
async function manualLocksForBatch(
  ctx: WorkerContext,
  libraryId: string,
  audioFileIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (audioFileIds.length === 0) return out;
  const tracks = await ctx.db
    .select({ id: localTracks.id, audioFileId: localTracks.audioFileId, localAlbumId: localTracks.localAlbumId })
    .from(localTracks)
    .where(inArray(localTracks.audioFileId, [...audioFileIds]));
  const tracksByFile = new Map<string, Array<{ id: string; localAlbumId: string | null }>>();
  const scopeIds = new Set<string>(audioFileIds);
  for (const t of tracks) {
    let list = tracksByFile.get(t.audioFileId);
    if (!list) tracksByFile.set(t.audioFileId, (list = []));
    list.push({ id: t.id, localAlbumId: t.localAlbumId });
    scopeIds.add(t.id);
    if (t.localAlbumId) scopeIds.add(t.localAlbumId);
  }
  const rows = await ctx.db
    .select({ field: fieldLocks.field, scope: fieldLocks.scope, scopeId: fieldLocks.scopeId })
    .from(fieldLocks)
    .where(and(eq(fieldLocks.libraryId, libraryId), inArray(fieldLocks.scopeId, [...scopeIds])));
  const trackLockFields = new Map<string, string[]>();
  const albumLockFields = new Map<string, string[]>();
  for (const l of rows) {
    const map = l.scope === 'track' ? trackLockFields : l.scope === 'album' ? albumLockFields : null;
    if (!map) continue;
    let list = map.get(l.scopeId);
    if (!list) map.set(l.scopeId, (list = []));
    list.push(l.field);
  }
  for (const audioFileId of audioFileIds) {
    const locked = new Set<string>(trackLockFields.get(audioFileId) ?? []);
    for (const t of tracksByFile.get(audioFileId) ?? []) {
      for (const f of trackLockFields.get(t.id) ?? []) locked.add(f);
      if (t.localAlbumId) {
        for (const f of albumLockFields.get(t.localAlbumId) ?? []) locked.add(f);
      }
    }
    out.set(audioFileId, locked);
  }
  return out;
}

/** How often the preview rewrites its job_runs row while it walks files. */
const PROGRESS_EVERY_MS = 1_000;

/**
 * The preview's row in job_runs, so Settings › Background activity lists it
 * and the plan page can show what it is doing while the owner waits.
 * Best effort: a failed progress write is logged, never fails the preview.
 */
function previewProgress(ctx: WorkerContext, libraryId: string, planId: string, pgbossId: string | undefined) {
  let rowId: string | null = null;
  let lastAt = 0;
  const write = async (u: Pick<ProgressUpdate, 'state' | 'done' | 'total' | 'message' | 'error'>) => {
    try {
      rowId = await reportProgress(ctx, rowId, {
        libraryId, type: 'tags.preview', subjectType: 'tag_plan', subjectId: planId,
        ...(pgbossId ? { pgbossId } : {}),
        ...u,
      });
    } catch (err) {
      ctx.logger.warn({ err: (err as Error).message, planId }, 'tags.preview progress write failed');
    }
  };
  const n = (x: number) => x.toLocaleString('en');
  const throttled = async (fn: () => Promise<void>) => {
    const now = Date.now();
    if (now - lastAt < PROGRESS_EVERY_MS) return;
    lastAt = now;
    await fn();
  };
  return {
    step: (message: string) => write({ state: 'running', message }),
    /** Rewrites the row at most once per PROGRESS_EVERY_MS, so a long step still shows movement. */
    albums: (done: number, total: number) => throttled(() =>
      write({ state: 'running', done, total, message: `Checking track links: ${n(done)} of ${n(total)} albums` })),
    /** Rewrites the row at most once per PROGRESS_EVERY_MS. */
    files: (done: number, total: number) => throttled(() =>
      write({ state: 'running', done, total, message: `Comparing tags: ${n(done)} of ${n(total)} files` })),
    done: (total: number) => write({ state: 'completed', done: total, total, message: `Compared ${n(total)} files` }),
    /** The plan changed mid-run; the preview queued by that change replaces this one. */
    superseded: () => write({ state: 'completed', message: 'Stopped early: the plan changed, so a newer check replaces this one' }),
    fail: (err: unknown) => write({ state: 'failed', error: errorMessage(err) }),
    /** The music folder is offline: not a failure, the preview runs again when it is back. */
    waiting: () => write({ state: 'cancelled', message: WAITING_STAGE }),
  };
}
type PreviewProgress = ReturnType<typeof previewProgress>;

export async function tagsPreviewJob(ctx: WorkerContext, planId: string, opts: { pgbossId?: string } = {}): Promise<void> {
  const [plan] = await ctx.db.select().from(tagPlans).where(eq(tagPlans.id, planId));
  if (!plan) throw new Error(`Tag plan ${planId} not found`);
  const progress = previewProgress(ctx, plan.libraryId, planId, opts.pgbossId);
  try {
    await runPreview(ctx, plan, progress);
  } catch (err) {
    if (err instanceof FolderOfflineError) {
      // the preview waits for the music folder (the job parks); the plan and its items stay as they were
      await progress.waiting();
      throw err;
    }
    await progress.fail(err);
    throw err;
  }
}

async function runPreview(ctx: WorkerContext, plan: typeof tagPlans.$inferSelect, progress: PreviewProgress): Promise<void> {
  const db = ctx.db;
  const planId = plan.id;
  await progress.step('Finding the files in scope');

  const libraryId = plan.libraryId;
  const scope = plan.scope as TagPlanScope;
  const policy = plan.policy as TagPolicies;

  // A revert plan's items come from the journal of the plan it undoes; a
  // preview has nothing to recompute and must not replace them (a canonical
  // re-preview skipped every unidentified file and left the revert empty).
  if (policy.preset === 'revert') {
    await db.update(tagPlans).set({ status: 'previewed' })
      .where(and(eq(tagPlans.id, planId), eq(tagPlans.status, 'draft')));
    await progress.done(0);
    return;
  }

  // A plan waiting for its music folder is mid-apply: its pending rows hold
  // the journal of a cut-off write, which a re-preview would drop. It is left
  // as it is; the apply finishes it once the folder is back.
  if (plan.status === 'waiting') {
    ctx.logger.info({ planId }, 'tags.preview skipped: the plan waits for its music folder');
    await progress.superseded();
    return;
  }

  const scoped = await enumerateFilesForScope(ctx, libraryId, scope);
  // a ReplayGain plan leaves out files marked for deletion: they are out of
  // the album its gains are measured for, and out of the integrity view
  const fileIds = policy.preset !== 'replaygain' || scoped.length === 0 ? scoped
    : ((await ctx.sql`
        select id::text as id from unnest(${scoped}::uuid[]) as s(id)
         where not exists (select 1 from file_deletions fd where fd.file_id = s.id)`) as unknown as Array<{ id: string }>).map((r) => r.id);
  const writableRoots = new Set(
    (await db.select({ id: scanRoots.id }).from(scanRoots).where(and(eq(scanRoots.libraryId, libraryId), eq(scanRoots.writable, true)))).map((r) => r.id),
  );

  // 0026: before resolving, ensure tracks are linked and track mbids are fresh
  // for the matched albums that hold files in scope, and only those. This
  // used to select every matched album in the library, so a one-album plan
  // walked every matched album and release in turn, a few sequential queries
  // each plus a "tracks already have ids" marker write for most releases.
  // On a large library that alone outlasts the plan page's 30 s wait. One
  // array parameter, not a list, so a whole-library scope stays one query
  // under the bind-parameter limit.
  // A manual plan writes typed values, not canonical ones: nothing to link.
  // Nor does a ReplayGain plan, whose values are measured from the audio.
  const replaygain = policy.preset === 'replaygain';
  const albumsInScope = fileIds.length === 0 || policy.preset === 'manual' || replaygain ? [] : (await ctx.sql`
    select la.id::text as id, la.release_id::text as "releaseId", (la.tracks_linked_at is not null) as linked
      from local_albums la
     where la.library_id = ${libraryId}
       and la.state = 'matched'
       and la.release_id is not null
       and la.id in (select lt.local_album_id from local_tracks lt where lt.audio_file_id = any(${fileIds}::uuid[]))
  `) as unknown as Array<{ id: string; releaseId: string; linked: boolean }>;

  // Link albums that haven't been linked yet
  for (const [i, album] of albumsInScope.entries()) {
    await progress.albums(i, albumsInScope.length);
    if (!album.linked) await linkAlbumTracks(ctx, album.id);
  }

  // Ensure track mbids are fresh for each distinct release
  for (const releaseId of new Set(albumsInScope.map((a) => a.releaseId))) {
    await ensureTrackMbids(ctx, libraryId, releaseId);
  }

  let filesTouched = 0;
  let fieldsModified = 0;
  let lockedFieldsRespected = 0;
  let filesAlreadyCorrect = 0;
  let filesLockedOnly = 0;
  const filesSkipped: TagPlanStats['filesSkipped'] = [];
  const fields = Object.values(CanonicalField) as CanonicalField[];
  const manual = policy.preset === 'manual';
  // 0081: with naming rules saved, a plan also shows (and makes) each file's
  // path under them; the owner turns it off per plan
  const { saved: namingSaved } = await namingRulesFor(ctx, libraryId);
  const organize = policy.organize ?? namingSaved;
  const pending: Array<PreviewFile & {
    before: Record<string, unknown>; after: Partial<Record<CanonicalField, Value>>; diffs: TagDiffEntry[];
    pairing: { canonicalTrackId: string | null; matchDistance: string | null };
  }> = [];

  // 0089: a file the plan splits first is not tagged as it stands: its new
  // tracks take the plan's values when the split runs
  const splitSources = fileIds.length === 0 ? new Map<string, string>() : new Map(((await ctx.sql`
    select s.file_id::text as "fileId", s.local_album_id::text as "albumId" from album_splits s
     where s.tag_plan_id = ${planId} and s.state in ('analyzing', 'ready', 'splitting', 'done')
       and s.file_id = any(${fileIds}::uuid[])`) as unknown as Array<{ fileId: string; albumId: string | null }>)
    .map((r) => [r.fileId, r.albumId ?? ''] as const));

  const PREVIEW_CHUNK_SIZE = 500;
  const genreMap = manual || replaygain ? undefined : await loadLibraryGenreMap(ctx, libraryId);

  for (let start = 0; start < fileIds.length; start += PREVIEW_CHUNK_SIZE) {
    const chunkIds = fileIds.slice(start, start + PREVIEW_CHUNK_SIZE);
    const nonSplitIds = chunkIds.filter((id) => !splitSources.has(id));

    const chunkFiles = nonSplitIds.length === 0
      ? []
      : await db
          .select({ id: files.id, scanRootId: files.scanRootId, relPath: files.relPath, tagsRaw: files.tagsRaw, codec: files.codec })
          .from(files)
          .where(inArray(files.id, nonSplitIds));
    const fileById = new Map(chunkFiles.map((f) => [f.id, f]));

    const writableIds = nonSplitIds.filter((id) => {
      const f = fileById.get(id);
      return f && writableRoots.has(f.scanRootId);
    });

    const manualLocksMap = manual || replaygain ? await manualLocksForBatch(ctx, libraryId, writableIds) : null;
    const loudnessMap = replaygain ? await loudnessForFiles(ctx, writableIds) : null;
    const resolutionsMap = manual || replaygain
      ? null
      : await resolveMetadataForFilesBatch(ctx, libraryId, writableIds, { ...(genreMap ? { genreMap } : {}) });

    for (let offset = 0; offset < chunkIds.length; offset++) {
      const audioFileId = chunkIds[offset]!;
      await progress.files(start + offset, fileIds.length);
      try {
        const splitAlbum = splitSources.get(audioFileId);
        if (splitAlbum !== undefined) {
          filesSkipped.push({ audioFileId, reason: 'split_first', ...(splitAlbum ? { localAlbumId: splitAlbum } : {}) });
          continue;
        }
        const file = fileById.get(audioFileId);
        if (!file) {
          filesSkipped.push({ audioFileId, reason: 'audio_file_error', message: 'File not found' });
          continue;
        }
        if (!writableRoots.has(file.scanRootId)) {
          filesSkipped.push({ audioFileId, reason: 'scan_root_not_writable' });
          continue;
        }
        const before = currentFieldsFrom(file.tagsRaw, { opus: /opus/i.test(file.codec ?? '') });
        /** per field: the value to compare against, and whether a lock holds it */
        let target: (field: CanonicalField, current: Value) => { canonical: Value; locked: boolean };
        /** the release track the file was paired with, shown on its row (0077) */
        let pairing: { canonicalTrackId: string | null; matchDistance: string | null } = { canonicalTrackId: null, matchDistance: null };
        if (manual) {
          const locked = manualLocksMap!.get(audioFileId) ?? new Set<string>();
          target = (field, current) => ({ canonical: manualCanonical(policy.values, field, current), locked: locked.has(field) });
        } else if (replaygain) {
          const loudness = loudnessMap!.get(audioFileId);
          if (!loudness) {
            filesSkipped.push({ audioFileId, reason: 'not_analyzed', message: 'not measured yet' });
            continue;
          }
          const locked = manualLocksMap!.get(audioFileId) ?? new Set<string>();
          // Opus has no ReplayGain peak tags (its gains go to R128_*_GAIN): the
          // writer skips peaks there, so asking for them fails verification.
          const opus = /opus/i.test(file.codec ?? '');
          target = (field, current) => ({
            canonical: !isReplayGainField(field) ? null
              : opus && OPUS_UNWRITABLE.has(field) ? current
              : (replayGainTagValue(field, loudness) ?? null),
            locked: locked.has(field),
          });
        } else {
          const resolution = resolutionsMap!.get(audioFileId) ?? { ok: false as const, reason: 'not_in_album' as const };
          if (!resolution.ok) {
            filesSkipped.push({
              audioFileId,
              reason: resolution.reason,
              message: resolution.reason.replaceAll('_', ' '),
              ...(resolution.localAlbumId ? { localAlbumId: resolution.localAlbumId } : {}),
            });
            continue;
          }
          const resolved = resolution.value.resolved;
          const { canonicalTrackId, matchDistance } = resolution.value;
          pairing = { canonicalTrackId, matchDistance: matchDistance === null ? null : matchDistance.toFixed(4) };
          target = (field) => {
            const r = resolved[field];
            return { canonical: r?.value === undefined ? null : r.value, locked: r?.source === 'lock' };
          };
        }

        const diffs: TagDiffEntry[] = [];
        const after: Partial<Record<CanonicalField, Value>> = {};
        let blockedByLock = 0;
        for (const field of fields) {
          const current: Value = before[field] ?? null;
          const { canonical, locked } = target(field, current);
          const fieldPolicy = fieldPolicyFor(policy, field);
          const decision = decideField(fieldPolicy, current, canonical, locked);
          if (decision.reason === 'locked') {
            // a lock only counts when the policy would otherwise have changed the field
            if (fieldPolicy !== 'never' && !isBlank(canonical) && valueKey(current) !== valueKey(canonical)) {
              lockedFieldsRespected++;
              blockedByLock++;
            }
            continue;
          }
          if (decision.reason === 'no-change') continue;
          diffs.push({ field, before: current, after: decision.after, reason: decision.reason });
          after[field] = decision.after;
          fieldsModified++;
        }

        if (diffs.length === 0) {
          if (blockedByLock > 0) filesLockedOnly++;
          else filesAlreadyCorrect++;
        }
        // a file whose tags already agree may still move (its path under the rules is worked out below)
        if (diffs.length === 0 && !organize) continue;
        if (diffs.length > 0) filesTouched++;
        pending.push({
          audioFileId, scanRootId: file.scanRootId, relPath: file.relPath,
          fields: { ...before, ...after }, before, after, diffs, pairing,
        });
      } catch (err) {
        filesSkipped.push({ audioFileId, reason: 'audio_file_error', message: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // each file's path under the naming rules, from its tags after the plan
  await progress.step('Working out the new paths');
  const paths = organize ? await previewPaths(ctx, libraryId, pending) : new Map<string, PreviewPath>();
  let filesToMove = 0;
  let filesMoveBlocked = 0;
  const rows = pending.flatMap((p) => {
    const moveTo = paths.get(p.audioFileId);
    if (p.diffs.length === 0 && !moveTo) return [];
    if (moveTo) {
      filesToMove++;
      if (moveTo.state) filesMoveBlocked++;
    }
    return [{
      tagPlanId: planId,
      audioFileId: p.audioFileId,
      before: p.before,
      after: p.after,
      diff: p.diffs,
      status: 'pending',
      ...p.pairing,
    }];
  });
  // One row per (plan, file): replace pending rows atomically in a transaction (O-02).
  // Only now, after the paths (the one step that reads the music folder): a
  // preview that parks on an offline folder leaves the plan's items as they were.
  await db.transaction(async (tx) => {
    await tx.delete(tagPlanItems).where(and(eq(tagPlanItems.tagPlanId, planId), inArray(tagPlanItems.status, ['pending', 'applying'])));
    for (let i = 0; i < rows.length; i += 500) await tx.insert(tagPlanItems).values(rows.slice(i, i + 500));
  });
  // the paths (0081 columns, written with SQL: they are not in the drizzle schema)
  const moved = pending.filter((p) => paths.has(p.audioFileId));
  for (let i = 0; i < moved.length; i += 1000) {
    const part = moved.slice(i, i + 1000);
    await ctx.sql`
      update tag_plan_items i set path_before = m.before, path_after = m.after, path_state = nullif(m.state, '')
        from unnest(${part.map((p) => p.audioFileId)}::uuid[], ${part.map((p) => p.relPath)}::text[],
                    ${part.map((p) => paths.get(p.audioFileId)!.toPath)}::text[], ${part.map((p) => paths.get(p.audioFileId)!.state ?? '')}::text[])
             as m(file_id, before, after, state)
       where i.tag_plan_id = ${planId} and i.audio_file_id = m.file_id and i.status = 'pending'`;
  }
  await ctx.sql`update tag_plan_items set path_state = null where tag_plan_id = ${planId} and path_state = ''`;

  const stats: TagPlanStats = {
    filesTouched, fieldsModified, lockedFieldsRespected, filesSkipped,
    filesInScope: fileIds.length, filesAlreadyCorrect, filesLockedOnly,
    ...(organize ? { filesToMove, filesMoveBlocked } : {}),
  };
  // Only mark the plan previewed if its scope is still the one this run read
  // (albums added mid-run would otherwise look previewed when they are not)
  // and nothing has moved it past preview. The request that changed the
  // scope queued the preview that replaces this one.
  const scopeJson = typeof plan.scope === 'string' ? plan.scope : JSON.stringify(plan.scope);
  const marked = await db
    .update(tagPlans)
    .set({ status: 'previewed', stats })
    .where(and(
      eq(tagPlans.id, planId),
      inArray(tagPlans.status, ['draft', 'previewed']),
      sql`${tagPlans.scope} = ${scopeJson}::jsonb`,
    ))
    .returning({ id: tagPlans.id });
  if (marked.length === 0) {
    ctx.logger.info({ planId }, 'tags.preview superseded: the plan changed while it ran');
    await progress.superseded();
    return;
  }
  await progress.done(fileIds.length);
  ctx.logger.info({ planId, files: fileIds.length, ...stats, filesSkipped: filesSkipped.length }, 'tags.preview done');
}
