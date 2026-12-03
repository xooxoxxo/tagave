-- 0103_audio_integrity.sql
-- Track 4 Bet #3: Audiophile Integrity & Mastering Lab
-- Per-file audio analysis (integrity, EBU R128 / ReplayGain 2.0, DR14, spectral cutoff & suspect spectrogram),
-- parsed AccurateRip rip logs, and Drop Pool pre-flight warning payload.

create table if not exists file_audio_analysis (
  file_id uuid primary key references files(id) on delete cascade,
  library_id uuid not null references libraries(id) on delete cascade,
  audio_hash varchar(64),
  file_size_bytes bigint,
  file_mtime bigint,
  integrity_status varchar(20),
  integrity_error text,
  integrity_checked_at timestamptz,
  lufs_integrated real,
  true_peak_dbtp real,
  rg_track_gain_db real,
  rg_track_peak real,
  rg_album_gain_db real,
  rg_album_peak real,
  dr_score smallint,
  album_dr_score smallint,
  spectral_cutoff_hz integer,
  spectral_confidence real,
  transcode_verdict varchar(20),
  spectrogram_png bytea,
  analyzed_at timestamptz not null default now()
);

create index if not exists idx_file_audio_analysis_library
  on file_audio_analysis (library_id);

create index if not exists idx_file_audio_analysis_integrity
  on file_audio_analysis (library_id, integrity_checked_at);

create index if not exists idx_file_audio_analysis_verdict
  on file_audio_analysis (library_id, transcode_verdict)
  where transcode_verdict = 'suspect';

create index if not exists idx_file_audio_analysis_hash
  on file_audio_analysis (audio_hash)
  where audio_hash is not null;

create table if not exists sidecar_rip_logs (
  sidecar_file_id uuid primary key references sidecar_files(id) on delete cascade,
  library_id uuid not null references libraries(id) on delete cascade,
  local_album_id uuid references local_albums(id) on delete set null,
  ripper varchar(20),
  accuraterip_status varchar(24),
  accuraterip_confidence integer,
  tracks_verified integer,
  tracks_total integer,
  checksum_valid boolean,
  summary jsonb,
  parsed_at timestamptz not null default now()
);

create index if not exists idx_sidecar_rip_logs_album
  on sidecar_rip_logs (library_id, local_album_id);

-- Structured pre-flight integrity / suspect-transcode warning on Drop Pool inbox items
alter table pool_items
  add column if not exists preflight_warning jsonb;
