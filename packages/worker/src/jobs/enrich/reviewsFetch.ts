/**
 * reviews.fetch (spec REV-1/REV-2): gather external reviews, community
 * ratings and link-outs for ONE release group — the one the owner just
 * opened. Never swept across the library: the album page enqueues it on first
 * view, weekly afterwards, and on demand. Every provider call goes through
 * the shared pacer so this never competes with the identify sweep for the
 * MusicBrainz budget; each source degrades independently ("no reviews from
 * X"), only rate-limit errors abort the job so pg-boss retries later.
 */
import { eq } from 'drizzle-orm';
import { releaseGroups } from '@tagave/db';
import { resolveReviewLinks, type ExternalReview, type ReleaseGroupIdentity } from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';
import {
  critiqueBrainzCall, discogsCall, getProviders, libraryProviderSettings, mbCall, wikidataCall, wikipediaCall,
  type Providers,
} from '../../lib/providers.js';
import { cached, cacheKey, TTLs } from '../../lib/providerCache.js';
import { isRateLimitError } from '../../lib/pacer.js';

export interface ReviewsFetchJobData {
  releaseGroupId: string;
  /** ignore the weekly TTL (owner pressed Refresh) */
  force?: boolean;
  /** revalidate only the Discogs community rating (6 h rule, spec §10.2.5) */
  only?: 'discogs';
}

const REVIEWS_TTL_MS = 7 * 24 * 3600 * 1000;
const bg = { priority: 'background' as const };

/** 0–100 from a provider's own scale; null when there is no rating. */
export function ratingNormalized(raw: number | null | undefined, scale: number | null | undefined): number | null {
  if (raw == null || !scale || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, Math.round((raw / scale) * 100)));
}

/** release_groups.artist_credit is jsonb: string[] | string | null. */
export function artistCreditString(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean).join(', ');
  if (typeof value === 'string') return value;
  return '';
}

/** text columns reject NUL; providers occasionally ship it. */
const clean = (s: string | null | undefined): string | null => (s == null ? null : s.replace(/\u0000/g, '')) || null;

type ReviewRow = ExternalReview & { language?: string | undefined };

async function upsertExternalReview(ctx: WorkerContext, rgId: string, r: ReviewRow): Promise<void> {
  await ctx.sql`
    insert into external_reviews (
      release_group_id, source, source_id, url, author, title, body_text, excerpt,
      rating_raw, rating_scale, rating_normalized, license, language, published_at, fetched_at
    ) values (
      ${rgId}, ${r.source}, ${r.sourceId ?? null}, ${r.url ?? null}, ${clean(r.author)}, ${clean(r.title)},
      ${clean(r.bodyText)}, ${clean(r.excerpt)}, ${r.ratingRaw ?? null}, ${r.ratingScale ?? null},
      ${ratingNormalized(r.ratingRaw, r.ratingScale)}, ${r.license ?? 'unspecified'}, ${r.language ?? null},
      ${r.publishedAt ?? null}, now()
    )
    on conflict (release_group_id, source, coalesce(source_id, '')) do update set
      url = excluded.url, author = excluded.author, title = excluded.title,
      body_text = excluded.body_text, excerpt = excluded.excerpt,
      rating_raw = excluded.rating_raw, rating_scale = excluded.rating_scale,
      rating_normalized = excluded.rating_normalized, license = excluded.license,
      language = excluded.language, published_at = excluded.published_at, fetched_at = now()`;
}

/** Which Discogs release stands for this group: the owner's copy first, any edition otherwise. */
async function discogsReleaseIdFor(ctx: WorkerContext, rg: { id: string; discogsReleaseId: number | null }): Promise<number | null> {
  if (rg.discogsReleaseId) return rg.discogsReleaseId;
  const own = await ctx.sql`
    select r.discogs_release_id as id from local_albums la
    join releases r on r.id = la.release_id
    where la.release_group_id = ${rg.id} and r.discogs_release_id is not null
    limit 1` as unknown as Array<{ id: number }>;
  if (own[0]?.id) return own[0].id;
  const any = await ctx.sql`
    select discogs_release_id as id from releases
    where release_group_id = ${rg.id} and discogs_release_id is not null
    order by fetched_at desc nulls last limit 1` as unknown as Array<{ id: number }>;
  return any[0]?.id ?? null;
}

async function fetchDiscogsRating(ctx: WorkerContext, p: Providers, rg: { id: string; discogsReleaseId: number | null }): Promise<boolean> {
  const releaseId = await discogsReleaseIdFor(ctx, rg);
  if (!releaseId) return false;
  // Deliberately NOT cached: the community rating is the one Discogs field
  // with a 6 h display limit (spec §10.2.5); provider_cache strips it anyway.
  const rating = await discogsCall(ctx, p, () => p.discogs.getCommunityRating(String(releaseId), bg));
  if (!rating) return false;
  await upsertExternalReview(ctx, rg.id, {
    source: 'discogs',
    sourceId: String(releaseId),
    url: `https://www.discogs.com/release/${releaseId}`,
    title: 'Discogs community rating',
    excerpt: `${rating.count} ratings`,
    ratingRaw: rating.average,
    ratingScale: 5,
    license: 'Discogs API Terms — "Data provided by Discogs"; refreshed within 6 hours',
  });
  return true;
}

export async function reviewsFetchJob(ctx: WorkerContext, data: ReviewsFetchJobData): Promise<void> {
  const rgRows = await ctx.db.select().from(releaseGroups).where(eq(releaseGroups.id, data.releaseGroupId)).limit(1);
  const rg = rgRows[0];
  if (!rg) {
    ctx.logger.warn({ releaseGroupId: data.releaseGroupId }, 'reviews.fetch: release group not found');
    return;
  }

  if (data.only !== 'discogs' && !data.force && rg.reviewsFetchedAt && Date.now() - rg.reviewsFetchedAt.getTime() < REVIEWS_TTL_MS) {
    ctx.logger.debug({ releaseGroupId: rg.id }, 'reviews.fetch: fresh, skipping');
    return;
  }

  // Provider settings come from the library that owns an album in this group.
  const libRow = await ctx.sql`
    select library_id from local_albums where release_group_id = ${rg.id} limit 1` as unknown as Array<{ library_id: string }>;
  const libraryId = libRow[0]?.library_id ?? ((await ctx.sql`select id from libraries limit 1` as unknown as Array<{ id: string }>)[0]?.id);
  if (!libraryId) return;
  let p: Providers;
  try {
    p = getProviders(await libraryProviderSettings(ctx, libraryId));
  } catch (err) {
    ctx.logger.warn({ releaseGroupId: rg.id, err: (err as Error).message }, 'reviews.fetch: providers unavailable');
    return;
  }

  const outcome: Record<string, number | string> = {};
  const step = async (name: string, fn: () => Promise<number | string | boolean>) => {
    try {
      const r = await fn();
      outcome[name] = typeof r === 'boolean' ? (r ? 1 : 0) : r;
    } catch (err) {
      if (isRateLimitError(err)) throw err; // pg-boss retries; the pacer already opened the cooldown
      outcome[name] = `error: ${(err as Error).message.slice(0, 120)}`;
      ctx.logger.warn({ releaseGroupId: rg.id, source: name, err: (err as Error).message }, 'reviews.fetch: source failed');
    }
  };

  if (data.only === 'discogs') {
    await step('discogs', () => fetchDiscogsRating(ctx, p, rg));
    ctx.logger.info({ releaseGroupId: rg.id, ...outcome }, 'reviews.fetch: discogs revalidated');
    return;
  }

  let identity: ReleaseGroupIdentity | null = null;
  let mbUrlRels: Array<{ type: string; url: string }> = [];

  if (rg.mbid) {
    const mbid = rg.mbid;

    await step('critiquebrainz', async () => {
      const reviews = await cached(ctx.sql, 'critiquebrainz', cacheKey('rg', mbid), TTLs.critiquebrainz,
        () => critiqueBrainzCall(ctx, () => p.critiquebrainz.getReviewsForReleaseGroup(mbid, bg)));
      for (const r of reviews) {
        await upsertExternalReview(ctx, rg.id, { ...r, ...(r.publishedAt ? { publishedAt: new Date(r.publishedAt) } : {}) });
      }
      return reviews.length;
    });

    await step('musicbrainz', async () => {
      const rating = await cached(ctx.sql, 'musicbrainz', cacheKey('rg-rating', mbid), TTLs.mbRating,
        () => mbCall(ctx, () => p.mb.getReleaseGroupRating(mbid, bg)));
      if (rating.value == null || !rating.votes) return 0;
      await upsertExternalReview(ctx, rg.id, {
        source: 'musicbrainz',
        sourceId: mbid,
        url: `https://musicbrainz.org/release-group/${mbid}`,
        title: 'MusicBrainz community rating',
        excerpt: `${rating.votes} votes`,
        ratingRaw: rating.value,
        ratingScale: 5,
        license: 'CC BY-NC-SA 3.0',
      });
      return 1;
    });

    await step('mb-urls', async () => {
      // same key enrichRelease uses, so an enriched album costs no MB call here
      mbUrlRels = await cached(ctx.sql, 'musicbrainz', cacheKey('rg-urls', mbid), TTLs.mbRelease,
        () => mbCall(ctx, () => p.mb.getReleaseGroupUrlRelations(mbid, bg)));
      return mbUrlRels.length;
    });

    await step('wikidata', async () => {
      identity = await cached(ctx.sql, 'wikidata', cacheKey('rg-identity', mbid), TTLs.wikidata,
        () => wikidataCall(ctx, () => p.wikidata.findReleaseGroupIdentity(mbid)));
      if (!identity) return 0;
      await ctx.sql`
        insert into external_ids (provider, external_id, entity_type, entity_id, url, confidence, source)
        values ('wikidata', ${identity.qid}, 'release_group', ${rg.id}, ${'https://www.wikidata.org/wiki/' + identity.qid}, '1.0000', 'wikidata')
        on conflict do nothing`;
      if (identity.enwikiTitle) {
        await ctx.sql`
          insert into external_ids (provider, external_id, entity_type, entity_id, url, confidence, source)
          values ('wikipedia', ${identity.enwikiTitle}, 'release_group', ${rg.id},
                  ${'https://en.wikipedia.org/wiki/' + encodeURIComponent(identity.enwikiTitle)}, '1.0000', 'wikidata')
          on conflict do nothing`;
      }
      return identity.qid;
    });

    const enwikiTitle = identity ? (identity as ReleaseGroupIdentity).enwikiTitle : undefined;
    if (enwikiTitle) {
      await step('wikipedia', async () => {
        const section = await cached(ctx.sql, 'wikipedia', cacheKey('reception', enwikiTitle), TTLs.wikipedia,
          () => wikipediaCall(ctx, () => p.wikipedia.getReceptionSection(enwikiTitle)));
        if (!section) return 0;
        await upsertExternalReview(ctx, rg.id, {
          source: 'wikipedia',
          sourceId: enwikiTitle,
          url: section.url,
          title: section.sectionTitle,
          bodyText: section.text,
          excerpt: section.text.length > 280 ? `${section.text.slice(0, 280)}…` : section.text,
          license: 'CC BY-SA 4.0',
          language: 'en',
        });
        return 1;
      });
    }
  }

  await step('discogs', () => fetchDiscogsRating(ctx, p, rg));

  await step('links', async () => {
    const id = identity as ReleaseGroupIdentity | null;
    const links = resolveReviewLinks({
      title: rg.title,
      artist: artistCreditString(rg.artistCredit),
      identity: id ? { metacriticId: id.metacriticId, allmusicId: id.allmusicId, rymId: id.rymId, enwikiTitle: id.enwikiTitle } : null,
      mbUrlRelations: mbUrlRels,
    });
    await ctx.sql`delete from review_links where release_group_id = ${rg.id}`;
    for (const l of links) {
      await ctx.sql`
        insert into review_links (release_group_id, source, url, discovered_via, resolved_at)
        values (${rg.id}, ${l.source}, ${l.url.slice(0, 2048)}, ${l.discoveredVia}, now())
        on conflict (release_group_id, source, url) do update set discovered_via = excluded.discovered_via, resolved_at = now()`;
    }
    return links.length;
  });

  await ctx.db.update(releaseGroups).set({ reviewsFetchedAt: new Date() }).where(eq(releaseGroups.id, rg.id));
  ctx.logger.info({ releaseGroupId: rg.id, mbid: rg.mbid, ...outcome }, 'reviews.fetch: done');
}
