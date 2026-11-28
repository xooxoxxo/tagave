/**
 * A linked app's collection (Music Connections, consumer side): what
 * connections.pull lands from a `collection` feed (worker › jobs/mcLanding.ts)
 * and what revoking the link removes.
 *
 * Each link has one collection source of its own (provider
 * 'music-connections', mc_link_id the link), in the install's first library
 * (the one links read). Its records are collection_items keyed by the
 * remote's item key (provider_item_id); a tombstone deletes the record. Two
 * instances of one Discogs release are two records.
 *
 * Migration 0098 keeps the rules every reader shares: a relayed record is
 * never logged for tagave's own collection feed (the loop rule), one that
 * copies a record of tagave's own source is listed and counted once
 * (collection_item_listed), and while Music Connections is off none shows
 * (collection_item_shown). Nothing here is ever pushed to Discogs.
 */
import type postgres from 'postgres';

type Sql = postgres.Sql<any> | postgres.TransactionSql<any>;

/** collection_sources.provider of a relayed collection, whatever the remote. */
export const MC_COLLECTION_PROVIDER = 'music-connections';

/** collection_items.mapping_source of a record placed from the remote's album ids. */
export const MC_MAPPING_SOURCE = 'mc';

export type McFormatKind = 'vinyl' | 'cd' | 'cassette' | 'digital' | 'other';

/** One record as the feed sent it, with the album tagave placed it on (or none yet). */
export interface McCollectionRecord {
  key: string;
  releaseGroupId: string | null;
  releaseId: string | null;
  discogsReleaseId: number | null;
  discogsMasterId: number | null;
  artist: string;
  title: string;
  formats: Array<{ kind: McFormatKind; detail?: string }>;
  acquiredAt: string | null;
}

const FORMAT_NAME: Record<McFormatKind, string> = { vinyl: 'Vinyl', cd: 'CD', cassette: 'Cassette', digital: 'File', other: 'Other' };

/**
 * The protocol's formats in the shape Discogs copies keep (name and
 * descriptions), so the collection page reads a relayed record's format
 * like any other.
 */
export function discogsShapedFormats(formats: McCollectionRecord['formats']): Array<{ name: string; qty: string; descriptions?: string[] }> {
  return formats.map((f) => {
    const descriptions = (f.detail ?? '').split(',').map((d) => d.trim()).filter(Boolean);
    return { name: FORMAT_NAME[f.kind] ?? 'Other', qty: '1', ...(descriptions.length ? { descriptions } : {}) };
  });
}

/** The link's collection source, made the first time (null when the install has no library yet). */
export async function mcCollectionSource(sql: Sql, link: { id: string; service: string }): Promise<{ id: string; libraryId: string } | null> {
  const [found] = await sql<Array<{ id: string; library_id: string }>>`
    select id::text as id, library_id::text as library_id from collection_sources where mc_link_id = ${link.id}`;
  if (found) return { id: found.id, libraryId: found.library_id };
  const [made] = await sql<Array<{ id: string; library_id: string }>>`
    insert into collection_sources (library_id, provider, username, status, mc_link_id)
    select l.id, ${MC_COLLECTION_PROVIDER}, ${link.service.slice(0, 255)}, 'ok', ${link.id}
      from libraries l order by l.created_at, l.id limit 1
    on conflict (mc_link_id) where mc_link_id is not null do nothing
    returning id::text as id, library_id::text as library_id`;
  if (made) return { id: made.id, libraryId: made.library_id };
  const [again] = await sql<Array<{ id: string; library_id: string }>>`
    select id::text as id, library_id::text as library_id from collection_sources where mc_link_id = ${link.id}`;
  return again ? { id: again.id, libraryId: again.library_id } : null;
}

/**
 * Land one record. A record the owner placed by hand keeps its album while
 * the release stays the same; otherwise the album tagave found now wins, and
 * one found earlier stays until the release changes.
 */
export async function landMcCollectionRecord(sql: Sql, sourceId: string, r: McCollectionRecord): Promise<void> {
  const basicInfo = { title: r.title, artists: r.artist ? [r.artist] : [] };
  await sql`
    insert into collection_items as ci (library_id, collection_source_id, provider_item_id, discogs_release_id, discogs_master_id,
                                  release_id, release_group_id, formats, basic_info, date_added,
                                  mapping_state, mapping_source, mapped_at, last_seen_at, push_state)
    select s.library_id, s.id, ${r.key}, ${r.discogsReleaseId}, ${r.discogsMasterId},
           ${r.releaseId}::uuid, ${r.releaseGroupId}::uuid, ${JSON.stringify(discogsShapedFormats(r.formats))}::text::jsonb,
           ${JSON.stringify(basicInfo)}::text::jsonb, ${r.acquiredAt}::text::timestamptz,
           case when ${r.releaseGroupId}::uuid is null then 'unmapped' else 'auto' end,
           case when ${r.releaseGroupId}::uuid is null then null else ${MC_MAPPING_SOURCE} end,
           case when ${r.releaseGroupId}::uuid is null then null else now() end,
           now(), 'synced'
      from collection_sources s where s.id = ${sourceId}
    on conflict (collection_source_id, provider_item_id) do update set
      release_group_id = case
        when ci.mapping_state = 'manual' and ci.discogs_release_id is not distinct from excluded.discogs_release_id then ci.release_group_id
        when excluded.release_group_id is not null then excluded.release_group_id
        when ci.discogs_release_id is distinct from excluded.discogs_release_id then null
        else ci.release_group_id end,
      release_id = case
        when ci.mapping_state = 'manual' and ci.discogs_release_id is not distinct from excluded.discogs_release_id then ci.release_id
        when excluded.release_id is not null then excluded.release_id
        when ci.discogs_release_id is distinct from excluded.discogs_release_id then null
        else ci.release_id end,
      mapping_state = case
        when ci.mapping_state = 'manual' and ci.discogs_release_id is not distinct from excluded.discogs_release_id then 'manual'
        when excluded.release_group_id is not null then 'auto'
        when ci.discogs_release_id is distinct from excluded.discogs_release_id or ci.release_group_id is null then 'unmapped'
        else ci.mapping_state end,
      mapping_source = case
        when ci.mapping_state = 'manual' and ci.discogs_release_id is not distinct from excluded.discogs_release_id then ci.mapping_source
        when excluded.release_group_id is not null then excluded.mapping_source
        when ci.discogs_release_id is distinct from excluded.discogs_release_id then null
        else ci.mapping_source end,
      mapped_at = case when excluded.release_group_id is not null and ci.release_group_id is distinct from excluded.release_group_id
                       and ci.mapping_state is distinct from 'manual' then now() else ci.mapped_at end,
      discogs_release_id = excluded.discogs_release_id,
      discogs_master_id = excluded.discogs_master_id,
      formats = excluded.formats,
      basic_info = excluded.basic_info,
      date_added = excluded.date_added,
      last_seen_at = now()`;
}

/**
 * Place a link's records that landed with no album, now that tagave may know
 * it: by the Discogs release (a release carrying it, or a release group made
 * from it), then by the Discogs master. Only what tagave already has; never a
 * call to Discogs or MusicBrainz. One statement for the link. Returns how many
 * were placed.
 */
export async function attachMcCollection(sql: Sql, linkId: string): Promise<number> {
  const rows = await sql<Array<{ library_id: string }>>`
    with parked as (
      select ci.id, ci.discogs_release_id, ci.discogs_master_id
        from collection_items ci join collection_sources s on s.id = ci.collection_source_id
       where s.mc_link_id = ${linkId} and s.provider = ${MC_COLLECTION_PROVIDER}
         and ci.release_group_id is null and ci.mapping_state = 'unmapped'
         and (ci.discogs_release_id is not null or ci.discogs_master_id is not null)
    ), found as (
      select p.id,
             r.id as release_id,
             coalesce(r.release_group_id, byrel.id, bymaster.id) as release_group_id
        from parked p
        left join lateral (select id, release_group_id from releases
                            where p.discogs_release_id is not null and discogs_release_id = p.discogs_release_id
                            order by id limit 1) r on true
        left join lateral (select id from release_groups
                            where p.discogs_release_id is not null and discogs_release_id = p.discogs_release_id
                            order by id limit 1) byrel on true
        left join lateral (select id from release_groups
                            where p.discogs_master_id is not null and discogs_master_id = p.discogs_master_id
                            order by id limit 1) bymaster on true
    )
    update collection_items ci
       set release_group_id = f.release_group_id, release_id = coalesce(ci.release_id, f.release_id),
           mapping_state = 'auto', mapping_source = ${MC_MAPPING_SOURCE}, mapped_at = now()
      from found f
     where ci.id = f.id and f.release_group_id is not null
    returning ci.library_id::text as library_id`;
  for (const lib of new Set(rows.map((r) => r.library_id))) await markCollectionChanged(sql, lib);
  return rows.length;
}

/** A tombstone: the record is gone from the remote. */
export async function dropMcCollectionRecord(sql: Sql, sourceId: string, key: string): Promise<number> {
  return (await sql`delete from collection_items where collection_source_id = ${sourceId} and provider_item_id = ${key} returning id`).length;
}

/** A snapshot read to its end: the link's records it did not resend go. */
export async function sweepMcCollection(sql: Sql, linkId: string, since: string): Promise<number> {
  return (await sql`
    delete from collection_items ci using collection_sources s
     where s.id = ci.collection_source_id and s.mc_link_id = ${linkId} and s.provider = ${MC_COLLECTION_PROVIDER}
       and (ci.last_seen_at is null or ci.last_seen_at < ${since}::text::timestamptz)
    returning ci.id`).length;
}

/** The collection page's counts and the filter rail read the change at once. */
export async function markCollectionChanged(sql: Sql, libraryId: string): Promise<void> {
  await sql`insert into filter_rail_state (library_id, dirty_at) values (${libraryId}, now())
            on conflict (library_id) do update set dirty_at = now()`;
}

/**
 * Delete a link's relayed collection: its records, then its source (null:
 * every relayed source, the module's "remove the data"). The records go
 * first, while their source still says they are relayed, so nothing is
 * logged for tagave's own feed. Returns the records deleted.
 */
export async function purgeMcCollection(sql: Sql, linkId: string | null): Promise<number> {
  const sources = await sql<Array<{ id: string; library_id: string }>>`
    select id::text as id, library_id::text as library_id from collection_sources
     where provider = ${MC_COLLECTION_PROVIDER} and ${linkId === null ? sql`true` : sql`mc_link_id = ${linkId}`}`;
  let rows = 0;
  for (const s of sources) {
    rows += (await sql`delete from collection_items where collection_source_id = ${s.id} returning id`).length;
    await sql`delete from collection_sources where id = ${s.id}`;
    await markCollectionChanged(sql, s.library_id);
  }
  return rows;
}
