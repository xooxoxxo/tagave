import type { FastifyInstance } from 'fastify';
import {
  autotaggerConfig, backtestAgreement, waitingDeciderRunJobs,
  latestBacktestRunId, queueAgreement, drawSpotChecks, recordVerdict, spotChecks,
  BATCH_CANNOT_UNDO, activeModel, bandAcceptPlan, createBatch, drainEstimate, listModels,
  sendDeciderAccept, sendDeciderTrain,
} from '@tagave/db';
import { LOCAL_DECIDER_ID, jevSpecHash } from '@tagave/core';
import {
  AUTOTAGGER_DECIDER_ID, DEFAULT_AUTOTAGGER_CONFIG,
  startRunSchema, drawSpotChecksSchema, spotCheckQuerySchema, spotCheckVerdictSchema, acceptBandSchema,
  type AcceptPreview, type LocalModelsView, type AgreementView, type BandRow, type Population,
  type RunView, type SpotCheckItem,
} from '@tagave/shared';
import { getBoss } from '../../boss.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { sameSite } from '../../lib/sameSite.js';
import {
  UUID, ACTIVE_STATES, RESUMABLE_STATES, sql, orMissing, badRequest, assertLibrary, on, whileOn,
  runRows, runViews, runView, refuseUnlessReady, modelView, lockLibraryRuns, queueRun, runStateOf,
  gatedBands, spotCheckItem, currentHashes, acceptableRun, bandGateOf,
} from '../../lib/autotaggerViews.js';

export async function createAutotaggerRunsRoutes(fastify: FastifyInstance) {
  fastify.post('/libraries/:libraryId/autotagger/runs', async (request, reply): Promise<RunView> => {
    sameSite(request);
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    const parsed = startRunSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', 'population: needs_review, weak or backtest');
    await on();
    const { population } = parsed.data;
    const actor = request.user?.id ?? null;
    const runId = await whileOn(async (tx) => {
      await lockLibraryRuns(tx, libraryId);
      const config = await autotaggerConfig(tx, libraryId);
      // the local decider runs the model active now; a later training applies to later runs
      let deciderId = AUTOTAGGER_DECIDER_ID;
      let model = config.model;
      if (config.decider === LOCAL_DECIDER_ID) {
        const active = await activeModel(tx, libraryId, LOCAL_DECIDER_ID);
        if (!active) throw new ApiError(409, 'Conflict', 'No trained model');
        deciderId = LOCAL_DECIDER_ID;
        model = active.version;
      }
      await refuseUnlessReady(tx, libraryId, population, model, null, deciderId);
      const [row] = await tx<Array<{ id: string }>>`
        insert into decider_runs (library_id, decider_id, spec_hash, model_requested, population, started_by_user_id)
        values (${libraryId}, ${deciderId}, ${jevSpecHash()}, ${model}, ${population}, ${actor})
        returning id`;
      return row!.id;
    });
    await queueRun(libraryId, runId, () => sql()`
      update decider_runs set state = 'failed', message = 'not queued', finished_at = now() where id = ${runId} and state = 'queued'`, request.log);
    request.log.info({ event: 'autotagger.run_started', libraryId, runId, population, userId: actor }, 'decider run queued');
    reply.status(202);
    return runView(libraryId, runId);
  });

  fastify.get('/libraries/:libraryId/autotagger/runs', async (request): Promise<{ items: RunView[] }> => {
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    return { items: await runViews(libraryId, await runRows(libraryId)) };
  });

  fastify.get('/libraries/:libraryId/autotagger/runs/:runId', async (request): Promise<RunView> => {
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    return runView(libraryId, runId);
  });

  fastify.get('/libraries/:libraryId/autotagger/agreement', async (request): Promise<AgreementView> => {
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    // separate reads, no transaction: a missing module table reads as empty
    const runId = await latestBacktestRunId(sql(), libraryId);
    const backtest = runId ? { runId, rows: await backtestAgreement(sql(), runId) } : null;
    return { backtest, queue: await queueAgreement(sql(), libraryId) };
  });

  // ---- spot checks ----

  fastify.get('/libraries/:libraryId/autotagger/runs/:runId/bands', async (request): Promise<BandRow[]> => {
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    await runStateOf(libraryId, runId);
    const config = await orMissing(() => autotaggerConfig(sql(), libraryId), { ...DEFAULT_AUTOTAGGER_CONFIG });
    return gatedBands(sql(), runId, config.maxErrorRate);
  });

  fastify.post('/libraries/:libraryId/autotagger/runs/:runId/spot-checks/draw', async (request): Promise<{ drawn: number }> => {
    sameSite(request);
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    await runStateOf(libraryId, runId);
    const parsed = drawSpotChecksSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues, 'band (p99, p97, p95 or p90) and count (1 to 100)');
    await on();
    const { band, count } = parsed.data;
    const ids = await whileOn(async (tx) => {
      // the sample is drawn from all of the band's picks: only once the run has decided them all
      const [run] = await tx<Array<{ state: string }>>`select state from decider_runs where id = ${runId} and library_id = ${libraryId}`;
      if (!run) throw new ApiError(404, 'Not Found', 'Run not found');
      if (run.state !== 'done') throw new ApiError(409, 'Conflict', `Run is ${run.state}`);
      return drawSpotChecks(tx, runId, band, count);
    });
    request.log.info({ event: 'autotagger.spot_checks_drawn', libraryId, runId, band, drawn: ids.length, userId: request.user?.id ?? null }, 'spot checks drawn');
    return { drawn: ids.length };
  });

  fastify.get('/libraries/:libraryId/autotagger/runs/:runId/spot-checks', async (request): Promise<SpotCheckItem[]> => {
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    await runStateOf(libraryId, runId);
    const parsed = spotCheckQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues, 'Invalid filter');
    const rows = await spotChecks(sql(), runId, parsed.data);
    const current = await currentHashes(rows.map((r) => r.albumId));
    return rows.map((r) => spotCheckItem(r, current.get(r.albumId) ?? null));
  });

  fastify.put('/libraries/:libraryId/autotagger/spot-checks/:checkId', async (request, reply) => {
    sameSite(request);
    const { libraryId, checkId } = request.params as { libraryId: string; checkId: string };
    await assertLibrary(libraryId);
    if (!UUID.test(checkId)) throw new ApiError(404, 'Not Found', 'Spot check not found');
    const parsed = spotCheckVerdictSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', 'verdict: correct, wrong or unsure');
    await on();
    const actor = request.user?.id;
    if (!actor) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    const found = await whileOn((tx) => recordVerdict(tx, checkId, parsed.data.verdict, actor, libraryId));
    if (!found) throw new ApiError(404, 'Not Found', 'Spot check not found');
    request.log.info({ event: 'autotagger.spot_check_verdict', libraryId, checkId, verdict: parsed.data.verdict, userId: actor }, 'spot check verdict');
    return reply.status(204).send();
  });

  fastify.post('/libraries/:libraryId/autotagger/runs/:runId/resume', async (request, reply): Promise<RunView> => {
    sameSite(request);
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    await runStateOf(libraryId, runId);
    await on();
    const prior = await whileOn(async (tx) => {
      await lockLibraryRuns(tx, libraryId);
      const [run] = await tx<Array<{ state: string; decider_id: string; population: Population; spec_hash: string; model: string; pause_reason: string | null; message: string | null }>>`
        select state, decider_id, population, spec_hash, coalesce(decider_version, model_requested) as model, pause_reason, message
          from decider_runs where id = ${runId} and library_id = ${libraryId} for update`;
      if (!run) throw new ApiError(404, 'Not Found', 'Run not found');
      if (!RESUMABLE_STATES.includes(run.state)) throw new ApiError(409, 'Conflict', `Run is ${run.state}`);
      // the run asks the question it started with; a new run asks the new one
      if (run.spec_hash !== jevSpecHash()) throw new ApiError(409, 'Conflict', 'Question changed');
      await refuseUnlessReady(tx, libraryId, run.population, run.model, runId, run.decider_id);
      await tx`update decider_runs set state = 'queued', pause_reason = null, message = null, finished_at = null where id = ${runId}`;
      return run;
    });
    // not queued: back as it was, a failed run paused so it can be resumed again
    await queueRun(libraryId, runId, () => sql()`
      update decider_runs set state = 'paused', pause_reason = ${prior.pause_reason ?? 'stopped'}, message = ${prior.pause_reason ? prior.message : 'stopped: not queued again'}
       where id = ${runId} and state = 'queued'`, request.log);
    request.log.info({ event: 'autotagger.run_resumed', libraryId, runId, userId: request.user?.id ?? null }, 'decider run queued again');
    reply.status(202);
    return runView(libraryId, runId);
  });

  fastify.post('/libraries/:libraryId/autotagger/runs/:runId/cancel', async (request): Promise<RunView> => {
    sameSite(request);
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    const before = await runStateOf(libraryId, runId);
    // the run's job sees it before its next paid call and stops; off or not, a run can be cancelled
    const moved = await sql()`
      update decider_runs set state = 'cancelled', finished_at = now()
       where id = ${runId} and library_id = ${libraryId} and state = any(${ACTIVE_STATES}::text[])`;
    if (moved.count === 0) throw new ApiError(409, 'Conflict', `Run is ${before}`);
    // its job still waiting would hold the library's one waiting slot: cancelled with it
    const waiting = await waitingDeciderRunJobs(sql(), runId);
    if (waiting.length > 0) {
      try {
        await (await getBoss()).cancel('decider.run', waiting);
      } catch (err) {
        // the next start cancels it (a waiting job of a run that ended)
        request.log.warn({ err, event: 'autotagger.run_job_not_cancelled', libraryId, runId }, 'waiting decider run job not cancelled');
      }
    }
    request.log.info({ event: 'autotagger.run_cancelled', libraryId, runId, userId: request.user?.id ?? null }, 'decider run cancelled');
    return runView(libraryId, runId);
  });
  // ---- the local decider ----

  fastify.post('/libraries/:libraryId/autotagger/train', async (request, reply): Promise<{ queued: boolean }> => {
    sameSite(request);
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    await on();
    // one training per library at a time: a second request while one waits adds nothing
    const job = await sendDeciderTrain(await getBoss(), libraryId);
    request.log.info({ event: 'autotagger.train_requested', libraryId, queued: job !== null, userId: request.user?.id ?? null }, 'local decider training requested');
    reply.status(202);
    return { queued: job !== null };
  });

  fastify.get('/libraries/:libraryId/autotagger/models', async (request): Promise<LocalModelsView> => {
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    const models = (await listModels(sql(), libraryId, 20, LOCAL_DECIDER_ID)).map(modelView);
    return { active: models.find((m) => m.active) ?? null, models };
  });

  // ---- accepting a band ----

  fastify.get('/libraries/:libraryId/autotagger/runs/:runId/accept-preview', async (request): Promise<AcceptPreview> => {
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    await runStateOf(libraryId, runId);
    const parsed = acceptBandSchema.safeParse(request.query ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues, 'band: p99, p97, p95 or p90');
    const { band } = parsed.data;
    await acceptableRun(sql(), libraryId, runId);
    const row = await bandGateOf(sql(), libraryId, runId, band);
    const plan = await bandAcceptPlan(sql(), runId, band);
    const [links] = await sql()<Array<{ n: number }>>`select count(*)::int as n from mc_links where state = 'active'`;
    return {
      band,
      albums: plan.items.length,
      excludedWrong: plan.excludedWrong,
      alreadyAccepted: plan.alreadyAccepted,
      notPinned: plan.notPinned,
      gate: { upper: row?.upper ?? 1, allowed: row?.allowed ?? false, stillNeeded: row?.stillNeeded ?? null },
      cannotUndo: BATCH_CANNOT_UNDO,
      linkedApps: links?.n ?? 0,
      drain: await drainEstimate(sql(), libraryId),
    };
  });

  fastify.post('/libraries/:libraryId/autotagger/runs/:runId/accept', async (request, reply): Promise<{ batchId: string | null; albums: number }> => {
    sameSite(request);
    const { libraryId, runId } = request.params as { libraryId: string; runId: string };
    await assertLibrary(libraryId);
    await runStateOf(libraryId, runId);
    const parsed = acceptBandSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues, 'band: p99, p97, p95 or p90');
    await on();
    const { band } = parsed.data;
    const actor = request.user?.id ?? null;
    const made = await whileOn(async (tx) => {
      // one accept of a run's band at a time: a second click waits, then finds the albums taken
      await tx`select pg_advisory_xact_lock(hashtext(${`decider.accept-band:${runId}`}))`;
      const run = await acceptableRun(tx, libraryId, runId);
      const gate = await bandGateOf(tx, libraryId, runId, band);
      if (!gate?.allowed) throw new ApiError(409, 'Conflict', gate ? `Gate closed: ${gate.stillNeeded ?? 'more'} more checks` : 'No picks in this band');
      const plan = await bandAcceptPlan(tx, runId, band);
      if (plan.items.length === 0) return { batchId: null, albums: 0 };
      const version = run.decider_version ?? run.decider_id;
      const batchId = await createBatch(tx, {
        libraryId, deciderId: run.decider_id, deciderVersion: run.decider_version, decidedKind: 'model',
        startedByUserId: actor, runId, band,
        acceptFrom: run.population === 'weak' ? ['needs_review', 'unidentified'] : ['needs_review'],
        items: plan.items.map((i) => ({
          albumId: i.albumId, releaseId: i.releaseId, distance: i.distance, source: i.source, probability: i.probability,
          evidenceHash: i.evidenceHash, expectLastIdentifyAt: i.lastIdentifyAt,
          reason: `model accept: ${version}, probability ${(i.probability ?? 0).toFixed(4)}`,
        })),
      });
      await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id, payload)
               values (${libraryId}, ${actor}, 'autotagger.band_accepted', 'decider_batch', ${batchId},
                       ${JSON.stringify({ runId, band, albums: plan.items.length })}::text::jsonb)`;
      return { batchId, albums: plan.items.length };
    });
    if (made.batchId) {
      let queued = false;
      try {
        queued = Boolean(await sendDeciderAccept(await getBoss(), made.batchId));
      } catch (err) {
        request.log.error({ err, event: 'autotagger.accept_not_queued', libraryId, runId, batchId: made.batchId }, 'band accept not queued');
      }
      if (!queued) {
        // nothing accepted yet: the batch ends failed, its albums free for another accept
        await sql()`update decider_batches set state = 'failed', message = 'Accept not queued' where id = ${made.batchId} and state = 'queued'`;
        await sql()`update decider_batch_items set status = 'skipped', skip_reason = 'state' where batch_id = ${made.batchId} and status = 'pending'`;
        throw new ApiError(503, 'Service Unavailable', 'Accept not queued; retry');
      }
    }
    request.log.info({ event: 'autotagger.band_accepted', libraryId, runId, band, batchId: made.batchId, albums: made.albums, userId: actor }, 'band accept queued');
    reply.status(202);
    return made;
  });
}
