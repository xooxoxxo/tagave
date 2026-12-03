-- 0101_focus2_and_nsp.sql
-- Focus 2.0 dimensions on album_filter_counts + optional Navidrome .nsp sync on saved_views

alter table album_filter_counts
  add column if not exists year_guess integer,
  add column if not exists country varchar(2),
  add column if not exists primary_type varchar(50),
  add column if not exists secondary_types text[] not null default '{}',
  add column if not exists max_bit_depth smallint,
  add column if not exists max_sample_rate integer,
  add column if not exists is_hi_res boolean not null default false,
  add column if not exists is_dsd boolean not null default false;

create index if not exists idx_album_filter_counts_secondary_types
  on album_filter_counts using gin (secondary_types);
create index if not exists idx_album_filter_counts_country
  on album_filter_counts (library_id, country) where country is not null;
create index if not exists idx_album_filter_counts_year
  on album_filter_counts (library_id, year_guess) where year_guess is not null;

-- Stamp dirty so facets.refresh populates the new columns on next tick
update filter_rail_state set dirty_at = now();

-- Optional Navidrome .nsp export/sync state per saved view
alter table saved_views
  add column if not exists nsp_sync boolean not null default false,
  add column if not exists nsp_filename varchar(120),
  add column if not exists nsp_synced_at timestamptz,
  add column if not exists nsp_error text;
