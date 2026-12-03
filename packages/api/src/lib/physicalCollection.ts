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
import { sql, type SQL } from 'drizzle-orm';
import { MC_COLLECTION_PROVIDER, albumLiveSql, collectionItems, collectionSources } from '@tagave/db';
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
  /** collector fields, written with the copy (they stay in tagave) */
  collector?: CollectorColumns;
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
         -- only tagave's Discogs collection: a copy kept in tagave alone or relayed by a
         -- linked app never stands in for a Discogs add (it would never be pushed)
         and collection_source_id = ${sourceId}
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
      ...(input.collector ?? {}),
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
             where la.library_id = ${libraryId} and la.state != 'ignored' and ${sql.raw(albumLiveSql('la.id'))}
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
  /** the MusicBrainz release picked, kept even when tagave has no releases row for it */
  releaseMbid?: string | null;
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
  const same = sameCopyWhere(input);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`collection-add-tagave:${input.libraryId}:${same.key}`}, 0))`);
    const windowMs = input.anotherCopy ? ANOTHER_COPY_WINDOW_MS : DUPLICATE_WINDOW_MS;
    const [recent] = await tx.execute(sql`
      select id from collection_items
       where collection_source_id = ${sourceId} and removed_at is null
         and created_at > now() - make_interval(secs => ${windowMs / 1000})
         and ${same.where}
       order by created_at desc limit 1`) as unknown as Array<{ id: string }>;
    if (recent) return { kind: 'same_request' as const, itemId: recent.id };
    const [row] = await tx.insert(collectionItems).values({
      libraryId: input.libraryId,
      collectionSourceId: sourceId,
      discogsReleaseId: input.discogsReleaseId ?? null,
      releaseMbid: input.releaseMbid ?? null,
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

/**
 * Which earlier copy is this same add arriving twice: the strongest
 * identifier the add carries decides (barcode, then release, then release
 * group, then Discogs release), and a copy is only the same when it carries
 * the same one. Names and format decide only between copies that have none,
 * so a CD and a vinyl of one album added a minute apart are two copies.
 */
function sameCopyWhere(input: AddTagaveInput): { key: string; where: SQL } {
  const releaseId = input.link?.releaseId ?? null;
  const groupId = input.link?.releaseGroupId ?? null;
  const mbid = input.releaseMbid ?? null;
  const discogs = input.discogsReleaseId ?? null;
  const fmt = input.format ?? '';
  const sameRelease = sql`release_id is not distinct from ${releaseId} and release_mbid is not distinct from ${mbid}::uuid
    and discogs_release_id is not distinct from ${discogs}::int`;
  const sameFormat = sql`coalesce(formats->0->>'name', '') = ${fmt}`;
  if (input.collector.barcode) {
    return { key: `b:${input.collector.barcode}`, where: sql`barcode = ${input.collector.barcode} and ${sameRelease} and ${sameFormat}` };
  }
  if (releaseId || mbid || discogs) {
    return { key: `r:${releaseId ?? mbid ?? discogs}`, where: sql`barcode is null and ${sameRelease} and ${sameFormat}` };
  }
  if (groupId) {
    return { key: `g:${groupId}`, where: sql`barcode is null and release_group_id = ${groupId} and ${sameRelease} and ${sameFormat}` };
  }
  const title = (input.basicInfo.title ?? '').toLowerCase();
  const artist = (input.basicInfo.artists?.[0] ?? '').toLowerCase();
  return {
    key: `n:${artist}|${title}`,
    where: sql`barcode is null and release_group_id is null and ${sameRelease} and ${sameFormat}
      and lower(basic_info->>'title') = ${title} and lower(coalesce(basic_info->'artists'->>0, '')) = ${artist}`,
  };
}

/** tagave's own collection source of a library (provider 'tagave'), made the first time (as wantlist.ts does). */
async function tagaveSourceId(db: Db, libraryId: string): Promise<string> {
  const find = async () => (await db.execute(sql`select id from collection_sources where library_id = ${libraryId} and provider = 'tagave' limit 1`) as unknown as Array<{ id: string }>)[0];
  const found = await find();
  if (found) return found.id;
  // one per library (idx_collection_sources_one_tagave): a concurrent first add takes the other's
  const [made] = await db.execute(sql`
    insert into collection_sources (library_id, provider, status) values (${libraryId}, 'tagave', 'local')
    on conflict (library_id) where provider = 'tagave' do nothing
    returning id`) as unknown as Array<{ id: string }>;
  return made?.id ?? (await find())!.id;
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
    const [known] = await db.execute(sql`select id from release_groups where mbid::text = ${ref.releaseGroupMbid} limit 1`) as unknown as Array<{ id: string }>;
    releaseGroupId = known?.id ?? null;
  }
  // a group tagave has never seen is made only with a real title (never "Untitled"):
  // without one the add asks the owner for it
  if (!releaseGroupId && ref.releaseGroupMbid && ref.title?.trim()) {
    // release_groups.title is varchar(255); the copy keeps its full title in basic_info.
    // artist_credit in the catalogue's shape: an array of names.
    const title = ref.title.trim().slice(0, 255);
    const credit = ref.artist?.trim() ? JSON.stringify([ref.artist.trim()]) : null;
    const [rg] = await db.execute(sql`
      insert into release_groups (mbid, title, artist_credit)
      values (${ref.releaseGroupMbid}, ${title}, ${credit}::jsonb)
      on conflict (mbid) do update set title = release_groups.title
      returning id`) as unknown as Array<{ id: string }>;
    releaseGroupId = rg?.id ?? null;
  }
  if (!releaseGroupId) return null;
  const [album] = await db.execute(sql`
    select id from local_albums la
     where library_id = ${libraryId} and state != 'ignored' and ${sql.raw(albumLiveSql('la.id'))}
       and (release_group_id = ${releaseGroupId} or ${releaseId ? sql`release_id = ${releaseId}` : sql`false`})
     order by ${releaseId ? sql`(release_id = ${releaseId}) desc nulls last,` : sql``} created_at limit 1`) as unknown as Array<{ id: string }>;
  return { releaseId, releaseGroupId, localAlbumId: album?.id ?? null, mappingSource: 'owner' };
}
