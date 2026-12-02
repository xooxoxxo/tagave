import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, asc, sql, inArray } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { libraries, scanRoots, jobRuns, entityTags, releaseGroups, localAlbums, albumLiveSql, trackLiveSql, waitingCounts } from '@tagave/db';
import { getDb, getSql } from '../db.js';
import { getBoss } from '../boss.js';
import { sealSecret, computeHint, normalizeGenreMap, normalizeFollowRules, effectiveGenres } from '@tagave/core';
import {
  createScanRootSchema,
  patchScanRootSchema,
  scanRootSchema,
  librarySchema,
  librarySettingsViewSchema,
  patchLibrarySettingsSchema,
} from '@tagave/shared/library';
import { callerCan, requirePermission } from '../permissions/guard.js';
import { ApiError } from '../middleware/errorHandler.js';
import { tagSettingsOf } from '../lib/tagSettings.js';
import { cachedScanRootCounts, invalidateScanRootCounts } from '../lib/scanRootCounts.js';
import { folderLinksOf } from '../lib/folderLinks.js';
import { sendWaitingPlayerScans } from '../lib/player.js';
import { normalizeFolderLinkBase, type StartScanResponse } from '@tagave/shared';
import { requireFreshStepUp } from './stepUp.js';

/**
 * A music folder that held the player scans (enabled, offline or not
 * connected) was turned off or removed: it never has a return scan, so the
 * waiting scans go from here once no enabled folder is still not online.
 * Never fails the change itself.
 */
async function afterHoldingRootGone(request: FastifyRequest, root: { enabled: boolean; reach: string }): Promise<void> {
  if (!root.enabled || (root.reach !== 'offline' && root.reach !== 'unmounted')) return;
  try {
    const sent = await sendWaitingPlayerScans(getSql(), await getBoss());
    if (sent > 0) request.log.info({ libraries: sent }, 'player scan sent: the music folder that held it is gone');
  } catch (err) {
    request.log.warn({ err: (err as Error).message }, 'could not send the waiting player scans');
  }
}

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

/** Optional allowlist of allowed scan-root path prefixes (TAGAVE_ALLOWED_ROOT_PREFIXES, comma-separated). */
export function checkAllowedScanRootPrefix(rootPath: string, env: NodeJS.ProcessEnv = process.env): void {
  const raw = env['TAGAVE_ALLOWED_ROOT_PREFIXES']?.trim();
  if (!raw) return;
  const prefixes = raw
    .split(',')
    .map((p) => p.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (prefixes.length === 0) return;
  const normalized = rootPath.replace(/\/+$/, '') || '/';
  const ok = prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
  if (!ok) {
    throw new ApiError(400, 'Bad Request', 'Scan root path is outside the allowed prefixes configured for this server');
  }
}

export async function createLibraryRoutes(fastify: FastifyInstance) {
  // Adding, editing, removing or rescanning a music folder drops the cached
  // per-folder counts, so the owner sees the change on the next read.
  fastify.addHook('onResponse', async (request) => {
    if (request.method === 'GET' || !request.url.includes('/scan-roots')) return;
    const { libraryId } = (request.params ?? {}) as { libraryId?: string };
    if (libraryId) invalidateScanRootCounts(libraryId);
  });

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

  // Get scan roots for a library
  fastify.get('/:libraryId/scan-roots', async (request: FastifyRequest, reply: FastifyReply) => {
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

    const [roots, counts] = await Promise.all([
      db.select().from(scanRoots).where(eq(scanRoots.libraryId, libraryId)),
      cachedScanRootCounts(db, libraryId),
    ]);
    const links = folderLinksOf(lib[0]?.settings);
    // what waits for each folder to come back (parked_jobs, 0097)
    const waiting = await waitingCounts(getSql(), roots.map((sr) => sr.id));

    reply.status(200).send({
      data: roots.map((sr) =>
        scanRootSchema.parse({
          folderLink: links[sr.id] ?? null,
          albumsFound: counts.get(sr.id)?.albumsFound ?? 0,
          tracksFound: counts.get(sr.id)?.tracksFound ?? 0,
          id: sr.id,
          libraryId: sr.libraryId,
          path: sr.path,
          displayName: sr.displayName,
          writable: sr.writable,
          enabled: sr.enabled,
          pollIntervalS: sr.pollIntervalS,
          validationStatus: sr.validationStatus,
          validationMessage: sr.validationMessage,
          validatedAt: sr.validatedAt?.toISOString(),
          probeWritable: sr.probeWritable,
          lastScanAt: sr.lastScanAt?.toISOString(),
          lastStatus: sr.lastStatus,
          reach: sr.reach,
          reachSince: sr.reachSince?.toISOString() ?? null,
          waiting: waiting.get(sr.id),
          createdAt: sr.createdAt.toISOString(),
          updatedAt: sr.createdAt.toISOString(),
        })
      ),
    });
  });

  // Create a new scan root
  fastify.post('/:libraryId/scan-roots', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }
    await requireFreshStepUp(request);

    const { libraryId } = request.params as { libraryId: string };
    const body = createScanRootSchema.parse(request.body);
    checkAllowedScanRootPrefix(body.path);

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

    // LIB-1: validation is the worker's job, not the API host
    const scanRootId = uuidv7();
    const root = {
      id: scanRootId,
      libraryId,
      path: body.path,
      displayName: body.displayName,
      writable: body.writable ?? true, // Owner's intent; worker validates actual ability
      enabled: body.enabled ?? true,
      pollIntervalS: body.pollIntervalS ?? 21600,
      validationStatus: 'pending',
      validationMessage: null,
      validatedAt: null,
      probeWritable: null,
      lastScanAt: null as any,
      lastStatus: null,
      createdAt: new Date(),
    };

    await db.insert(scanRoots).values(root);

    // Enqueue validation job
    const boss = await getBoss();
    await boss.createQueue('roots.validate');
    await boss.send('roots.validate', { scanRootId }, { singletonKey: `roots.validate:${scanRootId}` });

    reply.status(201).send(
      scanRootSchema.parse({
        id: root.id,
        libraryId: root.libraryId,
        path: root.path,
        displayName: root.displayName,
        writable: root.writable,
        enabled: root.enabled,
        pollIntervalS: root.pollIntervalS,
        validationStatus: root.validationStatus,
        validationMessage: root.validationMessage,
        validatedAt: root.validatedAt,
        probeWritable: root.probeWritable,
        createdAt: root.createdAt.toISOString(),
        updatedAt: root.createdAt.toISOString(),
      })
    );
  });

  // Update scan root
  fastify.patch(
    '/:libraryId/scan-roots/:scanRootId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      await requireFreshStepUp(request);

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };
      const body = patchScanRootSchema.parse(request.body);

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

      // Verify scan root exists and belongs to library
      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      // Update
      const updates: Record<string, any> = {};
      if (body.displayName) updates.displayName = body.displayName;
      if (body.enabled !== undefined) updates.enabled = body.enabled;
      if (body.writable !== undefined) updates.writable = body.writable;
      if (body.pollIntervalS) updates.pollIntervalS = body.pollIntervalS;

      // The open-folder base lives in the library settings, keyed by root
      // (no column of its own): atomic jsonb_set update (B-27).
      let links = folderLinksOf(lib[0]?.settings);
      if (body.folderLink !== undefined) {
        const base = normalizeFolderLinkBase(body.folderLink);
        const rawSql = getSql();
        const rows = base
          ? await rawSql<Array<{ folder_links: Record<string, string> | string | null }>>`
              update libraries
                 set settings = jsonb_set(
                   coalesce(settings, '{}'::jsonb),
                   '{folderLinks}',
                   coalesce(settings->'folderLinks', '{}'::jsonb) || ${JSON.stringify({ [scanRootId]: base })}::text::jsonb,
                   true
                 )
               where id = ${libraryId}
              returning settings->'folderLinks' as folder_links`
          : await rawSql<Array<{ folder_links: Record<string, string> | string | null }>>`
              update libraries
                 set settings = jsonb_set(
                   coalesce(settings, '{}'::jsonb),
                   '{folderLinks}',
                   coalesce(settings->'folderLinks', '{}'::jsonb) - ${scanRootId}::text,
                   true
                 )
               where id = ${libraryId}
              returning settings->'folderLinks' as folder_links`;
        const updatedLinks = rows[0]?.folder_links;
        links = folderLinksOf({ folderLinks: typeof updatedLinks === 'string' ? JSON.parse(updatedLinks) : updatedLinks });
      }

      // drizzle throws "No values to set" on an empty set(); an empty patch is a no-op
      if (Object.keys(updates).length > 0) {
        await db.update(scanRoots).set(updates).where(eq(scanRoots.id, scanRootId));
      }
      if (body.enabled === false && root[0]) await afterHoldingRootGone(request, root[0]);

      const updated = await db
        .select()
        .from(scanRoots)
        .where(eq(scanRoots.id, scanRootId));

      const sr = updated[0];
      if (!sr) {
        // Invariant: scan root should exist since we just updated it
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }
      reply.status(200).send(
        scanRootSchema.parse({
          folderLink: links[sr.id] ?? null,
          id: sr.id,
          libraryId: sr.libraryId,
          path: sr.path,
          displayName: sr.displayName,
          writable: sr.writable,
          enabled: sr.enabled,
          pollIntervalS: sr.pollIntervalS,
          validationStatus: sr.validationStatus,
          validationMessage: sr.validationMessage,
          validatedAt: sr.validatedAt?.toISOString(),
          probeWritable: sr.probeWritable,
          lastScanAt: sr.lastScanAt?.toISOString(),
          lastStatus: sr.lastStatus,
          createdAt: sr.createdAt.toISOString(),
          updatedAt: sr.createdAt.toISOString(),
        })
      );
    }
  );

  // Delete scan root
  fastify.delete(
    '/:libraryId/scan-roots/:scanRootId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      await requireFreshStepUp(request);

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };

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

      // Verify scan root exists and belongs to library
      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      await db.delete(scanRoots).where(eq(scanRoots.id, scanRootId));
      if (root[0]) await afterHoldingRootGone(request, root[0]);

      reply.status(204).send();
    }
  );

  // Trigger validation for a scan root (re-check path on worker)
  fastify.post(
    '/:libraryId/scan-roots/:scanRootId/validate',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };

      const db = getDb();

      // Verify ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      // Enqueue validation job
      const boss = await getBoss();
      await boss.createQueue('roots.validate');
      await boss.send('roots.validate', { scanRootId }, { singletonKey: `roots.validate:${scanRootId}` });

      reply.status(202).send({ ok: true });
    }
  );

  // Trigger scan for a root
  fastify.post(
    '/:libraryId/scan-roots/:scanRootId/scan',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, scanRootId } = request.params as {
        libraryId: string;
        scanRootId: string;
      };

      const db = getDb();

      // Verify ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const root = await db
        .select()
        .from(scanRoots)
        .where(
          and(eq(scanRoots.id, scanRootId), eq(scanRoots.libraryId, libraryId))
        );

      if (root.length === 0) {
        throw new ApiError(404, 'Not Found', 'Scan root not found');
      }

      // LIB-1: check validation status before scanning (spec §24)
      if (root[0]!.validationStatus !== 'ok') {
        throw new ApiError(409, 'Conflict', `Scan root has not been validated by the worker yet (status: ${root[0]!.validationStatus})`);
      }

      // "Scan now" is a full walk unless the caller asks for a quick one
      const requested = (request.body as { mode?: unknown } | null)?.mode;
      const mode = requested === 'quick' ? 'quick' : 'full';

      // Enqueue scan job
      const jobId = uuidv7();
      const job = {
        id: jobId,
        libraryId,
        pgbossId: null,
        type: 'scan.root',
        subjectType: 'scan_root',
        subjectId: scanRootId,
        state: 'created',
        progress: { done: 0, total: 0 },
        startedAt: null as any,
        finishedAt: null as any,
        error: null,
        createdAt: new Date(),
      };

      await db.insert(jobRuns).values(job);

      const boss = await getBoss();
      await boss.createQueue('scan.root');
      await boss.send('scan.root', { scanRootId, mode }, { singletonKey: `scan:${scanRootId}` });

      // offline or not connected: the worker parks the scan until the folder is back
      const waiting = root[0]!.reach === 'offline' || root[0]!.reach === 'unmounted';
      const body: StartScanResponse = {
        id: jobId,
        type: 'scan.root',
        mode,
        state: 'created',
        createdAt: job.createdAt.toISOString(),
        ...(waiting ? { waiting: true as const } : {}),
      };
      reply.status(202).send(body);
    }
  );
}
