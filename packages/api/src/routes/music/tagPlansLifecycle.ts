import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { and, eq, inArray, count, sql } from 'drizzle-orm';
import {
  tagPlans,
  tagPlanItems,
  libraries,
  latestMaintenanceTask,
  notOnlineRoots,
  restartMaintenanceTask,
  saveMaintenanceTask,
} from '@tagave/db';
import {
  isFinishedPlanStatus,
  can,
  splitCutsSchema,
  withSplitCuts,
  type SplitPlan,
} from '@tagave/shared';
import { dispatchMaintenance } from '../../lib/maintenance.js';
import { hasPendingSplits, planSplitsOf, splitGate } from '../../lib/planSplits.js';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import { ApiError } from '../../middleware/errorHandler.js';
import {
  OPEN_PLAN_STATUSES, PLAN_CLOSED, dropParkedApply, queueReclusterOfWrittenDirs,
} from '../../lib/tagPlanQueries.js';

export async function createTagPlansLifecycleRoutes(fastify: FastifyInstance) {
  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/preview
   * Enqueue the tags.preview job for this plan
   * Returns immediately with job ID; plan status becomes 'previewed' when job completes
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/preview',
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
      if (!OPEN_PLAN_STATUSES.includes(plan.status as string)) {
        throw new ApiError(400, 'Bad Request', `Cannot preview plan in status '${plan.status}'`);
      }

      // Re-running a finished preview: the plan goes back to draft first, in
      // one locked transaction, so Apply cannot run against a preview that is
      // being rebuilt. Same reset (and the same refusal when an apply is
      // already queued) as adding albums.
      if (plan.status === 'previewed') {
        await db.transaction(async (tx) => {
          const [locked] = await tx
            .select({ status: tagPlans.status })
            .from(tagPlans)
            .where(eq(tagPlans.id, planId))
            .for('update');
          if (!locked || !OPEN_PLAN_STATUSES.includes(locked.status as string)) {
            throw new ApiError(409, 'Conflict', PLAN_CLOSED);
          }
          const applyQueued = (await tx.execute(sql`
            select 1 from pgboss.job
             where name = 'tags.apply'
               and data->>'planId' = ${planId}
               and state in ('created', 'active', 'retry')
             limit 1`)) as unknown as unknown[];
          if (applyQueued.length > 0) {
            throw new ApiError(409, 'Conflict', PLAN_CLOSED);
          }
          await tx
            .update(tagPlans)
            .set({ status: 'draft', stats: {} })
            .where(and(eq(tagPlans.id, planId), inArray(tagPlans.status, OPEN_PLAN_STATUSES)));
          await tx
            .delete(tagPlanItems)
            .where(and(eq(tagPlanItems.tagPlanId, planId), inArray(tagPlanItems.status, ['pending', 'applying'])));
        });
      }

      // Enqueue the tags.preview job with singletonKey.
      //
      // The guard below is the one that matters. The plan page auto-previews a
      // draft when it mounts, so every visit to a plan whose preview has not
      // finished used to queue another job: one production plan collected three
      // in a day, all against the same files. singletonKey alone does not stop
      // this, because a queue policy only constrains jobs in one state, so a
      // fresh send lands behind an active one rather than being dropped.
      //
      // Ask the queue directly instead. If a preview for this plan is already
      // waiting or running, return that job and say so, so a client that asks
      // twice is harmless.
      const boss = await getBoss();
      const singletonKey = `tag_plan:${planId}`;

      const existing = (await db.execute(sql`
        select id::text as id, state from pgboss.job
         where name = 'tags.preview'
           and data->>'planId' = ${planId}
           and state in ('created', 'active', 'retry')
         order by created_on desc limit 1`)) as unknown as Array<{ id: string; state: string }>;

      if (existing[0]) {
        reply.status(202).send({
          jobId: existing[0].id,
          singletonKey,
          alreadyRunning: true,
          message: `Preview already ${existing[0].state === 'active' ? 'running' : 'queued'} for this plan`,
        });
        return;
      }

      const jobId = await boss.send('tags.preview', { planId }, {
        singletonKey,
      });

      reply.status(202).send({
        jobId,
        singletonKey,
        alreadyRunning: false,
        message: 'Preview job enqueued',
      });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/apply
   * Enqueue the tags.apply job for this plan
   * Returns immediately with job ID; plan status becomes 'applying' then 'applied' when job completes
   * Refuses with 403 unless settings.tagWritesEnabled === true AND all scan roots are writable
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/apply',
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

      const libRecord = lib[0]!;

      // Verify plan exists and belongs to library
      const plans = await db
        .select()
        .from(tagPlans)
        .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));

      if (plans.length === 0) {
        throw new ApiError(404, 'Not Found', 'Tag plan not found');
      }

      const plan = plans[0]!;

      // Check refusal conditions: tagWritesEnabled and scan root writability
      const tagWritesEnabled = (libRecord.settings as any)?.tagWritesEnabled === true;

      if (!tagWritesEnabled) {
        throw new ApiError(403, 'Forbidden', 'Tag writes are not enabled for this library');
      }

      // Plan must be in 'previewed' or 'paused' status to apply
      if (!['previewed', 'paused'].includes(plan.status as string)) {
        throw new ApiError(400, 'Bad Request', `Cannot apply plan in status '${plan.status}'`);
      }

      // 0089: the plan's splits run first; every cut found, every Low cut
      // checked by the owner (body.confirmSplits), the folder writable
      // A split writes the music folder and trashes the source: owner only,
      // as the album page's Split (system.manage). Only the owner's checks count.
      const owner = can((request.user as { role?: string }).role, 'system.manage');
      const applying = await latestMaintenanceTask(getSql(), libraryId, 'split', `plan:${planId}:apply`);
      if (applying && !['done', 'cancelled'].includes(applying.state)) {
        throw new ApiError(409, 'Conflict', 'The Tag Plan already has an active task.');
      }
      if (!owner && (await hasPendingSplits(getSql(), planId))) {
        throw new ApiError(403, 'Forbidden', 'Only the owner can apply a plan that splits an album');
      }
      const confirmed = z.object({
        confirmSplits: z.array(z.string().uuid()).optional(),
        splitCuts: z.record(z.string().uuid(), splitCutsSchema).optional(),
      }).safeParse(request.body ?? {});
      if (!confirmed.success) throw new ApiError(400, 'Bad Request', 'Invalid split review');
      const gate = await splitGate(getSql(), libraryId, planId, owner ? confirmed.data.confirmSplits ?? [] : []);
      if (gate.ok && gate.splitIds.length > 0 && !owner) {
        throw new ApiError(403, 'Forbidden', 'Only the owner can apply a plan that splits an album');
      }
      if (!gate.ok) {
        if (!owner) throw new ApiError(403, 'Forbidden', 'Only the owner can apply a plan that splits an album');
        throw new ApiError(gate.status, gate.status === 403 ? 'Forbidden' : 'Conflict', gate.detail);
      }
      const cutEdits = Object.entries(confirmed.data.splitCuts ?? {});
      if (cutEdits.some(([id]) => !gate.splitIds.includes(id))) {
        throw new ApiError(409, 'Conflict', 'A split changed. Reload this plan.');
      }

      // Check scan root writability in one join (avoids 65,535-parameter IN limit on large plans)
      const roots = await getSql()<Array<{ id: string; writable: boolean }>>`
        select distinct sr.id::text as id, sr.writable
          from tag_plan_items i
          join files f on f.id = i.audio_file_id
          join scan_roots sr on sr.id = f.scan_root_id
         where i.tag_plan_id = ${planId}`;
      const scanRootIds = roots.map((r) => r.id);
      if (roots.some((r) => !r.writable)) {
        throw new ApiError(403, 'Forbidden', 'Not all scan roots are writable');
      }
      // a music folder of the plan's files is offline: the apply still queues, and waits for it (the worker parks it)
      const away = scanRootIds.length > 0 ? await notOnlineRoots(getSql()) : new Map();
      const waiting = scanRootIds.some((id) => away.has(id)) ? { waiting: true as const } : {};

      if (gate.splitIds.length > 0) {
        const task = await getSql().begin(async (tx) => {
          const splitRows = await tx<{ id: string; plan: SplitPlan | null }[]>`
            update album_splits set state = 'splitting', updated_at = now()
            where id = any(${gate.splitIds}::uuid[]) and tag_plan_id = ${planId} and state = 'ready' returning id, plan`;
          if (splitRows.length !== gate.splitIds.length) throw new ApiError(409, 'Conflict', 'A split changed. Reload this plan.');
          for (const [id, cuts] of cutEdits) {
            const original = splitRows.find((row) => row.id === id)?.plan;
            const edited = original && withSplitCuts(original, cuts);
            if (!edited) throw new ApiError(400, 'Bad Request', 'Cuts must stay between the preceding and following track starts');
            await tx`update album_splits set plan = ${JSON.stringify(edited)}::text::jsonb where id = ${id}`;
          }
          return saveMaintenanceTask(tx, {
            libraryId, kind: 'split', scope: `plan:${planId}:apply`, subjectId: planId,
            queue: 'tags.apply', input: { planId }, stage: 'Tag Plan queued',
          });
        });
        await dispatchMaintenance(task.id, request.log);
        return reply.status(202).send({ jobId: task.attempt_id, singletonKey: `tags.apply:${planId}`, message: 'Apply job enqueued', ...waiting });
      }

      // Enqueue the tags.apply job with singletonKey
      const boss = await getBoss();
      const singletonKey = `tags.apply:${planId}`;
      const jobId = await boss.send('tags.apply', { planId }, {
        singletonKey,
      });

      reply.status(202).send({
        jobId,
        singletonKey,
        message: 'Apply job enqueued',
        ...waiting,
      });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/pause
   * Pause an applying tag plan
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/pause',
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

      // 'waiting': the plan's music folder is offline; a pause holds it for the owner's Resume
      if (!['applying', 'waiting'].includes(plan.status as string)) {
        throw new ApiError(400, 'Bad Request', `Cannot pause plan in status '${plan.status}'`);
      }

      const splitTask = await latestMaintenanceTask(getSql(), libraryId, 'split', `plan:${planId}:apply`);
      if (splitTask && !['done', 'cancelled'].includes(splitTask.state)) {
        throw new ApiError(409, 'Conflict', 'Finish the split task before changing this plan.');
      }

      // Update plan status to paused
      await db
        .update(tagPlans)
        .set({ status: 'paused' })
        .where(eq(tagPlans.id, planId));
      // the apply parked for its music folder does not come back on its own now
      await dropParkedApply(getSql(), planId);

      reply.send({ status: 'paused', message: 'Plan paused' });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/resume
   * Resume a paused tag plan
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/resume',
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

      if (plan.status !== 'paused') {
        throw new ApiError(400, 'Bad Request', `Cannot resume plan in status '${plan.status}'`);
      }
      // 0089: a resumed apply runs the plan's splits too: owner only, as Apply and Split
      if (!can((request.user as { role?: string }).role, 'system.manage') && (await hasPendingSplits(getSql(), planId))) {
        throw new ApiError(403, 'Forbidden', 'Only the owner can resume a plan that splits an album');
      }

      if (can(request.user.role, 'system.manage')) {
        const sql = getSql();
        const previous = await latestMaintenanceTask(sql, libraryId, 'split', `plan:${planId}:apply`);
        if (previous || await hasPendingSplits(sql, planId)) {
          const task = previous
            ? await restartMaintenanceTask(sql, libraryId, previous.id, previous.attempt)
            : await saveMaintenanceTask(sql, {
              libraryId, kind: 'split', scope: `plan:${planId}:apply`, subjectId: planId,
              queue: 'tags.apply', input: { planId }, stage: 'Tag Plan queued',
            });
          if (!task) throw new ApiError(409, 'Conflict', 'The Tag Plan task is already active.');
          await dispatchMaintenance(task.id, request.log);
          return reply.status(202).send({ jobId: task.attempt_id, singletonKey: `tags.apply:${planId}`, message: 'Apply job re-enqueued' });
        }
      }

      // Enqueue the tags.apply job to resume processing
      const boss = await getBoss();
      const singletonKey = `tags.apply:${planId}`;
      const jobId = await boss.send('tags.apply', { planId }, {
        singletonKey,
      });

      reply.status(202).send({
        jobId,
        singletonKey,
        message: 'Apply job re-enqueued',
      });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/cancel
   * Cancel an applying or paused tag plan
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/cancel',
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

      if (!['applying', 'paused', 'waiting'].includes(plan.status as string)) {
        throw new ApiError(400, 'Bad Request', `Cannot cancel plan in status '${plan.status}'`);
      }

      const splitTask = await latestMaintenanceTask(getSql(), libraryId, 'split', `plan:${planId}:apply`);
      if (splitTask && !['done', 'cancelled'].includes(splitTask.state)) {
        throw new ApiError(409, 'Conflict', 'Finish the split task before changing this plan.');
      }

      // Update plan status to cancelled
      await db
        .update(tagPlans)
        .set({ status: 'cancelled' })
        .where(eq(tagPlans.id, planId));
      await dropParkedApply(getSql(), planId);

      // Files written before the stop regroup by their new tags, as they do
      // when an apply finishes; the results then show the albums they form.
      await queueReclusterOfWrittenDirs(db, request.log, libraryId, planId);

      reply.send({ status: 'cancelled', message: 'Plan cancelled' });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/revert
   * Enqueue the tags.revert job to build a revert plan from an applied plan
   */
  fastify.post<{ Params: { libraryId: string; planId: string } }>(
    '/tag-plans/:planId/revert',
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

      // A cancelled plan may have written some files before it stopped;
      // those are revertible too (the worker only reverts applied items).
      if (!['applied', 'partially_failed', 'cancelled'].includes(plan.status as string)) {
        throw new ApiError(400, 'Bad Request', `Cannot revert plan in status '${plan.status}'`);
      }
      const [appliedCount] = await db
        .select({ n: count() })
        .from(tagPlanItems)
        .where(and(eq(tagPlanItems.tagPlanId, planId), eq(tagPlanItems.status, 'applied')));
      // 0089: a plan that split an album wrote its tracks through the split
      const splitsDone = (await planSplitsOf(getSql(), planId)).filter((x) => x.state === 'done').length;
      const wroteItems = !!appliedCount && Number(appliedCount.n) > 0;
      // undoing a split restores the source and trashes the tracks: owner only, as Split
      if (splitsDone > 0 && !can((request.user as { role?: string }).role, 'system.manage')) {
        throw new ApiError(403, 'Forbidden', 'Only the owner can revert a plan that split an album');
      }
      if (!wroteItems && splitsDone === 0) {
        throw new ApiError(400, 'Bad Request', 'This plan wrote no files, so there is nothing to revert');
      }

      // The revert plan's id is chosen here so the page can open it as soon
      // as the worker has built it (from the journal, already previewed).
      const revertPlanId = uuidv7();
      const boss = await getBoss();
      const jobId = await boss.send('tags.revert', { planId, revertPlanId }, {
        singletonKey: `tags.revert:${planId}`,
      });
      if (!jobId) {
        // a revert for this plan is already queued; its plan id is the one to open
        const [queued] = (await db.execute(sql`
          select data->>'revertPlanId' as id from pgboss.job
           where name = 'tags.revert' and data->>'planId' = ${planId}
             and state in ('created', 'active', 'retry')
           order by created_on desc limit 1`)) as unknown as Array<{ id: string | null }>;
        reply.status(202).send({
          jobId: null,
          revertPlanId: queued?.id ?? null,
          singletonKey: `tags.revert:${planId}`,
          message: 'A revert for this plan is already being built',
        });
        return;
      }

      reply.status(202).send({
        jobId,
        // a plan that only split has no tags of its own to restore: undoing the split is the revert
        revertPlanId: wroteItems ? revertPlanId : null,
        singletonKey: `tags.revert:${planId}`,
        message: wroteItems ? 'Revert job enqueued' : 'Undoing the split',
      });
    }
  );

  /**
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/archive
   * POST /api/v1/libraries/:libraryId/tag-plans/:planId/unarchive
   * Archive a finished plan (applied, partially failed, cancelled, reverted)
   * so it leaves the default list, or bring it back. Nothing else changes: an
   * archived plan that wrote files can still be reverted.
   */
  for (const action of ['archive', 'unarchive'] as const) {
    fastify.post<{ Params: { libraryId: string; planId: string } }>(
      `/tag-plans/:planId/${action}`,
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
        const [plan] = await db
          .select({ status: tagPlans.status })
          .from(tagPlans)
          .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)));
        if (!plan) throw new ApiError(404, 'Not Found', 'Tag plan not found');
        if (action === 'archive' && !isFinishedPlanStatus(plan.status as string)) {
          throw new ApiError(409, 'Conflict', 'Only finished plans can be archived. This one can still run or change.');
        }
        const [row] = await db
          .update(tagPlans)
          // keep the first archive time when archived twice
          .set({ archivedAt: action === 'archive' ? sql`coalesce(${tagPlans.archivedAt}, now())` : null })
          .where(and(eq(tagPlans.id, planId), eq(tagPlans.libraryId, libraryId)))
          .returning({ id: tagPlans.id, archivedAt: tagPlans.archivedAt });
        reply.send({ id: row!.id, archivedAt: row!.archivedAt ? new Date(row!.archivedAt).toISOString() : null });
      }
    );
  }
}
