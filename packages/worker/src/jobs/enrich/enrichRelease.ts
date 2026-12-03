/**
 * Enrich release with Discogs data via bridging.
 * Spec ENR-1.
 */
import { eq } from 'drizzle-orm';
import type postgres from 'postgres';
import { releases, releaseGroups, externalIds } from '@tagave/db';
import {
  fuzzyBridgeScore, FUZZY_BRIDGE_ACCEPT, discogsIdsFromUrlRelations, wikidataQidFromUrlRelations,
} from '@tagave/core';
import type { CanonicalRelease } from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';
import { mbCall, discogsCall, wikidataCall, type Providers } from '../../lib/providers.js';
import { cached, cacheKey, TTLs, stripDiscogs } from '../../lib/providerCache.js';
import { libraryProviderSettings, getProviders } from '../../lib/providers.js';
import { upsertCanonical, upsertDiscogsSidecars, upsertReleaseCredits, upsertReleaseLabels } from '../../lib/canonical.js';
import { isTransientNetworkError } from '../../lib/netErrors.js';
import {
  mbRelease, mbSearch, discogsRelease, discogsMaster, discogsSearch, persistFetched,
} from '../identify/identifyAlbum.js';

export interface EnrichReleaseJobData {
  releaseId: string;
  force?: boolean;
}

const bg = { priority: 'background' as const };

/** Normalize catalog number for comparison: uppercase, strip spaces/dashes. */
export function normalizeCatno(s: string): string {
  return s.toUpperCase().replace(/[\s-]/g, '');
}

/**
 * Find a search hit with barcode matching digit-for-digit.
 * Returns the hit or undefined.
 */
export function pickBarcodeHit(
  hits: Array<CanonicalRelease>,
  barcode: string
): CanonicalRelease | undefined {
  const normalized = barcode.replace(/\D/g, '');
  if (!normalized) return undefined;

  for (const hit of hits) {
    if (hit.barcode) {
      const hitNorm = hit.barcode.replace(/\D/g, '');
      if (hitNorm === normalized) return hit;
    }
  }
  return undefined;
}

/**
 * Find a search hit with catalog number matching case-insensitively,
 * and fuzzy score >= 0.7 vs the MB metadata.
 * Returns the hit or undefined.
 */
export function pickCatnoHit(
  hits: Array<CanonicalRelease>,
  catno: string,
  mbMeta: { title: string; artists: string[]; year?: number }
): CanonicalRelease | undefined {
  const normalized = normalizeCatno(catno);
  if (!normalized) return undefined;

  for (const hit of hits) {
    if (hit.catalogNumber && normalizeCatno(hit.catalogNumber) === normalized) {
      // Check fuzzy score >= 0.7
      const hitMeta: { title: string; artists: string[]; year?: number } = {
        title: hit.title,
        artists: hit.artists,
        ...(hit.year !== undefined ? { year: hit.year } : {}),
      };
      const score = fuzzyBridgeScore(mbMeta, hitMeta);
      if (score >= 0.7) return hit;
    }
  }
  return undefined;
}

/**
 * XO-379 pass 2: the MusicBrainz release for a Discogs release when no url
 * relation names it — by barcode, then by catalogue number. Exact identifier
 * lookups, never a fuzzy title search; a hit must agree on track count (when
 * the search reports one) and on year within one.
 */
export async function mbByIdentifiers(
  ctx: WorkerContext,
  p: Providers,
  dg: CanonicalRelease,
): Promise<{ mbid: string; source: 'barcode' | 'catno' } | undefined> {
  // search hits carry no tracklist; the media list (when present) still counts tracks
  const trackCountOf = (r: CanonicalRelease): number =>
    r.tracks?.length || r.mediaList?.reduce((n, m) => n + (m.trackCount ?? 0), 0) || 0;
  const wantTracks = trackCountOf(dg);
  const plausible = (r: CanonicalRelease): boolean => {
    const tc = trackCountOf(r);
    if (wantTracks && tc && tc !== wantTracks) return false;
    if (dg.year && r.year && Math.abs(r.year - dg.year) > 1) return false;
    return true;
  };
  if (dg.barcode) {
    const hits = (await mbSearch(ctx, p, { albumTitle: '', barcode: dg.barcode })).map((h) => h.release);
    const hit = pickBarcodeHit(hits.filter(plausible), dg.barcode);
    if (hit) return { mbid: hit.id, source: 'barcode' };
  }
  const catno = dg.catalogNumber ?? dg.labels?.find((l) => l.catalogNumber)?.catalogNumber;
  if (catno) {
    const hits = (await mbSearch(ctx, p, { albumTitle: '', catalogNumber: catno })).map((h) => h.release);
    const meta = { title: dg.title, artists: dg.artists, ...(dg.year !== undefined ? { year: dg.year } : {}) };
    const hit = pickCatnoHit(hits.filter(plausible), catno, meta);
    if (hit) return { mbid: hit.id, source: 'catno' };
  }
  return undefined;
}

/**
 * Find the best fuzzy match from hits >= FUZZY_BRIDGE_ACCEPT.
 * When preferredMasterId is known, prefer hits with matching master first.
 * Returns { hit, score } or undefined.
 */
export function pickFuzzyHit(
  hits: Array<CanonicalRelease>,
  mbMeta: { title: string; artists: string[]; year?: number },
  preferredMasterId?: number | string
): { hit: CanonicalRelease; score: number } | undefined {
  let bestHit: CanonicalRelease | undefined;
  let bestScore = -1;
  let bestMatchesPreferred: boolean = false;

  for (const hit of hits) {
    const hitMeta: { title: string; artists: string[]; year?: number } = {
      title: hit.title,
      artists: hit.artists,
      ...(hit.year !== undefined ? { year: hit.year } : {}),
    };
    const score = fuzzyBridgeScore(mbMeta, hitMeta);
    if (score < FUZZY_BRIDGE_ACCEPT) continue;

    const matchesPreferred: boolean = !!(
      preferredMasterId
      && hit.discogsMasterId
      && String(hit.discogsMasterId) === String(preferredMasterId)
    );

    // Prefer hits matching the preferred master; secondary sort by score
    if (!bestHit
      || (matchesPreferred && !bestMatchesPreferred)
      || (matchesPreferred === bestMatchesPreferred && score > bestScore)) {
      bestHit = hit;
      bestScore = score;
      bestMatchesPreferred = matchesPreferred;
    }
  }

  return bestHit ? { hit: bestHit, score: bestScore } : undefined;
}

/** ENR-2 follow-up: albums of this release still without front art get a
 * fresh art.fetch now that a Discogs image source exists. */
async function enqueueArtForRelease(ctx: WorkerContext, releaseId: string): Promise<void> {
  const rows = await ctx.sql`
    select la.id from local_albums la
    where la.release_id = ${releaseId}
      and not exists (select 1 from images i where i.local_album_id = la.id and i.kind = 'front')
  ` as unknown as Array<{ id: string }>;
  for (const la of rows) {
    await ctx.boss.send('art.fetch', { localAlbumId: la.id }, { singletonKey: `art:${la.id}` });
  }
}

/** Errors that must not stamp bridge_attempted_at: rate limits and the network being down. */
export function enrichErrorIsRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(503|429)\b|rate limit/i.test(msg) || isTransientNetworkError(err);
}

export async function enrichReleaseJob(ctx: WorkerContext, data: EnrichReleaseJobData): Promise<void> {
  // 1. Load the release + RG
  const relRow = await ctx.db.select().from(releases).where(eq(releases.id, data.releaseId)).limit(1);
  if (!relRow[0]) {
    ctx.logger.warn({ releaseId: data.releaseId }, 'enrich: release not found');
    return;
  }

  const release = relRow[0];
  const rgRow = await ctx.db.select().from(releaseGroups).where(eq(releaseGroups.id, release.releaseGroupId)).limit(1);
  const rg = rgRow[0];
  if (!rg) {
    ctx.logger.warn({ releaseId: data.releaseId, releaseGroupId: release.releaseGroupId }, 'enrich: release group not found');
    return;
  }

  // 2. Skip if already has both mbid and discogs_release_id and not force
  if (release.mbid && release.discogsReleaseId && !data.force) {
    ctx.logger.debug({ releaseId: data.releaseId }, 'enrich: already has both mbid and discogs id');
    await ctx.db.update(releases).set({ bridgeAttemptedAt: new Date() }).where(eq(releases.id, data.releaseId));
    return;
  }

  // 3. Library context: find libraryId from local_albums, fall back to first library
  let libraryId: string | undefined;
  const laRow = await ctx.sql`select library_id from local_albums where release_id = ${data.releaseId} limit 1` as unknown as Array<{ library_id: string }>;
  if (laRow[0]?.library_id) {
    libraryId = laRow[0].library_id;
  } else {
    const libRow = await ctx.sql`select id from libraries limit 1` as unknown as Array<{ id: string }>;
    libraryId = libRow[0]?.id;
  }

  if (!libraryId) {
    ctx.logger.warn({ releaseId: data.releaseId }, 'enrich: no library found');
    await ctx.db.update(releases).set({ bridgeAttemptedAt: new Date() }).where(eq(releases.id, data.releaseId));
    return;
  }

  const settings = await libraryProviderSettings(ctx, libraryId);
  let p: Providers;
  try {
    p = getProviders(settings);
  } catch (err) {
    ctx.logger.warn({ releaseId: data.releaseId, err }, 'enrich: providers failed');
    await ctx.db.update(releases).set({ bridgeAttemptedAt: new Date() }).where(eq(releases.id, data.releaseId));
    return;
  }

  let discogsReleaseId: number | undefined;
  let discogsMasterId: number | undefined;
  let confidence = 0;
  let source = '';

  try {
    // 4. Case A: MB release (mbid set, no discogs id)
    if (release.mbid && !release.discogsReleaseId) {
      const mbMeta = await mbRelease(ctx, p, release.mbid);
      const artists = mbMeta.artists.join(' ');
      await upsertReleaseLabels(ctx, release.id, mbMeta.labels, mbMeta.label);
      if (mbMeta.credits !== undefined) {
        await upsertReleaseCredits(ctx, release.id, mbMeta.credits, { stampFetched: true });
      }

      // 4a. MB url-rels
      const urlRels = mbMeta.urlRelations;
      if (urlRels) {
        const rel = discogsIdsFromUrlRelations(urlRels);
        if (rel.releaseId) {
          discogsReleaseId = rel.releaseId;
          confidence = 1;
          source = 'provider_relationship';
        } else if (rel.masterId) {
          discogsMasterId = rel.masterId;
          confidence = 1;
          source = 'provider_relationship';
        }
      }

      // 4b. RG url-rels + Wikidata QID
      if (!discogsReleaseId && rg.mbid) {
        const rgUrlRels = await cached(ctx.sql, 'musicbrainz', cacheKey('rg-urls', rg.mbid), TTLs.mbRelease,
          () => mbCall(ctx, () => p.mb.getReleaseGroupUrlRelations(rg.mbid!, bg)));

        const rel = discogsIdsFromUrlRelations(rgUrlRels);
        if (rel.masterId) {
          discogsMasterId = rel.masterId;
          confidence = 1;
          source = 'provider_relationship';
        }

        // Write wikidata QID as external_ids if found
        const wikiQid = wikidataQidFromUrlRelations(rgUrlRels);
        if (wikiQid) {
          await ctx.sql`
            insert into external_ids (provider, external_id, entity_type, entity_id, url, confidence, source)
            values ('wikidata', ${wikiQid}, 'release_group', ${rg.id}, ${'https://www.wikidata.org/wiki/' + wikiQid}, '1.0000', 'provider_relationship')
            on conflict do nothing
          `;
        }
      }

      // 4c. Wikidata (only if we don't have master from b)
      if (!discogsReleaseId && !discogsMasterId && rg.mbid) {
        const wdResult = await cached(ctx.sql, 'wikidata', cacheKey('rg', rg.mbid), TTLs.wikidata,
          () => wikidataCall(ctx, () => p.wikidata.findByMbReleaseGroup(rg.mbid!)));

        if (wdResult) {
          if (wdResult.discogsMasterId) {
            discogsMasterId = wdResult.discogsMasterId;
            confidence = 0.9;
            source = 'wikidata';
          }
          // Write wikidata external_ids row
          await ctx.sql`
            insert into external_ids (provider, external_id, entity_type, entity_id, url, confidence, source)
            values ('wikidata', ${wdResult.qid}, 'release_group', ${rg.id}, ${'https://www.wikidata.org/wiki/' + wdResult.qid}, '1.0000', 'wikidata')
            on conflict do nothing
          `;
        }
      }

      // 4d. Barcode search
      if (!discogsReleaseId && mbMeta.barcode) {
        const candidates = await discogsSearch(ctx, p, { albumTitle: '', barcode: mbMeta.barcode });
        const hits = candidates.map(c => c.release);
        const hit = pickBarcodeHit(hits, mbMeta.barcode);
        if (hit) {
          const full = await discogsRelease(ctx, p, hit.id!);
          if (full && full.id) {
            discogsReleaseId = Number(full.id);
            discogsMasterId = full.discogsMasterId ? Number(full.discogsMasterId) : undefined;
            confidence = 0.95;
            source = 'barcode';
          }
        }
      }

      // 4e. Catalog number search
      if (!discogsReleaseId && mbMeta.catalogNumber) {
        const candidates = await discogsSearch(ctx, p, { albumTitle: '', catalogNumber: mbMeta.catalogNumber });
        const hits = candidates.map(c => c.release);
        const mbMetaForCatno: { title: string; artists: string[]; year?: number } = {
          title: mbMeta.title,
          artists: [artists],
          ...(mbMeta.year !== undefined ? { year: mbMeta.year } : {}),
        };
        const hit = pickCatnoHit(hits, mbMeta.catalogNumber, mbMetaForCatno);
        if (hit) {
          const full = await discogsRelease(ctx, p, hit.id!);
          if (full && full.id) {
            discogsReleaseId = Number(full.id);
            discogsMasterId = full.discogsMasterId ? Number(full.discogsMasterId) : undefined;
            confidence = 0.9;
            source = 'catno';
          }
        }
      }

      // 4f. Fuzzy search
      if (!discogsReleaseId) {
        const query: any = {
          albumTitle: mbMeta.title,
          artistName: artists,
        };
        if (mbMeta.year !== undefined) query.year = mbMeta.year;
        const candidates = await discogsSearch(ctx, p, query);
        const hits = candidates.map(c => c.release);
        const mbMetaForFuzzy: { title: string; artists: string[]; year?: number } = {
          title: mbMeta.title,
          artists: [artists],
          ...(mbMeta.year !== undefined ? { year: mbMeta.year } : {}),
        };
        const fuzzyHit = pickFuzzyHit(hits, mbMetaForFuzzy, discogsMasterId);

        if (fuzzyHit) {
          const full = await discogsRelease(ctx, p, fuzzyHit.hit.id!);
          if (full && full.id) {
            discogsReleaseId = Number(full.id);
            discogsMasterId = full.discogsMasterId ? Number(full.discogsMasterId) : undefined;
            confidence = fuzzyHit.score;
            source = 'fuzzy';
          }
        }
      }

      // When release found, persist sidecars
      if (discogsReleaseId) {
        const dgRel = await discogsRelease(ctx, p, discogsReleaseId);
        const primary = dgRel.images?.find((i) => i.primary) ?? dgRel.images?.[0];
        await upsertDiscogsSidecars(ctx, {
          releaseId: release.id,
          releaseGroupId: rg.id,
          discogsReleaseId,
          discogsMasterId: discogsMasterId ?? (dgRel.discogsMasterId ? Number(dgRel.discogsMasterId) : undefined),
          ...(dgRel.genres ? { genres: dgRel.genres } : {}),
          ...(dgRel.styles ? { styles: dgRel.styles } : {}),
          ...(primary ? { primaryImage: primary } : {}),
          confidence,
          source,
        });
        await upsertReleaseLabels(ctx, release.id, dgRel.labels, dgRel.label);
        if (dgRel.credits !== undefined) {
          await upsertReleaseCredits(ctx, release.id, dgRel.credits, { stampFetched: true });
        }
        if (primary) await enqueueArtForRelease(ctx, release.id);
      } else if (discogsMasterId) {
        // Master without release edition
        const dgMaster = await discogsMaster(ctx, p, discogsMasterId);
        const primary = dgMaster.images?.find((i) => i.primary) ?? dgMaster.images?.[0];
        await upsertDiscogsSidecars(ctx, {
          releaseId: release.id,
          releaseGroupId: rg.id,
          discogsMasterId,
          ...(dgMaster.genres ? { genres: dgMaster.genres } : {}),
          ...(dgMaster.styles ? { styles: dgMaster.styles } : {}),
          ...(primary ? { primaryImage: primary } : {}),
          confidence,
          source,
        });
      }
    } else if (!release.mbid && release.discogsReleaseId) {
      // 5. Case B: Discogs-only release (reverse bridge)
      const discogsUrl = `https://www.discogs.com/release/${release.discogsReleaseId}`;
      const urlLookup = await cached(ctx.sql, 'musicbrainz', cacheKey('url', discogsUrl), TTLs.mbUrl,
        () => mbCall(ctx, () => p.mb.lookupUrl(discogsUrl, bg)));

      let mbid = urlLookup.releaseMbids[0];
      let bridgeSource = 'provider_relationship';
      let bridgeConfidence = 1;
      if (!mbid) {
        // XO-379 pass 2: no url relation — ask MB by the identifiers the
        // Discogs release carries (barcode, then catalogue number).
        const dg = await discogsRelease(ctx, p, release.discogsReleaseId);
        const found = await mbByIdentifiers(ctx, p, dg);
        if (found) {
          mbid = found.mbid;
          bridgeSource = found.source;
          bridgeConfidence = 0.9;
        }
      }
      if (!mbid) {
        // No MB release found; mark attempted and done
        await ctx.db.update(releases).set({ bridgeAttemptedAt: new Date() }).where(eq(releases.id, data.releaseId));
        return;
      }

      const mbRel = await mbRelease(ctx, p, mbid);
      if (bridgeSource !== 'provider_relationship') {
        // an identifier hit must still be the same edition: same track count
        const dgTracks = (await discogsRelease(ctx, p, release.discogsReleaseId)).tracks?.length ?? 0;
        if (dgTracks && (mbRel.tracks?.length ?? 0) !== dgTracks) {
          ctx.logger.info({ releaseId: data.releaseId, mbid, bridgeSource, dgTracks, mbTracks: mbRel.tracks?.length }, 'enrich: identifier hit rejected, track count differs');
          await ctx.db.update(releases).set({ bridgeAttemptedAt: new Date() }).where(eq(releases.id, data.releaseId));
          return;
        }
      }

      // Persist the MB release + relink
      const newIds = await persistFetched(ctx, mbRel);

      // RELINK in ONE transaction
      await ctx.sql.begin((tx) => relinkRelease(tx, release, newIds));

      // After transaction: upsert Discogs sidecars on NEW ids
      const dgRel = await discogsRelease(ctx, p, release.discogsReleaseId);
      const primary = dgRel.images?.find((i) => i.primary) ?? dgRel.images?.[0];
      await upsertDiscogsSidecars(ctx, {
        releaseId: newIds.releaseId,
        releaseGroupId: newIds.releaseGroupId,
        discogsReleaseId: release.discogsReleaseId,
        discogsMasterId: dgRel.discogsMasterId ? Number(dgRel.discogsMasterId) : undefined,
        ...(dgRel.genres ? { genres: dgRel.genres } : {}),
        ...(dgRel.styles ? { styles: dgRel.styles } : {}),
        ...(primary ? { primaryImage: primary } : {}),
        confidence: bridgeConfidence,
        source: bridgeSource,
      });
      await upsertReleaseLabels(ctx, newIds.releaseId, dgRel.labels, dgRel.label);
      if (dgRel.credits !== undefined) {
        await upsertReleaseCredits(ctx, newIds.releaseId, dgRel.credits, { stampFetched: true });
      }

      ctx.logger.info({
        releaseId: data.releaseId,
        mbid,
        bridgeSource,
        newReleaseId: newIds.releaseId,
      }, 'enrich: discogs-only → mb reverse bridge');

      // 6. Art follow-up
      await enqueueArtForRelease(ctx, newIds.releaseId);

      return;
    }
  } catch (err) {
    // Rate limits and network failures propagate: pg-boss retries the job
    // with backoff and, if it still fails, the release stays unstamped so the
    // next nightly sweep picks it up. Only a real answer ("not found", a bad
    // payload) counts as an attempt and defers the release 30 days.
    if (enrichErrorIsRetryable(err)) {
      ctx.logger.warn({ releaseId: data.releaseId, err: err instanceof Error ? err.message : String(err) }, 'enrich: transient failure, will retry');
      throw err;
    }
    ctx.logger.warn({ releaseId: data.releaseId, err }, 'enrich: provider call failed');
  }

  // 7. Always finish by stamping bridge_attempted_at
  await ctx.db.update(releases).set({ bridgeAttemptedAt: new Date() }).where(eq(releases.id, data.releaseId));

  if (discogsReleaseId || discogsMasterId) {
    ctx.logger.info({
      releaseId: data.releaseId,
      method: source,
      confidence,
      discogsReleaseId,
      discogsMasterId,
    }, 'enrich: release enriched');
  }
}

/**
 * Move everything that points at a Discogs-only release onto the
 * MusicBrainz release it was bridged to, then retire the old release (and
 * its release group when nothing else is left in it), in the caller's
 * transaction.
 *
 * Lock order: the albums it re-points come first, in id order, as every
 * match accept locks its album before the release; only then the release
 * rows. Taking the releases first would let an accept that holds an album
 * and waits for the release deadlock against this.
 */
export async function relinkRelease(
  tx: postgres.TransactionSql<any>,
  release: { id: string; discogsReleaseId: number | null; releaseGroupId: string },
  newIds: { releaseId: string; releaseGroupId: string },
): Promise<void> {
  // The albums whose release or whose matches move with it
  await tx`select id from local_albums
            where release_id = ${release.id}
               or id in (select local_album_id from album_matches where release_id = ${release.id})
            order by id for no key update`;

  // Update release.discogs_release_id = null for old
  await tx`update releases set discogs_release_id = null where id = ${release.id}`;

  // Set on new (if not already claimed)
  await tx`update releases set discogs_release_id = ${release.discogsReleaseId} where id = ${newIds.releaseId} and discogs_release_id is null`;

  // Update local_albums
  await tx`update local_albums set release_id = ${newIds.releaseId}, release_group_id = ${newIds.releaseGroupId} where release_id = ${release.id}`;

  // Update album_matches
  await tx`update album_matches set release_id = ${newIds.releaseId} where release_id = ${release.id}`;

  // Update match_candidates
  await tx`update match_candidates set release_id = ${newIds.releaseId} where release_id = ${release.id}`;

  // Move external_ids: insert...select...on conflict do nothing, then delete old
  await tx`insert into external_ids (provider, external_id, entity_type, entity_id, url, confidence, source)
    select provider, external_id, entity_type, ${newIds.releaseId}::uuid, url, confidence, source
    from external_ids where entity_type = 'release' and entity_id = ${release.id}
    on conflict do nothing`;
  await tx`delete from external_ids where entity_type = 'release' and entity_id = ${release.id}`;

  // Move entity_tags for release
  await tx`insert into entity_tags (entity_type, entity_id, tag, kind, source, weight)
    select entity_type, ${newIds.releaseId}::uuid, tag, kind, source, weight
    from entity_tags where entity_type = 'release' and entity_id = ${release.id}
    on conflict do nothing`;
  await tx`delete from entity_tags where entity_type = 'release' and entity_id = ${release.id}`;

  // Move entity_tags for old RG (if retiring it)
  if (release.releaseGroupId !== newIds.releaseGroupId) {
    await tx`insert into entity_tags (entity_type, entity_id, tag, kind, source, weight)
      select entity_type, ${newIds.releaseGroupId}::uuid, tag, kind, source, weight
      from entity_tags where entity_type = 'release_group' and entity_id = ${release.releaseGroupId}
      on conflict do nothing`;
    await tx`delete from entity_tags where entity_type = 'release_group' and entity_id = ${release.releaseGroupId}`;
  }

  // Move image_sources
  await tx`insert into image_sources (entity_type, entity_id, kind, provider, source_url, width, height, license_note, fetched_at)
    select entity_type, ${newIds.releaseId}::uuid, kind, provider, source_url, width, height, license_note, fetched_at
    from image_sources where entity_type = 'release' and entity_id = ${release.id}
    on conflict do nothing`;
  await tx`delete from image_sources where entity_type = 'release' and entity_id = ${release.id}`;

  // Move credits & release_labels (0102)
  await tx`insert into credits (
      entity_type, entity_id, artist_id, credited_name, role, role_group,
      attributes, place_name, place_mbid, track_position, recording_mbid, source
    )
    select entity_type, ${newIds.releaseId}::uuid, artist_id, credited_name, role, role_group,
           attributes, place_name, place_mbid, track_position, recording_mbid, source
      from credits where entity_type = 'release' and entity_id = ${release.id}
    on conflict do nothing`;
  await tx`delete from credits where entity_type = 'release' and entity_id = ${release.id}`;

  await tx`insert into release_labels (release_id, label_id, catalog_number)
    select ${newIds.releaseId}::uuid, label_id, catalog_number
      from release_labels where release_id = ${release.id}
    on conflict do nothing`;
  await tx`delete from release_labels where release_id = ${release.id}`;

  // Delete old release
  await tx`delete from releases where id = ${release.id}`;

  // Delete old RG if no releases left
  if (release.releaseGroupId !== newIds.releaseGroupId) {
    const relCount = await tx`select count(*) as cnt from releases where release_group_id = ${release.releaseGroupId}`;
    if (Number((relCount as unknown as Array<{ cnt: string | number }>)[0]?.cnt ?? 0) === 0) {
      await tx`delete from release_groups where id = ${release.releaseGroupId}`;
    }
  }
}
