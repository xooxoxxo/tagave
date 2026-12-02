/**
 * Resolved metadata service: loads canonical data and field locks from the
 * database, then calls the pure resolveFields function to produce resolved
 * metadata for a file.
 *
 * This is the single authoritative source for canonical fields per file,
 * accounting for active locks (ENR-5). Both tag plan preview and apply consume
 * it. Spec: §11.5 (line 547), XO-353.
 */

import { and, eq, inArray, sql as dsql } from 'drizzle-orm';
import {
  files,
  canonicalTracks,
  fieldLocks,
  libraries,
  localAlbums,
  localTracks,
  releaseGroups,
  releases,
} from '@tagave/db';
import type { WorkerContext } from './context.js';
import {
  resolveFields,
  effectiveGenres,
  normalizeGenreMap,
  type EffectiveGenres,
  type ResolvedMetadata,
  type ResolutionInput,
} from '@tagave/core';

type Credit = { name: string; joinPhrase?: string; mbid?: string };

function creditsOf(raw: unknown): Credit[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((c: unknown) => {
      if (typeof c === 'string') return { name: c };
      const o = (c ?? {}) as { name?: unknown; joinPhrase?: unknown; mbid?: unknown };
      return {
        name: typeof o.name === 'string' ? o.name : '',
        ...(typeof o.joinPhrase === 'string' ? { joinPhrase: o.joinPhrase } : {}),
        ...(typeof o.mbid === 'string' ? { mbid: o.mbid } : {}),
      };
    })
    .filter((c) => c.name);
}

/** Dates arrive as Date (drizzle `date` columns in some drivers) or 'YYYY-MM-DD'. */
function formatDate(d: Date | string | null | undefined): string | undefined {
  if (!d) return undefined;
  if (typeof d === 'string') return d;
  return d.toISOString().split('T')[0];
}

export interface FileResolution {
  resolved: ResolvedMetadata;
  releaseId: string;
  localAlbumId: string;
  /** the canonical_tracks row the file resolves to: its link, else the one at its position */
  canonicalTrackId: string | null;
  /** the link's alignment distance (0 = title and length agree); null when the track came by position */
  matchDistance: number | null;
}

export type FileResolutionResult =
  | { ok: true; value: FileResolution }
  | { ok: false; reason: 'not_in_album' | 'album_not_identified' | 'release_missing' | 'track_not_on_release'; localAlbumId?: string };

/**
 * Canonical fields for one audio file: its album's matched release, the
 * canonical track at the same (disc, track) position, the release group's
 * effective genres through the library's genre map, and active file- and
 * album-level locks. Files whose album is not identified resolve to nothing —
 * there is no canonical truth to write.
 */
export async function resolveMetadataForFile(
  ctx: WorkerContext,
  libraryId: string,
  audioFileId: string,
): Promise<FileResolutionResult> {
  const [track] = await ctx.db
    .select({
      id: localTracks.id,
      localAlbumId: localTracks.localAlbumId,
      canonicalTrackId: localTracks.canonicalTrackId,
      matchDistance: localTracks.matchDistance,
      state: localTracks.state,
      discNo: localTracks.discNo,
      trackNo: localTracks.trackNo,
      origin: localTracks.origin,
    })
    .from(localTracks)
    .where(eq(localTracks.audioFileId, audioFileId))
    .orderBy(localTracks.origin) // 'cue' < 'file': a cue-split image keeps its per-track rows first
    .limit(1);
  if (!track || !track.localAlbumId) return { ok: false, reason: 'not_in_album' };

  const [album] = await ctx.db
    .select({
      id: localAlbums.id, releaseId: localAlbums.releaseId, state: localAlbums.state,
      discCount: localAlbums.discCount, tracksLinkedAt: localAlbums.tracksLinkedAt,
    })
    .from(localAlbums)
    .where(and(eq(localAlbums.id, track.localAlbumId), eq(localAlbums.libraryId, libraryId)));
  if (!album) return { ok: false, reason: 'not_in_album' };
  if (!album.releaseId || album.state !== 'matched') return { ok: false, reason: 'album_not_identified', localAlbumId: album.id };

  // A file the linking left out while it placed others of the album is not
  // on the release (a folder that also holds tracks of other albums): its
  // position would pick some other track, and the album's fields would
  // stamp it as this release. When linking placed nothing (no tracklist,
  // too many tracks to align) the position fallback below still applies.
  if (album.tracksLinkedAt && !track.canonicalTrackId && track.state === 'unmatched') {
    const [placed] = await ctx.sql`
      select 1 from local_tracks
       where local_album_id = ${album.id} and canonical_track_id is not null limit 1`;
    if (placed) return { ok: false, reason: 'track_not_on_release', localAlbumId: album.id };
  }

  const [releaseRow] = await ctx.db.select().from(releases).where(eq(releases.id, album.releaseId));
  if (!releaseRow) return { ok: false, reason: 'release_missing', localAlbumId: album.id };
  const [releaseGroup] = await ctx.db.select().from(releaseGroups).where(eq(releaseGroups.id, releaseRow.releaseGroupId));
  if (!releaseGroup) return { ok: false, reason: 'release_missing', localAlbumId: album.id };

  // 0026: use canonicalTrackId link if present; fall back to position-based lookup
  let canonicalTrack: typeof canonicalTracks.$inferSelect | null = null;
  let matchDistance: number | null = null;

  if (track.canonicalTrackId) {
    // Direct link (0026)
    const [linked] = await ctx.db
      .select()
      .from(canonicalTracks)
      .where(eq(canonicalTracks.id, track.canonicalTrackId));
    if (linked) {
      canonicalTrack = linked;
      if (track.matchDistance !== null && track.matchDistance !== undefined) matchDistance = Number(track.matchDistance);
    }
  }

  // Fallback: position-based lookup (old behavior when link is missing)
  if (!canonicalTrack) {
    const tracks = await ctx.db
      .select()
      .from(canonicalTracks)
      .where(eq(canonicalTracks.releaseId, album.releaseId));
    const byPos = new Map(tracks.map((t) => [`${t.mediumNo ?? 1}:${t.position ?? 0}`, t]));
    if (track.trackNo) canonicalTrack = byPos.get(`${track.discNo ?? 1}:${track.trackNo}`) ?? null;
    if (!canonicalTrack && track.trackNo && (album.discCount ?? 1) === 1) {
      const ordered = [...tracks].sort((a, b) => (a.mediumNo ?? 1) - (b.mediumNo ?? 1) || (a.position ?? 0) - (b.position ?? 0));
      const albumTracks = await ctx.db
        .select({ audioFileId: localTracks.audioFileId, discNo: localTracks.discNo, trackNo: localTracks.trackNo })
        .from(localTracks)
        .where(eq(localTracks.localAlbumId, album.id));
      if (albumTracks.length === ordered.length) {
        const mine = [...albumTracks].sort((a, b) => (a.discNo ?? 1) - (b.discNo ?? 1) || (a.trackNo ?? 0) - (b.trackNo ?? 0));
        const idx = mine.findIndex((t) => t.audioFileId === audioFileId);
        if (idx >= 0) canonicalTrack = ordered[idx] ?? null;
      }
    }
  }

  // totaltracks is per disc and only trusted when this copy's disc holds as many
  // tracks as the matched edition's (an image's file row is not a track when
  // its cue rows exist).
  let mediumTrackCount: number | undefined;
  let localMediumTrackCount: number | undefined;
  if (canonicalTrack) {
    const medium = canonicalTrack.mediumNo ?? 1;
    const disc = track.discNo ?? 1;
    const [counts] = (await ctx.sql`
      select
        (select count(*)::int from canonical_tracks
          where release_id = ${album.releaseId} and coalesce(medium_no, 1) = ${medium}) as release_n,
        (select count(*)::int from local_tracks lt
          where lt.local_album_id = ${album.id} and coalesce(lt.disc_no, 1) = ${disc}
            and not (lt.origin = 'file' and exists (
              select 1 from local_tracks c where c.audio_file_id = lt.audio_file_id and c.origin = 'cue'))) as local_n`) as unknown as Array<{ release_n: number; local_n: number }>;
    if (counts?.release_n) mediumTrackCount = counts.release_n;
    if (counts?.local_n) localMediumTrackCount = counts.local_n;
  }

  const resolved = await resolvedFor(ctx, libraryId, {
    releaseRow, releaseGroup, canonicalTrack,
    lockScopes: { file: [audioFileId, track.id], album: [album.id] },
    ...(mediumTrackCount !== undefined ? { mediumTrackCount } : {}),
    ...(localMediumTrackCount !== undefined ? { localMediumTrackCount } : {}),
  });

  return {
    ok: true,
    value: {
      resolved,
      releaseId: album.releaseId,
      localAlbumId: album.id,
      canonicalTrackId: canonicalTrack?.id ?? null,
      matchDistance,
    },
  };
}

type ReleaseRow = typeof releases.$inferSelect;
type ReleaseGroupRow = typeof releaseGroups.$inferSelect;
type CanonicalRow = typeof canonicalTracks.$inferSelect;
type FieldLockRow = typeof fieldLocks.$inferSelect;

type GenreMap = ReturnType<typeof normalizeGenreMap>;
type EntityTagRow = { entity_id: string; tag: string; kind: string; source: string; weight: string | number | null };

/** Load and normalize the library's genreMap once per batch/preview (O-02). */
export async function loadLibraryGenreMap(ctx: WorkerContext, libraryId: string): Promise<GenreMap> {
  const [lib] = await ctx.db.select({ settings: libraries.settings }).from(libraries).where(eq(libraries.id, libraryId));
  const settings = (typeof lib?.settings === 'string' ? JSON.parse(lib.settings) : lib?.settings ?? {}) as Record<string, unknown>;
  return normalizeGenreMap((settings['genreMap'] as Parameters<typeof normalizeGenreMap>[0]) ?? null);
}

function buildResolvedFromLoaded(a: {
  releaseRow: ReleaseRow;
  releaseGroup: ReleaseGroupRow;
  canonicalTrack: CanonicalRow | null;
  genres: EffectiveGenres;
  locks: NonNullable<ResolutionInput['locks']>;
  mediumTrackCount?: number;
  localMediumTrackCount?: number;
}): ResolvedMetadata {
  const { releaseRow, releaseGroup, canonicalTrack, genres, locks, mediumTrackCount, localMediumTrackCount } = a;
  const albumCredits = creditsOf(releaseGroup.artistCredit);
  const input: ResolutionInput = {
    release: {
      title: releaseRow.title,
      ...(formatDate(releaseRow.date) ? { date: formatDate(releaseRow.date)! } : {}),
      ...(releaseRow.country ? { country: releaseRow.country } : {}),
      ...(releaseRow.barcode ? { barcode: releaseRow.barcode } : {}),
      ...(releaseRow.status ? { status: releaseRow.status } : {}),
      ...(releaseRow.trackCount ? { trackCount: releaseRow.trackCount } : {}),
      labels: ((releaseRow.labels as Array<{ name?: string; catalogNumber?: string }> | null) ?? []),
      media: ((releaseRow.media as Array<{ format?: string }> | null) ?? []),
      ...(releaseRow.mbid ? { mbid: releaseRow.mbid } : {}),
      ...(releaseRow.discogsReleaseId ? { discogsReleaseId: releaseRow.discogsReleaseId } : {}),
      artists: albumCredits,
    },
    releaseGroup: {
      title: releaseGroup.title,
      ...(releaseGroup.primaryType ? { primaryType: releaseGroup.primaryType } : {}),
      ...(formatDate(releaseGroup.firstReleaseDate) ? { firstReleaseDate: formatDate(releaseGroup.firstReleaseDate)! } : {}),
      ...(releaseGroup.mbid ? { mbid: releaseGroup.mbid } : {}),
      ...(releaseGroup.discogsmasterId ? { discogsMasterId: releaseGroup.discogsmasterId } : {}),
      secondaryTypes: (releaseGroup.secondaryTypes as string[] | null) ?? [],
      artistCredit: albumCredits,
    },
    ...(canonicalTrack
      ? {
          track: {
            ...(canonicalTrack.title ? { title: canonicalTrack.title } : {}),
            ...(canonicalTrack.number ? { number: canonicalTrack.number } : {}),
            ...(canonicalTrack.position !== null && canonicalTrack.position !== undefined ? { position: canonicalTrack.position } : {}),
            ...(canonicalTrack.mediumNo ? { mediumNo: canonicalTrack.mediumNo } : {}),
            artistCredit: creditsOf(canonicalTrack.artistCredit).length ? creditsOf(canonicalTrack.artistCredit) : albumCredits,
            ...(canonicalTrack.recordingMbid ? { mbid: canonicalTrack.recordingMbid } : {}),
            ...(canonicalTrack.trackMbid ? { trackMbid: canonicalTrack.trackMbid } : {}),
          },
        }
      : {}),
    artistCredits: albumCredits,
    effectiveGenres: genres,
    locks,
    ...(mediumTrackCount !== undefined ? { mediumTrackCount } : {}),
    ...(localMediumTrackCount !== undefined ? { localMediumTrackCount } : {}),
  };
  return resolveFields(input);
}

/**
 * Batch metadata resolution for a chunk of audio files (O-02).
 * Performs ~8 bulk `= ANY($1::uuid[])` queries per chunk instead of 10 queries per file,
 * reusing a pre-loaded library genreMap across chunks.
 */
export async function resolveMetadataForFilesBatch(
  ctx: WorkerContext,
  libraryId: string,
  audioFileIds: readonly string[],
  opts: { genreMap?: GenreMap } = {},
): Promise<Map<string, FileResolutionResult>> {
  const results = new Map<string, FileResolutionResult>();
  if (audioFileIds.length === 0) return results;

  const uniqueFileIds = [...new Set(audioFileIds)];
  const genreMap = opts.genreMap ?? (await loadLibraryGenreMap(ctx, libraryId));

  // 1. Primary local_tracks row per audioFileId ('cue' < 'file', matching resolveMetadataForFile)
  const fileTracks = await ctx.db
    .select({
      id: localTracks.id,
      audioFileId: localTracks.audioFileId,
      localAlbumId: localTracks.localAlbumId,
      canonicalTrackId: localTracks.canonicalTrackId,
      matchDistance: localTracks.matchDistance,
      state: localTracks.state,
      discNo: localTracks.discNo,
      trackNo: localTracks.trackNo,
      origin: localTracks.origin,
    })
    .from(localTracks)
    .where(dsql`${localTracks.audioFileId} = any(${uniqueFileIds}::uuid[])`)
    .orderBy(localTracks.origin);

  const trackByFile = new Map<string, typeof fileTracks[0]>();
  for (const t of fileTracks) {
    if (!trackByFile.has(t.audioFileId)) trackByFile.set(t.audioFileId, t);
  }

  const albumIds = [...new Set([...trackByFile.values()].map((t) => t.localAlbumId).filter((id): id is string => !!id))];
  const albumRows = albumIds.length === 0
    ? []
    : await ctx.db
        .select({
          id: localAlbums.id,
          releaseId: localAlbums.releaseId,
          state: localAlbums.state,
          discCount: localAlbums.discCount,
          tracksLinkedAt: localAlbums.tracksLinkedAt,
        })
        .from(localAlbums)
        .where(and(eq(localAlbums.libraryId, libraryId), dsql`${localAlbums.id} = any(${albumIds}::uuid[])`));
  const albumById = new Map(albumRows.map((a) => [a.id, a]));

  const matchedAlbumIds = albumRows.filter((a) => a.releaseId && a.state === 'matched').map((a) => a.id);
  const releaseIds = [...new Set(albumRows.filter((a) => a.releaseId && a.state === 'matched').map((a) => a.releaseId!))];

  // 2. All local_tracks of matched albums (gives placed-track check, positional fallback, and local disc counts)
  const allAlbumTracks = matchedAlbumIds.length === 0
    ? []
    : await ctx.db
        .select({
          localAlbumId: localTracks.localAlbumId,
          audioFileId: localTracks.audioFileId,
          canonicalTrackId: localTracks.canonicalTrackId,
          discNo: localTracks.discNo,
          trackNo: localTracks.trackNo,
          origin: localTracks.origin,
        })
        .from(localTracks)
        .where(dsql`${localTracks.localAlbumId} = any(${matchedAlbumIds}::uuid[])`);

  const albumTracksByAlbum = new Map<string, typeof allAlbumTracks>();
  const albumsWithPlaced = new Set<string>();
  const cueFilesByAlbum = new Map<string, Set<string>>();
  for (const lt of allAlbumTracks) {
    if (!lt.localAlbumId) continue;
    let list = albumTracksByAlbum.get(lt.localAlbumId);
    if (!list) albumTracksByAlbum.set(lt.localAlbumId, (list = []));
    list.push(lt);
    if (lt.canonicalTrackId) albumsWithPlaced.add(lt.localAlbumId);
    if (lt.origin === 'cue') {
      let cset = cueFilesByAlbum.get(lt.localAlbumId);
      if (!cset) cueFilesByAlbum.set(lt.localAlbumId, (cset = new Set()));
      cset.add(lt.audioFileId);
    }
  }

  // 3. Releases & release groups
  const releaseRows = releaseIds.length === 0
    ? []
    : await ctx.db.select().from(releases).where(dsql`${releases.id} = any(${releaseIds}::uuid[])`);
  const releaseById = new Map(releaseRows.map((r) => [r.id, r]));

  const rgIds = [...new Set(releaseRows.map((r) => r.releaseGroupId))];
  const rgRows = rgIds.length === 0
    ? []
    : await ctx.db.select().from(releaseGroups).where(dsql`${releaseGroups.id} = any(${rgIds}::uuid[])`);
  const rgById = new Map(rgRows.map((rg) => [rg.id, rg]));

  // 4. Canonical tracks for all releases in batch (direct link + fallback + release medium counts)
  const canonRows = releaseIds.length === 0
    ? []
    : await ctx.db.select().from(canonicalTracks).where(dsql`${canonicalTracks.releaseId} = any(${releaseIds}::uuid[])`);
  const canonById = new Map<string, CanonicalRow>();
  const canonByRelease = new Map<string, CanonicalRow[]>();
  const releaseMediumCounts = new Map<string, number>();
  for (const ct of canonRows) {
    canonById.set(ct.id, ct);
    let list = canonByRelease.get(ct.releaseId);
    if (!list) canonByRelease.set(ct.releaseId, (list = []));
    list.push(ct);
    const mKey = `${ct.releaseId}:${ct.mediumNo ?? 1}`;
    releaseMediumCounts.set(mKey, (releaseMediumCounts.get(mKey) ?? 0) + 1);
  }
  const canonByPosByRelease = new Map<string, Map<string, CanonicalRow>>();
  const canonOrderedByRelease = new Map<string, CanonicalRow[]>();
  for (const [rid, list] of canonByRelease) {
    canonByPosByRelease.set(rid, new Map(list.map((t) => [`${t.mediumNo ?? 1}:${t.position ?? 0}`, t])));
    canonOrderedByRelease.set(rid, [...list].sort((a, b) => (a.mediumNo ?? 1) - (b.mediumNo ?? 1) || (a.position ?? 0) - (b.position ?? 0)));
  }

  // 5. Effective genres per release_group
  const tagRows = rgIds.length === 0
    ? []
    : ((await ctx.sql`
        select entity_id::text as entity_id, tag, kind, source, weight from entity_tags
         where entity_type = 'release_group' and entity_id = any(${rgIds}::uuid[])`) as unknown as EntityTagRow[]);
  const tagsByRg = new Map<string, EntityTagRow[]>();
  for (const t of tagRows) {
    let list = tagsByRg.get(t.entity_id);
    if (!list) tagsByRg.set(t.entity_id, (list = []));
    list.push(t);
  }
  const genresByRg = new Map<string, EffectiveGenres>();
  const emptyGenres: EffectiveGenres = effectiveGenres([], genreMap);
  for (const rgId of rgIds) {
    const rows = tagsByRg.get(rgId) ?? [];
    genresByRg.set(
      rgId,
      effectiveGenres(
        rows.map((t) => ({ tag: t.tag, kind: t.kind as 'genre' | 'style' | 'tag', source: t.source, weight: t.weight === null ? null : Number(t.weight) })),
        genreMap,
      ),
    );
  }

  // 6. Field locks for all files, tracks, and albums in batch
  const lockScopeIds = [
    ...new Set([
      ...uniqueFileIds,
      ...[...trackByFile.values()].map((t) => t.id),
      ...matchedAlbumIds,
    ]),
  ];
  const lockRows = lockScopeIds.length === 0
    ? []
    : await ctx.db
        .select()
        .from(fieldLocks)
        .where(and(eq(fieldLocks.libraryId, libraryId), dsql`${fieldLocks.scopeId} = any(${lockScopeIds}::uuid[])`));
  const trackLocksByScope = new Map<string, FieldLockRow[]>();
  const albumLocksByScope = new Map<string, FieldLockRow[]>();
  for (const l of lockRows) {
    const map = l.scope === 'track' ? trackLocksByScope : l.scope === 'album' ? albumLocksByScope : null;
    if (!map) continue;
    let list = map.get(l.scopeId);
    if (!list) map.set(l.scopeId, (list = []));
    list.push(l);
  }

  // Compute local disc track counts per (albumId, disc)
  const localMediumCounts = new Map<string, number>();
  for (const [aid, list] of albumTracksByAlbum) {
    const cueFiles = cueFilesByAlbum.get(aid);
    for (const lt of list) {
      if (lt.origin === 'file' && cueFiles?.has(lt.audioFileId)) continue;
      const key = `${aid}:${lt.discNo ?? 1}`;
      localMediumCounts.set(key, (localMediumCounts.get(key) ?? 0) + 1);
    }
  }

  // 7. Resolve each audioFileId purely in memory
  for (const audioFileId of uniqueFileIds) {
    const track = trackByFile.get(audioFileId);
    if (!track || !track.localAlbumId) {
      results.set(audioFileId, { ok: false, reason: 'not_in_album' });
      continue;
    }
    const album = albumById.get(track.localAlbumId);
    if (!album) {
      results.set(audioFileId, { ok: false, reason: 'not_in_album' });
      continue;
    }
    if (!album.releaseId || album.state !== 'matched') {
      results.set(audioFileId, { ok: false, reason: 'album_not_identified', localAlbumId: album.id });
      continue;
    }
    if (album.tracksLinkedAt && !track.canonicalTrackId && track.state === 'unmatched' && albumsWithPlaced.has(album.id)) {
      results.set(audioFileId, { ok: false, reason: 'track_not_on_release', localAlbumId: album.id });
      continue;
    }
    const releaseRow = releaseById.get(album.releaseId);
    if (!releaseRow) {
      results.set(audioFileId, { ok: false, reason: 'release_missing', localAlbumId: album.id });
      continue;
    }
    const releaseGroup = rgById.get(releaseRow.releaseGroupId);
    if (!releaseGroup) {
      results.set(audioFileId, { ok: false, reason: 'release_missing', localAlbumId: album.id });
      continue;
    }

    let canonicalTrack: CanonicalRow | null = null;
    let matchDistance: number | null = null;
    if (track.canonicalTrackId) {
      const linked = canonById.get(track.canonicalTrackId);
      if (linked) {
        canonicalTrack = linked;
        if (track.matchDistance !== null && track.matchDistance !== undefined) matchDistance = Number(track.matchDistance);
      }
    }
    if (!canonicalTrack) {
      const byPos = canonByPosByRelease.get(album.releaseId);
      if (track.trackNo && byPos) canonicalTrack = byPos.get(`${track.discNo ?? 1}:${track.trackNo}`) ?? null;
      if (!canonicalTrack && track.trackNo && (album.discCount ?? 1) === 1) {
        const ordered = canonOrderedByRelease.get(album.releaseId) ?? [];
        const albumTracks = albumTracksByAlbum.get(album.id) ?? [];
        if (albumTracks.length === ordered.length) {
          const mine = [...albumTracks].sort((a, b) => (a.discNo ?? 1) - (b.discNo ?? 1) || (a.trackNo ?? 0) - (b.trackNo ?? 0));
          const idx = mine.findIndex((t) => t.audioFileId === audioFileId);
          if (idx >= 0) canonicalTrack = ordered[idx] ?? null;
        }
      }
    }

    let mediumTrackCount: number | undefined;
    let localMediumTrackCount: number | undefined;
    if (canonicalTrack) {
      const rn = releaseMediumCounts.get(`${album.releaseId}:${canonicalTrack.mediumNo ?? 1}`);
      const ln = localMediumCounts.get(`${album.id}:${track.discNo ?? 1}`);
      if (rn) mediumTrackCount = rn;
      if (ln) localMediumTrackCount = ln;
    }

    const fileLocksList = [
      ...(trackLocksByScope.get(audioFileId) ?? []),
      ...(track.id !== audioFileId ? (trackLocksByScope.get(track.id) ?? []) : []),
    ];
    const albumLocksList = albumLocksByScope.get(album.id) ?? [];
    const locks: NonNullable<ResolutionInput['locks']> = [
      ...fileLocksList.map((l) => ({
        field: l.field,
        value: l.value as string | string[] | undefined,
        scope: 'file' as const,
        createdAt: l.createdAt,
        reason: l.reason,
      })),
      ...albumLocksList.map((l) => ({
        field: l.field,
        value: l.value as string | string[] | undefined,
        scope: 'album' as const,
        createdAt: l.createdAt,
        reason: l.reason,
      })),
    ];

    const resolved = buildResolvedFromLoaded({
      releaseRow,
      releaseGroup,
      canonicalTrack,
      genres: genresByRg.get(releaseGroup.id) ?? emptyGenres,
      locks,
      ...(mediumTrackCount !== undefined ? { mediumTrackCount } : {}),
      ...(localMediumTrackCount !== undefined ? { localMediumTrackCount } : {}),
    });

    results.set(audioFileId, {
      ok: true,
      value: {
        resolved,
        releaseId: album.releaseId,
        localAlbumId: album.id,
        canonicalTrackId: canonicalTrack?.id ?? null,
        matchDistance,
      },
    });
  }

  return results;
}

/**
 * The resolution itself, for a release and one of its tracks: the release
 * group's effective genres through the library's map, the locks of the given
 * scopes (file: an audio file or local track id; album: a local album id),
 * and the disc counts that make totaltracks trusted.
 */
async function resolvedFor(ctx: WorkerContext, libraryId: string, a: {
  releaseRow: ReleaseRow;
  releaseGroup: ReleaseGroupRow;
  canonicalTrack: CanonicalRow | null;
  lockScopes: { file: string[]; album: string[] };
  mediumTrackCount?: number;
  localMediumTrackCount?: number;
}): Promise<ResolvedMetadata> {
  const { releaseRow, releaseGroup, canonicalTrack, mediumTrackCount, localMediumTrackCount } = a;
  // Effective genres through the library's map (Settings › Genres).
  const genreMap = await loadLibraryGenreMap(ctx, libraryId);
  const tagRows = (await ctx.sql`
    select tag, kind, source, weight from entity_tags
     where entity_type = 'release_group' and entity_id = ${releaseGroup.id}`) as unknown as Array<{ tag: string; kind: string; source: string; weight: string | number | null }>;
  const genres = effectiveGenres(
    tagRows.map((t) => ({ tag: t.tag, kind: t.kind as 'genre' | 'style' | 'tag', source: t.source, weight: t.weight === null ? null : Number(t.weight) })),
    genreMap,
  );

  // Locks (ENR-5): field_locks scopes are 'album' (local album id) and
  // 'track' (local track id or audio file id); a track lock wins over an album
  // lock — resolveFields knows them as 'file' and 'album'.
  const lockRows = await ctx.db
    .select()
    .from(fieldLocks)
    .where(and(
      eq(fieldLocks.libraryId, libraryId),
      inArray(fieldLocks.scopeId, [...a.lockScopes.file, ...a.lockScopes.album, '00000000-0000-0000-0000-000000000000']),
    ));
  const locks: NonNullable<ResolutionInput['locks']> = lockRows
    .filter((l) => (l.scope === 'track' && a.lockScopes.file.includes(l.scopeId)) || (l.scope === 'album' && a.lockScopes.album.includes(l.scopeId)))
    .map((l) => ({
      field: l.field,
      value: l.value as string | string[] | undefined,
      scope: l.scope === 'track' ? ('file' as const) : ('album' as const),
      createdAt: l.createdAt,
      reason: l.reason,
    }));

  return buildResolvedFromLoaded({
    releaseRow,
    releaseGroup,
    canonicalTrack,
    genres,
    locks,
    ...(mediumTrackCount !== undefined ? { mediumTrackCount } : {}),
    ...(localMediumTrackCount !== undefined ? { localMediumTrackCount } : {}),
  });
}

/**
 * Canonical fields for a file as a track of another release (Move to album,
 * 0080): the release, the track it pairs with, the file's own locks and the
 * target album's (none for a new album), and the counts of the target disc.
 */
export async function resolveForTarget(ctx: WorkerContext, libraryId: string, t: {
  releaseId: string;
  canonicalTrackId: string;
  /** the audio file and its local track: their locks come along */
  fileScopes: string[];
  targetAlbumId: string | null;
  /** the target disc's tracks after the move */
  localMediumTrackCount: number;
}): Promise<ResolvedMetadata | null> {
  const [releaseRow] = await ctx.db.select().from(releases).where(eq(releases.id, t.releaseId));
  if (!releaseRow) return null;
  const [releaseGroup] = await ctx.db.select().from(releaseGroups).where(eq(releaseGroups.id, releaseRow.releaseGroupId));
  if (!releaseGroup) return null;
  const [canonicalTrack] = await ctx.db.select().from(canonicalTracks).where(eq(canonicalTracks.id, t.canonicalTrackId));
  if (!canonicalTrack) return null;
  const [counts] = (await ctx.sql`
    select count(*)::int as n from canonical_tracks
     where release_id = ${t.releaseId} and coalesce(medium_no, 1) = ${canonicalTrack.mediumNo ?? 1}`) as unknown as Array<{ n: number }>;
  return resolvedFor(ctx, libraryId, {
    releaseRow, releaseGroup, canonicalTrack,
    lockScopes: { file: t.fileScopes, album: t.targetAlbumId ? [t.targetAlbumId] : [] },
    ...(counts?.n ? { mediumTrackCount: counts.n } : {}),
    localMediumTrackCount: t.localMediumTrackCount,
  });
}

/**
 * Older entry point: resolve for a known release without the per-file track
 * mapping (kept for callers that already know the release; prefer
 * resolveMetadataForFile).
 */
export async function resolveMetadata(
  ctx: WorkerContext,
  libraryId: string,
  audioFileId: string,
  releaseId: string,
): Promise<ResolvedMetadata> {
  const [file] = await ctx.db.select({ id: files.id }).from(files).where(eq(files.id, audioFileId));
  if (!file) throw new Error(`Audio file not found: ${audioFileId}`);
  const r = await resolveMetadataForFile(ctx, libraryId, audioFileId);
  if (r.ok && r.value.releaseId === releaseId) return r.value.resolved;
  const [releaseRow] = await ctx.db.select().from(releases).where(eq(releases.id, releaseId));
  if (!releaseRow) throw new Error(`Release not found: ${releaseId}`);
  const [releaseGroup] = await ctx.db.select().from(releaseGroups).where(eq(releaseGroups.id, releaseRow.releaseGroupId));
  if (!releaseGroup) throw new Error(`Release group not found: ${releaseRow.releaseGroupId}`);
  const albumCredits = creditsOf(releaseGroup.artistCredit);
  return resolveFields({
    release: {
      title: releaseRow.title,
      ...(formatDate(releaseRow.date) ? { date: formatDate(releaseRow.date)! } : {}),
      ...(releaseRow.mbid ? { mbid: releaseRow.mbid } : {}),
      labels: ((releaseRow.labels as Array<{ name?: string; catalogNumber?: string }> | null) ?? []),
      media: ((releaseRow.media as Array<{ format?: string }> | null) ?? []),
      artists: albumCredits,
    },
    releaseGroup: {
      title: releaseGroup.title,
      ...(releaseGroup.mbid ? { mbid: releaseGroup.mbid } : {}),
      artistCredit: albumCredits,
    },
    artistCredits: albumCredits,
    locks: [],
  });
}
