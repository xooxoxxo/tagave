import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { and, eq, inArray, count, desc, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  tagPlans,
  tagPlanItems,
  files,
  localAlbums,
  libraries,
  scanRoots,
  canonicalTracks,
  latestMaintenanceTask,
} from '@tagave/db';
import {
  type CreateTagPlan,
  createTagPlanSchema,
  renameTagPlanSchema,
  tagPlanScopeSchema,
  type TagPlan,
  type TagPlanItem,
  type TagPlanPreviewJob,
  type TagPlanScope,
  type TagPolicies,
  can,
} from '@tagave/shared';
import { liveMaintenanceView } from '../../lib/maintenance.js';
import { ensurePlanSplits, planSplitsOf } from '../../lib/planSplits.js';
import { getDb, getSql } from '../../db.js';
import { namingSettings } from '../../lib/naming.js';
import { getBoss } from '../../boss.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { filesInFolder, filesOfAlbums, resolveEditableScope, suggestBulkValues } from '../../lib/bulkTagEdit.js';
import { grownPlanName } from '../../lib/planName.js';
import {
  splitsFirst, latestPreviewJob, scopeLabels, deleteRefusal, planResults,
  OPEN_PLAN_STATUSES, PLAN_CLOSED, WROTE_STATUSES,
} from '../../lib/tagPlanQueries.js';
import { albumQueryParts } from './albumsBrowse.js';

const addItemsSchema = z.object({
  scope: z.object({
    type: z.literal('albumIds'),
    albumIds: z.array(z.string().uuid()).min(1).max(5000),
  }),
});

export async function createTagPlansCrudRoutes(fastify: FastifyInstance) {
  /**
   * GET /api/v1/libraries/:libraryId/tag-plans
   * List tag plans with pagination
   */
  fastify.get<{ Params: { libraryId: string }; Querystring: { limit?: string; offset?: string; acceptsAlbums?: string; archived?: string } }>(
    '/tag-plans',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId } = request.params as { libraryId: string };
      const limit = Math.min(Math.max(parseInt((request.query as any).limit || '50', 10), 1), 200);
      const offset = Math.max(parseInt((request.query as any).offset || '0', 10), 0);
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

      // ?acceptsAlbums=true: only plans albums can still be added to (not yet
      // applied, scoped to a list of albums), for the album page's "Fix tags".
      const acceptsAlbums = (request.query as any).acceptsAlbums === 'true';
      // ?archived=true: only the archived plans (the Archived tab); otherwise
      // archived plans are left out of the list.
      const archived = (request.query as any).archived === 'true';
      const where = acceptsAlbums
        ? and(
            eq(tagPlans.libraryId, libraryId),
            inArray(tagPlans.status, OPEN_PLAN_STATUSES),
            sql`${tagPlans.scope}->>'type' = 'albumIds'`,
            sql`coalesce(${tagPlans.policy}->>'preset', '') <> 'revert'`,
          )
        : and(eq(tagPlans.libraryId, libraryId), archived ? isNotNull(tagPlans.archivedAt) : isNull(tagPlans.archivedAt));

      // Get total count
      const countResult = await db
        .select({ count: count() })
        .from(tagPlans)
        .where(where);

      const total = countResult[0]?.count ?? 0;
      // How many plans the Archived tab holds, for its count.
      const [archivedRow] = await db
        .select({ count: count() })
        .from(tagPlans)
        .where(and(eq(tagPlans.libraryId, libraryId), isNotNull(tagPlans.archivedAt)));
      const archivedCount = archivedRow?.count ?? 0;

      // Get paginated plans, ordered by created_at desc
      const plans = await db
        .select()
        .from(tagPlans)
        .where(where)
        .orderBy(desc(tagPlans.createdAt))
        .limit(limit)
        .offset(offset);

      const scopes = plans.map((p) => (typeof p.scope === 'string' ? JSON.parse(p.scope) : p.scope) as TagPlanScope);
      const labels = await scopeLabels(db, scopes);

      // A plan whose apply finished with failures may have written nothing at
      // all: send its applied/failed counts so the list can say "failed"
      // instead of "partially failed".
      // Any plan that wrote files carries its counts too: the list offers
      // Delete only on plans with nothing written (the journal is what
      // Revert needs).
      const wroteIds = plans.filter((p) => WROTE_STATUSES.includes(p.status as string)).map((p) => p.id);
      const outcomes = new Map<string, Record<string, number>>();
      if (wroteIds.length > 0) {
        const rows = await db
          .select({ planId: tagPlanItems.tagPlanId, status: tagPlanItems.status, n: sql<number>`count(*)::int` })
          .from(tagPlanItems)
          .where(and(inArray(tagPlanItems.tagPlanId, wroteIds), inArray(tagPlanItems.status, ['applied', 'failed'])))
          .groupBy(tagPlanItems.tagPlanId, tagPlanItems.status);
        for (const r of rows) {
          const o = outcomes.get(r.planId) ?? { applied: 0, failed: 0 };
          o[r.status ?? 'failed'] = r.n;
          outcomes.set(r.planId, o);
        }
        for (const p of plans) {
          if (p.status === 'partially_failed' && !outcomes.has(p.id)) outcomes.set(p.id, { applied: 0, failed: 0 });
        }
      }

      const formatted: TagPlan[] = plans.map((p, i) => {
        const scopeData = scopes[i]!;
        const policyData = typeof p.policy === 'string' ? JSON.parse(p.policy) : p.policy;
        const statsData = typeof p.stats === 'string' ? JSON.parse(p.stats) : p.stats;
        return {
          id: p.id,
          libraryId: p.libraryId,
          name: p.name,
          ...(p.nameByUser ? { nameByUser: true } : {}),
          scope: scopeData as TagPlanScope,
          scopeLabel: labels[i],
          policy: policyData as TagPolicies,
          status: p.status as any,
          stats: statsData ?? { filesTouched: 0, fieldsModified: 0, lockedFieldsRespected: 0, filesSkipped: [] },
          createdBy: p.createdBy,
          createdAt: p.createdAt.toISOString(),
          appliedAt: p.appliedAt?.toISOString(),
          ...(p.archivedAt ? { archivedAt: new Date(p.archivedAt).toISOString() } : {}),
          ...(outcomes.has(p.id) ? { progress: outcomes.get(p.id) } : {}),
        };
      });

      reply.send({ items: formatted, limit, offset, total, archivedCount });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans
   * Create a new tag plan
   */
  fastify.post<{ Params: { libraryId: string }; Body: CreateTagPlan }>(
    '/tag-plans',
    async (request: FastifyRequest, reply: FastifyReply) => {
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

      const parsed = createTagPlanSchema.safeParse(request.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ApiError(400, 'Bad Request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid plan');
      }
      const body = parsed.data;

      // Revert plans are built by the worker from an applied plan's journal
      // (POST /tag-plans/:id/revert); they cannot be written by hand.
      if (body.policy.preset === 'revert' || body.policy.revertOf) {
        throw new ApiError(400, 'Bad Request', 'A revert plan is made from an applied plan: use Revert on that plan');
      }

      // A manual plan writes the values the owner typed; without any there is
      // nothing to write, and the values mean nothing under another preset.
      if (body.policy.preset === 'manual') {
        const values = body.policy.values ?? {};
        if (Object.keys(values).length === 0) {
          throw new ApiError(400, 'Bad Request', 'Set at least one value to write (album artist, album, date, compilation, genre or track artist)');
        }
      } else if (body.policy.values) {
        throw new ApiError(400, 'Bad Request', 'Typed values only apply to the manual preset');
      }

      // A filter or folder scope is resolved to the matching album ids now —
      // the worker has no query builder — so the plan records what the scope
      // meant today.
      let scope: TagPlanScope = body.scope;
      if (scope.type === 'filterQuery') {
        const { conds } = albumQueryParts(libraryId, request.user.id, scope.filterQuery as Record<string, unknown>);
        const rows = await db.select({ id: localAlbums.id }).from(localAlbums).where(and(...conds));
        if (rows.length === 0) throw new ApiError(400, 'Bad Request', 'The filter matches no albums');
        scope = { type: 'albumIds', albumIds: rows.map((r) => r.id) };
      } else if (scope.type === 'folder') {
        // A folder plan covers exactly the files under the folder (loose
        // files too, and never files of the same albums filed elsewhere);
        // the worker enumerates them by path when it previews.
        if (scope.scanRootId) {
          const [root] = await db.select({ id: scanRoots.id }).from(scanRoots)
            .where(and(eq(scanRoots.id, scope.scanRootId), eq(scanRoots.libraryId, libraryId)));
          if (!root) throw new ApiError(400, 'Bad Request', 'That scan root is not in this library');
        }
        const { files } = await filesInFolder(db, libraryId, scope.dirPath, scope.scanRootId);
        if (files.length === 0) throw new ApiError(400, 'Bad Request', `No files in ${scope.dirPath}`);
      } else if (scope.type === 'albumIds') {
        // The preview trusts the plan's album ids; they must be this library's.
        const requested = [...new Set(scope.albumIds)];
        const known = await db.select({ id: localAlbums.id }).from(localAlbums)
          .where(and(eq(localAlbums.libraryId, libraryId), inArray(localAlbums.id, requested)));
        if (known.length !== requested.length) throw new ApiError(400, 'Bad Request', 'Some of these albums are not in this library.');
        scope = { type: 'albumIds', albumIds: requested };
      }

      const planId = uuidv7();
      const now = new Date();

      await db.insert(tagPlans).values({
        id: planId,
        libraryId,
        name: body.name,
        scope,
        // 0081: a plan organizes by default once naming rules are saved; a
        // ReplayGain plan only adds loudness tags and never moves files unasked
        policy: body.policy.organize === undefined
          ? { ...body.policy, organize: body.policy.preset === 'replaygain' ? false : (await namingSettings(getSql(), libraryId)).saved }
          : body.policy,
        status: 'draft',
        stats: {},
        createdBy: request.user.id,
        createdAt: now,
      });

      // 0089: an album that is one file holding the whole album is split
      // first; its cut points are found now, before the preview leaves it out
      if (scope.type === 'albumIds' && splitsFirst(body.policy, (request.user as { role?: string }).role)) {
        await ensurePlanSplits(getSql(), { libraryId, planId, albumIds: scope.albumIds, userId: request.user.id }, request.log);
      }

      const plans = await db
        .select()
        .from(tagPlans)
        .where(eq(tagPlans.id, planId));

      if (plans.length === 0) {
        throw new ApiError(500, 'Internal Server Error', 'Plan creation failed');
      }

      const plan = plans[0]!;
      const scopeData = typeof plan.scope === 'string' ? JSON.parse(plan.scope) : plan.scope;
      const policyData = typeof plan.policy === 'string' ? JSON.parse(plan.policy) : plan.policy;
      const statsData = typeof plan.stats === 'string' ? JSON.parse(plan.stats) : plan.stats;

      const formatted: TagPlan = {
        id: plan.id,
        libraryId: plan.libraryId,
        name: plan.name,
        scope: scopeData as TagPlanScope,
        policy: policyData as TagPolicies,
        status: plan.status as any,
        stats: statsData ?? { filesTouched: 0, fieldsModified: 0, lockedFieldsRespected: 0, filesSkipped: [] },
        createdBy: plan.createdBy,
        createdAt: plan.createdAt.toISOString(),
        appliedAt: plan.appliedAt?.toISOString(),
      };
      const splits = await planSplitsOf(getSql(), planId);
      if (splits.length > 0) formatted.splits = splits;

      reply.status(201).send(formatted);
    }
  );

  /**
   * GET /api/v1/libraries/:libraryId/tag-plans/:planId
   * Fetch a specific tag plan
   */
  fastify.get<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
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

      const plans = await db
        .select()
        .from(tagPlans)
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));

      if (plans.length === 0) {
        throw new ApiError(404, 'Not Found', 'Tag plan not found');
      }

      const plan = plans[0]!;
      const scopeData = typeof plan.scope === 'string' ? JSON.parse(plan.scope) : plan.scope;
      const policyData = typeof plan.policy === 'string' ? JSON.parse(plan.policy) : plan.policy;
      const statsData = typeof plan.stats === 'string' ? JSON.parse(plan.stats) : plan.stats;

      // Item counts by status: the plan page draws apply progress from these
      // (no job id needed after a reload).
      const counts = await db
        .select({ status: tagPlanItems.status, n: sql<number>`count(*)::int` })
        .from(tagPlanItems)
        .where(eq(tagPlanItems.tagPlanId, planId))
        .groupBy(tagPlanItems.status);
      const progress: Record<string, number> = { pending: 0, applying: 0, applied: 0, failed: 0, skipped: 0, reverted: 0, total: 0 };
      for (const c of counts) {
        progress[c.status ?? 'pending'] = (progress[c.status ?? 'pending'] ?? 0) + c.n;
        progress['total'] = (progress['total'] ?? 0) + c.n;
      }

      // A draft is waiting on its preview; say what that job is doing so the
      // page can show it instead of a bare spinner (and link to it).
      const previewJob = plan.status === 'draft' ? await latestPreviewJob(db, planId) : undefined;

      // Which file formats the plan writes to (by extension, as the writer
      // picks the tag family): the page names the ID3 version only when an
      // ID3 format (MP3, WAV, AIFF, DSF) is among them.
      const formatRows = await db
        .selectDistinct({ ext: sql<string | null>`lower(substring(${files.relPath} from '\\.([^./]+)$'))` })
        .from(tagPlanItems)
        .innerJoin(files, eq(files.id, tagPlanItems.audioFileId))
        .where(eq(tagPlanItems.tagPlanId, planId));
      const formats = formatRows.map((r) => r.ext).filter((e): e is string => !!e).sort();

      const formatted: TagPlan & { progress: Record<string, number>; previewJob?: TagPlanPreviewJob } = {
        id: plan.id,
        libraryId: plan.libraryId,
        name: plan.name,
        ...(plan.nameByUser ? { nameByUser: true } : {}),
        scope: scopeData as TagPlanScope,
        policy: policyData as TagPolicies,
        status: plan.status as any,
        stats: statsData ?? { filesTouched: 0, fieldsModified: 0, lockedFieldsRespected: 0, filesSkipped: [] },
        createdBy: plan.createdBy,
        createdAt: plan.createdAt.toISOString(),
        appliedAt: plan.appliedAt?.toISOString(),
        ...(plan.archivedAt ? { archivedAt: new Date(plan.archivedAt).toISOString() } : {}),
        progress,
        formats,
        ...(previewJob ? { previewJob } : {}),
      };
      const splits = await planSplitsOf(getSql(), planId);
      if (splits.length > 0) formatted.splits = splits;

      if (can(request.user.role, 'system.manage')) {
        const task = await latestMaintenanceTask(getSql(), libraryId, 'split', `plan:${planId}:apply`);
        if (task && task.state !== 'done') formatted.applyTask = await liveMaintenanceView(task);
      }

      reply.send(formatted);
    }
  );

  /**
   * GET /api/v1/libraries/:libraryId/tag-plans/:planId/items
   * Get filtered plan items with optional field and album filters
   */
  fastify.get<{
    Params: { libraryId: string; planId: string };
    Querystring: { field?: string; album?: string };
  }>(
    '/tag-plans/:planId/items',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
      const { field, album, status: statusQ } = request.query as { field?: string; album?: string; status?: string };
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

      // Verify plan exists and belongs to library
      const plans = await db
        .select()
        .from(tagPlans)
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));

      if (plans.length === 0) {
        throw new ApiError(404, 'Not Found', 'Tag plan not found');
      }

      // One page of items, path included, ordered by path so the table reads
      // like the folder. A field filter narrows to files that change that
      // field (jsonb containment) and trims each row's diffs to it.
      const q = request.query as { field?: string; album?: string; limit?: string; offset?: string };
      const limit = Math.min(Math.max(parseInt(q.limit ?? '100', 10) || 100, 1), 500);
      const offset = Math.max(parseInt(q.offset ?? '0', 10) || 0, 0);
      const conds = [eq(tagPlanItems.tagPlanId, planId)];
      if (field) conds.push(sql`${tagPlanItems.diff} @> ${JSON.stringify([{ field }])}::jsonb`);
      if (album) {
        conds.push(sql`${tagPlanItems.audioFileId} in (select lt.audio_file_id from local_tracks lt where lt.local_album_id = ${album})`);
      }
      if (statusQ && ['pending', 'applying', 'applied', 'failed', 'skipped'].includes(statusQ)) {
        conds.push(eq(tagPlanItems.status, statusQ));
      }
      const where = and(...conds);

      const [[count], rows] = await Promise.all([
        db.select({ n: sql<number>`count(*)::int` }).from(tagPlanItems).where(where),
        db
          .select({
            id: tagPlanItems.id,
            planId: tagPlanItems.tagPlanId,
            audioFileId: tagPlanItems.audioFileId,
            relPath: files.relPath,
            status: tagPlanItems.status,
            error: tagPlanItems.error,
            diffs: tagPlanItems.diff,
            matchDistance: tagPlanItems.matchDistance,
            // 0081 (raw: not in the drizzle schema, see there)
            pathAfter: sql<string | null>`tag_plan_items.path_after`,
            pathState: sql<string | null>`tag_plan_items.path_state`,
            ctPosition: canonicalTracks.position,
            ctMediumNo: canonicalTracks.mediumNo,
            ctTitle: canonicalTracks.title,
            ctLengthMs: canonicalTracks.lengthMs,
            ctMedia: sql<number | null>`(select count(distinct coalesce(m.medium_no, 1))::int from canonical_tracks m where m.release_id = ${canonicalTracks.releaseId})`,
          })
          .from(tagPlanItems)
          .innerJoin(files, eq(files.id, tagPlanItems.audioFileId))
          // 0077: the release track the preview paired the file with
          .leftJoin(canonicalTracks, eq(canonicalTracks.id, tagPlanItems.canonicalTrackId))
          .where(where)
          .orderBy(files.relPath)
          .limit(limit)
          .offset(offset),
      ]);

      const formatted: TagPlanItem[] = rows.map((item) => ({
        id: item.id,
        planId: item.planId,
        audioFileId: item.audioFileId,
        relPath: item.relPath,
        status: (item.status ?? 'pending') as TagPlanItem['status'],
        ...(item.error ? { error: item.error } : {}),
        diffs: ((item.diffs as any[]) || []).filter((d: any) => !field || d.field === field),
        ...(item.pathAfter ? { pathAfter: item.pathAfter } : {}),
        ...(item.pathState === 'clash' || item.pathState === 'unwritable' ? { pathState: item.pathState } : {}),
        ...(item.ctTitle !== null && item.ctTitle !== undefined
          ? {
              releaseTrack: {
                position: item.ctPosition ?? null,
                mediumNo: item.ctMediumNo ?? null,
                media: Math.max(1, Number(item.ctMedia ?? 1)),
                title: item.ctTitle,
                lengthMs: item.ctLengthMs ?? null,
              },
              ...(item.matchDistance !== null && item.matchDistance !== undefined ? { matchDistance: Number(item.matchDistance) } : {}),
            }
          : {}),
      }));

      reply.send({ items: formatted, total: count?.n ?? 0, limit, offset });
    }
  );

  /**
   * GET /api/v1/libraries/:libraryId/tag-plans/:planId/summary
   * What the plan changes, aggregated: one row per (field, reason) with the
   * number of files, so a large plan reads as "date: 4,120 overwrite" before
   * anyone scrolls a table.
   */
  fastify.get<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/summary',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
      const db = getDb();
      const lib = await db
        .select({ id: libraries.id })
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
      const plan = await db
        .select({ id: tagPlans.id })
        .from(tagPlans)
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));
      if (plan.length === 0) throw new ApiError(404, 'Not Found', 'Tag plan not found');

      const rows = (await db.execute(sql`
        select d->>'field' as field, d->>'reason' as reason, count(*)::int as files
        from tag_plan_items i, jsonb_array_elements(i.diff) d
        where i.tag_plan_id = ${planId} and d->>'reason' <> 'no-change'
        group by 1, 2
        order by 3 desc, 1`)) as unknown as Array<{ field: string; reason: string; files: number }>;
      const statuses = (await db.execute(sql`
        select status, count(*)::int as files from tag_plan_items where tag_plan_id = ${planId} group by 1`)) as unknown as Array<{ status: string; files: number }>;

      reply.send({
        fields: rows.map((r) => ({ field: r.field, reason: r.reason, files: Number(r.files) })),
        statuses: Object.fromEntries(statuses.map((r) => [r.status, Number(r.files)])),
      });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/add-items
   * Add albums to a plan that has not been applied yet (album page "Fix tags"
   * → "add to an existing plan"). Only plans scoped to a list of albums can
   * grow; artist and library plans already cover what they cover.
   *
   * Adding albums makes the old preview wrong, so in one transaction the plan
   * goes back to draft, its stats are cleared and its pending rows are
   * dropped; then a fresh preview is queued. Adding albums that are already
   * in the plan changes nothing and returns 200.
   *
   * A preview that was already running when the albums arrived finishes with
   * the old album list; the worker only marks the plan previewed when the
   * scope it read is still the plan's scope, and the preview queued here
   * redoes it.
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/add-items',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
      const db = getDb();

      const lib = await db
        .select({ id: libraries.id })
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const body = addItemsSchema.parse(request.body);
      const requested = Array.from(new Set(body.scope.albumIds));

      // Every album must belong to this library: the preview job trusts the
      // plan's album ids and does not filter by library itself.
      const known = await db
        .select({ id: localAlbums.id })
        .from(localAlbums)
        .where(and(eq(localAlbums.libraryId, libraryId), inArray(localAlbums.id, requested)));
      if (known.length !== requested.length) {
        throw new ApiError(400, 'Bad Request', 'Some of these albums are not in this library.');
      }

      const result = await db.transaction(async (tx) => {
        // Lock the plan row so a second add waits for this one.
        const [plan] = await tx
          .select()
          .from(tagPlans)
          .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)))
          .for('update');
        if (!plan) {
          throw new ApiError(404, 'Not Found', 'Tag plan not found');
        }
        if (!OPEN_PLAN_STATUSES.includes(plan.status as string)) {
          throw new ApiError(409, 'Conflict', PLAN_CLOSED);
        }

        const planPolicy = (typeof plan.policy === 'string' ? JSON.parse(plan.policy) : plan.policy) as { preset?: string } | null;
        if (planPolicy?.preset === 'revert') {
          // its items come from a journal; a reset would throw them away
          throw new ApiError(409, 'Conflict', 'A revert plan undoes one earlier plan; albums cannot be added to it. Start a new plan instead.');
        }
        const existingScope = (typeof plan.scope === 'string' ? JSON.parse(plan.scope) : plan.scope) as TagPlanScope;
        if (existingScope.type !== 'albumIds') {
          throw new ApiError(409, 'Conflict', 'This plan covers an artist or the whole library, so albums cannot be added to it. Start a new plan instead.');
        }

        // Apply was accepted but its job has not moved the plan to applying
        // yet: resetting now would leave that job with nothing to write.
        const applyQueued = (await tx.execute(sql`
          select 1 from pgboss.job
           where name = 'tags.apply'
             and data->>'planId' = ${planId}
             and state in ('created', 'active', 'retry')
           limit 1`)) as unknown as unknown[];
        if (applyQueued.length > 0) {
          throw new ApiError(409, 'Conflict', PLAN_CLOSED);
        }

        const merged = Array.from(new Set([...existingScope.albumIds, ...requested]));
        const added = merged.length - existingScope.albumIds.length;
        if (added === 0) {
          return { added: 0, albumCount: merged.length, status: plan.status as string, name: plan.name };
        }

        // A plan the wizard named after its first album ("Artist — Title
        // tags") would keep describing only that album; rename it, unless the
        // user typed the name.
        const firstTitles = existingScope.albumIds.length === 1
          ? ((await tx.execute(sql`
              select la.title_guess as title, rg.title as rg_title
                from local_albums la
                left join release_groups rg on rg.id = la.release_group_id
               where la.id = ${existingScope.albumIds[0]!}`)) as unknown as Array<{ title: string | null; rg_title: string | null }>)
              .flatMap((r) => [r.title, r.rg_title])
              .filter((t): t is string => !!t)
          : [];
        // A name the owner set on the plan page is theirs, whatever it says.
        const newName = plan.nameByUser ? null : grownPlanName(plan.name ?? '', existingScope.albumIds.length, merged.length, firstTitles);

        // The status condition repeats the check above inside the write, so
        // nothing that moved the plan on in between gets reset to draft.
        const updated = await tx
          .update(tagPlans)
          .set({ scope: { type: 'albumIds', albumIds: merged }, status: 'draft', stats: {}, ...(newName ? { name: newName } : {}) })
          .where(and(eq(tagPlans.id, planId), inArray(tagPlans.status, OPEN_PLAN_STATUSES)))
          .returning({ id: tagPlans.id });
        if (updated.length === 0) {
          throw new ApiError(409, 'Conflict', PLAN_CLOSED);
        }
        // The old preview's rows describe the old album list.
        await tx
          .delete(tagPlanItems)
          .where(and(eq(tagPlanItems.tagPlanId, planId), inArray(tagPlanItems.status, ['pending', 'applying'])));

        return { added, albumCount: merged.length, status: 'draft', name: newName ?? plan.name };
      });

      let previewQueued = false;
      if (result.added > 0) {
        const [now] = await db.select({ policy: tagPlans.policy, scope: tagPlans.scope }).from(tagPlans).where(eq(tagPlans.id, planId));
        const policy = now?.policy as TagPolicies | undefined;
        if (policy && splitsFirst(policy, (request.user as { role?: string } | undefined)?.role)) {
          await ensurePlanSplits(getSql(), { libraryId, planId, albumIds: (now!.scope as { albumIds?: string[] }).albumIds ?? [], userId: request.user!.id }, request.log);
        }
        // Same singleton key as the preview route. The queue is 'stately': a
        // preview already waiting absorbs this one (it reads the new scope
        // when it starts); one already running gets a successor.
        const boss = await getBoss();
        await boss.send('tags.preview', { planId }, { singletonKey: `tag_plan:${planId}` });
        previewQueued = true;
      }

      reply.status(200).send({ planId, ...result, previewQueued });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-edit/suggest
   * Body { scope } (albumIds or folder). What the files in the selection carry
   * today and the album-level values the bulk editor starts from: the album
   * artist with a baked-in track number stripped, "Various Artists" and the
   * compilation flag when the track artists differ. Reads only.
   */
  fastify.post<{ Params: { libraryId: string } }>(
    '/tag-edit/suggest',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      const { libraryId } = request.params as { libraryId: string };
      const db = getDb();
      const lib = await db
        .select({ id: libraries.id })
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');

      const parsed = tagPlanScopeSchema.safeParse((request.body as { scope?: unknown } | null)?.scope);
      if (!parsed.success || (parsed.data.type !== 'albumIds' && parsed.data.type !== 'folder')) {
        throw new ApiError(400, 'Bad Request', 'scope must be { type: "albumIds", albumIds } or { type: "folder", dirPath }');
      }
      if (parsed.data.type === 'folder') {
        const { files, albumIds } = await filesInFolder(db, libraryId, parsed.data.dirPath, parsed.data.scanRootId);
        if (files.length === 0) throw new ApiError(404, 'Not Found', `No files in ${parsed.data.dirPath}`);
        reply.send({ albumIds, ...suggestBulkValues(files, albumIds.length) });
        return;
      }
      const albumIds = await resolveEditableScope(db, libraryId, parsed.data);
      if (albumIds.length === 0) throw new ApiError(404, 'Not Found', 'No albums in this selection');
      const files = await filesOfAlbums(db, albumIds);
      reply.send({ albumIds, ...suggestBulkValues(files, albumIds.length) });
    }
  );

  /**
   * PATCH /api/v1/libraries/:libraryId/tag-plans/:planId
   * Rename a plan, in any status. The name becomes the owner's: adding albums
   * later never rewrites it (see add-items).
   */
  fastify.patch<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
      const db = getDb();
      const lib = await db
        .select({ id: libraries.id })
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const parsed = renameTagPlanSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const shaped = issue && issue.code !== 'invalid_type' && issue.code !== 'unrecognized_keys';
        throw new ApiError(400, 'Bad Request', shaped ? issue.message : 'Send the new name as { "name": "..." }');
      }

      const [row] = await db
        .update(tagPlans)
        .set({ name: parsed.data.name, nameByUser: true })
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)))
        .returning({ id: tagPlans.id, name: tagPlans.name });
      if (!row) {
        throw new ApiError(404, 'Not Found', 'Tag plan not found');
      }
      reply.send({ id: row.id, name: row.name, nameByUser: true });
    }
  );

  /**
   * GET /api/v1/libraries/:libraryId/tag-plans/:planId/results
   * What an applied plan left behind: the albums that now hold the files it
   * wrote (cover, title, artist, how many of the plan's files each holds),
   * and whether the worker is still re-clustering the plan's folders. After
   * an apply it re-reads the albums the new tags describe; until that
   * finishes the albums shown are the ones from before.
   */
  fastify.get<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/results',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }
      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
      const db = getDb();
      const lib = await db
        .select({ id: libraries.id })
        .from(libraries)
        .where(eq(libraries.id, libraryId));
      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }
      const [plan] = await db
        .select({ status: tagPlans.status, stats: tagPlans.stats })
        .from(tagPlans)
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));
      if (!plan) {
        throw new ApiError(404, 'Not Found', 'Tag plan not found');
      }
      reply.send(await planResults(db, planId, plan.status as string, plan.stats));
    }
  );

  /**
   * DELETE /api/v1/libraries/:libraryId/tag-plans/:planId
   * Delete a tag plan and its items
   * Refuses with 409 if the plan is currently applying
   */
  fastify.delete<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, planId } = request.params as { libraryId: string; planId: string };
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

      // Verify plan exists and belongs to library
      const plans = await db
        .select()
        .from(tagPlans)
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));

      if (plans.length === 0) {
        throw new ApiError(404, 'Not Found', 'Tag plan not found');
      }

      const plan = plans[0]!;

      const [written] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(tagPlanItems)
        .where(and(eq(tagPlanItems.tagPlanId, planId), eq(tagPlanItems.status, 'applied')));
      const refusal = deleteRefusal(plan.status as string, written?.n ?? 0);
      if (refusal) throw new ApiError(409, 'Conflict', refusal);

      // Delete the plan and its items (items cascade due to foreign key).
      // No body: the web client reads a 204 as "done" without parsing.
      await db.delete(tagPlans).where(eq(tagPlans.id, planId));

      reply.status(204).send();
    }
  );
}
