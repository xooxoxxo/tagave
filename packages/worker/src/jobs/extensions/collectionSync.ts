/**
 * Sync Discogs collection and map items to canonical releases (spec COL-1, GAP-3).
 */
import { eq, and, notInArray, sql as dsql, sql, lt, type SQL } from 'drizzle-orm';
import {
  libraries, collectionSources, collectionItems, releases, releaseGroups,
} from '@tagave/db';
import { conditionsFromNotes } from '@tagave/core';
import { openSecret } from '@tagave/core';
import type { WorkerContext } from '../../lib/context.js';
import { errorMessage } from '../../lib/dbErrors.js';
import { reportProgress } from '../identify/progress.js';
import {
  getProviders, discogsCall, type Providers,
} from '../../lib/providers.js';
import { libraryProviderSettings } from '../../lib/providers.js';
import { cached, cacheKey, TTLs, stripDiscogs } from '../../lib/providerCache.js';

export interface CollectionSyncJobData {
  libraryId: string;
  force?: boolean;
  remapOnly?: boolean;
}

const bg = { priority: 'background' as const };
const { randomUUID } = await import('crypto');

function discogsRelease(ctx: WorkerContext, p: Providers, id: number | string) {
  return cached(ctx.sql, 'discogs', cacheKey('release', id), TTLs.discogsEntity,
    () => discogsCall(ctx, p, () => p.discogs.getRelease(String(id), bg)),
    { strip: stripDiscogs });
}

export async function collectionSyncJob(ctx: WorkerContext, data: CollectionSyncJobData): Promise<void> {
  const { libraryId, remapOnly = false } = data;
  let jobRunId: string | null = null;

  try {
    const libRows = await ctx.db.select().from(libraries).where(eq(libraries.id, libraryId));
    if (libRows.length === 0) {
      await reportProgress(ctx, jobRunId, {
        libraryId,
        type: 'collection.sync',
        state: 'failed',
        error: 'Library not found',
      });
      return;
    }

    const lib = libRows[0]!;
    const settings = typeof lib.settings === 'string' ? JSON.parse(lib.settings) : (lib.settings ?? {});
    const discogsTokenSealed = (settings as Record<string, any>)['discogsToken'];
    if (!discogsTokenSealed) {
      await reportProgress(ctx, jobRunId, {
        libraryId,
        type: 'collection.sync',
        state: 'failed',
        error: 'Discogs token not configured',
      });
      return;
    }

    // The settings loader opens the sealed token with this host's APP_SECRET
    // and carries the contact string the providers refuse to run without.
    const providerSettings = await libraryProviderSettings(ctx, libraryId);
    if (!providerSettings.discogsToken) {
      await reportProgress(ctx, jobRunId, {
        libraryId, type: 'collection.sync', state: 'failed',
        error: 'Discogs token could not be opened on this host (APP_SECRET missing or different) — see tagave-doctor',
      });
      return;
    }
    const providers = getProviders(providerSettings);

    if (remapOnly) {
      await doMapping(ctx, jobRunId, libraryId);
      return;
    }

    jobRunId = await reportProgress(ctx, jobRunId, {
      libraryId,
      type: 'collection.sync',
      state: 'running',
      message: 'Getting user identity',
    });

    const identity = await discogsCall(ctx, providers,
      () => providers.discogs.getIdentity(bg));

    const existingSources = await ctx.db.select().from(collectionSources)
      .where(and(eq(collectionSources.libraryId, libraryId), eq(collectionSources.provider, 'discogs')));

    const sourceId = existingSources[0]?.id ?? randomUUID();
    if (existingSources.length === 0) {
      await ctx.db.insert(collectionSources).values({
        id: sourceId, libraryId, provider: 'discogs', username: identity.username, status: 'syncing',
      });
    } else {
      await ctx.db.update(collectionSources).set({ username: identity.username, status: 'syncing' })
        .where(eq(collectionSources.id, sourceId));
    }

    jobRunId = await reportProgress(ctx, jobRunId, {
      libraryId,
      type: 'collection.sync',
      state: 'running',
      message: 'Fetching collection metadata',
    });

    const folders = await discogsCall(ctx, providers,
      () => providers.discogs.listCollectionFolders(identity.username, bg));
    const fields = await discogsCall(ctx, providers,
      () => providers.discogs.getCollectionFields(identity.username, bg));

    await ctx.db.update(collectionSources).set({ folders })
      .where(eq(collectionSources.id, sourceId));

    const syncStart = new Date();
    let page = 1;
    let pages = 1;
    const seenIds = new Set<string>();

    while (page <= pages) {
      jobRunId = await reportProgress(ctx, jobRunId, {
        libraryId, type: 'collection.sync', state: 'running',
        done: (page - 1) * 100, total: pages * 100,
        message: `Fetching page ${page}/${pages}`,
      });

      const result = await discogsCall(ctx, providers,
        () => providers.discogs.listCollectionPage(identity.username, 0, page, bg));

      pages = result.pages;

      for (const item of result.items) {
        const providerItemId = String(item.instanceId);
        seenIds.add(providerItemId);

        const conditions = conditionsFromNotes(item.notes, fields);
        const basicInfo = {
          title: item.title, artists: item.artists,
          ...(item.year ? { year: item.year } : {}),
          labels: item.labels, formats: item.formats,
          genres: item.genres, styles: item.styles,
          ...(item.thumbUrl ? { thumbUrl: item.thumbUrl } : {}),
          ...(item.coverUrl ? { coverUrl: item.coverUrl } : {}),
        };

        const existing = await ctx.db.select().from(collectionItems)
          .where(and(eq(collectionItems.collectionSourceId, sourceId), eq(collectionItems.providerItemId, providerItemId)));

        const folderName = folders.find(f => f.id === item.folderId)?.name ?? 'Unknown';
        const baseData = {
          libraryId, collectionSourceId: sourceId, providerItemId,
          discogsReleaseId: item.releaseId, discogsMasterId: item.masterId ?? null,
          folderId: item.folderId, folderName, formats: item.formats, basicInfo,
          mediaCondition: conditions.mediaCondition ?? null,
          sleeveCondition: conditions.sleeveCondition ?? null,
          notes: conditions.notes ?? null, rating: item.rating ?? null,
          dateAdded: new Date(item.dateAdded), lastSeenAt: syncStart, removedAt: null,
        };

        if (existing.length === 0) {
          await ctx.db.insert(collectionItems).values({ id: randomUUID(), ...baseData, mappingState: 'unmapped' });
        } else {
          await ctx.db.update(collectionItems).set(pullSet(baseData))
            .where(and(eq(collectionItems.collectionSourceId, sourceId), eq(collectionItems.providerItemId, providerItemId)));
        }
      }

      page++;
    }

    // Mark removed items (spec GAP-3: use last_seen_at instead of seenIds to handle partial syncs)
    // Items unseen in this run stay unseen until absent in a complete run
    // Skip items with push_state 'pending'/'failed' (no instance id yet) — they were never synced to Discogs
    await ctx.db.update(collectionItems)
      .set({ removedAt: new Date() })
      .where(and(
        eq(collectionItems.collectionSourceId, sourceId),
        lt(collectionItems.lastSeenAt, syncStart), // typed column: drizzle serialises the Date; a raw sql fragment cannot
        dsql`removed_at is null`,
        eq(collectionItems.pushState, 'synced') // only mark synced items as removed
      ));

    await ctx.db.update(collectionSources)
      .set({ lastSyncAt: syncStart, itemCount: seenIds.size, status: 'ok', lastError: null })
      .where(eq(collectionSources.id, sourceId));

    await doMapping(ctx, jobRunId, libraryId);
  } catch (err) {
    ctx.logger.error({ err }, 'collection.sync failed');

    // Update source status to error (spec COL-1: persist error state for UI)
    const sourceRows = await ctx.db.select().from(collectionSources)
      .where(and(eq(collectionSources.libraryId, libraryId), eq(collectionSources.provider, 'discogs')));
    if (sourceRows.length > 0) {
      const errMsg = errorMessage(err);
      await ctx.db.update(collectionSources)
        .set({ status: 'error', lastError: errMsg })
        .where(eq(collectionSources.id, sourceRows[0]!.id));
    }

    throw err;
  }
}

async function doMapping(ctx: WorkerContext, jobRunId: string | null, libraryId: string): Promise<void> {
  jobRunId = await reportProgress(ctx, jobRunId, {
    libraryId, type: 'collection.sync', state: 'running',
    message: 'Mapping collection items',
  });

  const unmapped = await ctx.db.select().from(collectionItems)
    .where(and(
      eq(collectionItems.libraryId, libraryId),
      eq(collectionItems.mappingState, 'unmapped'),
      dsql`removed_at is null`,
      // a linked app's records are placed by connections.pull (attachParked), without calls out
      dsql`not collection_source_relayed(${collectionItems.collectionSourceId})`,
    ));

  let mapped = 0;
  const methods = new Map<string, number>();
  // Same loader as the pull phase: opens the sealed token and carries the
  // contact string; mapping only needs Discogs for the release fetch and
  // MusicBrainz for the URL lookup.
  const providerSettings = await libraryProviderSettings(ctx, libraryId);
  const providers = getProviders(providerSettings);

  for (const item of unmapped) {
    // Step (a): Try direct release_id lookup
    if (item.discogsReleaseId) {
      const rel = await ctx.db.select().from(releases)
        .where(eq(releases.discogsReleaseId, item.discogsReleaseId));

      if (rel.length > 0) {
        await ctx.db.update(collectionItems)
          .set({
            releaseId: rel[0]!.id, releaseGroupId: rel[0]!.releaseGroupId,
            mappingState: 'auto', mappingSource: 'release_id', mappedAt: new Date(),
          })
          .where(eq(collectionItems.id, item.id));
        mapped++;
        methods.set('release_id', (methods.get('release_id') ?? 0) + 1);
        continue;
      }
    }

    // Step (b): Try master_id lookup
    const masterId = item.discogsMasterId;
    if (masterId && masterId > 0) {
      const rg = await ctx.db.select().from(releaseGroups)
        .where(eq(releaseGroups.discogsmasterId, masterId));

      if (rg.length > 0) {
        await ctx.db.update(collectionItems)
          .set({
            releaseGroupId: rg[0]!.id,
            mappingState: 'auto', mappingSource: 'master_id', mappedAt: new Date(),
          })
          .where(eq(collectionItems.id, item.id));
        mapped++;
        methods.set('master_id', (methods.get('master_id') ?? 0) + 1);
        continue;
      }
    }

    // Step (c): Fetch Discogs release to get master_id, then retry (b)
    if (item.discogsReleaseId) {
      try {
        const dr = await discogsRelease(ctx, providers, item.discogsReleaseId);
        const fetchedMasterId = dr.discogsMasterId ? parseInt(dr.discogsMasterId, 10) : null;
        if (fetchedMasterId && fetchedMasterId > 0) {
          const rg = await ctx.db.select().from(releaseGroups)
            .where(eq(releaseGroups.discogsmasterId, fetchedMasterId));

          if (rg.length > 0) {
            await ctx.db.update(collectionItems)
              .set({
                discogsMasterId: fetchedMasterId, releaseGroupId: rg[0]!.id,
                mappingState: 'auto', mappingSource: 'discogs_release_fetch', mappedAt: new Date(),
              })
              .where(eq(collectionItems.id, item.id));
            mapped++;
            methods.set('discogs_release_fetch', (methods.get('discogs_release_fetch') ?? 0) + 1);
            continue;
          }
        }
      } catch (err) {
        ctx.logger.warn({ itemId: item.id, discogsId: item.discogsReleaseId, err }, 'Discogs release fetch failed, continuing');
      }
    }

    // Step (d): MB reverse bridge lookup via Discogs URL
    if (item.discogsReleaseId) {
      try {
        const discogsUrl = `https://www.discogs.com/release/${item.discogsReleaseId}`;
        const { mbCall } = await import('../../lib/providers.js');
        const { mbRelease, persistFetched } = await import('../identify/identifyAlbum.js');

        const lookupFn = async () => mbCall(ctx, () => providers.mb.lookupUrl(discogsUrl, { priority: 'background' }));
        const mbResult = await cached(
          ctx.sql,
          'musicbrainz',
          cacheKey('url', discogsUrl),
          TTLs.mbUrl,
          lookupFn,
          { strip: (x: any) => x }
        );

        // MB lookup returns { releaseMbids: string[], releaseGroupMbids: string[] }
        if (mbResult && Array.isArray(mbResult.releaseMbids) && mbResult.releaseMbids.length > 0) {
          const mbid = mbResult.releaseMbids[0];
          if (mbid) {
            const mbRel = await mbRelease(ctx, providers, mbid);

            if (mbRel && mbRel.id) {
              // Persist the fetched release and use its returned DB primary keys
              // (mbRel.id is a MusicBrainz MBID, not releases.id UUID; B-10).
              const { releaseId, releaseGroupId } = await persistFetched(ctx, mbRel);
              await ctx.db.update(collectionItems)
                .set({
                  releaseId, releaseGroupId,
                  mappingState: 'auto', mappingSource: 'mb_url', mappedAt: new Date(),
                })
                .where(eq(collectionItems.id, item.id));
              mapped++;
              methods.set('mb_url', (methods.get('mb_url') ?? 0) + 1);
              continue;
            }
          }
        }
      } catch (err) {
        ctx.logger.warn({ itemId: item.id, discogsId: item.discogsReleaseId, err }, 'MB URL lookup failed, continuing');
      }
    }
  }

  ctx.logger.info({ libraryId, mapped, unmapped: unmapped.length - mapped, methods: Object.fromEntries(methods) }, 'mapping complete');

  jobRunId = await reportProgress(ctx, jobRunId, {
    libraryId, type: 'collection.sync', state: 'completed',
    message: `Mapped ${mapped}/${unmapped.length}`,
  });
}

/** The Discogs fields an owner edits in tagave; pending_fields holds their names. */
export const DISCOGS_FIELDS = ['notes', 'mediaCondition', 'sleeveCondition'] as const;
export type DiscogsField = typeof DISCOGS_FIELDS[number];
const FIELD_COLUMN: Record<DiscogsField, string> = { notes: 'notes', mediaCondition: 'media_condition', sleeveCondition: 'sleeve_condition' };

/**
 * What a pull writes over a copy it already has. A field the owner changed in
 * tagave and Discogs has not confirmed (in pending_fields) keeps its value:
 * the check runs in the UPDATE itself, so an edit committed after the pull
 * read the row is still kept, and the push sends it.
 */
export function pullSet<T extends Record<DiscogsField, string | null>>(pulled: T): Omit<T, DiscogsField> & Record<DiscogsField, SQL> {
  const keep = (f: DiscogsField) =>
    sql`case when ${f} = any(pending_fields) then ${sql.raw(FIELD_COLUMN[f])} else ${pulled[f]} end`;
  return { ...pulled, notes: keep('notes'), mediaCondition: keep('mediaCondition'), sleeveCondition: keep('sleeveCondition') };
}

export interface CollectionPushJobData {
  libraryId: string;
  itemId: string;
  /** older jobs named the changed fields here; pending_fields on the item is the record now */
  fields?: DiscogsField[];
}

/**
 * Push collection item to Discogs (spec COL-3). One job per item at a time
 * (an advisory lock held for the whole job), so an edit saved while the copy
 * is still being added waits and then finds the instance: never a second add.
 */
export async function collectionPushJob(ctx: WorkerContext, data: CollectionPushJobData): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`collection-push:${data.itemId}`}, 0))`);
    await pushItem(ctx, data);
  });
}

async function pushItem(ctx: WorkerContext, data: CollectionPushJobData): Promise<void> {
  const { libraryId, itemId } = data;
  const logger = ctx.logger.child({ jobType: 'collection.push', libraryId, itemId });

  try {
    const itemRows = await ctx.db.select().from(collectionItems)
      .where(eq(collectionItems.id, itemId));

    if (itemRows.length === 0) {
      logger.warn('Item not found');
      return;
    }

    const item = itemRows[0]!;

    // Only a Discogs copy goes to Discogs: a copy kept in tagave alone (provider
    // 'tagave') or relayed by a linked app never does, whatever queued it.
    const [itemSource] = await ctx.db.select({ provider: collectionSources.provider }).from(collectionSources)
      .where(eq(collectionSources.id, item.collectionSourceId));
    if (itemSource?.provider !== 'discogs') {
      logger.warn({ provider: itemSource?.provider ?? null }, 'Not a Discogs copy; not pushing it');
      return;
    }

    const libRows = await ctx.db.select().from(libraries)
      .where(eq(libraries.id, libraryId));

    if (libRows.length === 0) {
      logger.warn('Library not found');
      return;
    }

    const settings = await libraryProviderSettings(ctx, libraryId);
    const providers = getProviders(settings);

    const identity = await discogsCall(ctx, providers, () => providers.discogs.getIdentity(bg));

    const source = (await ctx.db.select().from(collectionSources).where(eq(collectionSources.id, item.collectionSourceId)))[0]!;
    const fieldsList = await discogsCall(ctx, providers, () =>
      providers.discogs.getCollectionFields(identity.username, bg));

    const fields = source.fields || [];
    if (Array.isArray(fields) && fields.length === 0) {
      await ctx.db.update(collectionSources)
        .set({ fields: fieldsList as any })
        .where(eq(collectionSources.id, item.collectionSourceId));
    }

    // An edit of a copy already on Discogs sends only the fields the owner
    // changed (pending_fields), a cleared one as empty: a grade changed on
    // Discogs meanwhile is left alone. A new copy sends everything it has.
    const editing = !!item.providerItemId;
    const pending = new Set((item.pendingFields ?? []).filter((f): f is DiscogsField => (DISCOGS_FIELDS as readonly string[]).includes(f)));
    const toSend: DiscogsField[] = editing
      ? DISCOGS_FIELDS.filter((f) => pending.has(f))
      : DISCOGS_FIELDS.filter((f) => !!item[f] || pending.has(f));

    let instanceId: number;
    if (item.providerItemId) {
      instanceId = parseInt(item.providerItemId, 10);
      logger.info({ instanceId }, 'Item already on Discogs; not adding it again');
    } else {
      const addResult = await discogsCall(ctx, providers, () =>
        providers.discogs.addToCollection(
          identity.username,
          item.folderId || 1,
          item.discogsReleaseId!,
          bg
        ));
      instanceId = addResult.instanceId;

      // Immediately persist the instanceId before field/rating writes to prevent duplicates on retry
      const kept = await ctx.db.update(collectionItems)
        .set({ providerItemId: String(instanceId) })
        .where(eq(collectionItems.id, itemId))
        .returning({ id: collectionItems.id });

      // The owner pressed Undo while Discogs was answering: the row is gone,
      // so take the new instance back off Discogs instead of orphaning it.
      if (kept.length === 0) {
        await discogsCall(ctx, providers, () =>
          providers.discogs.removeFromCollection(identity.username, item.folderId || 1, item.discogsReleaseId!, instanceId, bg));
        logger.info({ instanceId }, 'Item was undone during the push; removed it from Discogs again');
        return;
      }
    }

    const fieldErrors: string[] = [];
    const failed = new Set<DiscogsField>();
    const fieldMap = Array.from(new Map(fieldsList.map(f => [f.name.toLowerCase(), f])).values());
    const label: Record<DiscogsField, string> = { notes: 'notes', mediaCondition: 'media condition', sleeveCondition: 'sleeve condition' };
    const discogsField = (f: DiscogsField) => fieldMap.find((d) =>
      f === 'notes' ? d.name.toLowerCase() === 'notes' : d.name.toLowerCase().includes(label[f]));
    for (const f of toSend) {
      const target = discogsField(f);
      if (!target) continue;
      const value = item[f] ?? '';
      if (value && target.type === 'dropdown' && target.options && !target.options.includes(value)) {
        fieldErrors.push(`Invalid ${label[f]} "${value}": not in available options`);
        failed.add(f);
        continue;
      }
      try {
        await discogsCall(ctx, providers, () =>
          providers.discogs.setCollectionField(identity.username, item.folderId || 1, item.discogsReleaseId!, instanceId, target.id, value, bg));
      } catch (err: any) {
        fieldErrors.push(`Failed to set ${label[f]}: ${err?.message || String(err)}`);
        failed.add(f);
      }
    }

    // a new copy's rating; an edit never changes it
    if (!editing && item.rating && item.rating > 0) {
      await discogsCall(ctx, providers, () =>
        providers.discogs.setCollectionRating(
          identity.username,
          item.folderId || 1,
          item.discogsReleaseId!,
          instanceId,
          item.rating!,
          bg
        )
      );
    }

    let basicInfo: Record<string, unknown> | undefined;
    if (!editing) {
      try {
        const release = await discogsRelease(ctx, providers, item.discogsReleaseId!);
        basicInfo = {
          title: release.title,
          artists: release.artists,
          year: release.year,
          formats: release.mediaList,
          thumb: release.images?.find(i => i.primary)?.url,
          thumbUrl: release.images?.find(i => i.primary)?.url,
        };
      } catch (err) {
        logger.warn({ err }, 'Failed to fetch basic info');
      }
    }

    // A field Discogs confirmed leaves pending_fields, unless the owner changed
    // it again since this job read it (that newer value waits for its own job).
    // A field that failed stays, so Retry sends it again.
    const sentValues: Record<string, string | null> = Object.fromEntries(toSend.filter((f) => !failed.has(f)).map((f) => [f, item[f] ?? null]));
    const confirmed = (f: DiscogsField) => f in sentValues
      ? sql`(${f} = any(pending_fields) and ${sql.raw(FIELD_COLUMN[f])} is not distinct from ${sentValues[f]})`
      : sql`false`;
    const stillPending = sql`array(select x from unnest(pending_fields || ${failed.size ? sql`array[${sql.join([...failed].map((f) => sql`${f}`), sql`, `)}]::text[]` : sql`'{}'::text[]`}) x
      where not (x = 'notes' and ${confirmed('notes')})
        and not (x = 'mediaCondition' and ${confirmed('mediaCondition')})
        and not (x = 'sleeveCondition' and ${confirmed('sleeveCondition')})
      group by x order by x)`;

    const hasFatalErrors = fieldErrors.length > 0;
    // a removal queued meanwhile keeps its 'removing' state; an edit saved
    // meanwhile keeps 'pending' (its own job is waiting behind this one)
    await ctx.db.execute(sql`
      update collection_items set
        pending_fields = ${stillPending},
        push_state = case
          when ${hasFatalErrors} then 'failed'
          when cardinality(${stillPending}) > 0 then 'pending'
          else 'synced' end,
        push_error = ${hasFatalErrors ? fieldErrors.join('; ') : null},
        ${editing ? sql`` : sql`date_added = now(),`}
        ${basicInfo ? sql`basic_info = ${JSON.stringify(basicInfo)}::jsonb,` : sql``}
        last_seen_at = now()
      where id = ${itemId} and push_state is distinct from 'removing'`);

    if (hasFatalErrors) {
      logger.warn({ instanceId, errors: fieldErrors }, 'Item pushed with field errors');
    } else {
      logger.info({ instanceId, fields: toSend }, editing ? 'Edit sent to Discogs' : 'Item pushed to Discogs');
    }
  } catch (err: any) {
    logger.error({ err }, 'Push failed');

    let errorMsg = err?.message || 'Unknown error';
    if (err?.retryAfterMs) {
      // Rate limit — let pg-boss retry
      throw err;
    }

    await ctx.db.update(collectionItems)
      .set({
        pushState: 'failed',
        pushError: errorMsg.substring(0, 500),
      })
      .where(eq(collectionItems.id, itemId))
      .catch(e => logger.warn({ e }, 'Failed to set error state'));
  }
}

export interface CollectionRemoveJobData {
  libraryId: string;
  itemId: string;
}

/**
 * Remove collection item from Discogs (spec COL-3).
 */
export async function collectionRemoveJob(ctx: WorkerContext, data: CollectionRemoveJobData): Promise<void> {
  const { libraryId, itemId } = data;
  const logger = ctx.logger.child({ jobType: 'collection.remove', libraryId, itemId });

  try {
    const itemRows = await ctx.db.select().from(collectionItems)
      .where(eq(collectionItems.id, itemId));

    if (itemRows.length === 0) {
      logger.warn('Item not found');
      return;
    }

    const item = itemRows[0]!;

    if (!item.providerItemId) {
      logger.warn('Provider item ID not set');
      return;
    }

    // Get library and settings
    const libRows = await ctx.db.select().from(libraries)
      .where(eq(libraries.id, libraryId));

    if (libRows.length === 0) {
      logger.warn('Library not found');
      return;
    }

    const settings = await libraryProviderSettings(ctx, libraryId);
    const providers = getProviders(settings);

    // Get identity
    const identity = await discogsCall(ctx, providers, () => providers.discogs.getIdentity(bg));

    // Remove from Discogs
    try {
      await discogsCall(ctx, providers, () =>
        providers.discogs.removeFromCollection(
          identity.username!,
          item.folderId || 1,
          item.discogsReleaseId!,
          parseInt(item.providerItemId!, 10),
          bg
        )
      );
    } catch (err: any) {
      // 404 = already removed, treat as success
      if (err?.status !== 404) {
        throw err;
      }
    }

    // Mark as removed
    await ctx.db.update(collectionItems)
      .set({
        removedAt: new Date(),
        pushState: 'synced',
      })
      .where(eq(collectionItems.id, itemId));

    logger.info('Item removed from Discogs');
  } catch (err: any) {
    logger.error({ err }, 'Remove failed');

    if (err?.retryAfterMs) {
      throw err;
    }

    // Set error state; the prefix tells Retry to remove again, not add again
    let errorMsg = `Removing from Discogs failed: ${err?.message || 'Unknown error'}`;
    await ctx.db.update(collectionItems)
      .set({
        pushState: 'failed',
        pushError: errorMsg.substring(0, 500),
      })
      .where(eq(collectionItems.id, itemId))
      .catch(e => logger.warn({ e }, 'Failed to set error state'));
  }
}
