-- tagave reads a linked app's collection feed (Music Connections, consumer
-- side). Each link that sends a collection gets one collection source of its
-- own (provider 'music-connections', mc_link_id the link); its records land
-- in collection_items like a Discogs copy, keyed by the remote's item key.
--
-- Three rules follow, kept here so every reader gets them from one place:
--
--   1. The loop rule. tagave serves its own collection (album.collection@1)
--      to linked apps and now reads one from them: a relayed record must
--      never go back out. The collection_items trigger logs no change for a
--      relayed record, facet_present and the release-group touch ignore
--      them, so neither an upsert nor a delete for one is ever logged.
--   2. Listed once. A relayed record of a Discogs release tagave's own
--      source already holds is a copy of that one: collection_item_listed
--      says whether a record is listed and counted. Only the same release
--      counts: a vinyl and a CD of one album are two records. Whether an
--      album is owned is an exists on its release group, so it counts once
--      whatever the records.
--   3. The module switch. While Music Connections is off its records show
--      nowhere: collection_item_shown and collection_item_listed are false.
--
-- Revoke and "remove the data" delete the source and its records first (db ›
-- mcCollection.ts). Any other way a link row goes (a person deleted, a revoked
-- link removed) is caught by a trigger on mc_links that does the same before
-- the row goes, records first, so nothing is logged for tagave's own feed.
-- The column is set null only as a last resort.
-- Additive: a new column, an index and functions. Re-runnable. An older
-- version ignores the column; the functions it would call keep working.
set local lock_timeout = '20s';

alter table collection_sources
  add column if not exists mc_link_id uuid references mc_links(id) on delete set null;

create unique index if not exists idx_collection_sources_mc_link on collection_sources (mc_link_id) where mc_link_id is not null;

-- collection_item_listed looks up a record's Discogs release among the library's own.
create index if not exists idx_collection_items_discogs_release on collection_items (library_id, discogs_release_id);

-- Whether a collection source relays a linked app's collection.
create or replace function collection_source_relayed(src uuid) returns boolean
language sql stable as $$
  select exists (select 1 from collection_sources s where s.id = src and s.provider = 'music-connections')
$$;

-- Whether a record shows at all: tagave's own always; a relayed one only
-- while Music Connections is on (installed_modules row 'mc', as mcEnabled).
create or replace function collection_item_shown(ci collection_items) returns boolean
language sql stable as $$
  select not collection_source_relayed(ci.collection_source_id)
      or exists (select 1 from installed_modules m where m.id = 'mc' and m.enabled)
$$;

-- Whether a record is listed and counted: shown, and for a relayed one, not
-- a copy of a record tagave's own source holds (the same Discogs release).
create or replace function collection_item_listed(ci collection_items) returns boolean
language sql stable as $$
  select case
    when not collection_source_relayed(ci.collection_source_id) then true
    when not exists (select 1 from installed_modules m where m.id = 'mc' and m.enabled) then false
    when ci.discogs_release_id is null then true
    else not exists (
      select 1 from collection_items own
        join collection_sources os on os.id = own.collection_source_id and os.provider <> 'music-connections'
       where own.library_id = ci.library_id and own.discogs_release_id = ci.discogs_release_id
         and own.removed_at is null and own.push_state is distinct from 'removing')
  end
$$;

-- A link row going by any path (a person deleted, a revoked link removed):
-- its relayed collection goes first, records before their source, while the
-- source still says they are relayed.
create or replace function mc_links_purge_collection() returns trigger language plpgsql as $$
declare s record;
begin
  for s in select id, library_id from collection_sources where mc_link_id = old.id and provider = 'music-connections' loop
    delete from collection_items where collection_source_id = s.id;
    delete from collection_sources where id = s.id;
    if exists (select 1 from libraries l where l.id = s.library_id) then
      insert into filter_rail_state (library_id, dirty_at) values (s.library_id, now())
      on conflict (library_id) do update set dirty_at = now();
    end if;
  end loop;
  return old;
end $$;

drop trigger if exists mc_links_purge_collection on mc_links;
create trigger mc_links_purge_collection before delete on mc_links
  for each row execute function mc_links_purge_collection();

-- album.collection@1's presence check (0058), without relayed records.
create or replace function facet_present(fct text, lib uuid, usr uuid, k text) returns boolean
language plpgsql stable as $$
declare
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  rg uuid;
  day date;
begin
  if fct = 'album.rating@1' then
    if k !~ uuid_re then return false; end if;
    return exists (select 1 from user_reviews r
                    where r.library_id = lib and r.user_id = usr and r.release_group_id = k::uuid and r.rating is not null);
  elsif fct = 'album.listens@1' then
    if split_part(k, ':', 1) !~ uuid_re or split_part(k, ':', 2) !~ '^\d{4}-\d{2}-\d{2}$' then return false; end if;
    rg := split_part(k, ':', 1)::uuid;
    day := split_part(k, ':', 2)::date;
    return exists (select 1 from listens l
                    where l.library_id = lib and l.user_id = usr and l.release_group_id = rg
                      and l.listened_at >= (day::timestamp at time zone 'UTC')
                      and l.listened_at < ((day + 1)::timestamp at time zone 'UTC'));
  elsif fct = 'album.identity@1' then
    if k !~ uuid_re then return false; end if;
    return exists (select 1 from local_albums la
                    where la.library_id = lib and la.state = 'matched' and la.release_group_id = k::uuid);
  elsif fct = 'album.collection@1' then
    if k ~ uuid_re then
      return exists (select 1 from collection_items ci
                      where ci.library_id = lib and ci.removed_at is null and ci.release_group_id = k::uuid
                        and not collection_source_relayed(ci.collection_source_id))
          or exists (select 1 from local_albums la
                      where la.library_id = lib and la.state = 'matched' and la.release_group_id = k::uuid
                        and exists (select 1 from local_tracks lt join files af on af.id = lt.audio_file_id
                                     where lt.local_album_id = la.id and af.status not in ('missing', 'archived')));
    elsif k ~ '^discogs-release:\d{1,10}$' then
      return exists (select 1 from collection_items ci
                      where ci.library_id = lib and ci.removed_at is null and ci.release_group_id is null
                        and ci.discogs_release_id = substr(k, 17)::bigint
                        and not collection_source_relayed(ci.collection_source_id));
    elsif k ~ ('^collection-item:' || substr(uuid_re, 2)) then
      return exists (select 1 from collection_items ci
                      where ci.library_id = lib and ci.removed_at is null and ci.release_group_id is null
                        and ci.discogs_release_id is null and ci.id = substr(k, 17)::uuid
                        and not collection_source_relayed(ci.collection_source_id));
    end if;
    return false;
  end if;
  return false;
end $$;

-- collection_items → collection (0048), relayed records left out. A record
-- whose source is already gone is logged as before (a Discogs source deleted
-- with its copies); a relayed source's records are deleted before it.
create or replace function facet_trg_collection_items() returns trigger language plpgsql as $$
declare l uuid[]; k text[];
begin
  if tg_op = 'INSERT' then
    select array_agg(library_id), array_agg(facet_collection_key(release_group_id, discogs_release_id, id)) into l, k
      from new_rows where removed_at is null and not collection_source_relayed(collection_source_id);
  elsif tg_op = 'DELETE' then
    select array_agg(library_id), array_agg(facet_collection_key(release_group_id, discogs_release_id, id)) into l, k
      from old_rows where not collection_source_relayed(collection_source_id);
  else
    select array_agg(c.l), array_agg(c.k) into l, k from (
      select n.library_id as l, facet_collection_key(n.release_group_id, n.discogs_release_id, n.id) as k,
             o.library_id as ol, facet_collection_key(o.release_group_id, o.discogs_release_id, o.id) as ok
        from new_rows n join old_rows o on o.id = n.id
       where (n.release_group_id, n.discogs_release_id, n.discogs_master_id, n.formats, n.date_added, n.removed_at, n.basic_info, n.library_id)
             is distinct from (o.release_group_id, o.discogs_release_id, o.discogs_master_id, o.formats, o.date_added, o.removed_at, o.basic_info, o.library_id)
         and not collection_source_relayed(n.collection_source_id)
    ) d cross join lateral (values (d.l, d.k), (d.ol, d.ok)) as c(l, k);
  end if;
  perform facet_log('album.collection@1', l, array_fill(null::uuid, array[coalesce(cardinality(k), 0)]), k);
  return null;
end $$;

-- release_groups → every feed that names the album (0048), relayed records left out.
create or replace function facet_touch_release_groups(ids uuid[], gone boolean) returns void language plpgsql as $$
declare l uuid[]; u uuid[]; k text[];
begin
  if ids is null or cardinality(ids) = 0 then return; end if;
  if not gone then
    select array_agg(library_id), array_agg(user_id), array_agg(release_group_id::text) into l, u, k
      from (select distinct library_id, user_id, release_group_id from user_reviews
             where release_group_id = any(ids) and rating is not null) s;
    perform facet_log('album.rating@1', l, u, k);
    select array_agg(library_id), array_agg(user_id), array_agg(key) into l, u, k
      from (select distinct library_id, user_id, facet_listen_key(release_group_id, listened_at) as key from listens
             where release_group_id = any(ids)) s;
    perform facet_log('album.listens@1', l, u, k);
  end if;
  select array_agg(library_id), array_agg(key) into l, k
    from (select library_id, release_group_id::text as key from collection_items
           where release_group_id = any(ids) and removed_at is null and not collection_source_relayed(collection_source_id)
          union
          select library_id, release_group_id::text from local_albums
           where release_group_id = any(ids) and state = 'matched') s;
  perform facet_log('album.collection@1', l, array_fill(null::uuid, array[coalesce(cardinality(k), 0)]), k);
  select array_agg(library_id), array_agg(key) into l, k
    from (select distinct library_id, release_group_id::text as key from local_albums
           where release_group_id = any(ids) and state = 'matched') s;
  perform facet_log('album.identity@1', l, array_fill(null::uuid, array[coalesce(cardinality(k), 0)]), k);
end $$;
