import { sql } from 'drizzle-orm';
import {
  bigint,
  customType,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  real,
  text,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { tstz } from '../common.js';
import { localTracks } from '../music.js';

// DJ, the dj module (0086): each track's tempo, first beat, trim points and
// waveform peaks, keyed to its audio (audio_hash) so a re-tag keeps them.
// Its own table; no core table references it. Written by worker ›
// jobs/djAnalyze.ts, read by api › routes/dj.ts.
export const djTrackAnalysis = pgTable(
  'dj_track_analysis',
  {
    localTrackId: uuid('local_track_id').primaryKey().references(() => localTracks.id, { onDelete: 'cascade' }),
    audioHash: varchar('audio_hash', { length: 64 }),
    fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }),
    fileMtime: bigint('file_mtime', { mode: 'number' }),
    durationMs: integer('duration_ms'),
    bpm: numeric({ precision: 7, scale: 3 }),
    bpmConfidence: real('bpm_confidence'),
    firstBeatMs: integer('first_beat_ms'),
    trimStartMs: integer('trim_start_ms'),
    trimEndMs: integer('trim_end_ms'),
    /** Integrated loudness (LUFS) and true peak (dBTP), for loudness matching. */
    lufsIntegrated: real('lufs_integrated'),
    truePeakDbtp: real('true_peak_dbtp'),
    /** Detected key: Camelot code ('8A'), its name ('A minor') and the detector's confidence; null under 0.25. */
    camelotKey: varchar('camelot_key', { length: 4 }),
    musicalKey: varchar('musical_key', { length: 16 }),
    keyConfidence: real('key_confidence'),
    peaks: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('peaks'),
    analyzedAt: tstz('analyzed_at').notNull().defaultNow(),
    error: text(),
  },
  (table) => ({
    hashIdx: index('idx_dj_track_analysis_hash').on(table.audioHash),
    bpmKeyIdx: index('idx_dj_analysis_bpm_key').on(table.camelotKey, table.bpm).where(sql`error is null and bpm is not null`),
    bpmIdx: index('idx_dj_analysis_bpm').on(table.bpm).where(sql`error is null and bpm is not null`),
  })
);
