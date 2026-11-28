-- How far mc.purge has removed tombstones from each feed (Music Connections).
--
-- A feed is one facet of one library, for one person (ratings, listens) or
-- for the library (collection, identity: user_id null), the same scope
-- readFacetChanges filters on. A linked app's cursor is the time of the last
-- change it was served, and a feed that has not changed hands back the same
-- cursor, so a cursor's age says nothing about what it missed. What it can
-- miss is a tombstone mc.purge removed after the cursor was handed out. So
-- mc.purge records here, per feed, the newest changed_at of any tombstone it
-- removed, and a feed answers 410 Gone only to a cursor at or before that
-- time. The mark only moves forward (greatest()).
--
-- mc.purge removes a tombstone only when no other row of its feed is as old,
-- so every row left in a feed is newer than its mark and no cursor the feed
-- hands out is ever behind it.
--
-- Upgrading. Until now mc.purge removed every tombstone older than 90 days
-- and recorded nothing, and the feeds' 90-day age rule was what made that
-- safe. So facet_purge_marks_backfill() below, run once here, sets every
-- feed's mark to 90 days ago and moves every row at or before then forward
-- to now, in its old order, so no row is left behind a mark. A linked app
-- offline for longer than 90 days gets 410 and takes a fresh snapshot, as
-- before; every linked app receives the older part of each feed once more.
--
-- Rows go with their library or person, like facet_changes. Additive: a new
-- table and a function. Re-runnable: the backfill does nothing once any mark
-- exists. An older version ignores both.
set local lock_timeout = '20s';

create table if not exists facet_purge_marks (
  facet text not null check (facet in ('album.rating@1', 'album.collection@1', 'album.listens@1', 'album.identity@1')),
  library_id uuid not null references libraries(id) on delete cascade,
  user_id uuid references users(id) on delete cascade,
  purged_through timestamptz not null,
  updated_at timestamptz not null default now(),
  constraint facet_purge_marks_scope_key unique nulls not distinct (facet, library_id, user_id)
);

-- The upgrade backfill (see above). Every feed scope gets a mark, empty ones
-- too: the library's feeds (album.collection@1, album.identity@1, user_id
-- null) for every library, a person's (album.rating@1, album.listens@1) for
-- every person and library. That split is api › lib/mcFeeds.ts › FACET_OF and
-- PERSONAL, and what the triggers write (0048: ratings and listens carry the
-- person, collection and identity null).
--
-- One statement, not batches: the runner applies each file in one
-- transaction, so batches would hold their locks to the end anyway. The
-- update takes only a row exclusive lock on facet_changes, which the
-- triggers' inserts share, and row locks on old rows, which only mc.purge
-- touches; lock_timeout bounds the wait for those, not the run. The moved
-- rows are spaced a microsecond apart from the statement's clock, so a few
-- may sit just ahead of the clock; the feeds never read past the clock
-- (facetLogHorizon), so none is served before a row written after it.
create or replace function facet_purge_marks_backfill() returns integer language plpgsql as $$
declare
  legacy timestamptz := now() - interval '90 days';
  base timestamptz := clock_timestamp();
  moved integer;
begin
  if exists (select 1 from facet_purge_marks) then return 0; end if;
  with old as (
    select id, row_number() over (order by changed_at, id) as rn
      from facet_changes where changed_at <= legacy)
  update facet_changes f set changed_at = base + make_interval(secs => old.rn / 1000000.0)
    from old where f.id = old.id;
  get diagnostics moved = row_count;
  insert into facet_purge_marks (facet, library_id, user_id, purged_through)
  select f.facet, l.id, null, legacy
    from libraries l cross join (values ('album.collection@1'), ('album.identity@1')) f(facet)
  union all
  select f.facet, l.id, u.id, legacy
    from libraries l cross join users u cross join (values ('album.rating@1'), ('album.listens@1')) f(facet)
  on conflict on constraint facet_purge_marks_scope_key do nothing;
  return moved;
end $$;

select facet_purge_marks_backfill();
