-- 0105_harmonic_dj_and_ledger.sql
-- Track 4 Bet #5: harmonic auto-DJ and the listening ledger.
-- dj_track_analysis gains each track's loudness (integrated LUFS and true peak,
-- for loudness matching at a mix) and its musical key (the key name, the Camelot
-- code and how sure the detector is, for "mixes well"). All stay null until the
-- analyzer fills them; a key under 0.25 confidence is stored as null.
-- Two indexes serve the listening ledger: a person's heard plays by start
-- time, and a person's listens per library by time. One more serves "mixes
-- well": analysed tracks by key then tempo, clean rows with a tempo only.
-- idx_player_plays_user_started is partial (heard plays only), so it does not
-- duplicate idx_player_plays_user_time (0044), which covers every play.
--
-- Safe on a live install: nullable columns with no default (no table rewrite),
-- every statement is "if not exists" so a second run changes nothing.

alter table dj_track_analysis
  add column if not exists lufs_integrated real,
  add column if not exists true_peak_dbtp real,
  add column if not exists camelot_key varchar(4),
  add column if not exists musical_key varchar(16),
  add column if not exists key_confidence real;

create index if not exists idx_dj_analysis_bpm_key
  on dj_track_analysis (camelot_key, bpm) where error is null and bpm is not null;
-- serves "mixes well" for tracks with no key
create index if not exists idx_dj_analysis_bpm
  on dj_track_analysis (bpm) where error is null and bpm is not null;
create index if not exists idx_player_plays_user_started
  on player_plays (user_id, started_at desc) where heard = true;
create index if not exists idx_listens_user_lib_at
  on listens (user_id, library_id, listened_at desc);
