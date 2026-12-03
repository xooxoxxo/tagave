/**
 * Adding a physical copy (spec COL-3), made safe to click twice.
 *
 * Every add takes a transaction-scoped advisory lock on (library, Discogs
 * release) and looks for an active copy of the same release first (one on
 * its way out of Discogs, push_state 'removing', no longer counts):
 *   - one created in the last DUPLICATE_WINDOW_MS is the same click arriving
 *     twice (a double submit, a retry): answer with that item, add nothing;
 *   - an older copy tagave never placed (unmapped, or no album on disk) is
 *     the one the owner is telling us about: an add from an album links that
 *     copy to the album and adds nothing ("linked_existing");
 *   - an older copy already linked means the owner already has it: answer
 *     "already owned" so the page can ask "Add another copy?";
 *   - `anotherCopy` is the owner's yes, still guarded by a few seconds so the
 *     yes itself cannot land twice; the new item is marked extra_copy so
 *     duplicate detection leaves it alone.
 * Nothing reaches Discogs from here: a created item is queued for
 * collection.push, once, after the insert commits. A record relayed by a
 * linked app (Music Connections) is not tagave's to link or count here: the
 * add goes to tagave's own Discogs collection, and the relayed copy is then
 * listed once beside it.
 */
import { sql } from 'drizzle-orm';
import { MC_COLLECTION_PROVIDER, collectionItems, collectionSources } from '@tagave/db';
import { physicalFormatLabel } from '@tagave/core';
import type { getDb } from '../db.js';

type Db = ReturnType<typeof getDb>;

export const DUPLICATE_WINDOW_MS = 2 * 60_000;
export const ANOTHER_COPY_WINDOW_MS = 5_000;

export interface PhysicalLink {
  releaseId?: string | null;
  releaseGroupId?: string | null;
  localAlbumId?: string | null;
  /** 'owner' when the owner added it from an album; 'release_id' when the Discogs id matched a known release */
  mappingSource: string;
}

export interface AddPhysicalInput {
  libraryId: string;
  discogsReleaseId: number;
  link?: PhysicalLink | null;
  anotherCopy?: boolean;
  folderId?: number;
  mediaCondition?: string;
  sleeveCondition?: string;
  notes?: string;
  rating?: number;
  /** what the row shows until Discogs answers (the push replaces it) */
  basicInfo?: { title?: string; artists?: string[]; year?: number } | null;
}

export interface ExistingCopy {
  id: string;
  format: string | null;
  createdAt: string;
}

/** How a copy was placed before an add linked it: what Undo puts back. */
export interface PreviousLink {
  releaseId: string | null;
  releaseGroupId: string | null;
  localAlbumId: string | null;
  mappingState: string | null;
  mappingSource: string | null;
  mappedAt: string | null;
}

export type AddPhysicalResult =
  | { kind: 'created'; itemId: string }
  | { kind: 'same_request'; itemId: string }
  | { kind: 'linked_existing'; itemId: string; previous: PreviousLink }
  | { kind: 'already_owned'; existing: ExistingCopy[] };

interface ActiveRow {
  id: string;
  created_at: Date | string;
  formats: unknown;
  basic_info: Record<string, unknown> | null;
  mapping_state: string | null;
  mapping_source: string | null;
  mapped_at: Date | string | null;
  release_id: string | null;
  release_group_id: string | null;
  local_album_id: string | null;
}

/** A copy tagave never placed on an album: an add from an album should claim it. */
function isUnplaced(r: ActiveRow): boolean {
  return r.mapping_state === 'unmapped' || r.local_album_id == null;
}

/** A collection source as the page names it: Discogs, tagave (a copy kept in tagave alone), or the app a relayed one comes from. */
export function sourceLabel(provider: string, service: string | null): string {
  if (provider === 'tagave') return 'tagave';
  if (provider !== MC_COLLECTION_PROVIDER) return 'Discogs';
  if (service === 'music-id') return 'Discogs via Music ID';
  return service ? `Via ${service}` : 'Via a linked app';
}

export async function ensureCollectionSource(db: Db, libraryId: string): Promise<string> {
  // the Discogs source: tagave's own (provider 'tagave') holds only wantlist entries
  const rows = await db.execute(sql`select id from collection_sources where library_id = ${libraryId} and provider = 'discogs' order by created_at limit 1`) as unknown as Array<{ id: string }>;
  if (rows[0]) return rows[0].id;
  const [created] = await db.insert(collectionSources).values({ libraryId, provider: 'discogs' }).returning({ id: collectionSources.id });
  return created!.id;
}

export function copyFormat(row: { formats: unknown; basic_info: Record<string, unknown> | null }): string | null {
  return physicalFormatLabel(row.formats) ?? physicalFormatLabel(row.basic_info?.['formats']);
}

export async function addPhysicalItem(db: Db, input: AddPhysicalInput): Promise<AddPhysicalResult> {
  const sourceId = await ensureCollectionSource(db, input.libraryId);
  const folderId = input.folderId ?? 1;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`collection-add:${input.libraryId}:${input.discogsReleaseId}`}, 0))`);
    const active = await tx.execute(sql`
      select id, created_at, formats, basic_info, mapping_state, mapping_source, mapped_at,
             release_id, release_group_id, local_album_id
        from collection_items
       where library_id = ${input.libraryId}
         and discogs_release_id = ${input.discogsReleaseId}
         and removed_at is null
         and push_state is distinct from 'removing'
         and not collection_source_relayed(collection_source_id)
       order by created_at desc`) as unknown as ActiveRow[];

    const newest = active[0];
    const age = newest ? Date.now() - new Date(newest.created_at).getTime() : Infinity;
    if (newest && age < (input.anotherCopy ? ANOTHER_COPY_WINDOW_MS : DUPLICATE_WINDOW_MS)) {
      // the same click twice; an unlinked twin gets the link this click carried
      if (input.link && newest.mapping_state === 'unmapped') {
        await tx.update(collectionItems).set(linkFields(input.link)).where(sql`${collectionItems.id} = ${newest.id}`);
      }
      return { kind: 'same_request', itemId: newest.id };
    }
    // the owner already has this record, and tagave never knew which album it
    // is: this add says so. Link that copy; nothing new reaches Discogs.
    const unplaced = input.link && !input.anotherCopy ? active.filter(isUnplaced).at(-1) : undefined;
    if (unplaced && input.link) {
      await tx.update(collectionItems).set(linkFields(input.link)).where(sql`${collectionItems.id} = ${unplaced.id}`);
      return {
        kind: 'linked_existing',
        itemId: unplaced.id,
        previous: {
          releaseId: unplaced.release_id,
          releaseGroupId: unplaced.release_group_id,
          localAlbumId: unplaced.local_album_id,
          mappingState: unplaced.mapping_state,
          mappingSource: unplaced.mapping_source,
          mappedAt: unplaced.mapped_at ? new Date(unplaced.mapped_at).toISOString() : null,
        },
      };
    }
    if (newest && !input.anotherCopy) {
      return {
        kind: 'already_owned',
        existing: active.map((r) => ({ id: r.id, format: copyFormat(r), createdAt: new Date(r.created_at).toISOString() })),
      };
    }

    const [row] = await tx.insert(collectionItems).values({
      libraryId: input.libraryId,
      collectionSourceId: sourceId,
      discogsReleaseId: input.discogsReleaseId,
      folderId,
      folderName: 'Uncategorized',
      ...(input.mediaCondition ? { mediaCondition: input.mediaCondition } : {}),
      ...(input.sleeveCondition ? { sleeveCondition: input.sleeveCondition } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.rating ? { rating: input.rating } : {}),
      ...(input.basicInfo ? { basicInfo: input.basicInfo } : {}),
      ...(input.link ? linkFields(input.link) : { mappingState: 'unmapped' }),
      // the owner said "Add another copy": two copies they really own
      ...(newest && input.anotherCopy ? { extraCopy: true } : {}),
      pushState: 'pending',
    }).returning({ id: collectionItems.id });
    return { kind: 'created', itemId: row!.id };
  });
}

export function linkFields(link: PhysicalLink) {
  return {
    releaseId: link.releaseId ?? null,
    releaseGroupId: link.releaseGroupId ?? null,
    localAlbumId: link.localAlbumId ?? null,
    // the owner said which album it is ('manual', the schema's word for an
    // owner decision); anything else is tagave's own match
    mappingState: link.mappingSource === 'owner' ? 'manual' : 'auto',
    mappingSource: link.mappingSource,
    mappedAt: new Date(),
  };
}

/**
 * Where a Discogs release already sits in the library: the release that
 * carries that Discogs id, its release group, and the album on disk matched
 * to either. Empty when tagave has never seen the release.
 */
export async function linkForDiscogsRelease(db: Db, libraryId: string, discogsReleaseId: number): Promise<PhysicalLink | null> {
  const rows = await db.execute(sql`
    select r.id as release_id, r.release_group_id,
           (select la.id from local_albums la
             where la.library_id = ${libraryId} and la.state != 'ignored'
               and (la.release_id = r.id or la.release_group_id = r.release_group_id)
             order by (la.release_id = r.id) desc, la.created_at
             limit 1) as local_album_id
      from releases r
     where r.discogs_release_id = ${discogsReleaseId}
     limit 1`) as unknown as Array<{ release_id: string; release_group_id: string | null; local_album_id: string | null }>;
  const r = rows[0];
  if (!r) return null;
  return { releaseId: r.release_id, releaseGroupId: r.release_group_id, localAlbumId: r.local_album_id, mappingSource: 'release_id' };
}

/** The collector fields as columns: only those the request carries (undefined leaves a column alone). */
export interface CollectorColumns {
  shelfLocation?: string | null;
  purchaseDate?: string | null;
  purchasePriceCents?: number | null;
  purchaseCurrency?: string | null;
  purchaseShop?: string | null;
  matrixRunout?: string | null;
  barcode?: string | null;
}

type Loose<T> = { [K in keyof T]?: T[K] | undefined };

export function collectorColumns(b: Loose<CollectorColumns>): CollectorColumns {
  const out: CollectorColumns = {};
  for (const k of ['shelfLocation', 'purchaseDate', 'purchasePriceCents', 'purchaseCurrency', 'purchaseShop', 'matrixRunout', 'barcode'] as const) {
    if (b[k] !== undefined) (out as Record<string, unknown>)[k] = b[k];
  }
  return out;
}

export interface AddTagaveInput {
  libraryId: string;
  link: PhysicalLink | null;
  discogsReleaseId?: number | null;
  basicInfo: { title?: string; artists?: string[]; year?: number };
  format: string | null;
  collector: CollectorColumns;
  mediaCondition?: string | null;
  sleeveCondition?: string | null;
  notes?: string | null;
  anotherCopy?: boolean;
}

/**
 * A copy kept in tagave alone (Record Store Mode): under tagave's own
 * collection source (provider 'tagave'), never pushed to Discogs (push_state
 * 'synced', no provider item). Safe to click twice: the same copy (same
 * barcode, release or title and artist) added within DUPLICATE_WINDOW_MS is
 * the same click, unless the owner said "Add another copy".
 */
export async function addTagaveItem(db: Db, input: AddTagaveInput): Promise<{ kind: 'created' | 'same_request'; itemId: string }> {
  const sourceId = await tagaveSourceId(db, input.libraryId);
  const key = input.collector.barcode ?? input.link?.releaseId ?? input.link?.releaseGroupId
    ?? `${(input.basicInfo.artists ?? []).join('|').toLowerCase()}|${(input.basicInfo.title ?? '').toLowerCase()}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`collection-add-tagave:${input.libraryId}:${key}`}, 0))`);
    const windowMs = input.anotherCopy ? ANOTHER_COPY_WINDOW_MS : DUPLICATE_WINDOW_MS;
    const [recent] = await tx.execute(sql`
      select id from collection_items
       where collection_source_id = ${sourceId} and removed_at is null
         and created_at > now() - make_interval(secs => ${windowMs / 1000})
         and (${input.collector.barcode ? sql`barcode = ${input.collector.barcode}` : sql`false`}
              or ${input.link?.releaseId ? sql`release_id = ${input.link.releaseId}` : sql`false`}
              or ${input.link?.releaseGroupId && !input.link.releaseId ? sql`release_group_id = ${input.link.releaseGroupId}` : sql`false`}
              or (lower(basic_info->>'title') = ${(input.basicInfo.title ?? '').toLowerCase()}
                  and lower(coalesce(basic_info->'artists'->>0, '')) = ${(input.basicInfo.artists?.[0] ?? '').toLowerCase()}))
       order by created_at desc limit 1`) as unknown as Array<{ id: string }>;
    if (recent) return { kind: 'same_request' as const, itemId: recent.id };
    const [row] = await tx.insert(collectionItems).values({
      libraryId: input.libraryId,
      collectionSourceId: sourceId,
      discogsReleaseId: input.discogsReleaseId ?? null,
      formats: input.format ? [{ name: input.format, qty: '1' }] : [],
      basicInfo: input.basicInfo,
      dateAdded: new Date(),
      ...(input.mediaCondition ? { mediaCondition: input.mediaCondition } : {}),
      ...(input.sleeveCondition ? { sleeveCondition: input.sleeveCondition } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
      ...input.collector,
      ...(input.link ? linkFields(input.link) : { mappingState: 'unmapped' }),
      ...(input.anotherCopy ? { extraCopy: true } : {}),
      pushState: 'synced',
    }).returning({ id: collectionItems.id });
    return { kind: 'created' as const, itemId: row!.id };
  });
}

/** tagave's own collection source of a library (provider 'tagave'), made the first time (as wantlist.ts does). */
async function tagaveSourceId(db: Db, libraryId: string): Promise<string> {
  const rows = await db.execute(sql`select id from collection_sources where library_id = ${libraryId} and provider = 'tagave' order by created_at limit 1`) as unknown as Array<{ id: string }>;
  if (rows[0]) return rows[0].id;
  const [created] = await db.insert(collectionSources).values({ libraryId, provider: 'tagave', status: 'local' }).returning({ id: collectionSources.id });
  return created!.id;
}

/**
 * Where a MusicBrainz release or release group already sits in the library:
 * the release, its group and the album on disk. A release group tagave has
 * never seen is made from the names the request carries (as Lidarr Get does
 * for the wantlist), so the copy can be asked for in Lidarr.
 */
export async function linkForMusicBrainz(
  db: Db, libraryId: string, ref: { releaseMbid?: string | undefined; releaseGroupMbid?: string | undefined; title?: string | undefined; artist?: string | undefined },
): Promise<PhysicalLink | null> {
  let releaseId: string | null = null;
  let releaseGroupId: string | null = null;
  if (ref.releaseMbid) {
    const [r] = await db.execute(sql`select id, release_group_id from releases where mbid::text = ${ref.releaseMbid} limit 1`) as unknown as Array<{ id: string; release_group_id: string }>;
    if (r) { releaseId = r.id; releaseGroupId = r.release_group_id; }
  }
  if (!releaseGroupId && ref.releaseGroupMbid) {
    const title = ref.title?.trim() || 'Untitled';
    const credit = ref.artist?.trim() ? JSON.stringify([{ name: ref.artist.trim() }]) : null;
    const [rg] = await db.execute(sql`
      insert into release_groups (mbid, title, artist_credit)
      values (${ref.releaseGroupMbid}, ${title}, ${credit}::jsonb)
      on conflict (mbid) do update set title = release_groups.title
      returning id`) as unknown as Array<{ id: string }>;
    releaseGroupId = rg?.id ?? null;
  }
  if (!releaseGroupId) return null;
  const [album] = await db.execute(sql`
    select id from local_albums
     where library_id = ${libraryId} and state != 'ignored'
       and (release_group_id = ${releaseGroupId} or ${releaseId ? sql`release_id = ${releaseId}` : sql`false`})
     order by ${releaseId ? sql`(release_id = ${releaseId}) desc nulls last,` : sql``} created_at limit 1`) as unknown as Array<{ id: string }>;
  return { releaseId, releaseGroupId, localAlbumId: album?.id ?? null, mappingSource: 'owner' };
}
