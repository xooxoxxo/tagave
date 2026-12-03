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
  add column if not exists market_value jsonb;

create index if not exists idx_collection_items_shelf
  on collection_items (library_id, shelf_location) where shelf_location is not null;
create index if not exists idx_collection_items_barcode
  on collection_items (library_id, barcode) where barcode is not null;
