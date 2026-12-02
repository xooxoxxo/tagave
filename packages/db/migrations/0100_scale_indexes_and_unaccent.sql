-- Database scale indexes, immutable_unaccent search, batched files trigger,
-- HOT update fillfactor, bigint total_duration_ms, and redundant index cleanup
-- (Deep Audit O-01, O-04, O-07, O-08, O-10, O-20, O-23).
--
-- Re-runnable: every statement uses IF NOT EXISTS / CREATE OR REPLACE / IF EXISTS.
-- Migrations run inside a transaction block (migrations-lib.ts), so CREATE INDEX
-- omits CONCURRENTLY.

-- 1. Extensions & immutable helper functions (schema-qualified for pg_restore safety)
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE OR REPLACE FUNCTION public.immutable_unaccent(text)
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;

CREATE OR REPLACE FUNCTION public.immutable_lower_array(text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
AS $$ SELECT coalesce(pg_catalog.array_agg(pg_catalog.lower(x)), '{}'::text[]) FROM pg_catalog.unnest($1) AS x $$;

-- 2. O-01: Unaccented case-insensitive trigram search indexes (replaces non-unaccent trigram indexes)
CREATE INDEX IF NOT EXISTS idx_local_albums_title_unaccent_trgm
  ON local_albums USING gin (public.immutable_unaccent(lower(title_guess)) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_local_albums_artist_unaccent_trgm
  ON local_albums USING gin (public.immutable_unaccent(lower(artist_guess)) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_local_tracks_title_unaccent_trgm
  ON local_tracks USING gin (public.immutable_unaccent(lower(title_guess)) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_local_tracks_artist_unaccent_trgm
  ON local_tracks USING gin (public.immutable_unaccent(lower(artist_guess)) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_artists_name_unaccent_trgm
  ON artists USING gin (public.immutable_unaccent(lower(name)) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_artists_sort_name_unaccent_trgm
  ON artists USING gin (public.immutable_unaccent(lower(sort_name)) gin_trgm_ops);

-- 3. O-04, O-08, O-10, O-20: Worker / Care / List / Filter-rail composite & array indexes
CREATE INDEX IF NOT EXISTS idx_local_albums_dir_paths_gin
  ON local_albums USING gin (dir_paths);
CREATE INDEX IF NOT EXISTS idx_local_albums_lib_state
  ON local_albums (library_id, state);
CREATE INDEX IF NOT EXISTS idx_local_albums_lib_created
  ON local_albums (library_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_field_locks_library_scope_id
  ON field_locks (library_id, scope_id);
CREATE INDEX IF NOT EXISTS idx_gaps_lib_state_kind_seen
  ON gaps (library_id, state, kind, first_seen_at DESC, subject_id, flag);
CREATE INDEX IF NOT EXISTS idx_match_candidates_album_dist
  ON match_candidates (local_album_id, distance) WHERE NOT excluded;
CREATE INDEX IF NOT EXISTS idx_job_runs_lib_created
  ON job_runs (library_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_lib_type_created
  ON job_runs (library_id, type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sidecar_files_root_cue
  ON sidecar_files (scan_root_id, rel_path text_pattern_ops) WHERE kind = 'cue';
CREATE INDEX IF NOT EXISTS idx_sidecar_files_root_image_path
  ON sidecar_files (scan_root_id, rel_path text_pattern_ops) WHERE kind = 'image';
CREATE INDEX IF NOT EXISTS idx_album_filter_counts_genres_lower
  ON album_filter_counts USING gin (public.immutable_lower_array(genres));
CREATE INDEX IF NOT EXISTS idx_artist_list_library_artist
  ON artist_list (library_id, artist_id) WHERE artist_id IS NOT NULL;

-- 4. O-08: Missing FK indexes (cascades, file merges, enrichRelease, likes)
-- Note: idx_decider_decisions_album lives in modules/autotagger/0003_decider_decisions_album_idx.sql
-- because decider_decisions is created by the autotagger module migration chain.
CREATE INDEX IF NOT EXISTS idx_local_albums_release
  ON local_albums (release_id) WHERE release_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_match_candidates_release
  ON match_candidates (release_id);
CREATE INDEX IF NOT EXISTS idx_album_matches_release
  ON album_matches (release_id);
CREATE INDEX IF NOT EXISTS idx_player_plays_track
  ON player_plays (local_track_id) WHERE local_track_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_player_plays_album
  ON player_plays (local_album_id) WHERE local_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_player_plays_listen
  ON player_plays (player_listen_id) WHERE player_listen_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_player_events_track
  ON player_events (local_track_id) WHERE local_track_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_player_events_album
  ON player_events (local_album_id) WHERE local_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_player_listens_album
  ON player_listens (local_album_id);
CREATE INDEX IF NOT EXISTS idx_collection_items_local_album
  ON collection_items (local_album_id) WHERE local_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_collection_items_release
  ON collection_items (release_id) WHERE release_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cluster_overrides_file
  ON cluster_overrides (audio_file_id);
CREATE INDEX IF NOT EXISTS idx_cluster_overrides_album
  ON cluster_overrides (local_album_id) WHERE local_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_likes_album_fk
  ON likes (local_album_id) WHERE local_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_likes_rg_fk
  ON likes (release_group_id) WHERE release_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_likes_artist_fk
  ON likes (artist_id) WHERE artist_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_album_splits_file
  ON album_splits (file_id) WHERE file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_album_moves_target
  ON album_moves (target_album_id) WHERE target_album_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_credits_artist
  ON credits (artist_id);

-- 5. O-07: Statement-level files facet trigger, HOT fillfactor, and bigint total_duration_ms
CREATE OR REPLACE FUNCTION facet_trg_files() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l uuid[];
  k text[];
BEGIN
  SELECT array_agg(s.library_id), array_agg(s.rg_key) INTO l, k
    FROM (
      SELECT DISTINCT la.library_id, la.release_group_id::text AS rg_key
        FROM new_rows n
        JOIN old_rows o ON o.id = n.id
        JOIN local_tracks lt ON lt.audio_file_id = n.id
        JOIN local_albums la ON la.id = lt.local_album_id
       WHERE (o.status IS DISTINCT FROM n.status OR o.codec IS DISTINCT FROM n.codec)
         AND la.state = 'matched'
         AND la.release_group_id IS NOT NULL
    ) s;
  PERFORM facet_log('album.collection@1', l, array_fill(null::uuid, array[coalesce(cardinality(k), 0)]), k);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS facet_files_upd ON files;
CREATE TRIGGER facet_files_upd
  AFTER UPDATE ON files
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION facet_trg_files();

ALTER TABLE files SET (fillfactor = 85);
ALTER TABLE local_albums ALTER COLUMN total_duration_ms TYPE bigint;

-- 6. O-23: Drop redundant duplicate/left-prefix-covered/superseded indexes & dead search_documents
-- Duplicates of UNIQUE constraint indexes
DROP INDEX IF EXISTS idx_artists_mbid;
DROP INDEX IF EXISTS idx_release_groups_mbid;
DROP INDEX IF EXISTS idx_releases_mbid;
DROP INDEX IF EXISTS idx_recordings_mbid;
DROP INDEX IF EXISTS idx_labels_mbid;
DROP INDEX IF EXISTS idx_releases_discogs_release_id;
DROP INDEX IF EXISTS idx_release_groups_discogs_master_id;

-- Left-prefix covered / exact duplicates
DROP INDEX IF EXISTS idx_local_tracks_audio_file;
DROP INDEX IF EXISTS idx_files_scan_root;
DROP INDEX IF EXISTS idx_external_ids_entity;
DROP INDEX IF EXISTS idx_gaps_library;
DROP INDEX IF EXISTS idx_gaps_library_state_kind;
DROP INDEX IF EXISTS idx_playlist_items_order;
DROP INDEX IF EXISTS idx_credentials_library;
DROP INDEX IF EXISTS idx_job_runs_library;

-- Superseded by immutable_unaccent / immutable_lower_array GIN indexes above
DROP INDEX IF EXISTS idx_local_albums_title_trgm;
DROP INDEX IF EXISTS idx_local_albums_artist_trgm;
DROP INDEX IF EXISTS idx_local_tracks_title_trgm;
DROP INDEX IF EXISTS idx_local_tracks_artist_trgm;
DROP INDEX IF EXISTS idx_album_filter_counts_genres;

-- Dead table (never read or written; direct trigram search replaced it in 0005)
DROP TABLE IF EXISTS search_documents;
