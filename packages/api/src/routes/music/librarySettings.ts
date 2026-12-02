import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, asc, sql } from 'drizzle-orm';
import { libraries, albumLiveSql, trackLiveSql } from '@tagave/db';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import { sealSecret, computeHint, normalizeGenreMap, normalizeFollowRules, effectiveGenres } from '@tagave/core';
import {
  librarySchema,
  librarySettingsViewSchema,
  patchLibrarySettingsSchema,
} from '@tagave/shared/library';
import { callerCan, requirePermission } from '../../permissions/guard.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { tagSettingsOf } from '../../lib/tagSettings.js';

/** Library settings only an owner (system.manage) may change. */
const SYSTEM_SETTING_KEYS = ['contactString', 'discogsToken', 'acoustidKey', 'onboardingCompletedAt', 'setupChecklistDismissedAt'] as const;

/**
 * The settings blob as GET /libraries lists it. Libraries are shared, so a
 * listener or editor sees this list too: they get none of the install's
 * settings (each section reads its own route). The owner gets them without
 * the sealed secrets (passwords, tokens, keys, the player's admin login),
 * which never need to reach a browser; the hints stay.
 */
const SECRET_SETTING = /(password|token|secret|apikey|key)$/i;
export function listedSettings(settings: Record<string, unknown>, manages: boolean): Record<string, unknown> {
  if (!manages) return {};
  return Object.fromEntries(Object.entries(settings).filter(([k]) => !SECRET_SETTING.test(k)));
}

/**
 * Build the library settings view. Owner-only hints and contact string are
 * masked to null when the caller lacks system.manage (B-25).
 */
export function formatLibrarySettingsView(settings: Record<string, unknown>, system: boolean) {
  const contactString = (settings['contactString'] as string | null | undefined) ?? null;
  const discogsTokenHint = (settings['discogsTokenHint'] as string | null | undefined) ?? null;
  const acoustidKeyHint = (settings['acoustidKeyHint'] as string | null | undefined) ?? null;
  const fingerprintingEnabled = settings['fingerprintingEnabled'] === true;
  const onboardingCompletedAt = (settings['onboardingCompletedAt'] as string | null | undefined) ?? null;
  const setupChecklistDismissedAt = (settings['setupChecklistDismissedAt'] as string | null | undefined) ?? null;
  const genreMap = normalizeGenreMap(settings['genreMap'] ?? null);
  const lintRulesRaw = settings['lintRules'] ?? null;
  const lintRules = lintRulesRaw ?? {
    inconsistentAlbumFields: true,
    missingMbIds: true,
    trackNumberIssues: true,
    titleCaseAnomalies: true,
    emptyRequiredFields: true,
    discNumberGaps: true,
    noEmbeddedArt: true,
  };
  const discographyRefreshEnabled = (settings['discographyRefreshEnabled'] as boolean | undefined) ?? false;
  const followRulesRaw = settings['followRules'] ?? null;
  let followRules;
  try {
    followRules = normalizeFollowRules(followRulesRaw);
  } catch {
    throw new ApiError(400, 'Bad Request', 'Invalid follow rules configuration');
  }

  return librarySettingsViewSchema.parse({
    contactString: system ? contactString : null,
    discogsTokenSet: discogsTokenHint !== null,
    discogsTokenHint: system ? discogsTokenHint : null,
    acoustidKeySet: acoustidKeyHint !== null,
    acoustidKeyHint: system ? acoustidKeyHint : null,
    fingerprintingEnabled,
    onboardingCompletedAt,
    setupChecklistDismissedAt,
    genreMap,
    lintRules,
    discographyRefreshEnabled,
    followRules,
    ...tagSettingsOf(settings),
  });
}

export async function createLibrarySettingsRoutes(fastify: FastifyInstance) {
  // Get library settings (spec PLT-4)
  fastify.get('/:libraryId/settings', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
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

    const libSettings = lib[0];
    const settings = (typeof libSettings?.settings === 'string'
      ? JSON.parse(libSettings.settings)
      : (libSettings?.settings ?? {})) as Record<string, unknown>;

    // The provider keys' hints and the contact address are for whoever
    // manages the install; everyone else reads the library's own settings.
    const system = callerCan(request, 'system.manage');
    reply.status(200).send(formatLibrarySettingsView(settings, system));
  });

  // Update library settings (spec PLT-4)
  fastify.patch('/:libraryId/settings', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
    const body = patchLibrarySettingsSchema.parse(request.body);
    // The route needs library.edit (tag preferences, genre mapping, follow
    // rules); provider keys, the contact address and onboarding are the
    // install's (Settings › Integrations, first run).
    if (SYSTEM_SETTING_KEYS.some((k) => body[k] !== undefined)) requirePermission(request, 'system.manage');

    const db = getDb();
    const rawSql = getSql();
    const appSecret = process.env.APP_SECRET;

    // Build atomic JSONB patch and key removals (B-27) so concurrent writers
    // to unrelated settings keys (updates, player, folderLinks, naming) cannot clobber each other.
    const patch: Record<string, unknown> = {};
    const removeKeys: string[] = [];

    if (body.contactString !== undefined) {
      patch.contactString = body.contactString;
    }

    // Seal credentials before storing (PLT-5)
    if (body.discogsToken !== undefined) {
      if (body.discogsToken === null) {
        removeKeys.push('discogsToken', 'discogsTokenHint');
      } else {
        // Compute hint from plaintext before sealing
        patch.discogsTokenHint = computeHint(body.discogsToken);
        patch.discogsToken = appSecret ? sealSecret(body.discogsToken, appSecret) : body.discogsToken;
      }
    }

    if (body.acoustidKey !== undefined) {
      if (body.acoustidKey === null) {
        removeKeys.push('acoustidKey', 'acoustidKeyHint');
      } else {
        // Compute hint from plaintext before sealing
        patch.acoustidKeyHint = computeHint(body.acoustidKey);
        patch.acoustidKey = appSecret ? sealSecret(body.acoustidKey, appSecret) : body.acoustidKey;
      }
    }

    if (body.onboardingCompletedAt !== undefined) {
      patch.onboardingCompletedAt = body.onboardingCompletedAt;
    }

    if (body.setupChecklistDismissedAt !== undefined) {
      patch.setupChecklistDismissedAt = body.setupChecklistDismissedAt;
    }

    if (body.genreMap !== undefined) {
      patch.genreMap = normalizeGenreMap(body.genreMap);
    }

    if (body.lintRules !== undefined) {
      patch.lintRules = body.lintRules;
    }

    if (body.discographyRefreshEnabled !== undefined) {
      patch.discographyRefreshEnabled = body.discographyRefreshEnabled;
    }

    if (body.followRules !== undefined) {
      try {
        patch.followRules = normalizeFollowRules(body.followRules);
      } catch (err) {
        throw new ApiError(400, 'Bad Request', (err as Error).message);
      }
    }

    // Tag writes (M2): master switch + default policy; the schema already
    // validated the policy shape. The worker re-reads the switch per file.
    if (body.tagWritesEnabled !== undefined) {
      patch.tagWritesEnabled = body.tagWritesEnabled;
    }
    if (body.tagPolicy !== undefined) {
      patch.tagPolicy = body.tagPolicy;
    }
    // IDN-5 opt-in; the fingerprint sweep on the worker re-reads it every run
    if (body.fingerprintingEnabled !== undefined) {
      patch.fingerprintingEnabled = body.fingerprintingEnabled;
    }

    const rows = removeKeys.length > 0
      ? await rawSql<Array<{ settings: Record<string, unknown> | string | null }>>`
          update libraries
             set settings = (coalesce(settings, '{}'::jsonb) - ${removeKeys}::text[])
                            || ${JSON.stringify(patch)}::text::jsonb
           where id = ${libraryId}
          returning settings`
      : await rawSql<Array<{ settings: Record<string, unknown> | string | null }>>`
          update libraries
             set settings = coalesce(settings, '{}'::jsonb)
                            || ${JSON.stringify(patch)}::text::jsonb
           where id = ${libraryId}
          returning settings`;

    if (rows.length === 0) {
      throw new ApiError(404, 'Not Found', 'Library not found');
    }

    const updatedRaw = rows[0]?.settings;
    const mergedSettings = (typeof updatedRaw === 'string' ? JSON.parse(updatedRaw) : (updatedRaw ?? {})) as Record<string, unknown>;

    // A new AcoustID key lifts the park the worker set when the old one was
    // rejected, and the albums it could not ask get their turn again.
    if (typeof body.acoustidKey === 'string' && body.acoustidKey.length > 0) {
      await db.execute(sql`
        update provider_state set circuit_open_until = null, last_error = null
        where provider = 'acoustid' and circuit_open_until > now()`);
      await db.execute(sql`
        update local_albums set acoustid_result = null
        where library_id = ${libraryId} and acoustid_result = 'bad_key'`);
    }

    // Mask owner-only fields when caller lacks system.manage, matching GET (B-25).
    const system = callerCan(request, 'system.manage');
    reply.status(200).send(formatLibrarySettingsView(mergedSettings, system));
  });

  // Get genre preview for library (spec XO-310 §6)
  fastify.get('/:libraryId/genres/preview', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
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

    // Get the genre map (default if not set)
    const libSettings = lib[0];
    const settings = typeof libSettings?.settings === 'string'
      ? JSON.parse(libSettings.settings)
      : (libSettings?.settings ?? {});
    const genreMapRaw = (settings as Record<string, any>)['genreMap'] ?? null;
    const map = normalizeGenreMap(genreMapRaw);

    // Fetch top 200 raw tags from release groups of this library's local_albums
    const tagRows = await db.execute(sql`
      select et.tag, et.kind, et.source, et.weight
      from entity_tags et
      where et.entity_type = 'release_group'
        and et.entity_id in (
          select distinct release_group_id from local_albums where library_id = ${libraryId} and release_group_id is not null
        )
      order by et.weight desc nulls last, et.tag asc
      limit 200
    `) as unknown as Array<{ tag: string; kind: string; source: string; weight: number | null }>;

    // Compute mappedTo for each tag by running effectiveGenres on a single tag
    const tags = tagRows.map((row) => {
      const rawTag = {
        tag: row.tag,
        kind: row.kind as 'genre' | 'style' | 'tag',
        source: row.source,
        weight: row.weight ? Number(row.weight) : null,
      };
      const effective = effectiveGenres([rawTag], map);
      const mappedTo = effective.genres.length > 0 ? effective.genres[0] : (effective.styles.length > 0 ? effective.styles[0] : null);

      return {
        tag: row.tag,
        kind: row.kind,
        source: row.source,
        count: 1, // Count of occurrences in the result set
        mappedTo,
      };
    });

    // Build histogram of effective genres across all local_albums with release groups
    // Fetch all tags for all release groups in this library (cap at ~20k rows as per spec)
    const histogramRows = await db.execute(sql`
      select et.tag, et.kind, et.source, et.weight, la.id as album_id
      from entity_tags et
      join (
        select distinct release_group_id, id from local_albums where library_id = ${libraryId} and release_group_id is not null
      ) la on la.release_group_id = et.entity_id
      where et.entity_type = 'release_group'
      limit 20000
    `) as unknown as Array<{ tag: string; kind: string; source: string; weight: number | null; album_id: string }>;

    // Group tags by album ID
    const albumTags = new Map<string, Array<{ tag: string; kind: string; source: string; weight: number | null }>>();
    for (const row of histogramRows) {
      if (!albumTags.has(row.album_id)) {
        albumTags.set(row.album_id, []);
      }
      albumTags.get(row.album_id)!.push({
        tag: row.tag,
        kind: row.kind as 'genre' | 'style' | 'tag',
        source: row.source,
        weight: row.weight ? Number(row.weight) : null,
      });
    }

    // Compute effective genres per album and build histogram
    const genreAlbumCounts = new Map<string, number>();
    for (const [, tagsArray] of albumTags.entries()) {
      const typedTags = tagsArray.map((t) => ({
        tag: t.tag,
        kind: t.kind as 'genre' | 'style' | 'tag',
        source: t.source,
        weight: t.weight,
      }));
      const rgEffective = effectiveGenres(typedTags, map);
      for (const genre of rgEffective.genres) {
        genreAlbumCounts.set(genre, (genreAlbumCounts.get(genre) ?? 0) + 1);
      }
    }

    const histogram = Array.from(genreAlbumCounts.entries())
      .map(([genre, albums]) => ({ genre, albums }))
      .sort((a, b) => b.albums - a.albums);

    reply.status(200).send({
      map,
      tags,
      histogram,
    });
  });

  // Enrich Discogs sweep (spec §12.4)
  fastify.post('/:libraryId/enrich-sweep', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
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

    const boss = await getBoss();
    await boss.createQueue('enrich.sweep');
    await boss.send('enrich.sweep', { libraryId }, { singletonKey: `enrich-sweep:${libraryId}` });

    reply.status(202).send({ ok: true });
  });

  // Library stats for the dashboard (spec LIB-7 / §14.2)
  fastify.get('/:libraryId/stats', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const { libraryId } = request.params as { libraryId: string };
    const db = getDb();
    const lib = await db.select().from(libraries)
      .where(eq(libraries.id, libraryId));
    if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

    const [albumStats] = await db.execute(sql`
      select count(*)::int as albums,
             coalesce(sum(track_count), 0)::int as album_tracks,
             count(*) filter (where state = 'matched')::int as matched,
             count(*) filter (where state = 'needs_review')::int as needs_review,
             count(*) filter (where state = 'pending')::int as pending,
             count(*) filter (where state = 'unidentified')::int as unidentified
      from local_albums where library_id = ${libraryId} and ${sql.raw(albumLiveSql('local_albums.id'))}`) as unknown as [Record<string, number>];
    // deleted songs (Mark or Trash, 0073) no longer count
    const [fileStats] = await db.execute(sql`
      select count(*)::int as files,
             coalesce(sum(size_bytes), 0)::bigint as bytes,
             coalesce(sum(duration_ms), 0)::bigint as duration_ms,
             count(*) filter (where lossless)::int as lossless
      from files where library_id = ${libraryId} and status = 'present' and ${sql.raw(trackLiveSql('files.id'))}`) as unknown as [Record<string, string | number>];
    // "Reviews written" is one of the four promise counters (spec §14.2);
    // reviews and listens are per person, so these are the caller's own
    const userId = request.user.id;
    const [reviewStats] = await db.execute(sql`
      select count(*) filter (where coalesce(body_md, '') <> '')::int as written,
             count(*) filter (where rating is not null)::int as rated,
             (select count(*)::int from listens where library_id = ${libraryId} and user_id = ${userId}) as listens
      from user_reviews where library_id = ${libraryId} and user_id = ${userId}`) as unknown as [Record<string, number>];

    reply.send({
      reviews: {
        written: reviewStats?.['written'] ?? 0,
        rated: reviewStats?.['rated'] ?? 0,
        listens: reviewStats?.['listens'] ?? 0,
      },
      albums: albumStats?.['albums'] ?? 0,
      tracks: Number(fileStats?.['files'] ?? 0),
      hours: Math.round(Number(fileStats?.['duration_ms'] ?? 0) / 3600000),
      storageBytes: Number(fileStats?.['bytes'] ?? 0),
      losslessShare: Number(fileStats?.['files'])
        ? Number(fileStats?.['lossless'] ?? 0) / Number(fileStats['files']) : 0,
      states: {
        matched: albumStats?.['matched'] ?? 0,
        needsReview: albumStats?.['needs_review'] ?? 0,
        pending: albumStats?.['pending'] ?? 0,
        unidentified: albumStats?.['unidentified'] ?? 0,
      },
    });
  });

  // Every library on the install: they are shared by everyone signed in
  // (the household model, 0043); owner_user_id says who created it.
  fastify.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const db = getDb();

    const userLibraries = await db
      .select()
      .from(libraries)
      .orderBy(asc(libraries.createdAt));

    const manages = callerCan(request, 'system.manage');
    reply.status(200).send({
      data: userLibraries.map((lib) =>
        librarySchema.parse({
          id: lib.id,
          ownerUserId: lib.ownerUserId,
          name: lib.name,
          settings: listedSettings(
            typeof lib.settings === 'string'
              ? JSON.parse(lib.settings)
              : (lib.settings ?? {}),
            manages,
          ),
          app: lib.app,
          createdAt: lib.createdAt.toISOString(),
          updatedAt: lib.createdAt.toISOString(),
        })
      ),
    });
  });
}
