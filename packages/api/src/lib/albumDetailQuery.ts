import { eq, and, or, isNotNull, sql, inArray } from 'drizzle-orm';
import {
  albumMatches, artists as canonicalArtists, files, canonicalTracks, gaps, images, libraries, localAlbums,
  localTracks, matchCandidates, releaseGroups, releases, externalIds, entityTags,
  releaseGroupArtists, albumLiveSql, albumDeletedSql, fileDeletedSql, trackLiveSql,
  MC_COLLECTION_PROVIDER,
} from '@tagave/db';
import { normalizeGenreMap, effectiveGenres, physicalFormatLabel } from '@tagave/core';
import { displayArtistName, type DecidedKind, type MatchProvenance } from '@tagave/shared';
import { getDb, getSql } from '../db.js';
import { identifyRequestStates } from './identifyRequests.js';
import { mediaSummary, labelSummary } from './releaseSummary.js';
import { splitOriginOf } from './splitByFormat.js';
import { findMergeCandidates, isMergedKey } from './mergeAlbums.js';
import { sourceLabel } from './physicalCollection.js';
import { albumFolders } from './folderLinks.js';
import { artFetchState } from './artFetchState.js';
import { filesOfflineFields } from './filesOffline.js';
import { loadOwnedVersions } from './albumVersions.js';
import { ApiError } from '../middleware/errorHandler.js';

export async function loadAlbumDetail(libraryId: string, albumId: string) {
  const db = getDb();

  // Verify library ownership
  const lib = await db
    .select()
    .from(libraries)
    .where(
      eq(libraries.id, libraryId)
    );

  if (lib.length === 0) {
    throw new ApiError(404, 'Not Found', 'Library not found');
  }

  // Get album
  const albums = await db
    .select()
    .from(localAlbums)
    .where(
      and(eq(localAlbums.id, albumId), eq(localAlbums.libraryId, libraryId))
    );

  if (albums.length === 0) {
    throw new ApiError(404, 'Not Found', 'Album not found');
  }

  const album = albums[0];
  if (!album) {
    // Invariant: this should never happen since we checked albums.length > 0 above
    throw new ApiError(404, 'Not Found', 'Album not found');
  }
  // Deleted songs (Mark or Trash, 0073) are out of the album; an album
  // with all of them deleted is out of the library until Unmark / Restore.
  const [gone] = (await db.execute(sql`
    select ${sql.raw(albumDeletedSql(`'${album.id}'::uuid`))} as album,
           count(*)::int as tracks, coalesce(sum(lt.duration_ms), 0)::int as ms
      from local_tracks lt
     where lt.local_album_id = ${album.id} and ${sql.raw(fileDeletedSql('lt.audio_file_id'))}`)) as unknown as Array<{ album: boolean; tracks: number; ms: number }>;
  if (gone?.album) throw new ApiError(404, 'Not Found', 'Album not found');
  if (gone && gone.tracks > 0) {
    album.trackCount = Math.max(0, (album.trackCount ?? 0) - gone.tracks);
    album.totalDurationMs = Math.max(0, (album.totalDurationMs ?? 0) - gone.ms);
  }

  // Everything below depends only on the album row: run the independent
  // lookups together instead of ~24 awaits in a row (audit 2026-10-10:
  // p50 83 ms / p99 325 ms). Each group keeps its own internal order.
  const tracksP = db
    .select({
      id: localTracks.id,
      discNo: localTracks.discNo,
      trackNo: localTracks.trackNo,
      title: localTracks.titleGuess,
      artist: localTracks.artistGuess,
      durationMs: localTracks.durationMs,
      origin: localTracks.origin,
      cueStartMs: localTracks.cueStartMs,
      cueRelPath: localTracks.cueRelPath,
      fileId: files.id,
      relPath: files.relPath,
      container: files.container,
      codec: files.codec,
      lossless: files.lossless,
      bitrateKbps: files.bitrateKbps,
      sampleRate: files.sampleRate,
      bitDepth: files.bitDepth,
      sizeBytes: files.sizeBytes,
      fileStatus: files.status,
      hasEmbeddedArt: files.hasEmbeddedArt,
    })
    .from(localTracks)
    .innerJoin(files, eq(files.id, localTracks.audioFileId))
    .where(and(eq(localTracks.localAlbumId, albumId), sql.raw(trackLiveSql('files.id'))));

  const releaseP = (async () => {
    let release: Record<string, unknown> | null = null;
    let canonicalTrackRows: Record<string, unknown>[] = [];
    if (album.releaseId) {
      const relRows = await db
        .select()
        .from(releases)
        .where(eq(releases.id, album.releaseId))
        .limit(1);
      const rel = relRows[0];
      if (rel) {
        const rgRows = await db
          .select()
          .from(releaseGroups)
          .where(eq(releaseGroups.id, rel.releaseGroupId))
          .limit(1);

        // Collect external links from release.mbid, rg.mbid, discogs ids, and external_ids
        const externalLinks: Array<{ title: string; url: string; source: string }> = [];

        // Add MusicBrainz release link
        if (rel.mbid) {
          externalLinks.push({
            title: 'MusicBrainz Release',
            url: `https://musicbrainz.org/release/${rel.mbid}`,
            source: 'musicbrainz',
          });
        }

        // Add MusicBrainz release group link
        if (rgRows[0]?.mbid) {
          externalLinks.push({
            title: 'MusicBrainz Release Group',
            url: `https://musicbrainz.org/release-group/${rgRows[0].mbid}`,
            source: 'musicbrainz',
          });
        }

        // Add Discogs release link
        if (rel.discogsReleaseId) {
          externalLinks.push({
            title: 'Discogs Release',
            url: `https://www.discogs.com/release/${rel.discogsReleaseId}`,
            source: 'discogs',
          });
        }

        // Add Discogs master link
        if (rgRows[0]?.discogsmasterId) {
          externalLinks.push({
            title: 'Discogs Master',
            url: `https://www.discogs.com/master/${rgRows[0].discogsmasterId}`,
            source: 'discogs',
          });
        }

        // external ids (release and release group), tags and canonical
        // tracks only need rel and rg: fetch them together
        const extIdRowsP = db
          .select()
          .from(externalIds)
          .where(
            and(
              inArray(externalIds.provider, ['wikidata', 'wikipedia']),
              eq(externalIds.entityType, 'release'),
              eq(externalIds.entityId, rel.id)
            )
          );
        const rgExtIdRowsP = rgRows[0]
          ? db
              .select()
              .from(externalIds)
              .where(
                and(
                  inArray(externalIds.provider, ['wikidata', 'wikipedia']),
                  eq(externalIds.entityType, 'release_group'),
                  eq(externalIds.entityId, rgRows[0].id)
                )
              )
          : Promise.resolve([]);
        const tagRowsP = db
          .select({ tag: entityTags.tag, kind: entityTags.kind, entityId: entityTags.entityId })
          .from(entityTags)
          .where(and(
            inArray(entityTags.entityId, rgRows[0] ? [rel.id, rgRows[0].id] : [rel.id]),
            inArray(entityTags.kind, ['genre', 'style']),
          ));
        const canonicalP = db
          .select()
          .from(canonicalTracks)
          .where(eq(canonicalTracks.releaseId, rel.id));
        const [extIdRows, rgExtIdRows, tagRows, canonicalRows] = await Promise.all([extIdRowsP, rgExtIdRowsP, tagRowsP, canonicalP]);
        extIdRows.forEach((row) => {
          if (row.url) {
            externalLinks.push({
              title: row.provider === 'wikidata' ? 'Wikidata' : 'Wikipedia',
              url: row.url,
              source: row.provider,
            });
          }
        });

        // Also the release_group external_ids
        {
          rgExtIdRows.forEach((row) => {
            if (row.url) {
              externalLinks.push({
                title: row.provider === 'wikidata' ? 'Wikidata' : 'Wikipedia',
                url: row.url,
                source: row.provider,
              });
            }
          });
        }

        const uniq = (kind: string) => [...new Set(tagRows.filter((t) => t.kind === kind).map((t) => t.tag))];
        release = {
          id: rel.id,
          mbid: rel.mbid ?? null,
          genres: uniq('genre'),
          styles: uniq('style'),
          title: rel.title,
          date: rel.date,
          country: rel.country,
          status: rel.status,
          barcode: rel.barcode,
          labels: rel.labels,
          trackCount: rel.trackCount,
          artistCredit: rgRows[0]?.artistCredit ?? null,
          releaseGroupMbid: rgRows[0]?.mbid ?? null,
          discogsReleaseId: rel.discogsReleaseId ?? null,
          discogsMasterId: rgRows[0]?.discogsmasterId ?? null,
          sourceOfTruth: rel.sourceOfTruth,
          externalLinks,
          fetchedAt: rel.fetchedAt?.toISOString() ?? null,
        };
        canonicalTrackRows = canonicalRows as unknown as Record<string, unknown>[];
      }
    }
    return { release, canonicalTrackRows };
  })();

  const matchP = (async () => {
    const matchRows = await db
      .select()
      .from(albumMatches)
      .where(eq(albumMatches.localAlbumId, albumId));
    const liveMatch = matchRows.find((m) => m.status === 'auto' || m.status === 'confirmed');
    // who decided it: the person by name, and the accept batch with who started it
    let provenance: MatchProvenance | null = null;
    if (liveMatch) {
      const [who] = liveMatch.decidedByUserId
        ? await getSql()<Array<{ name: string | null }>>`select display_name as name from users where id = ${liveMatch.decidedByUserId}`
        : [];
      const [batch] = liveMatch.batchId
        ? await getSql()<Array<{ id: string; created_at: Date | string; started_by: string | null }>>`
            select b.id::text as id, b.created_at, u.display_name as started_by
              from decider_batches b left join users u on u.id = b.started_by_user_id where b.id = ${liveMatch.batchId}`
        : [];
      provenance = {
        decidedKind: liveMatch.decidedKind as DecidedKind,
        decidedBy: liveMatch.decidedBy as 'system' | 'user',
        deciderId: liveMatch.deciderId ?? null,
        deciderVersion: liveMatch.deciderVersion ?? null,
        probability: liveMatch.probability === null || liveMatch.probability === undefined ? null : Number(liveMatch.probability),
        batch: batch ? { id: batch.id, createdAt: new Date(batch.created_at).toISOString(), startedBy: batch.started_by } : null,
        person: who?.name ?? null,
        reason: liveMatch.reason ?? null,
      };
    }

    // Get editions if matched and release group has an mbid
    let editions = null;
    if (album.releaseGroupId && liveMatch) {
      const rgRow = await db
        .select()
        .from(releaseGroups)
        .where(eq(releaseGroups.id, album.releaseGroupId))
        .limit(1);
      if (rgRow[0]?.mbid) {
        const editionRows = await db
          .select({
            id: releases.id,
            mbid: releases.mbid,
            title: releases.title,
            status: releases.status,
            date: releases.date,
            country: releases.country,
            barcode: releases.barcode,
            packaging: releases.packaging,
            labels: releases.labels,
            media: releases.media,
            trackCount: releases.trackCount,
            discogsReleaseId: releases.discogsReleaseId,
          })
          .from(releases)
          .where(eq(releases.releaseGroupId, album.releaseGroupId))
          .orderBy(releases.date);

        // Count other local_albums with each release (spec ENR-1)
        const otherAlbumCounts = new Map<string, number>();
        if (editionRows.length > 0) {
          const countRows = await db.execute(sql`
            select release_id, count(*)::int as cnt from local_albums
            where release_id in ${sql`(${sql.join(editionRows.map((e) => sql`${e.id}`), sql`, `)})`}
              and library_id = ${libraryId}
              and id != ${albumId}
            group by release_id
          `) as unknown as Array<{ release_id: string; cnt: number }>;
          countRows.forEach((row) => otherAlbumCounts.set(row.release_id, row.cnt));
        }

        editions = {
          fetchedAt: rgRow[0].editionsFetchedAt?.toISOString() ?? null,
          releaseGroupMbid: rgRow[0].mbid,
          editions: editionRows.map((e) => ({
            releaseId: e.id,
            mbid: e.mbid,
            title: e.title,
            ...(e.status ? { status: e.status } : {}),
            ...(e.date ? { date: e.date } : {}),
            ...(e.country ? { country: e.country } : {}),
            ...(e.barcode ? { barcode: e.barcode } : {}),
            ...(e.packaging ? { packaging: e.packaging } : {}),
            labels: e.labels || [],
            media: e.media || [],
            trackCount: e.trackCount ?? 0,
            owned: e.id === album.releaseId,
            ownedByOtherAlbums: otherAlbumCounts.get(e.id) ?? 0,
            discogsReleaseId: e.discogsReleaseId ?? undefined,
          })),
        };
      }
    }
    return { liveMatch, editions, provenance };
  })();

  const artP = db
    .select({ id: images.id, origin: images.origin, license: images.licenseNote })
    .from(images)
    .where(and(eq(images.localAlbumId, albumId), eq(images.kind, 'front')))
    .limit(1);

  // Everything the album page needs to act without leaving (XO-311):
  // open/dismissed gaps, tasks (open, and done in the last 30 days),
  // scored candidates, sibling copies of the same RG.
  const gapSubjects = album.releaseGroupId ? [albumId, album.releaseGroupId] : [albumId];
  const gapsP = db
    .select()
    .from(gaps)
    .where(and(
      inArray(gaps.subjectId, gapSubjects),
      or(
        inArray(gaps.state, ['open', 'todo', 'dismissed']),
        and(eq(gaps.state, 'resolved'), isNotNull(gaps.acceptedAt), sql`${gaps.resolvedAt} > now() - interval '30 days'`),
      ),
    ))
    .orderBy(gaps.kind, gaps.flag);

  const candidatesP = (async () => {
    const candRows = await db
      .select({
        id: matchCandidates.id,
        distance: matchCandidates.distance,
        breakdown: matchCandidates.breakdown,
        source: matchCandidates.source,
        excluded: matchCandidates.excluded,
        releaseId: releases.id,
        releaseMbid: releases.mbid,
        discogsReleaseId: releases.discogsReleaseId,
        releaseTitle: releases.title,
        releaseDate: releases.date,
        releaseCountry: releases.country,
        releaseStatus: releases.status,
        releaseTrackCount: releases.trackCount,
        releaseLabels: releases.labels,
        releaseMedia: releases.media,
        sourceOfTruth: releases.sourceOfTruth,
        rgArtistCredit: releaseGroups.artistCredit,
        rgMbid: releaseGroups.mbid,
      })
      .from(matchCandidates)
      .innerJoin(releases, eq(releases.id, matchCandidates.releaseId))
      .innerJoin(releaseGroups, eq(releaseGroups.id, releases.releaseGroupId))
      .where(eq(matchCandidates.localAlbumId, albumId))
      .orderBy(sql`distance asc`);

    // Each candidate's track lengths, so the "Choose a match" comparison can
    // mark lengths that differ from your files (one query for all of them).
    const candReleaseIds = [...new Set(candRows.map((c) => c.releaseId))];
    const candTrackRows = candReleaseIds.length
      ? await db
          .select({
            releaseId: canonicalTracks.releaseId,
            mediumNo: canonicalTracks.mediumNo,
            position: canonicalTracks.position,
            title: canonicalTracks.title,
            lengthMs: canonicalTracks.lengthMs,
          })
          .from(canonicalTracks)
          .where(inArray(canonicalTracks.releaseId, candReleaseIds))
      : [];
    const candTracksByRelease = new Map<string, Array<{ disc: number; position: number | null; title: string; lengthMs: number | null }>>();
    for (const t of candTrackRows) {
      const list = candTracksByRelease.get(t.releaseId) ?? [];
      list.push({ disc: t.mediumNo ?? 1, position: t.position, title: t.title, lengthMs: t.lengthMs });
      candTracksByRelease.set(t.releaseId, list);
    }
    return { candRows, candTracksByRelease };
  })();

  const duplicatesP = album.releaseGroupId
    ? db
        .select({
          id: localAlbums.id,
          title: localAlbums.titleGuess,
          artist: localAlbums.artistGuess,
          trackCount: localAlbums.trackCount,
          formats: localAlbums.formats,
          state: localAlbums.state,
          dirPaths: localAlbums.dirPaths,
        })
        .from(localAlbums)
        .where(and(
          eq(localAlbums.releaseGroupId, album.releaseGroupId),
          sql`${localAlbums.id} != ${albumId}`,
          sql.raw(albumLiveSql('local_albums.id')),
        ))
    : Promise.resolve([]);

  // GAP-3: physical copies of this release group from the synced Discogs
  // collection (user data — stays inside this library).
  // An item the owner added from this album carries local_album_id even
  // before the album has a release group.
  const physicalP = db.execute(sql`
        select id, folder_name, media_condition, sleeve_condition, rating, push_state, push_error,
               formats, basic_info, discogs_release_id, created_at,
               collection_source_relayed(collection_source_id) as relayed,
               (select s.username from collection_sources s where s.id = collection_source_id) as service
        from collection_items
        where library_id = ${libraryId} and removed_at is null and push_state is distinct from 'removing'
          and (local_album_id = ${albumId}${album.releaseGroupId ? sql` or release_group_id = ${album.releaseGroupId}` : sql``})
          -- a relayed copy of a record tagave's own source holds is listed once (0098)
          and collection_item_listed(collection_items)
        order by date_added desc nulls last, created_at desc`) as unknown as Promise<Array<Record<string, unknown>>>;

  const artistsGenresP = (async () => {
    let artists: Array<{ id: string | null; name: string; position: number }> = [];
    let genres: { effective: string[]; styles: string[]; raw: Array<{ tag: string; kind: string; source: string; weight: number | null }> } = {
      effective: [],
      styles: [],
      raw: [],
    };

    if (album.releaseGroupId) {
      // artists from release_group_artists and the release group's tags, together
      const [artistRows, rgTagRows] = await Promise.all([
        db
          .select({
            artistId: releaseGroupArtists.artistId,
            creditedName: sql<string>`coalesce(nullif(${releaseGroupArtists.creditedName}, ''), ${canonicalArtists.name})`,
            position: releaseGroupArtists.position,
          })
          .from(releaseGroupArtists)
          .innerJoin(canonicalArtists, eq(releaseGroupArtists.artistId, canonicalArtists.id))
          .where(eq(releaseGroupArtists.releaseGroupId, album.releaseGroupId))
          .orderBy(releaseGroupArtists.position),
        db
          .select()
          .from(entityTags)
          .where(
            and(
              eq(entityTags.entityType, 'release_group'),
              eq(entityTags.entityId, album.releaseGroupId)
            )
          ),
      ]);

      artists = artistRows.map((row) => ({
        id: row.artistId,
        name: row.creditedName,
        position: row.position,
      }));

      let rawTags = rgTagRows.map((row) => ({
        tag: row.tag,
        kind: row.kind as 'genre' | 'style' | 'tag',
        source: row.source,
        weight: row.weight ? Number(row.weight) : null,
      }));

      const libSettings2 = lib[0];
      const settings2 = typeof libSettings2?.settings === 'string'
        ? JSON.parse(libSettings2.settings)
        : (libSettings2?.settings ?? {});
      const genreMapRaw2 = (settings2 as Record<string, any>)['genreMap'] ?? null;
      const map2 = normalizeGenreMap(genreMapRaw2);

      const effective = effectiveGenres(rawTags, map2);
      genres = {
        effective: effective.genres,
        styles: effective.styles,
        raw: rawTags,
      };
    }
    return { artists, genres };
  })();

  // Folder maintenance (XO-364): a lossless+lossy mix can be split; a
  // split-off album can be merged back.
  const mixP = db.execute(sql`
    select bool_or(af.lossless is true) as any_lossless, bool_or(af.lossless is false) as any_lossy
      from local_tracks lt join files af on af.id = lt.audio_file_id
     where lt.local_album_id = ${album.id}`) as unknown as Promise<Array<{ any_lossless: boolean | null; any_lossy: boolean | null }>>;

  const [
    trackRows, { release, canonicalTrackRows }, { liveMatch, editions, provenance }, art, gapRows,
    { candRows, candTracksByRelease }, duplicateRows, physicalRows, { artists, genres },
    idStates, [mix], mergeCandidates, artFetch, folders, offlineOf, versions,
  ] = await Promise.all([
    tracksP, releaseP, matchP, artP, gapsP,
    candidatesP, duplicatesP, physicalP, artistsGenresP,
    identifyRequestStates([album.id]), mixP,
    // Compilations: an album built by "Treat as one album" can be split
    // back; albums that look like more pieces of this one are offered.
    findMergeCandidates(db, { libraryId: album.libraryId, albumId: album.id, limit: 200 }),
    artFetchState(album.id, album.libraryId),
    albumFolders(db, album.id, album.dirPaths ?? [], lib[0]?.settings),
    filesOfflineFields([album.id]),
    loadOwnedVersions(db, {
      id: album.id,
      libraryId: album.libraryId,
      releaseGroupId: album.releaseGroupId ?? null,
      artistGuess: album.artistGuess ?? null,
      titleGuess: album.titleGuess ?? null,
      state: album.state,
    }),
  ]);

  const discogsCollectionItems = physicalRows.map((r) => ({
    id: String(r['id']),
    // a relayed copy names the app it comes from in place of a Discogs folder
    folder: r['relayed'] ? sourceLabel(MC_COLLECTION_PROVIDER, (r['service'] as string | null) ?? null) : String(r['folder_name'] ?? 'All'),
    format: physicalFormatLabel(r['formats']) ?? physicalFormatLabel((r['basic_info'] as Record<string, unknown> | null)?.['formats']),
    ...(r['discogs_release_id'] != null ? { discogsReleaseId: Number(r['discogs_release_id']) } : {}),
    ...(r['media_condition'] ? { mediaCondition: String(r['media_condition']) } : {}),
    ...(r['sleeve_condition'] ? { sleeveCondition: String(r['sleeve_condition']) } : {}),
    ...(typeof r['rating'] === 'number' && r['rating'] > 0 ? { rating: r['rating'] } : {}),
    ...(r['push_state'] ? { pushState: String(r['push_state']) } : {}),
    ...(r['push_error'] ? { pushError: String(r['push_error']) } : {}),
  }));

  const missingTracks = canonicalTrackRows
    .filter((c) => !c['isDataTrack'] && !c['isVideo'])
    .filter((c) => !trackRows.some(
      (t) => (t.discNo ?? 1) === ((c['mediumNo'] as number | null) ?? 1) && t.trackNo === c['position'],
    ))
    .map((c) => ({
      disc: c['mediumNo'] ?? 1,
      position: c['position'],
      title: c['title'],
      lengthMs: c['lengthMs'] ?? null,
    }));

  const isCueImage = trackRows.some((t) => t.origin === 'cue');
  const cueRelPath = trackRows.find((t) => t.origin === 'cue')?.cueRelPath ?? null;

  const idState = idStates.get(album.id);
  const pendingIdentify = idState?.pending ?? null;
  const identifyRequest = idState?.request ?? null;
  const mixed = mix?.any_lossless === true && mix?.any_lossy === true;
  const splitFrom = splitOriginOf(album.clusterKey);
  const merged = isMergedKey(album.clusterKey);

  return {
    id: album.id,
    libraryId: album.libraryId,
    releaseGroupId: album.releaseGroupId ?? null,
    title: album.titleGuess,
    artistCredit: displayArtistName(album.artistGuess),
    year: album.yearGuess,
    state: album.state,
    pendingIdentify,
    identifyRequest,
    mixed,
    splitFrom,
    merged,
    mergeCandidates,
    ...offlineOf(album.id),
    dirPaths: album.dirPaths,
    formats: album.formats,
    discCount: album.discCount,
    trackCount: album.trackCount,
    totalDurationMs: album.totalDurationMs,
    coverUrl: art[0] ? `/api/v1/images/album/${album.id}` : null,
    coverOrigin: art[0]?.origin ?? null,
    artFetch,
    folders,
    isCueImage,
    cueRelPath,
    release,
    match: liveMatch
      ? {
          status: liveMatch.status,
          decidedBy: liveMatch.decidedBy,
          distance: Number(liveMatch.distance),
          decidedAt: liveMatch.decidedAt?.toISOString() ?? null,
          reason: liveMatch.reason,
          releaseGroupOnly: liveMatch.releaseGroupOnly,
          ...(provenance ? {
            decidedKind: provenance.decidedKind, deciderId: provenance.deciderId, deciderVersion: provenance.deciderVersion,
            probability: provenance.probability, batch: provenance.batch, person: provenance.person,
          } : {}),
        }
      : null,
    editions,
    tracks: trackRows
      .sort((a, b) => (a.discNo ?? 1) - (b.discNo ?? 1) || (a.trackNo ?? 0) - (b.trackNo ?? 0))
      .map((t) => {
        const canon = canonicalTrackRows.find(
          (c) => (c['mediumNo'] ?? 1) === (t.discNo ?? 1) && c['position'] === t.trackNo,
        );
        return {
          id: t.id,
          discNo: t.discNo,
          trackNo: t.trackNo,
          title: t.title,
          artist: t.artist,
          durationMs: t.durationMs,
          origin: t.origin,
          cueStartMs: t.cueStartMs,
          canonicalTitle: (canon?.['title'] as string) ?? null,
          canonicalDurationMs: (canon?.['lengthMs'] as number) ?? null,
          file: {
            id: t.fileId,
            relPath: t.relPath,
            container: t.container,
            codec: t.codec,
            lossless: t.lossless,
            bitrateKbps: t.bitrateKbps,
            sampleRate: t.sampleRate,
            bitDepth: t.bitDepth,
            sizeBytes: t.sizeBytes,
            status: t.fileStatus,
            hasEmbeddedArt: t.hasEmbeddedArt,
          },
        };
      }),
    createdAt: album.createdAt?.toISOString() || new Date().toISOString(),
    missingTracks,
    // A noCover flag on an album that has its front image is stale (the
    // flag was computed before the art landed); never show it.
    gaps: gapRows.filter((g) => !(art[0] && g.kind === 'quality' && g.flag === 'noCover' && g.state !== 'resolved')).map((g) => ({
      id: g.id,
      kind: g.kind,
      state: g.state,
      dismissReason: g.dismissReason,
      details: g.details,
      flag: g.flag,
      acceptedAt: g.acceptedAt?.toISOString() ?? null,
      resolvedAt: g.resolvedAt?.toISOString() ?? null,
      note: g.note,
    })),
    candidates: candRows.map((c) => ({
      id: c.id,
      releaseId: c.releaseId,
      releaseMbid: c.releaseMbid ?? null,
      discogsReleaseId: c.discogsReleaseId ?? null,
      title: c.releaseTitle,
      artistCredit: Array.isArray(c.rgArtistCredit)
        ? (c.rgArtistCredit as string[]).join(', ')
        : String(c.rgArtistCredit ?? ''),
      date: c.releaseDate,
      country: c.releaseCountry,
      status: c.releaseStatus,
      trackCount: c.releaseTrackCount,
      labels: c.releaseLabels,
      // media + first label tell apart two Discogs pressings that share
      // title, date, country and track count (same distance, same row)
      format: mediaSummary(c.releaseMedia),
      label: labelSummary(c.releaseLabels),
      distance: Number(c.distance),
      breakdown: c.breakdown,
      source: c.source,
      provider: c.sourceOfTruth,
      rgMbid: c.rgMbid ?? null,
      excluded: c.excluded,
      tracks: (candTracksByRelease.get(c.releaseId) ?? [])
        .sort((a, b) => a.disc - b.disc || (a.position ?? 0) - (b.position ?? 0)),
    })),
    artists,
    genres,
    duplicates: duplicateRows,
    preferred: Boolean(album.preferred),
    versions,
    physicalOwnershipState: discogsCollectionItems.length > 0 ? 'owned' : 'not_owned',
    discogsCollectionItems,
  };
}
