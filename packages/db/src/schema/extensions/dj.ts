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
    peaks: customType<{ data: Buffer }>({ dataType: () => 'bytea' })('peaks'),
    analyzedAt: tstz('analyzed_at').notNull().defaultNow(),
    error: text(),
  },
  (table) => ({ hashIdx: index('idx_dj_track_analysis_hash').on(table.audioHash) })
);
