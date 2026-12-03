/**
 * Canonical data upsert logic for MusicBrainz and Discogs releases.
 * Spec §11, ENR-1.
 */
import { eq, sql } from 'drizzle-orm';
import {
  releaseGroups, releases, canonicalTracks, externalIds, entityTags, imageSources, artists, releaseGroupArtists,
} from '@tagave/db';
import type { CanonicalRelease, CanonicalLabel, CanonicalCredit, CanonicalTrack, ArtistCredit } from '@tagave/core';
import type { WorkerContext } from './context.js';
import { pgErrorCode } from './dbErrors.js';

/**
 * Extract artist links from credits, keeping only those with mbid.
 * Returns an array of artist link records for upsert.
 */
/** First occurrence per mbid, order preserved (multi-row upserts need distinct conflict keys). */
export function uniqueByMbid<T extends { mbid: string }>(links: T[]): T[] {
  const seen = new Set<string>();
  return links.filter((l) => (seen.has(l.mbid) ? false : (seen.add(l.mbid), true)));
}

export function artistLinksFrom(
  credits: ArtistCredit[] | undefined,
): Array<{ mbid: string; name: string; position: number; creditedName: string | undefined; joinPhrase: string | undefined }> {
  if (!credits || credits.length === 0) return [];

  return credits
    .map((credit, position) => ({
      mbid: credit.mbid,
      name: credit.name.trim(),
      position,
      creditedName: credit.name.trim(),
      joinPhrase: credit.joinPhrase,
    }))
    .filter(link => link.mbid !== undefined) as Array<{ mbid: string; name: string; position: number; creditedName: string | undefined; joinPhrase: string | undefined }>;
}

/**
 * Normalize partial dates (YYYY, YYYY-MM, YYYY-MM-DD) to full dates.
 */
export function normDate(d: string | undefined): string | null {
  if (!d) return null;
  if (/^\d{4}$/.test(d)) return `${d}-01-01`;
  if (/^\d{4}-\d{2}$/.test(d)) return `${d}-01`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return null;
}

/**
 * Build labels jsonb array from CanonicalRelease.labels.
 */
export function buildLabelsJsonb(
  labels?: Array<{ name: string; catalogNumber?: string | undefined }>,
  fallback?: string,
): unknown {
  if (labels && labels.length > 0) {
    return labels.map(l => l.catalogNumber ? { name: l.name, catalogNumber: l.catalogNumber } : { name: l.name });
  }
  if (fallback) return [{ name: fallback }];
  return [];
}

/**
 * Build media jsonb array from CanonicalRelease.mediaList.
 */
export function buildMediaJsonb(
  mediaList?: Array<{ position: number; format: string; trackCount: number }>,
  fallback?: string,
): Array<{ position: number; format: string; trackCount?: number }> {
  if (mediaList && mediaList.length > 0) {
    return mediaList.map((m) => ({
      position: m.position,
      format: m.format,
      ...(m.trackCount ? { trackCount: m.trackCount } : {}),
    }));
  }
  if (fallback) return [{ position: 1, format: fallback }];
  return [];
}

/**
 * Build canonical track rows for stable upsert.
 * Deduplicates by (mediumNo, position) keeping first occurrence.
 *
 * 0026: (release, medium, position) is the track's stable identity across re-fetches.
 */
export function canonicalTrackRows(
  releaseId: string,
  tracks: CanonicalTrack[],
): Array<{
  releaseId: string;
  mediumNo: number;
  position: number;
  number: string | null;
  title: string;
  artistCredit: string[];
  recordingId: null;
  lengthMs: number;
  isDataTrack: boolean;
  isVideo: boolean;
  recordingMbid: string | null;
  trackMbid: string | null;
}> {
  // Dedup by (mediumNo, position), keeping first occurrence
  const seen = new Set<string>();
  const rows: Array<any> = [];

  for (const t of tracks) {
    const mediumNo = t.mediumNumber ?? 1;
    const key = `${mediumNo}:${t.position}`;

    if (!seen.has(key)) {
      seen.add(key);
      rows.push({
        releaseId,
        mediumNo,
        position: t.position,
        number: null, // position is the canonical key
        title: t.title.slice(0, 255),
        artistCredit: t.artists,
        recordingId: null, // never write recording_id (0026, unchanged)
        lengthMs: Math.round(t.duration ?? 0),
        isDataTrack: t.isDataTrack ?? false,
        isVideo: t.isVideoTrack ?? false,
        recordingMbid: t.recordingId ?? null,
        trackMbid: t.trackId ?? null,
      });
    }
  }

  return rows;
}

/**
 * Upsert canonical release (MusicBrainz or Discogs).
 * Returns { releaseId, releaseGroupId } as DB UUIDs.
 */
export async function upsertCanonical(
  ctx: WorkerContext,
  release: CanonicalRelease,
): Promise<{ releaseId: string; releaseGroupId: string }> {
  // Determine RG identity and upsert
  let rgInsert: { id: string };

  if (release.source === 'musicbrainz') {
    // MB: by mbid
    // Release-group type drives the artist page's discography sections
    // (BRW-3); only MusicBrainz knows it, so never null an existing value.
    const typeCols = {
      ...(release.primaryType ? { primaryType: release.primaryType } : {}),
      ...(release.secondaryTypes?.length ? { secondaryTypes: release.secondaryTypes } : {}),
    };
    rgInsert = (await ctx.db.insert(releaseGroups)
      .values({
        mbid: release.releaseGroupId,
        title: release.title,
        artistCredit: release.artists,
        ...typeCols,
        fetchedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: releaseGroups.mbid,
        set: { fetchedAt: new Date(), ...typeCols },
      })
      .returning({ id: releaseGroups.id }))[0]!;
  } else {
    // Discogs: by discogs_master_id (if present) or synthetic discogs_release_id
    if (release.discogsMasterId) {
      const normalized = normDate(release.date);
      rgInsert = (await ctx.db.insert(releaseGroups)
        .values({
          discogsmasterId: parseInt(release.discogsMasterId, 10),
          title: release.title,
            artistCredit: release.artists,
          ...(normalized ? { firstReleaseDate: normalized } : {}),
          fetchedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: releaseGroups.discogsmasterId,
          set: { fetchedAt: new Date() },
        })
        .returning({ id: releaseGroups.id }))[0]!;
    } else {
      // Synthetic RG for Discogs-only (no master)
      const normalized = normDate(release.date);
      rgInsert = (await ctx.db.insert(releaseGroups)
        .values({
          discogsReleaseId: parseInt(release.id, 10),
          title: release.title,
            artistCredit: release.artists,
          ...(normalized ? { firstReleaseDate: normalized } : {}),
          fetchedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: releaseGroups.discogsReleaseId,
          set: { fetchedAt: new Date() },
        })
        .returning({ id: releaseGroups.id }))[0]!;
    }
  }

  const rgId = rgInsert.id;

  // Upsert artists and release_group_artists from artistCredits with mbid
  if (release.artistCredits && release.artistCredits.length > 0) {
    const artistLinks = artistLinksFrom(release.artistCredits);

    if (artistLinks.length > 0) {
      // One statement per table: postgres.js sends JS arrays as PG arrays,
      // so unnest() turns the credit list into rows (no per-artist round trips).
      const mbids = artistLinks.map((l) => l.mbid);
      const positions = artistLinks.map((l) => l.position);
      const credited = artistLinks.map((l) => l.creditedName ?? null);
      const joins = artistLinks.map((l) => l.joinPhrase ?? null);
      // A credit list can name the same artist twice (composer + performer on
      // soundtracks); a multi-row upsert must see each mbid once or Postgres
      // refuses ("ON CONFLICT DO UPDATE command cannot affect row a second time").
      const uniqueArtists = uniqueByMbid(artistLinks);
      // Upsert artists by mbid; never overwrite a name enrichment already filled.
      await ctx.sql`
        insert into artists (mbid, name)
        select c.mbid, c.name from unnest(${uniqueArtists.map((l) => l.mbid)}::text[], ${uniqueArtists.map((l) => l.name)}::text[]) as c(mbid, name)
        on conflict (mbid) do update
          set name = case when artists.name = '' or artists.name is null then excluded.name else artists.name end`;
      await ctx.db.delete(releaseGroupArtists).where(eq(releaseGroupArtists.releaseGroupId, rgId));
      await ctx.sql`
        insert into release_group_artists (release_group_id, artist_id, position, credited_name, join_phrase)
        select ${rgId}::uuid, a.id, c.position, c.credited_name, c.join_phrase
          from unnest(${mbids}::text[], ${positions}::int[], ${credited}::text[], ${joins}::text[])
               as c(mbid, position, credited_name, join_phrase)
          join artists a on a.mbid = c.mbid
        on conflict do nothing`;

      // Set artists_resolved_at
      await ctx.db.update(releaseGroups)
        .set({ artistsResolvedAt: new Date() })
        .where(eq(releaseGroups.id, rgId));
    }
  }

  // Upsert MB genres and tags into entity_tags
  if (release.mbGenres && release.mbGenres.length > 0) {
    for (const genre of release.mbGenres) {
      await ctx.sql`
        insert into entity_tags (entity_type, entity_id, tag, kind, source, weight)
        values (
          'release_group',
          ${rgId}::uuid,
          ${genre.name.trim()},
          'genre',
          'musicbrainz',
          ${genre.count ?? 0}
        )
        on conflict (entity_type, entity_id, kind, source, lower(tag))
        do update set weight = excluded.weight
      `;
    }
  }

  if (release.mbTags && release.mbTags.length > 0) {
    for (const tag of release.mbTags) {
      await ctx.sql`
        insert into entity_tags (entity_type, entity_id, tag, kind, source, weight)
        values (
          'release_group',
          ${rgId}::uuid,
          ${tag.name.trim()},
          'tag',
          'musicbrainz',
          ${tag.count ?? 0}
        )
        on conflict (entity_type, entity_id, kind, source, lower(tag))
        do update set weight = excluded.weight
      `;
    }
  }

  // Upsert release
  const dateStr = normDate(release.date) ?? (release.year ? `${release.year}-01-01` : null);
  const relInsert = (await ctx.db.insert(releases)
    .values({
      releaseGroupId: rgId,
      ...(release.source === 'musicbrainz' ? { mbid: release.id } : {}),
      ...(release.source === 'discogs' ? { discogsReleaseId: parseInt(release.id, 10) } : {}),
      title: release.title,
      ...(release.status ? { status: release.status } : {}),
      ...(dateStr ? { date: dateStr } : {}),
      ...(release.country && release.country.length === 2 ? { country: release.country } : {}),
      ...(release.barcode ? { barcode: release.barcode } : {}),
      labels: buildLabelsJsonb(release.labels, release.label) as any,
      media: buildMediaJsonb(release.mediaList, release.media) as any,
      ...(release.tracks?.length ? { trackCount: release.tracks.length } : {}),
      sourceOfTruth: release.source === 'musicbrainz' ? ('musicbrainz' as const) : ('discogs' as const),
      fetchedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: release.source === 'musicbrainz' ? releases.mbid : releases.discogsReleaseId,
      set: { fetchedAt: new Date() },
    })
    .returning({ id: releases.id }))[0]!;

  const relId = relInsert.id;

  // Upsert canonical tracks with stable identity (0026)
  if (release.tracks && release.tracks.length > 0) {
    const rows = canonicalTrackRows(relId, release.tracks);

    // Check for duplicates (mediumNo, position) in the payload
    const keysSeen = new Set<string>();
    let hasDuplicates = false;
    for (const row of rows) {
      const key = `${row.mediumNo}:${row.position}`;
      if (keysSeen.has(key)) {
        hasDuplicates = true;
      } else {
        keysSeen.add(key);
      }
    }

    if (hasDuplicates) {
      ctx.logger.warn(
        { releaseId: relId, trackCount: rows.length, originalCount: release.tracks.length },
        'canonical tracks has duplicate (mediumNo, position)',
      );
    }

    // Multi-row insert with ON CONFLICT: if a row with this (release, medium, position)
    // exists, update title, artist_credit, length_ms, is_data_track, is_video,
    // and fill missing recording/track mbids from the new payload.
    // Never null an existing id with an incoming null (older cached payload may lack ids).
    const mediumNos = rows.map(r => r.mediumNo);
    const positions = rows.map(r => r.position);
    const numbers = rows.map(r => r.number ?? null);
    const titles = rows.map(r => r.title);
    const artistCredits = rows.map(r => JSON.stringify(r.artistCredit));
    const lengthMsList = rows.map(r => r.lengthMs);
    const isDataTracks = rows.map(r => r.isDataTrack ? 1 : 0);
    const isVideos = rows.map(r => r.isVideo ? 1 : 0);
    const recordingMbids = rows.map(r => r.recordingMbid);
    const trackMbids = rows.map(r => r.trackMbid);

    await ctx.sql`
      insert into canonical_tracks (release_id, medium_no, position, number, title, artist_credit, recording_id, length_ms, is_data_track, is_video, recording_mbid, track_mbid)
      select
        ${relId}::uuid,
        m.medium_no,
        m.position,
        m.number,
        m.title,
        m.artist_credit::jsonb,
        null::uuid,
        m.length_ms,
        (m.is_data_track::int)::boolean,
        (m.is_video::int)::boolean,
        case when m.recording_mbid is null then null else m.recording_mbid::varchar(36) end,
        case when m.track_mbid is null then null else m.track_mbid::varchar(36) end
      from unnest(
        ${mediumNos}::int[],
        ${positions}::int[],
        ${numbers}::text[],
        ${titles}::text[],
        ${artistCredits}::text[],
        ${lengthMsList}::int[],
        ${isDataTracks}::int[],
        ${isVideos}::int[],
        ${recordingMbids}::text[],
        ${trackMbids}::text[]
      ) as m(medium_no, position, number, title, artist_credit, length_ms, is_data_track, is_video, recording_mbid, track_mbid)
      on conflict (release_id, medium_no, position) do update set
        title = excluded.title,
        artist_credit = excluded.artist_credit,
        length_ms = excluded.length_ms,
        is_data_track = excluded.is_data_track,
        is_video = excluded.is_video,
        recording_mbid = coalesce(excluded.recording_mbid, canonical_tracks.recording_mbid),
        track_mbid = coalesce(excluded.track_mbid, canonical_tracks.track_mbid)
    `;

    // Delete rows of this release that are no longer in the new set
    await ctx.sql`
      delete from canonical_tracks ct
      where ct.release_id = ${relId}::uuid
        and ct.position is not null
        and not exists (
          select 1 from unnest(${mediumNos}::int[], ${positions}::int[])
          as k(medium_no, position)
          where k.medium_no = ct.medium_no and k.position = ct.position
        )
    `;
  }

  // Sync normalized labels + release_labels (0102)
  await upsertReleaseLabels(ctx, relId, release.labels, release.label);

  // Sync credits when fetched (full release payload carries credits; search hits leave credits undefined)
  if (release.credits !== undefined) {
    await upsertReleaseCredits(ctx, relId, release.credits, { stampFetched: true });
  }

  return { releaseId: relId, releaseGroupId: rgId };
}

/**
 * Upsert normalized `labels` and `release_labels` rows for a release (0102).
 * Preserves existing rich label metadata (mbid, discogs_id, country) and never clobbers it.
 */
export async function upsertReleaseLabels(
  ctx: WorkerContext,
  releaseId: string,
  labelList?: CanonicalLabel[],
  fallbackLabel?: string,
): Promise<void> {
  const normalized: CanonicalLabel[] = [];
  const seen = new Set<string>();

  const sourceList: CanonicalLabel[] =
    labelList && labelList.length > 0
      ? labelList
      : fallbackLabel?.trim()
        ? [{ name: fallbackLabel.trim() }]
        : [];

  for (const l of sourceList) {
    const name = l.name?.trim().slice(0, 255);
    if (!name) continue;
    const catalogNumber = (l.catalogNumber?.trim() ?? '').slice(0, 120);
    const key = `${name.toLowerCase()}|${catalogNumber.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      name,
      catalogNumber,
      ...(l.mbid?.trim() ? { mbid: l.mbid.trim().slice(0, 36) } : {}),
      ...(typeof l.discogsId === 'number' && l.discogsId > 0 ? { discogsId: l.discogsId } : {}),
      ...(l.country && /^[A-Za-z]{2}$/.test(l.country.trim()) ? { country: l.country.trim().toUpperCase() } : {}),
    });
  }

  if (normalized.length === 0) return;

  for (const l of normalized) {
    let labelId: string | undefined;

    if (l.mbid) {
      const byMbid = (await ctx.sql`
        insert into labels (mbid, name, country)
        values (${l.mbid}, ${l.name}, ${l.country ?? null})
        on conflict (mbid) do update set
          name = case when labels.name = '' or labels.name is null then excluded.name else labels.name end,
          country = coalesce(labels.country, excluded.country)
        returning id::text as id
      `) as unknown as Array<{ id: string }>;
      labelId = byMbid[0]?.id;
    }

    if (!labelId && l.discogsId) {
      const existingByName = (await ctx.sql`
        select id::text as id, discogs_id from labels
        where lower(name) = lower(${l.name})
        order by (mbid is not null) desc, (discogs_id is not null) desc, id
        limit 1
      `) as unknown as Array<{ id: string; discogs_id: number | null }>;
      if (existingByName[0]) {
        labelId = existingByName[0].id;
        if (existingByName[0].discogs_id == null) {
          await ctx.sql`
            update labels set discogs_id = ${l.discogsId}
            where id = ${labelId}::uuid and discogs_id is null
              and not exists (select 1 from labels o where o.discogs_id = ${l.discogsId})
          `;
        }
      } else {
        const byDiscogs = (await ctx.sql`
          insert into labels (discogs_id, name, country)
          values (${l.discogsId}, ${l.name}, ${l.country ?? null})
          on conflict (discogs_id) do update set
            name = case when labels.name = '' or labels.name is null then excluded.name else labels.name end,
            country = coalesce(labels.country, excluded.country)
          returning id::text as id
        `) as unknown as Array<{ id: string }>;
        labelId = byDiscogs[0]?.id;
      }
    }

    if (!labelId) {
      const existing = (await ctx.sql`
        select id::text as id from labels
        where lower(name) = lower(${l.name})
        order by (mbid is not null) desc, (discogs_id is not null) desc, id
        limit 1
      `) as unknown as Array<{ id: string }>;
      if (existing[0]) {
        labelId = existing[0].id;
        if (l.country) {
          await ctx.sql`update labels set country = coalesce(country, ${l.country}) where id = ${labelId}::uuid`;
        }
      } else {
        const inserted = (await ctx.sql`
          insert into labels (name, country)
          values (${l.name}, ${l.country ?? null})
          returning id::text as id
        `) as unknown as Array<{ id: string }>;
        labelId = inserted[0]?.id;
      }
    }

    if (labelId) {
      await ctx.sql`
        insert into release_labels (release_id, label_id, catalog_number)
        values (${releaseId}::uuid, ${labelId}::uuid, ${l.catalogNumber ?? ''})
        on conflict do nothing
      `;
    }
  }
}

/**
 * Idempotently upsert credited artists (without clobbering existing rich bios/names),
 * batch-upsert `credits` rows for a release, and optionally stamp `releases.credits_fetched_at`.
 */
export async function upsertReleaseCredits(
  ctx: WorkerContext,
  releaseId: string,
  creditsList?: CanonicalCredit[],
  opts?: { stampFetched?: boolean },
): Promise<number> {
  let written = 0;

  if (creditsList && creditsList.length > 0) {
    // 1. Upsert credited artists by MBID (never clobbering existing rich metadata)
    const mbArtists = new Map<string, string>();
    const dgArtists = new Map<number, string>();
    for (const c of creditsList) {
      const name = c.creditedName?.trim().slice(0, 255);
      if (c.artistMbid && name && !mbArtists.has(c.artistMbid)) {
        mbArtists.set(c.artistMbid, name);
      } else if (c.artistDiscogsId && c.artistDiscogsId > 0 && name && !dgArtists.has(c.artistDiscogsId)) {
        dgArtists.set(c.artistDiscogsId, name);
      }
    }

    const artistIdByMbid = new Map<string, string>();
    if (mbArtists.size > 0) {
      const mbids = [...mbArtists.keys()];
      const names = [...mbArtists.values()];
      const rows = (await ctx.sql`
        insert into artists (mbid, name)
        select c.mbid, c.name
          from unnest(${mbids}::text[], ${names}::text[]) as c(mbid, name)
        on conflict (mbid) do update
          set name = case when artists.name = '' or artists.name is null then excluded.name else artists.name end
        returning id::text as id, mbid
      `) as unknown as Array<{ id: string; mbid: string }>;
      for (const r of rows) artistIdByMbid.set(r.mbid, r.id);
    }

    const artistIdByDiscogs = new Map<number, string>();
    if (dgArtists.size > 0) {
      const dgIds = [...dgArtists.keys()];
      const names = [...dgArtists.values()];
      const rows = (await ctx.sql`
        insert into artists (discogs_id, name)
        select c.discogs_id, c.name
          from unnest(${dgIds}::int[], ${names}::text[]) as c(discogs_id, name)
        on conflict (discogs_id) do update
          set name = case when artists.name = '' or artists.name is null then excluded.name else artists.name end
        returning id::text as id, discogs_id
      `) as unknown as Array<{ id: string; discogs_id: number }>;
      for (const r of rows) artistIdByDiscogs.set(Number(r.discogs_id), r.id);
    }

    // 2. Deduplicate by credits_natural_uniq so a single batch statement never collides on itself
    interface PreparedCredit {
      entityType: string;
      artistId: string | null;
      creditedName: string | null;
      role: string;
      roleGroup: string;
      attributes: string[];
      placeName: string | null;
      placeMbid: string | null;
      trackPosition: number | null;
      recordingMbid: string | null;
      source: string;
    }

    const deduped = new Map<string, PreparedCredit>();
    for (const c of creditsList) {
      const role = c.role.trim().slice(0, 100);
      if (!role) continue;
      const artistId = c.artistMbid
        ? (artistIdByMbid.get(c.artistMbid) ?? null)
        : c.artistDiscogsId != null
          ? (artistIdByDiscogs.get(c.artistDiscogsId) ?? null)
          : null;
      const placeMbid = c.placeMbid?.trim().slice(0, 36) || null;
      const placeName = c.placeName?.trim().slice(0, 255) || null;
      const creditedName = c.creditedName?.trim().slice(0, 255) || null;
      if (!artistId && !placeMbid && !placeName && !creditedName) continue;

      const trackPosition = typeof c.trackPosition === 'number' && c.trackPosition > 0 ? Math.trunc(c.trackPosition) : null;
      const recordingMbid = c.recordingMbid?.trim().slice(0, 36) || null;
      const entityType = 'release';
      const actorKey = artistId ?? '00000000-0000-0000-0000-000000000000';
      const placeKey = placeMbid || (placeName ? placeName.toLowerCase() : '');
      const naturalKey = `${entityType}|${actorKey}|${placeKey}|${role.toLowerCase()}|${c.source}|${trackPosition ?? 0}`;

      const attrs = (c.attributes ?? []).map((a) => a.trim()).filter(Boolean);
      const existing = deduped.get(naturalKey);
      if (!existing) {
        deduped.set(naturalKey, {
          entityType,
          artistId,
          creditedName,
          role,
          roleGroup: c.roleGroup,
          attributes: attrs,
          placeName,
          placeMbid,
          trackPosition,
          recordingMbid,
          source: c.source,
        });
      } else if (attrs.length > 0) {
        const seenAttrs = new Set(existing.attributes.map((a) => a.toLowerCase()));
        for (const a of attrs) {
          if (!seenAttrs.has(a.toLowerCase())) {
            seenAttrs.add(a.toLowerCase());
            existing.attributes.push(a);
          }
        }
      }
    }

    const prepared = [...deduped.values()];
    if (prepared.length > 0) {
      const entityTypes = prepared.map((r) => r.entityType);
      const artistIds = prepared.map((r) => r.artistId);
      const creditedNames = prepared.map((r) => r.creditedName);
      const roles = prepared.map((r) => r.role);
      const roleGroups = prepared.map((r) => r.roleGroup);
      const attrsJson = prepared.map((r) => JSON.stringify(r.attributes));
      const placeNames = prepared.map((r) => r.placeName);
      const placeMbids = prepared.map((r) => r.placeMbid);
      const trackPositions = prepared.map((r) => r.trackPosition);
      const recordingMbids = prepared.map((r) => r.recordingMbid);
      const sources = prepared.map((r) => r.source);

      await ctx.sql`
        insert into credits (
          entity_type, entity_id, artist_id, credited_name, role, role_group,
          attributes, place_name, place_mbid, track_position, recording_mbid, source
        )
        select
          m.entity_type,
          ${releaseId}::uuid,
          m.artist_id::uuid,
          m.credited_name,
          m.role,
          m.role_group,
          coalesce(array(select jsonb_array_elements_text(m.attrs_json::jsonb)), '{}'::text[]),
          m.place_name,
          m.place_mbid,
          m.track_position,
          m.recording_mbid,
          m.source
        from unnest(
          ${entityTypes}::text[],
          ${artistIds}::text[],
          ${creditedNames}::text[],
          ${roles}::text[],
          ${roleGroups}::text[],
          ${attrsJson}::text[],
          ${placeNames}::text[],
          ${placeMbids}::text[],
          ${trackPositions}::int[],
          ${recordingMbids}::text[],
          ${sources}::text[]
        ) as m(
          entity_type, artist_id, credited_name, role, role_group, attrs_json,
          place_name, place_mbid, track_position, recording_mbid, source
        )
        on conflict (
          entity_type,
          entity_id,
          coalesce(artist_id, '00000000-0000-0000-0000-000000000000'::uuid),
          coalesce(nullif(place_mbid, ''), lower(coalesce(place_name, ''))),
          lower(role),
          source,
          coalesce(track_position, 0)
        ) do update set
          credited_name = coalesce(excluded.credited_name, credits.credited_name),
          attributes = excluded.attributes,
          role_group = excluded.role_group,
          place_name = coalesce(excluded.place_name, credits.place_name),
          recording_mbid = coalesce(excluded.recording_mbid, credits.recording_mbid)
      `;
      written = prepared.length;
    }
  }

  if (opts?.stampFetched) {
    await ctx.sql`update releases set credits_fetched_at = now() where id = ${releaseId}::uuid`;
  }

  return written;
}

/**
 * Upsert Discogs sidecar data (external IDs, tags, images).
 * Only call after upsertCanonical has been done (IDs must exist).
 */
export interface DiscogsSidecarInput {
  releaseId: string; // DB UUID
  releaseGroupId: string; // DB UUID
  discogsReleaseId?: number | undefined;
  discogsMasterId?: number | undefined;
  genres?: string[] | undefined;
  styles?: string[] | undefined;
  primaryImage?: { url: string; width?: number | undefined; height?: number | undefined } | undefined;
  confidence: number; // 0..1
  source: string; // e.g., 'mb_relation', 'wikidata', 'barcode', 'catno', 'fuzzy'
}

export async function upsertDiscogsSidecars(
  ctx: WorkerContext,
  input: DiscogsSidecarInput,
): Promise<void> {
  // Insert external_ids for release ↔ discogs release
  if (input.discogsReleaseId) {
    try {
      await ctx.db.insert(externalIds).values({
        provider: 'discogs',
        externalId: String(input.discogsReleaseId),
        entityType: 'release',
        entityId: input.releaseId,
        url: `https://www.discogs.com/release/${input.discogsReleaseId}`,
        confidence: String(input.confidence),
        source: input.source,
      })
        .onConflictDoUpdate({
          target: [
            externalIds.provider,
            externalIds.externalId,
            externalIds.entityType,
            externalIds.entityId,
          ],
          set: {
            confidence: sql`greatest(coalesce(${externalIds.confidence}, 0), excluded.confidence)`,
            source: sql`case when excluded.confidence >= coalesce(${externalIds.confidence}, 0) then excluded.source else ${externalIds.source} end`,
            url: sql`case when excluded.confidence >= coalesce(${externalIds.confidence}, 0) then excluded.url else ${externalIds.url} end`,
          },
        });
    } catch (err) {
      // UNIQUE violation (another release already has this discogs id): log and continue
      if (pgErrorCode(err) === '23505') {
        ctx.logger.warn(
          { discogsReleaseId: input.discogsReleaseId, releaseId: input.releaseId },
          'discogs release id conflict with another release',
        );
      } else {
        throw err;
      }
    }
  }

  // Insert external_ids for release_group ↔ discogs master
  if (input.discogsMasterId) {
    try {
      await ctx.db.insert(externalIds).values({
        provider: 'discogs',
        externalId: String(input.discogsMasterId),
        entityType: 'release_group',
        entityId: input.releaseGroupId,
        url: `https://www.discogs.com/master/${input.discogsMasterId}`,
        confidence: String(input.confidence),
        source: input.source,
      })
        .onConflictDoUpdate({
          target: [
            externalIds.provider,
            externalIds.externalId,
            externalIds.entityType,
            externalIds.entityId,
          ],
          set: {
            confidence: sql`greatest(coalesce(${externalIds.confidence}, 0), excluded.confidence)`,
            source: sql`case when excluded.confidence >= coalesce(${externalIds.confidence}, 0) then excluded.source else ${externalIds.source} end`,
            url: sql`case when excluded.confidence >= coalesce(${externalIds.confidence}, 0) then excluded.url else ${externalIds.url} end`,
          },
        });
    } catch (err) {
      if (pgErrorCode(err) === '23505') {
        ctx.logger.warn(
          { discogsMasterId: input.discogsMasterId, releaseGroupId: input.releaseGroupId },
          'discogs master id conflict with another release group',
        );
      } else {
        throw err;
      }
    }
  }

  // Canonical id columns: first row to claim an id keeps it (UNIQUE); a
  // second MB edition bridging to the same Discogs release keeps only the
  // external_ids link (many-to-one is real, spec §11.2). The NOT EXISTS
  // skips an id another row owns instead of letting the UNIQUE index reject
  // the statement: those rejections were ~260 "duplicate key" errors a night
  // in the Postgres log (audit 2026-10-10). The catch stays for the race
  // where two jobs claim the same id at once.
  if (input.discogsReleaseId) {
    try {
      const claimed = await ctx.sql`update releases set discogs_release_id = ${input.discogsReleaseId}
        where id = ${input.releaseId} and discogs_release_id is null
          and not exists (select 1 from releases o where o.discogs_release_id = ${input.discogsReleaseId})
        returning 1`;
      if (claimed.length === 0) {
        ctx.logger.debug({ discogsReleaseId: input.discogsReleaseId, releaseId: input.releaseId }, 'discogs release id already set or owned by another release');
      }
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') throw err;
      ctx.logger.info({ discogsReleaseId: input.discogsReleaseId, releaseId: input.releaseId }, 'discogs release id already owned by another release');
    }
  }
  if (input.discogsMasterId) {
    try {
      const claimed = await ctx.sql`update release_groups set discogs_master_id = ${input.discogsMasterId}
        where id = ${input.releaseGroupId} and discogs_master_id is null
          and not exists (select 1 from release_groups o where o.discogs_master_id = ${input.discogsMasterId})
        returning 1`;
      if (claimed.length === 0) {
        ctx.logger.debug({ discogsMasterId: input.discogsMasterId, releaseGroupId: input.releaseGroupId }, 'discogs master id already set or owned by another release group');
      }
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') throw err;
      ctx.logger.info({ discogsMasterId: input.discogsMasterId, releaseGroupId: input.releaseGroupId }, 'discogs master id already owned by another release group');
    }
  }

  // Entity tags: genres and styles
  const tagsToInsert = [];
  if (input.genres) {
    for (const genre of input.genres) {
      tagsToInsert.push({
        entityType: 'release_group',
        entityId: input.releaseGroupId,
        tag: genre,
        kind: 'genre',
        source: 'discogs',
      });
    }
  }
  if (input.styles) {
    for (const style of input.styles) {
      tagsToInsert.push({
        entityType: 'release_group',
        entityId: input.releaseGroupId,
        tag: style,
        kind: 'style',
        source: 'discogs',
      });
    }
  }

  if (tagsToInsert.length > 0) {
    await ctx.db.insert(entityTags).values(tagsToInsert as any)
      .onConflictDoNothing();
  }

  // Image source: front image (if present)
  if (input.primaryImage) {
    await ctx.db.insert(imageSources).values({
      entityType: 'release',
      entityId: input.releaseId,
      kind: 'front',
      provider: 'discogs',
      sourceUrl: input.primaryImage.url,
      ...(input.primaryImage.width ? { width: input.primaryImage.width } : {}),
      ...(input.primaryImage.height ? { height: input.primaryImage.height } : {}),
      licenseNote: 'Discogs user-posted image (Restricted Data): cached for display in this library only; not redistributed',
      fetchedAt: new Date(),
    })
      .onConflictDoUpdate({
        target: [
          imageSources.entityType,
          imageSources.entityId,
          imageSources.provider,
          imageSources.kind,
        ],
        set: {
          sourceUrl: input.primaryImage.url,
          ...(input.primaryImage.width ? { width: input.primaryImage.width } : {}),
          ...(input.primaryImage.height ? { height: input.primaryImage.height } : {}),
          fetchedAt: new Date(),
        },
      });
  }
}
