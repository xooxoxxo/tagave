import type { FastifyInstance } from 'fastify';
import {
  AutotaggerStillOnError, UnknownModuleError, autotaggerConfig,
  clearTypesafeKey, markPayloadSeen, removeAutotaggerData, setAutotaggerConfig, setAutotaggerEnabled,
  setTypesafeKey, typesafeKeyHint, typesafeKeyHintOf,
} from '@tagave/db';
import { sealSecret } from '@tagave/core';
import {
  AUTOTAGGER_DECIDER_ID, autotaggerConfigPatchSchema, autotaggerKeySchema, autotaggerModuleSchema, deciderPriceSchema,
  type AutotaggerLibraryView, type AutotaggerModuleView, type PayloadPreview,
} from '@tagave/shared';
import { getBoss } from '../../boss.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { sameSite } from '../../lib/sameSite.js';
import {
  sql, badRequest, assertLibrary, on, whileOn, tablesPresent,
  moduleView, libraryView, previewOfAlbum, firstPreview,
} from '../../lib/autotaggerViews.js';
import { requireFreshStepUp } from '../core/stepUp.js';

export async function createAutotaggerSettingsRoutes(fastify: FastifyInstance) {
  // ---- Settings › Modules ----

  fastify.get('/settings/autotagger', async (): Promise<AutotaggerModuleView> => moduleView());

  fastify.put('/settings/autotagger', async (request): Promise<AutotaggerModuleView> => {
    sameSite(request);
    const parsed = autotaggerModuleSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', 'enabled (true or false) is required');
    await requireFreshStepUp(request);
    try {
      await setAutotaggerEnabled(sql(), parsed.data.enabled);
    } catch (err) {
      if (err instanceof UnknownModuleError) throw new ApiError(409, 'Conflict', 'Autotagger is not installed');
      throw err;
    }
    request.log.info({ event: parsed.data.enabled ? 'module.enable' : 'module.disable', module: 'autotagger', userId: request.user?.id }, 'autotagger switched');
    // on: the evidence its deciders read is backfilled for albums identified before it was kept
    // (only while on; a worker boot while on queues it again if this send is lost)
    if (parsed.data.enabled) {
      try {
        await (await getBoss()).send('evidence.backfill', {}, { singletonKey: 'evidence.backfill' });
      } catch (err) {
        request.log.warn({ err, event: 'autotagger.evidence_backfill_not_queued' }, 'evidence backfill not queued');
      }
    }
    return moduleView();
  });

  fastify.post('/settings/autotagger/remove-data', async (request, reply) => {
    sameSite(request);
    await requireFreshStepUp(request);
    const actor = request.user?.id ?? null;
    // off first, so no run starts while the rows go; the delete checks again,
    // with the switch's row locked, and refuses if it was turned back on
    try {
      await setAutotaggerEnabled(sql(), false);
    } catch (err) {
      // no ledger row: it was never on
      if (!(err instanceof UnknownModuleError)) throw err;
    }
    // the switch is recorded before the delete, so a failed delete still leaves the trail
    await sql()`insert into audit_log (library_id, actor_user_id, action, subject_type, payload)
              values (null, ${actor}, 'module.disable', 'module', ${JSON.stringify({ module: 'autotagger', for: 'remove_data' })}::text::jsonb)`;
    request.log.info({ event: 'module.disable', module: 'autotagger', userId: actor, for: 'remove_data' }, 'autotagger switched off to delete its data');
    let removed: Record<string, number>;
    try {
      // no table at all: never migrated, nothing to delete; some missing: an error
      removed = (await tablesPresent()) === 0 ? {} : await removeAutotaggerData(sql());
    } catch (err) {
      if (err instanceof AutotaggerStillOnError) throw new ApiError(409, 'Conflict', 'Autotagger was turned on again');
      request.log.error({ err, event: 'module.remove_data_failed', module: 'autotagger', userId: actor }, 'autotagger data not removed');
      // off, nothing deleted (one transaction), and a retry is safe
      return reply.status(500).send({ title: 'Data not removed', status: 500, detail: 'Autotagger: off · data: kept · retry: safe', enabled: false, removed: null });
    }
    await sql()`insert into audit_log (library_id, actor_user_id, action, subject_type, payload)
              values (null, ${request.user?.id ?? null}, 'module.remove_data', 'module', ${JSON.stringify({ module: 'autotagger', ...removed })}::text::jsonb)`;
    request.log.info({ event: 'module.remove_data', module: 'autotagger', userId: actor, ...removed }, 'autotagger data removed');
    const view: AutotaggerModuleView & { removed: Record<string, number> } = { ...(await moduleView()), removed };
    return view;
  });

  fastify.put('/settings/autotagger/prices', async (request): Promise<AutotaggerModuleView> => {
    sameSite(request);
    const parsed = deciderPriceSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues, 'Invalid price');
    const p = parsed.data;
    await sql()`
      insert into decider_prices (decider_id, model, per_million_input, currency)
      values (${AUTOTAGGER_DECIDER_ID}, ${p.model}, ${p.perMillionInput}, ${p.currency})
      on conflict (decider_id, model) do update
        set per_million_input = excluded.per_million_input, currency = excluded.currency, updated_at = now()`;
    return moduleView();
  });

  fastify.delete('/settings/autotagger/prices/:model', async (request): Promise<AutotaggerModuleView> => {
    sameSite(request);
    const { model } = request.params as { model: string };
    const valid = deciderPriceSchema.shape.model.safeParse(model);
    if (!valid.success) throw new ApiError(404, 'Not Found', 'Price not found');
    const gone = await sql()`delete from decider_prices where decider_id = ${AUTOTAGGER_DECIDER_ID} and model = ${valid.data}`;
    if (gone.count === 0) throw new ApiError(404, 'Not Found', 'Price not found');
    return moduleView();
  });

  // ---- one library ----

  fastify.get('/libraries/:libraryId/autotagger', async (request): Promise<AutotaggerLibraryView> => {
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    return libraryView(request, libraryId);
  });

  fastify.patch('/libraries/:libraryId/autotagger/config', async (request): Promise<AutotaggerLibraryView> => {
    sameSite(request);
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    await on();
    const parsed = autotaggerConfigPatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues, 'Invalid settings');
    await whileOn(async (tx) => {
      // Jev sends album data out at a cost: only with a key
      if (parsed.data.decider === 'jev' && (await typesafeKeyHint(tx, libraryId)) === null) throw new ApiError(409, 'Conflict', 'No TypeSafe key');
      return setAutotaggerConfig(tx, libraryId, parsed.data, (raw) => autotaggerConfigPatchSchema.parse(raw));
    });
    return libraryView(request, libraryId);
  });

  fastify.put('/libraries/:libraryId/autotagger/key', async (request): Promise<AutotaggerLibraryView> => {
    sameSite(request);
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    await on();
    const parsed = autotaggerKeySchema.safeParse(request.body ?? {});
    // the message never carries what was sent
    if (!parsed.success) throw new ApiError(400, 'Bad Request', 'key: 16 to 512 characters, no spaces, or null');
    await requireFreshStepUp(request);
    const plain = parsed.data.key;
    const actor = request.user?.id ?? null;
    const appSecret = process.env.APP_SECRET;
    if (plain !== null && !appSecret) throw new ApiError(503, 'Service Unavailable', 'APP_SECRET is not set');
    // the audit row names the library and who; never the key or its hint
    const action = plain === null ? 'autotagger.key_cleared' : 'autotagger.key_set';
    await whileOn(async (tx) => {
      if (plain === null) await clearTypesafeKey(tx, libraryId);
      else await setTypesafeKey(tx, libraryId, sealSecret(plain, appSecret!), typesafeKeyHintOf(plain));
      await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id)
               values (${libraryId}, ${actor}, ${action}, 'library', ${libraryId})`;
    });
    request.log.info({ event: action, libraryId, userId: actor }, plain === null ? 'autotagger key cleared' : 'autotagger key set');
    return libraryView(request, libraryId);
  });

  // ---- runs and the payload preview ----

  fastify.get('/libraries/:libraryId/autotagger/preview', async (request): Promise<PayloadPreview> => {
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    await on();
    const { albumId } = (request.query ?? {}) as { albumId?: string };
    const config = await autotaggerConfig(sql(), libraryId);
    if (albumId !== undefined) return previewOfAlbum(libraryId, albumId, config);
    const preview = await firstPreview(libraryId, config);
    if (!preview) throw new ApiError(404, 'Not Found', 'No album to show');
    return preview;
  });

  fastify.post('/libraries/:libraryId/autotagger/preview/seen', async (request): Promise<AutotaggerLibraryView> => {
    sameSite(request);
    const { libraryId } = request.params as { libraryId: string };
    await assertLibrary(libraryId);
    await on();
    const actor = request.user?.id;
    if (!actor) throw new ApiError(401, 'Unauthorized', 'Authentication required');
    // the audit row names the library and who; never the payload
    await whileOn(async (tx) => {
      await markPayloadSeen(tx, libraryId, actor);
      await tx`insert into audit_log (library_id, actor_user_id, action, subject_type, subject_id)
               values (${libraryId}, ${actor}, 'autotagger.payload_seen', 'library', ${libraryId})`;
    });
    request.log.info({ event: 'autotagger.payload_seen', libraryId, userId: actor }, 'autotagger payload seen');
    return libraryView(request, libraryId);
  });
}
