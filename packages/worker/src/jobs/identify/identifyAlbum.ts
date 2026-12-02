import { eq, inArray } from 'drizzle-orm';
import {
  acceptInTx, albumEvidenceLock, files, localAlbums, localTracks, releases,
} from '@tagave/db';
import {
  scoreCandidates, MATCHING_THRESHOLDS, MAX_ALIGN_TRACKS, discogsIdsFromUrlRelations,
  mediumCountOf, buildAlbumEvidence, buildCandidateEvidence,
  type CanonicalRelease, type TitleSource, type YearSource, type ReleaseQuery, type EditionsPage, MB_BROWSE_LIMIT,
  pickByChipRule, chipCounts,
} from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';
import { notifyQueueChanged } from './progress.js';
import { cached, cacheKey, TTLs, stripDiscogs } from '../../lib/providerCache.js';
import {
  libraryProviderSettings, getProviders, discogsCall, mbCall, type Providers,
} from '../../lib/providers.js';
import { upsertCanonical, upsertDiscogsSidecars } from '../../lib/canonical.js';
import { localTrackViews, linkAlbumTracks } from '../../lib/trackLinks.js';
import { resolvePinnedMb } from '../../lib/pinnedMb.js';
import { acceptByRules } from '../../lib/autoAccept.js';
import { identifyDecision } from '../../lib/identifyDecision.js';
import { albumsChanged } from '../../lib/albumCare.js';
import { isManualRequest, plainFailure, recordIdentifyOutcome, type IdentifyOutcome } from '../../lib/identifyRuns.js';
import { remoteInputOf, upsertAlbumEvidence } from '../../lib/evidenceStore.js';

export interface IdentifyAlbumJobData {
  localAlbumId: string;
  /** re-run even when state is not pending/unidentified */
  force?: boolean;
  /** 'owner' when the owner asked: the outcome is recorded (identify_runs) */
  requestedBy?: string;
  /** the person who typed a pinned id: the match is theirs */
  requestedByUserId?: string;
  /** IDN-6 manual entry: match this MB release MBID, bypassing search and
   * thresholds; decided_by=user */
  pinnedMbid?: string;
  /** manual entry of a MusicBrainz release-group URL: list its releases for
   * the owner to pick from (recorded as outcome release_group) */
  pinnedReleaseGroup?: string;
  /** IDN-6 manual entry: Discogs release or master (master → its main
   * release), same semantics as pinnedMbid */
  pinnedDiscogs?: { kind: 'release' | 'master'; id: number };
  /** Retired (QA 2026-10-26): the Discogs-only first pass. A job queued
   * with it before the upgrade runs MusicBrainz first like every other. */
  discogsFirst?: boolean;
  /** IDN-5: release MBIDs the AcoustID lookup ranked for this album; fetched
   * and scored beside the search candidates, never trusted blindly */
  acoustidMbids?: string[];
  /** IDN-5: per release MBID, the share of the album's tracks whose fingerprint
   * matched a recording on it (acoustid.lookup's coverage) */
  acoustidCoverage?: Record<string, number>;
}

/** spec §10.3 budget: MB lookups per album; Discogs is consulted only when
 * MB did not produce a strong candidate, and then fetches at most two. */
const MAX_LOOKUPS_PER_ALBUM = 3;
const MAX_DISCOGS_FETCHES = 2;
/** IDN-5: a release that explains this share of the album's fingerprints, with
 * track parity (±1), is the album — whatever the tags say. */
const ACOUSTID_ACCEPT_COVERAGE = 0.8;

/** provenance of a candidate / decision (match_candidates.source, album_matches.source) */
export type CandidateSource = 'mbid' | 'mb_search' | 'discogs_search' | 'user_mbid' | 'user_discogs' | 'acoustid';

export interface EmbeddedIds {
  albumMbid?: string;
  rgMbid?: string;
  barcode?: string;
}

export function embeddedIdsOf(tagsRaw: unknown): EmbeddedIds {
  const common = ((tagsRaw as { common?: Record<string, unknown> } | null)?.common ?? {}) as Record<string, unknown>;
  const one = (v: unknown): string | undefined => {
    const s = Array.isArray(v) ? v[0] : v;
    return typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s.trim()) ? s.trim().toLowerCase() : undefined;
  };
  const bc = common['barcode'];
  const albumMbid = one(common['musicbrainz_albumid']);
  const rgMbid = one(common['musicbrainz_releasegroupid']);
  const out: EmbeddedIds = {};
  if (albumMbid) out.albumMbid = albumMbid;
  if (rgMbid) out.rgMbid = rgMbid;
  if (typeof bc === 'string' && bc.trim()) out.barcode = bc.trim();
  return out;
}

/** IDN-1a fast path verdict for the release named by the file tags: a strong
 * score with track parity is a hit; anything else also runs the search
 * cascade (stale or edition-mismatched tags are common in hand-ripped
 * archives) and lets the scorer choose. */
export function fastPathOutcome(distance: number, providerTrackCount: number, localTrackCount: number): 'hit' | 'weak' {
  return distance <= MATCHING_THRESHOLDS.strong && providerTrackCount === localTrackCount ? 'hit' : 'weak';
}

const bg = { priority: 'background' as const };

// Cache OUTSIDE, pace INSIDE: a provider_cache hit must not spend a slot.
export function mbRelease(ctx: WorkerContext, p: Providers, mbid: string): Promise<CanonicalRelease> {
  return cached(ctx.sql, 'musicbrainz', cacheKey('release', mbid), TTLs.mbRelease,
    () => mbCall(ctx, () => p.mb.getRelease(mbid, bg)));
}
export function mbSearch(ctx: WorkerContext, p: Providers, q: ReleaseQuery) {
  return cached(ctx.sql, 'musicbrainz', cacheKey('search', JSON.stringify(q)), TTLs.discogsSearch,
    () => mbCall(ctx, () => p.mb.searchReleases(q, bg)));
}
export function mbReleaseGroupEditions(ctx: WorkerContext, p: Providers, rgMbid: string): Promise<EditionsPage> {
  // same cache entry as editions.fetch's first page
  return cached(ctx.sql, 'musicbrainz', cacheKey('rg-releases', rgMbid, 0), TTLs.mbRelease,
    () => mbCall(ctx, () => p.mb.getReleaseGroupEditions(rgMbid, bg, { offset: 0, limit: MB_BROWSE_LIMIT })));
}
export function discogsRelease(ctx: WorkerContext, p: Providers, id: number | string): Promise<CanonicalRelease> {
  return cached(ctx.sql, 'discogs', cacheKey('release', id), TTLs.discogsEntity,
    () => discogsCall(ctx, p, () => p.discogs.getRelease(String(id), bg)), { strip: stripDiscogs });
}
export function discogsMaster(ctx: WorkerContext, p: Providers, id: number | string) {
  return cached(ctx.sql, 'discogs', cacheKey('master', id), TTLs.discogsEntity,
    () => discogsCall(ctx, p, () => p.discogs.getMaster(String(id), bg)), { strip: stripDiscogs });
}
export function discogsSearch(ctx: WorkerContext, p: Providers, q: ReleaseQuery) {
  return cached(ctx.sql, 'discogs', cacheKey('search', JSON.stringify(q)), TTLs.discogsSearch,
    () => discogsCall(ctx, p, () => p.discogs.searchReleases(q, bg)), { strip: stripDiscogs });
}

/** Persist a fetched release and, when it is a Discogs release or an MB
 * release whose url-rels name a Discogs release, the bridge sidecars
 * (external_ids, id columns, genres/styles, primary image). */
export async function persistFetched(ctx: WorkerContext, r: CanonicalRelease): Promise<{ releaseId: string; releaseGroupId: string }> {
  const ids = await upsertCanonical(ctx, r);
  if (r.source === 'discogs') {
    const primary = r.images?.find((i) => i.primary) ?? r.images?.[0];
    await upsertDiscogsSidecars(ctx, {
      ...ids,
      discogsReleaseId: Number(r.id),
      ...(r.discogsMasterId ? { discogsMasterId: Number(r.discogsMasterId) } : {}),
      ...(r.genres ? { genres: r.genres } : {}),
      ...(r.styles ? { styles: r.styles } : {}),
      ...(primary ? { primaryImage: primary } : {}),
      confidence: 1,
      source: 'provider',
    });
  } else {
    const rel = discogsIdsFromUrlRelations(r.urlRelations);
    if (rel.releaseId || rel.masterId) {
      // ENR-1 bridge step 1 at zero cost; enrich.release fills genres/images.
      await upsertDiscogsSidecars(ctx, {
        ...ids,
        ...(rel.releaseId ? { discogsReleaseId: rel.releaseId } : {}),
        ...(rel.masterId ? { discogsMasterId: rel.masterId } : {}),
        confidence: 1,
        source: 'provider_relationship',
      });
    }
  }
  return ids;
}

type AlbumRow = typeof localAlbums.$inferSelect;
type TrackRow = typeof localTracks.$inferSelect;

/**
 * What the matcher compares a release against: the album's guesses, its
 * tracks, and the ids its first files' tags carry (IDN-1a). Shared by the
 * identify run and by a pasted edition (addEdition), so a pasted release is
 * scored exactly like one the search found.
 */
export async function localViewOf(ctx: WorkerContext, album: AlbumRow, tracks: TrackRow[]) {
  // Embedded IDs from the first tracks' file tags (IDN-1a).
  const fileRows = tracks.length === 0 ? [] : await ctx.db
    .select({ tagsRaw: files.tagsRaw })
    .from(files)
    .where(inArray(files.id, embeddedSourceFileIds(tracks)));
  return localViewFrom(album, tracks, fileRows);
}

/** The files whose tags give the album's embedded ids: those of its first three tracks. */
export function embeddedSourceFileIds(tracks: Pick<TrackRow, 'audioFileId'>[]): string[] {
  return tracks.slice(0, 3).map((t) => t.audioFileId);
}

const TITLE_SOURCES: readonly TitleSource[] = ['tag', 'filename', 'folder', 'none'];
const YEAR_SOURCES: readonly YearSource[] = ['tag', 'folder'];
/** A stored source label, or null when the column holds none (or one this code does not know). */
const titleSourceOf = (v: string | null | undefined): TitleSource | null =>
  (TITLE_SOURCES as readonly string[]).includes(v ?? '') ? v as TitleSource : null;
const yearSourceOf = (v: string | null | undefined): YearSource | null =>
  (YEAR_SOURCES as readonly string[]).includes(v ?? '') ? v as YearSource : null;

/**
 * localViewOf without the database: `fileRows` are the tags of the files
 * embeddedSourceFileIds names. Lets a caller load many albums' files at once.
 */
export function localViewFrom(album: AlbumRow, tracks: TrackRow[], fileRows: Array<{ tagsRaw: unknown }>) {
  let embedded: EmbeddedIds = {};
  for (const f of fileRows) {
    embedded = { ...embeddedIdsOf(f.tagsRaw), ...embedded };
  }

  // What the files say about discs (XO-379). local_albums.disc_count is 1 for an
  // album that never mentioned a disc, so it cannot answer "how many discs?" —
  // the tracks can. No track carrying a disc number means "unknown", and then
  // neither the alignment nor the medium component gets to guess.
  // Use localTrackViews to build matching tracks (0026, shared with trackLinks)
  const trackView = localTrackViews(tracks);
  const discsKnown = trackView.discsKnown;
  const distinctDiscs = trackView.discCount;

  const local = {
    artist: album.artistGuess ?? '',
    title: album.titleGuess ?? '',
    tracks: trackView.tracks,
    discsKnown,
    ...(discsKnown && distinctDiscs > 0 ? { discCount: distinctDiscs } : {}),
    ...(album.yearGuess ? { year: album.yearGuess } : {}),
    ...(embedded.albumMbid ? { embeddedMbId: embedded.albumMbid } : {}),
    ...(embedded.rgMbid ? { embeddedMbRgId: embedded.rgMbid } : {}),
    ...(embedded.barcode ? { barcode: embedded.barcode } : {}),
  };
  // The local side of the evidence, from the same track list the scorer
  // sees: position i here is local track index i in every alignment.
  const albumTitleSource = titleSourceOf(album.titleSource);
  const albumEvidence = buildAlbumEvidence({
    artist: local.artist,
    title: local.title,
    ...(albumTitleSource ? { titleSource: albumTitleSource } : {}),
    year: album.yearGuess ?? null,
    yearSource: yearSourceOf(album.yearSource),
    discsKnown,
    discCount: discsKnown && distinctDiscs > 0 ? distinctDiscs : null,
    tracks: trackView.tracks.map((t, i) => ({
      ...(t.disc !== undefined ? { disc: t.disc } : {}),
      title: t.title,
      titleSource: titleSourceOf(trackView.order[i]!.titleSource),
      duration: t.duration,
    })),
  });
  return { local, embedded, discsKnown, distinctDiscs, albumEvidence };
}

/** core/matching input: seconds + 0-based indices; provider tracks are ms. */
export function toScorable(r: CanonicalRelease) {
  const mediumCount = mediumCountOf(r);
  return {
    id: r.id,
    releaseGroupId: r.releaseGroupId,
    title: r.title,
    artists: r.artists,
    tracks: (r.tracks ?? []).map((t, i) => ({
      title: t.title,
      ...(t.artists?.[0] ? { artist: t.artists[0] } : {}),
      duration: (t.duration ?? 0) / 1000,
      index: i,
      ...(t.recordingId ? { recordingId: t.recordingId } : {}),
      ...(t.mediumNumber ? { medium: t.mediumNumber } : {}),
    })),
    ...(mediumCount !== undefined ? { mediumCount } : {}),
    ...(r.year ? { year: r.year } : {}),
    ...(r.country ? { country: r.country } : {}),
    ...(r.barcode ? { barcode: r.barcode } : {}),
    ...(r.label ? { label: r.label } : {}),
    source: r.source,
  };
}

/**
 * Identify one local album. Provider lookups take seconds to minutes, and the
 * album can be merged into another (or retired by regrouping) meanwhile: the
 * writes then fail on its foreign keys. That is not a failure of the job, so
 * when the album no longer exists it stops quietly.
 */
export async function identifyAlbumJob(
  ctx: WorkerContext, data: IdentifyAlbumJobData, meta: { jobId?: string } = {},
): Promise<IdentifyOutcome | undefined> {
  // An owner request records how it ended (identify_runs): matched, could
  // not be matched and why, a release group to pick from, or the failure.
  // The album page used to show a finished request as queued.
  const manual = isManualRequest(data);
  let outcome: IdentifyOutcome | undefined;
  try {
    outcome = await unlessAlbumGone(ctx, data.localAlbumId, () => identifyAlbumRun(ctx, data));
  } catch (err) {
    if (manual) await recordIdentifyOutcome(ctx, data, meta.jobId, { outcome: 'failed', message: plainFailure(err) });
    throw err;
  }
  if (manual && outcome) await recordIdentifyOutcome(ctx, data, meta.jobId, outcome);
  return outcome;
}

/** Run `work`; if it throws and the album is gone by then, log at debug and return. */
export async function unlessAlbumGone<T>(ctx: WorkerContext, albumId: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (err) {
    if (await albumGone(ctx, albumId)) {
      ctx.logger.debug({ localAlbumId: albumId, err: (err as Error).message }, 'identify: album no longer exists (merged or regrouped), skipped');
      return undefined;
    }
    throw err;
  }
}

async function albumGone(ctx: WorkerContext, albumId: string): Promise<boolean> {
  try {
    const rows = await ctx.db.select({ id: localAlbums.id }).from(localAlbums).where(eq(localAlbums.id, albumId)).limit(1);
    return rows.length === 0;
  } catch {
    return false; // cannot tell: let the original error stand
  }
}

const GIVE_UP_MESSAGE: Record<'no_tags' | 'no_candidates' | 'weak_candidates' | 'ambiguous', string> = {
  no_tags: 'Could not be matched: the files carry no album title or artist to search with.',
  no_candidates: 'Could not be matched: MusicBrainz and Discogs know no release with this title and artist.',
  weak_candidates: 'Could not be matched: the closest releases differ too much from your files.',
  ambiguous: 'Needs your review: more than one release fits about as well.',
};

/** Returns how the run ended; undefined when the album no longer exists. */
async function identifyAlbumRun(ctx: WorkerContext, data: IdentifyAlbumJobData): Promise<IdentifyOutcome | undefined> {
  const albumRows = await ctx.db
    .select()
    .from(localAlbums)
    .where(eq(localAlbums.id, data.localAlbumId))
    .limit(1);
  const album = albumRows[0];
  if (!album) {
    ctx.logger.debug({ localAlbumId: data.localAlbumId }, 'identify: album no longer exists (merged or regrouped), skipped');
    return undefined;
  }
  const pinned = !!(data.pinnedMbid || data.pinnedReleaseGroup || data.pinnedDiscogs);
  if (!pinned && !data.force && album.state !== 'pending' && album.state !== 'unidentified') {
    return { outcome: 'skipped', message: 'The album already has a decision.' };
  }
  // Triage bookkeeping (XO-309): attempts + last run feed the sweep top-up
  // (eligibility) and the triage view; the reason explains every non-match.
  await ctx.db.update(localAlbums)
    .set({ identifyAttempts: album.identifyAttempts + 1, lastIdentifyAt: new Date() })
    .where(eq(localAlbums.id, album.id));
  const giveUp = async (reason: 'no_tags' | 'no_candidates' | 'weak_candidates' | 'ambiguous'): Promise<IdentifyOutcome> => {
    const state = reason === 'ambiguous' ? 'needs_review' : 'unidentified';
    await ctx.db.update(localAlbums)
      .set({ state, identifyReason: reason, updatedAt: new Date() })
      .where(eq(localAlbums.id, album.id));
    // a re-identification that gave up: what the old match made it (incomplete, a duplicate) no longer holds
    if (album.state === 'matched') await albumsChanged(ctx, album.libraryId, [album.id], { queue: false });
    await notifyQueueChanged(ctx, album.libraryId, album.id, state);
    return { outcome: state, message: GIVE_UP_MESSAGE[reason] };
  };
  // Without an artist the search runs on the title alone: an album of
  // untagged files is titled after its folder, and a folder named for the
  // album can still be found. Without a title there is nothing to search
  // with, unless fingerprints already named releases. Either way a search
  // that finds nothing gives up as no_tags, the reason the fingerprint
  // sweep takes first.
  const noTags = !album.titleGuess || !album.artistGuess;
  if (!pinned && !album.titleGuess && !(data.acoustidMbids?.length)) {
    return giveUp('no_tags');
  }

  const settings = await libraryProviderSettings(ctx, album.libraryId);
  const p = getProviders(settings); // throws without a contact string (PLT-4)

  const tracks = await ctx.db
    .select()
    .from(localTracks)
    .where(eq(localTracks.localAlbumId, album.id));
  if (tracks.length === 0) return { outcome: 'skipped', message: 'The album has no tracks to compare.' };

  const { local, embedded, discsKnown, distinctDiscs, albumEvidence } = await localViewOf(ctx, album, tracks);
  // Fast-path eligibility is a library metric (XO-309): remember the tag id.
  if ((embedded.albumMbid ?? null) !== (album.embeddedMbid ?? null)) {
    await ctx.db.update(localAlbums)
      .set({ embeddedMbid: embedded.albumMbid ?? null })
      .where(eq(localAlbums.id, album.id));
  }

  // Candidate generation (IDN-1): pinned (IDN-6) short-circuits, then
  // embedded MBID, then MB search cascade, then Discogs (IDN-1c). Every
  // fetched release remembers how it was found (provenance metrics).
  const fetched: CanonicalRelease[] = [];
  const sourceOf = new Map<string, CandidateSource>();
  const take = (r: CanonicalRelease, source: CandidateSource) => {
    // Search hits carry no track counts, so a mega-compilation is only
    // recognisable after the fetch. Scoring it would pad the alignment to
    // its size (O(n³)) and persisting it writes thousands of rows.
    if ((r.tracks?.length ?? 0) > MAX_ALIGN_TRACKS) {
      ctx.logger.warn({ album: album.titleGuess, candidate: r.title, source, tracks: r.tracks?.length }, 'identify: candidate dropped, tracklist too large');
      return;
    }
    fetched.push(r);
    sourceOf.set(r.id, source);
  };
  let fastPathWeak = false;

  // IDN-1c: Discogs candidates. Discogs errors never fail the job, and the
  // search needs a token: without one Discogs is not asked (and not counted
  // as tried) — it would answer 401 and spend the shared Discogs slot.
  const discogsPass = async () => {
    if (!p.discogs.authenticated || !album.titleGuess || !album.artistGuess) return;
    try {
      const hits = await discogsSearch(ctx, p, {
        albumTitle: album.titleGuess as string,
        artistName: album.artistGuess as string,
        ...(embedded.barcode ? { barcode: embedded.barcode } : {}),
      });
      for (const cand of hits.slice(0, MAX_DISCOGS_FETCHES)) {
        take(await discogsRelease(ctx, p, cand.release.id), 'discogs_search');
      }
    } catch (err) {
      ctx.logger.warn({ album: album.titleGuess, err: (err as Error).message }, 'identify: Discogs error (continuing)');
    }
  };
  // "Acceptable" = what the decision below would auto-accept: strong, or in
  // the review band with the owner's chip rule satisfied.
  const bestIsAcceptable = () => {
    if (!fetched.length) return false;
    const scoredNow = scoreCandidates(local, fetched.map(toScorable));
    const top = scoredNow[0]!;
    if (top.distance <= MATCHING_THRESHOLDS.strong && (top.tracks?.length ?? 0) === local.tracks.length) return true;
    const inBand = scoredNow.filter((c) => c.distance <= MATCHING_THRESHOLDS.medium);
    return inBand.length > 0 && pickByChipRule(inBand.map((c) => ({ breakdown: c.breakdown, distance: c.distance }))) >= 0;
  };
  // IDN-5: fingerprint evidence outranks tags. A release that explains ≥ 80 %
  // of the album's fingerprints with track parity (±1) is accepted even when
  // the tag-based distance is poor (per-composer artist tags, kanji titles).
  const acceptedByFingerprint = (r: { id: string; tracks?: unknown[] }): boolean =>
    (data.acoustidCoverage?.[r.id] ?? 0) >= ACOUSTID_ACCEPT_COVERAGE
    && Math.abs((r.tracks?.length ?? 0) - local.tracks.length) <= 1;
  // MusicBrainz is the primary identifier on every pass, the first one
  // included (QA 2026-10-26 Q-01). The Discogs-only first pass (XO-379) left
  // a fresh install without a Discogs token identifying nothing for six
  // hours: no token → nothing found → MusicBrainz waited for the next pass.
  try {
    // AcoustID candidates, best coverage first: one MusicBrainz fetch at a time
    // and stop as soon as one would be accepted — every MB call queues on the
    // shared 1 req/s slot, and fetching all three cost ~2 min per album.
    for (const mbid of data.acoustidMbids ?? []) {
      try {
        const r = await mbRelease(ctx, p, mbid);
        take(r, 'acoustid');
        if (acceptedByFingerprint(r) || bestIsAcceptable()) break;
      } catch (err) {
        ctx.logger.warn({ mbid, err: (err as Error).message }, 'identify: acoustid candidate fetch failed');
      }
    }
    if (data.pinnedMbid || data.pinnedReleaseGroup) {
      // A bare id may be a release group: list its releases, ranked by fit.
      const resolved = await resolvePinnedMb({
        release: (id) => mbRelease(ctx, p, id),
        releaseGroupEditions: (rg) => mbReleaseGroupEditions(ctx, p, rg),
      }, {
        ...(data.pinnedMbid ? { mbid: data.pinnedMbid } : {}),
        ...(data.pinnedReleaseGroup ? { releaseGroup: data.pinnedReleaseGroup } : {}),
      }, {
        trackCount: tracks.length,
        ...(discsKnown && distinctDiscs > 0 ? { discCount: distinctDiscs } : {}),
        ...(album.yearGuess ? { year: album.yearGuess } : {}),
      });
      if (resolved.kind === 'not_found') {
        ctx.logger.warn({ album: album.titleGuess, pinned: data.pinnedMbid ?? data.pinnedReleaseGroup }, 'identify: pinned id not found');
        return { outcome: 'not_found', message: resolved.message };
      }
      if (resolved.kind === 'release_group') {
        ctx.logger.info({ album: album.titleGuess, releaseGroup: resolved.releaseGroup.mbid, releases: resolved.choices.length }, 'identify: pinned id is a release group');
        return {
          outcome: 'release_group',
          message: data.pinnedReleaseGroup
            ? 'That is a release group, not a release. Pick one of its releases:'
            : 'No MusicBrainz release has this ID. It is a release group — pick one of its releases:',
          detail: { releaseGroup: resolved.releaseGroup, choices: resolved.choices, moreChoices: resolved.moreChoices },
        };
      }
      take(resolved.release, 'user_mbid');
    } else if (data.pinnedDiscogs) {
      let releaseId: number | undefined = data.pinnedDiscogs.id;
      if (data.pinnedDiscogs.kind === 'master') {
        const master = await discogsMaster(ctx, p, data.pinnedDiscogs.id);
        releaseId = master.mainReleaseId;
        if (!releaseId) {
          ctx.logger.warn({ album: album.titleGuess, masterId: data.pinnedDiscogs.id }, 'identify: pinned master has no main release');
          return { outcome: 'not_found', message: 'This Discogs master names no main release. Paste one of its release pages instead.' };
        }
      }
      take(await discogsRelease(ctx, p, releaseId), 'user_discogs');
    } else if (embedded.albumMbid) {
      // IDN-1a fast path: the tags name the release. A stale id (404) falls
      // back to the search cascade instead of failing the job; a weak or
      // edition-mismatched hit keeps its candidate and searches as well.
      const mbid = embedded.albumMbid;
      try {
        const r = await mbRelease(ctx, p, mbid);
        const distance = scoreCandidates(local, [toScorable(r)])[0]?.distance ?? 1;
        const outcome = fastPathOutcome(distance, r.tracks?.length ?? 0, local.tracks.length);
        fastPathWeak = outcome === 'weak';
        ctx.logger.info({ album: album.titleGuess, mbid, outcome, distance }, 'identify: fast path');
        take(r, 'mbid');
      } catch (err) {
        if ((err as { status?: number }).status !== 404) throw err;
        ctx.logger.warn({ album: album.titleGuess, mbid }, 'identify: embedded MBID not found, falling back to search');
      }
    }

    // MusicBrainz cascade: when nothing was found or the fast path was weak.
    const needMb = fetched.length === 0 || fastPathWeak;
    if (!pinned && needMb && album.titleGuess) {
      // Cascade: exact artist phrase often misses (credit variations), so a
      // title-only pass follows and the scorer judges artist distance.
      let found = album.artistGuess ? await mbSearch(ctx, p, {
        albumTitle: album.titleGuess,
        artistName: album.artistGuess,
        ...(embedded.barcode ? { barcode: embedded.barcode } : {}),
      }) : [];
      if (found.length === 0) {
        found = await mbSearch(ctx, p, { albumTitle: album.titleGuess as string });
      }
      // Fetch full tracklists for the top few candidates whose track counts
      // are not impossible (spec §10.3 budget: cap lookups per album; the
      // fast-path lookup already spent one).
      const budget = fastPathWeak ? MAX_LOOKUPS_PER_ALBUM - 1 : MAX_LOOKUPS_PER_ALBUM;
      const plausible = found
        .filter((c) => c.release.id !== embedded.albumMbid)
        .filter((c) => !c.release.tracks?.length || Math.abs(c.release.tracks.length - tracks.length) <= 5)
        .slice(0, budget);
      for (const cand of plausible) {
        take(await mbRelease(ctx, p, cand.release.id), 'mb_search');
      }
    }
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (pinned && status === 404) {
      ctx.logger.warn({ album: album.titleGuess, pinned: data.pinnedMbid ?? data.pinnedDiscogs }, 'identify: pinned id not found');
      // bad user input: leave the album state untouched and say so
      return {
        outcome: 'not_found',
        message: data.pinnedDiscogs
          ? `This ID does not exist on Discogs (${data.pinnedDiscogs.kind} ${data.pinnedDiscogs.id}).`
          : 'This ID does not exist on MusicBrainz.',
      };
    }
    ctx.logger.warn({ album: album.titleGuess, err: (err as Error).message }, 'identify: provider error');
    throw err; // pg-boss retry with backoff
  }

  // IDN-1c: Discogs when MB found nothing or nothing strong; MB candidates
  // are still decided below.
  if (!pinned) {
    const mbBest = fetched.length ? scoreCandidates(local, fetched.map(toScorable))[0] : undefined;
    if (!mbBest || mbBest.distance > MATCHING_THRESHOLDS.strong) await discogsPass();
  }

  if (fetched.length === 0) {
    if (pinned) return { outcome: 'failed', message: 'That release could not be compared with your files (its tracklist is too large).' };
    return giveUp(noTags ? 'no_tags' : 'no_candidates');
  }

  // Score (IDN-2).
  const scored = scoreCandidates(local, fetched.map(toScorable));

  // Persist canonical entities + candidates.
  const releaseDbIds = new Map<string, string>();
  for (const r of fetched) {
    releaseDbIds.set(r.id, (await persistFetched(ctx, r)).releaseId);
  }
  // Every row is built, evidence included, before anything is written: a
  // builder that throws (an alignment that does not fit the tracklists, a
  // coverage that is not a number) leaves the old candidates and album
  // evidence as they were.
  const fetchedRelease = new Map(fetched.map((r) => [r.id, r]));
  const rows = scored.flatMap((s) => {
    const relDb = releaseDbIds.get(s.id);
    if (!relDb) return [];
    const source: CandidateSource = sourceOf.get(s.id) ?? (s.source === 'discogs' ? 'discogs_search' : 'mb_search');
    const coverage = data.acoustidCoverage?.[s.id];
    if (coverage !== undefined && !Number.isFinite(coverage)) {
      throw new RangeError(`identify: AcoustID coverage for ${s.id} is not a finite number (${coverage})`);
    }
    return [{
      releaseId: relDb,
      distance: s.distance.toFixed(4),
      breakdown: JSON.stringify(s.breakdown),
      source,
      evidence: JSON.stringify(buildCandidateEvidence(remoteInputOf(fetchedRelease.get(s.id)!, null), s, local.tracks.length)),
      acoustidCoverage: coverage !== undefined ? coverage.toFixed(4) : null,
    }];
  });
  // Replace the candidates and the album evidence together: a crash midway
  // must not leave half a candidate list beside the old album evidence.
  // A linked app's suggestions (source mc:<link>, worker › mcLanding.ts) are
  // its own: a re-identification leaves them; revoking the link removes them.
  await ctx.sql.begin(async (tx) => {
    // the album's evidence lock: an evidence rebuild never interleaves with this
    await tx`select pg_advisory_xact_lock(hashtextextended(${albumEvidenceLock(album.id)}, 0))`;
    // The identify time again, with the candidates it now stands for: a
    // decision pinned to the time read while this run was still searching
    // (from the old candidates) no longer matches and is skipped. The album
    // row before the candidate rows, the order a release relink takes them in.
    await tx`update local_albums set last_identify_at = now() where id = ${album.id}`;
    await tx`delete from match_candidates where local_album_id = ${album.id} and source not like 'mc:%'`;
    if (rows.length > 0) {
      await tx`
        insert into match_candidates (local_album_id, release_id, distance, breakdown, source, evidence, acoustid_coverage)
        select ${album.id}::uuid, t.release_id, t.distance, t.breakdown::jsonb, t.source, t.evidence::jsonb, t.coverage
          from unnest(
            ${rows.map((r) => r.releaseId)}::uuid[],
            ${rows.map((r) => r.distance)}::numeric[],
            ${rows.map((r) => r.breakdown)}::text[],
            ${rows.map((r) => r.source)}::text[],
            ${rows.map((r) => r.evidence)}::text[],
            ${rows.map((r) => r.acoustidCoverage)}::numeric[]
          ) with ordinality as t(release_id, distance, breakdown, source, evidence, coverage, n)
         order by t.n`;
    }
    await upsertAlbumEvidence(tx, album.id, albumEvidence);
  });

  const goLive = async (
    releaseDb: string, status: 'auto' | 'confirmed', decidedBy: 'system' | 'user',
    distance: number, reason: string, source: CandidateSource | null,
  ): Promise<IdentifyOutcome> => {
    // One live match per album: a re-identification (manual entry, or a
    // fingerprint-backed run on an album the sweep matched meanwhile)
    // supersedes the previous decision instead of tripping the unique index.
    // The accept runs in its own transaction under the album row lock every
    // accept takes, so it cannot race another accept. The evidence lock taken
    // for the candidate replace above is already released by now, so an
    // evidence rebuild may run in between; that is fine, the accept reads
    // nothing it wrote. The earlier decision keeps its reason: it says why
    // that one was made. Identification decides whatever state the album is in.
    const res = await ctx.sql.begin((tx) => acceptInTx(tx, {
      libraryId: album.libraryId, albumId: album.id, releaseId: releaseDb, distance, source, reason,
      status, decidedBy, decidedKind: decidedBy === 'user' ? 'user' : 'system',
      decidedByUserId: decidedBy === 'user' ? data.requestedByUserId ?? null : null,
      fromStates: null,
    }));
    // The album or the release went away while it was being identified:
    // fail the job, as the insert's foreign key did before.
    if (!res.ok) throw new Error(`identify: could not record the match (${res.reason === 'gone' ? 'album no longer stored' : 'release no longer stored'})`);
    // Library care: incomplete against the new release, a duplicate of another copy.
    // Identity only: the quality flags read the files, which did not change.
    await albumsChanged(ctx, album.libraryId, [album.id], { queue: false });
    await notifyQueueChanged(ctx, album.libraryId, album.id, 'matched');
    // ENR-1: bridge + enrich the release of record
    await ctx.boss.send('enrich.release', { releaseId: releaseDb }, { singletonKey: `enrich:${releaseDb}` });
    // 0026: link local tracks to canonical tracks
    try {
      await linkAlbumTracks(ctx, album.id, { releaseId: releaseDb });
    } catch (err) {
      ctx.logger.warn({ err, localAlbumId: album.id }, 'identify: track linking failed');
    }
    const rel = fetched.find((r) => releaseDbIds.get(r.id) === releaseDb);
    const label = rel ? [rel.title, rel.year, rel.country].filter(Boolean).join(' · ') : null;
    return {
      outcome: 'matched',
      message: label ? `Matched to ${label}.` : 'Matched.',
      ...(rel ? { detail: { releaseTitle: rel.title } } : {}),
    };
  };

  // IDN-6: a pinned entry is the owner's decision — match it outright, with
  // the computed distance kept for provenance.
  if (pinned) {
    const top = scored[0];
    const topDb = top ? releaseDbIds.get(top.id) : undefined;
    if (!top || !topDb) return { outcome: 'failed', message: 'That release could not be compared with your files.' };
    return goLive(topDb, 'confirmed', 'user', top.distance,
      data.pinnedMbid ? 'manual MBID entry' : 'manual Discogs entry',
      data.pinnedMbid ? 'user_mbid' : 'user_discogs');
  }

  // IDN-5: accept on fingerprint evidence before the tag-based decision.
  const viaFingerprint = scored
    .filter((s) => sourceOf.get(s.id) === 'acoustid' && acceptedByFingerprint(s))
    .sort((a, b) => (data.acoustidCoverage?.[b.id] ?? 0) - (data.acoustidCoverage?.[a.id] ?? 0) || a.distance - b.distance)[0];
  const viaFingerprintDb = viaFingerprint ? releaseDbIds.get(viaFingerprint.id) : undefined;
  if (viaFingerprint && viaFingerprintDb) {
    const cov = Math.round((data.acoustidCoverage?.[viaFingerprint.id] ?? 0) * 100);
    ctx.logger.info({ album: album.titleGuess, coverage: cov, distance: viaFingerprint.distance }, 'identify: acoustid auto-accept');
    return goLive(viaFingerprintDb, 'auto', 'system', viaFingerprint.distance,
      `acoustid auto-accept: ${cov}% of tracks fingerprint-matched, ${viaFingerprint.tracks?.length ?? 0} vs ${local.tracks.length} tracks (distance ${viaFingerprint.distance.toFixed(4)})`,
      'acoustid');
  }

  // Decide (IDN-3): the same rule the drop pool calls confident (decideAuto).
  const decision = decideAuto(scored, local.tracks.length, fetched, tracks.map((t) => t.discNo));
  if (decision.kind === 'accept') {
    const db = releaseDbIds.get(decision.candidate.id);
    if (db) {
      if (decision.strong) ctx.logger.info({ album: album.titleGuess, source: decision.candidate.source, distance: decision.candidate.distance }, 'identify: auto-accept');
      return goLive(db, 'auto', 'system', decision.candidate.distance, decision.reason, sourceOf.get(decision.candidate.id) ?? null);
    }
  }
  if (decision.kind === 'weak') return giveUp('weak_candidates');
  // held, or a pick whose release was not persisted: the owner reviews it
  if (decision.kind === 'review' && decision.held) ctx.logger.info({ album: album.titleGuess, ...decision.held }, 'identify: top candidate held for review');
  const held = await giveUp('ambiguous');
  // Review matches › Auto-accept: the owner's rules get the album the
  // moment it lands in review (no-op while they are off).
  const byRules = await acceptByRules(ctx, album.libraryId, { albumIds: [album.id], requireEnabled: true });
  const took = byRules.acceptedAlbums[0];
  if (took) {
    const rel = fetched.find((r) => releaseDbIds.get(r.id) === took.releaseId);
    const label = rel ? [rel.title, rel.year, rel.country].filter(Boolean).join(' · ') : null;
    return { outcome: 'matched', message: label ? `Matched to ${label} by your auto-accept rules.` : 'Matched by your auto-accept rules.' };
  }
  return held;
}

type Scored = ReturnType<typeof scoreCandidates>[number];

export type AutoDecision =
  /** strong: within the strong distance, track parity, no close rival */
  | { kind: 'accept'; candidate: Scored; reason: string; strong: boolean }
  /** in the review band: the owner decides (or their auto-accept rules) */
  | { kind: 'review'; held?: { distance: number; reds: number; mediaCount: number; localDiscs: number } }
  /** nothing close enough */
  | { kind: 'weak' };

/**
 * identify's own auto-accept rule (IDN-3), on scored candidates: what the
 * matcher takes without the owner. The drop pool's "confident" is exactly
 * this (then the owner's auto-accept rules), never a threshold of its own.
 * The rule itself is identifyDecision (lib/identifyDecision.ts), which the
 * regression reports replay; this adds the reason each accept records.
 */
export function decideAuto(scored: Scored[], localTrackCount: number, fetched: readonly CanonicalRelease[], localDiscNos: ReadonlyArray<number | null>): AutoDecision {
  const fetchedById = new Map(fetched.map((r) => [r.id, r]));
  const mediaOf = (id: string): number => { const rel = fetchedById.get(id); return rel ? mediumCountOf(rel) ?? 0 : 0; };
  const discNos = localDiscNos.filter((d): d is number => d != null);
  const discsKnown = discNos.length > 0;
  const localDiscs = discsKnown ? new Set(discNos).size : 0;
  const decision = identifyDecision(scored.map((s) => ({
    id: s.id, distance: s.distance, breakdown: s.breakdown as Record<string, unknown>, trackCount: s.tracks?.length ?? 0, mediumCount: mediaOf(s.id),
  })), { trackCount: localTrackCount, discsKnown, localDiscs });
  if ('id' in decision) {
    const candidate = scored.find((s) => s.id === decision.id)!;
    const cc = chipCounts(candidate.breakdown);
    const d = candidate.distance.toFixed(4);
    const reason = decision.kind === 'strong' ? `auto-accept: distance ${d} (${candidate.source})`
      : decision.kind === 'chip_rule' ? `chip-rule auto-accept: ${cc.greens} green, ${cc.yellows} yellow, 0 red (distance ${d})`
      : `first-candidate auto-accept: distance ${d} (${cc.greens} green, ${cc.yellows} yellow, 0 red)`;
    return { kind: 'accept', candidate, reason, strong: decision.kind === 'strong' };
  }
  if (decision.kind === 'held') {
    const best = scored[0]!;
    return { kind: 'review', held: { distance: best.distance, reds: chipCounts(best.breakdown).reds, mediaCount: mediaOf(best.id), localDiscs } };
  }
  return { kind: 'weak' };
}
