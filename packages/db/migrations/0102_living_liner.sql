-- 0102_living_liner.sql
-- Living Liner: credits graph, normalized labels, PDF sidecars + staging cache, preferred versions invariant

-- 1. Upgrade dormant credits table
alter table credits
  alter column artist_id drop not null,
  add column if not exists credited_name varchar(255),
  add column if not exists role_group varchar(32) not null default 'other',
  add column if not exists attributes text[] not null default '{}',
  add column if not exists place_name varchar(255),
  add column if not exists place_mbid varchar(36),
  add column if not exists track_position integer,
  add column if not exists recording_mbid varchar(36),
  add column if not exists created_at timestamptz not null default now();

drop index if exists idx_credits_artist;
create index idx_credits_artist
  on credits (artist_id, role_group) where artist_id is not null;

create index if not exists idx_credits_place_mbid
  on credits (place_mbid) where place_mbid is not null;

create unique index if not exists credits_natural_uniq
  on credits (
    entity_type,
    entity_id,
    coalesce(artist_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(nullif(place_mbid, ''), lower(coalesce(place_name, ''))),
    lower(role),
    source,
    coalesce(track_position, 0)
  );

-- Track when a release's credits were last fetched (enables incremental backfill)
alter table releases
  add column if not exists credits_fetched_at timestamptz;

-- 2. Normalized release_labels join table + case-insensitive label lookup
create index if not exists idx_labels_lower_name on labels (lower(name));

create table if not exists release_labels (
  release_id uuid not null references releases(id) on delete cascade,
  label_id uuid not null references labels(id) on delete cascade,
  catalog_number varchar(120) not null default '',
  primary key (release_id, label_id, catalog_number)
);
create index if not exists idx_release_labels_label on release_labels (label_id);

-- Backfill labels & release_labels from existing releases.labels JSONB
insert into labels (name)
select distinct on (lower(trim(l->>'name'))) left(trim(l->>'name'), 255)
  from releases r
  cross join lateral jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) l
 where nullif(trim(l->>'name'), '') is not null
   and not exists (select 1 from labels ex where lower(ex.name) = lower(trim(l->>'name')))
 order by lower(trim(l->>'name')), trim(l->>'name');

insert into release_labels (release_id, label_id, catalog_number)
select distinct on (r.id, lb.id, left(coalesce(trim(l->>'catalogNumber'), ''), 120))
       r.id, lb.id, left(coalesce(trim(l->>'catalogNumber'), ''), 120)
  from releases r
  cross join lateral jsonb_array_elements(coalesce(r.labels, '[]'::jsonb)) l
  join lateral (
    select ex.id
      from labels ex
     where lower(ex.name) = lower(trim(l->>'name'))
     order by (ex.mbid is not null) desc, (ex.discogs_id is not null) desc, ex.id
     limit 1
  ) lb on true
 where nullif(trim(l->>'name'), '') is not null
on conflict do nothing;

-- 3. Promote .pdf sidecars from 'other' -> 'pdf' and add transient staging cache
alter table sidecar_files drop constraint if exists sidecar_files_kind_check;
alter table sidecar_files add constraint sidecar_files_kind_check
  check (kind in ('image', 'cue', 'log', 'text', 'pdf', 'other'));

update sidecar_files
   set kind = 'pdf'
 where kind = 'other' and lower(rel_path) like '%.pdf';

-- Excluded from pg_dump backups (like cover_thumbs) in packages/doctor/src/backup.ts
create table if not exists sidecar_cache (
  sidecar_file_id uuid primary key references sidecar_files(id) on delete cascade,
  content_type varchar(80) not null,
  size_bytes integer not null,
  mtime bigint,
  sha256 bytea not null,
  bytes bytea not null,
  accessed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists idx_sidecar_cache_accessed on sidecar_cache (accessed_at);

-- 4. Enforce at-most-one preferred local_album per (library_id, release_group_id)
-- Clear any legacy duplicate preferred flags keeping the newest updated_at
with ranked as (
  select id, row_number() over (partition by library_id, release_group_id order by updated_at desc, id) as rn
    from local_albums
   where preferred = true and release_group_id is not null
)
update local_albums set preferred = false where id in (select id from ranked where rn > 1);

create unique index if not exists idx_local_albums_one_preferred
  on local_albums (library_id, release_group_id)
  where preferred = true and release_group_id is not null;
