-- 0104_record_store_mode.sql
-- Track 4 Bet #4: Record Store Mode (PR 4A).
-- Collector metadata on physical copies: where a record sits on the shelf, what
-- it cost and where it came from, the matrix / runout etching and its barcode.
-- A copy can now live in tagave alone (collection source provider 'tagave'),
-- without a Discogs account. market_value is reserved for the Discogs price
-- suggestions a later collection.sync fills ({ low, median, high, currency, fetchedAt }).
--
-- Safe on a live install: nullable columns with no default (no table rewrite),
-- partial indexes over the rows that carry a value.

alter table collection_items
  add column if not exists shelf_location varchar(120),
  add column if not exists purchase_date date,
  add column if not exists purchase_price_cents integer,
  add column if not exists purchase_currency char(3),
  add column if not exists purchase_shop varchar(160),
  add column if not exists matrix_runout text,
  add column if not exists barcode varchar(50),
  add column if not exists market_value jsonb,
  -- the MusicBrainz release (pressing) the owner picked, kept even when tagave
  -- has no releases row for it yet, so two pressings of one group stay apart
  add column if not exists release_mbid uuid,
  -- Discogs fields (notes, mediaCondition, sleeveCondition) the owner changed in
  -- tagave and Discogs has not confirmed yet: collection.push sends only these on
  -- an edit, and a pull never writes over them. Cleared field by field when sent.
  add column if not exists pending_fields text[] not null default '{}';

create index if not exists idx_collection_items_shelf
  on collection_items (library_id, shelf_location) where shelf_location is not null;
create index if not exists idx_collection_items_barcode
  on collection_items (library_id, barcode) where barcode is not null;

-- One tagave source per library (it holds the wantlist and the copies kept in
-- tagave alone): two first adds at once must not make two. Folds any second
-- source made by an earlier race into the oldest before the index goes on.
with ranked as (
  select id, library_id, first_value(id) over (partition by library_id order by created_at, id) as keep
    from collection_sources where provider = 'tagave'
), extra as (select id, keep from ranked where id <> keep),
moved_items as (
  update collection_items ci set collection_source_id = e.keep from extra e where ci.collection_source_id = e.id returning ci.id
),
moved_wants as (
  update wantlist_items w set collection_source_id = e.keep from extra e where w.collection_source_id = e.id returning w.id
)
select count(*) from moved_items, moved_wants;

delete from collection_sources s
 where s.provider = 'tagave'
   and exists (select 1 from collection_sources o where o.provider = 'tagave' and o.library_id = s.library_id
                  and (o.created_at, o.id) < (s.created_at, s.id));

create unique index if not exists idx_collection_sources_one_tagave
  on collection_sources (library_id) where provider = 'tagave';
