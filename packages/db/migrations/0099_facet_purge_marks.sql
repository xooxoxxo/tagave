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
-- Rows go with their library or person, like facet_changes. Additive: a new
-- table. Re-runnable. An older version ignores it.
set local lock_timeout = '20s';

create table if not exists facet_purge_marks (
  facet text not null check (facet in ('album.rating@1', 'album.collection@1', 'album.listens@1', 'album.identity@1')),
  library_id uuid not null references libraries(id) on delete cascade,
  user_id uuid references users(id) on delete cascade,
  purged_through timestamptz not null,
  updated_at timestamptz not null default now(),
  constraint facet_purge_marks_scope_key unique nulls not distinct (facet, library_id, user_id)
);
