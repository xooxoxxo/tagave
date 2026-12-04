/**
 * Migration 0105 adds the harmonic DJ columns (loudness and key) to
 * dj_track_analysis and the indexes the listening ledger reads: the columns and
 * indexes exist afterwards, and running the file a second time changes nothing.
 * A track analysed before 0105 (a tempo, no loudness) is marked to be measured
 * again: its file's mtime and audio hash are cleared, so dj.analyze's sweep
 * finds it and neither the re-tag nor the copy shortcut can keep its nulls.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '@tagave/db';
import { createScratchDb, migrateAll, migrateUpTo } from '../testkit/authApp.js';

const url = process.env.TEST_DATABASE_URL;
const FILE = '0105_harmonic_dj_and_ledger.sql';

describe.skipIf(!url)('0105 harmonic dj and ledger (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let sql: postgres.Sql;

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateAll(db.url);
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
  }, 120_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists "${db.name}" with (force)`);
    await admin?.end({ timeout: 2 });
  });

  it('migration 0105 adds the harmonic columns and ledger indexes', async () => {
    const cols = await sql`select column_name, data_type, character_maximum_length as len from information_schema.columns
                            where table_name = 'dj_track_analysis' and column_name in ('lufs_integrated', 'true_peak_dbtp', 'camelot_key', 'musical_key', 'key_confidence')`;
    const byName = Object.fromEntries(cols.map((c) => [c['column_name'] as string, `${c['data_type']}${c['len'] ? `(${c['len']})` : ''}`]));
    expect(byName).toEqual({
      lufs_integrated: 'real',
      true_peak_dbtp: 'real',
      camelot_key: 'character varying(4)',
      musical_key: 'character varying(16)',
      key_confidence: 'real',
    });
    const idx = (await sql`select indexname from pg_indexes where indexname in ('idx_dj_analysis_bpm_key', 'idx_dj_analysis_bpm', 'idx_player_plays_user_started', 'idx_listens_user_lib_at')`).map((r) => r['indexname']);
    const defs = Object.fromEntries((await sql`select indexname, indexdef from pg_indexes where indexname in ('idx_dj_analysis_bpm_key', 'idx_dj_analysis_bpm', 'idx_player_plays_user_started', 'idx_listens_user_lib_at')`).map((r) => [r['indexname'] as string, r['indexdef'] as string]));
    expect(defs['idx_dj_analysis_bpm_key']).toContain('(camelot_key, bpm) WHERE ((error IS NULL) AND (bpm IS NOT NULL))');
    expect(defs['idx_dj_analysis_bpm']).toContain('(bpm) WHERE ((error IS NULL) AND (bpm IS NOT NULL))');
    expect(defs['idx_player_plays_user_started']).toContain('(user_id, started_at DESC) WHERE (heard = true)');
    expect(defs['idx_listens_user_lib_at']).toContain('(user_id, library_id, listened_at DESC)');
    expect(defs['idx_listens_user_lib_at']).not.toContain('WHERE');
    expect(idx.sort()).toEqual(['idx_dj_analysis_bpm', 'idx_dj_analysis_bpm_key', 'idx_listens_user_lib_at', 'idx_player_plays_user_started']);
  });

  it('runs a second time without error', async () => {
    await sql.unsafe(await readFile(join(MIGRATIONS_DIR, FILE), 'utf8'));
  });
});

describe.skipIf(!url)('0105 on an install with dj analyses (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let sql: postgres.Sql;
  const ids = { analysed: '', silent: '', failed: '' };

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(url!, admin);
    await migrateUpTo(db.url, '0105');
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    const [u] = await sql`insert into users (email) values ('dj-0105@example.test') returning id`;
    const [l] = await sql`insert into libraries (owner_user_id, name) values (${u!['id']}, 'dj') returning id`;
    const [r] = await sql`insert into scan_roots (library_id, path, display_name, validation_status) values (${l!['id']}, '/music', 'm', 'ok') returning id`;
    for (const name of Object.keys(ids) as Array<keyof typeof ids>) {
      const [f] = await sql`insert into files (library_id, scan_root_id, rel_path, size_bytes, mtime, status, handler, last_seen_at)
                            values (${l!['id']}, ${r!['id']}, ${`${name}.flac`}, 1000, 1700000000000, 'present', 'audio', now()) returning id`;
      const [t] = await sql`insert into local_tracks (audio_file_id, origin) values (${f!['id']}, 'file') returning id::text as id`;
      ids[name] = t!['id'] as string;
    }
    // as 0.28 left them: an analysed track, a quiet one (no trim), a failure
    await sql`insert into dj_track_analysis (local_track_id, audio_hash, file_size_bytes, file_mtime, duration_ms, bpm, bpm_confidence, first_beat_ms, trim_start_ms, trim_end_ms, peaks)
              values (${ids.analysed}, ${'a'.repeat(64)}, 1000, 1700000000000, 200000, 124, 0.9, 120, 40, 199000, ${Buffer.alloc(900)}),
                     (${ids.silent}, ${'b'.repeat(64)}, 1000, 1700000000000, 10000, null, null, null, null, null, ${Buffer.alloc(900)})`;
    await sql`insert into dj_track_analysis (local_track_id, file_size_bytes, file_mtime, error) values (${ids.failed}, 1000, 1700000000000, 'ffmpeg: bad')`;
    await migrateAll(db.url);
  }, 120_000);

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists "${db.name}" with (force)`);
    await admin?.end({ timeout: 2 });
  });

  const read = async (id: string) => {
    const [r] = await sql`select audio_hash, file_size_bytes::float8 as size, file_mtime::float8 as mtime, bpm::float8 as bpm, trim_start_ms, error
                            from dj_track_analysis where local_track_id = ${id}`;
    return r!;
  };

  it('an analysed track with no loudness is marked to be measured again, its tempo still served', async () => {
    expect(await read(ids.analysed)).toMatchObject({ audio_hash: null, mtime: null, size: 1000, bpm: 124, trim_start_ms: 40, error: null });
    // the sweep's rule (worker › jobs/djAnalyze.ts djSweepCandidates): its file's mtime differs now
    const [needs] = await sql`select d.file_mtime is distinct from f.mtime as needs from dj_track_analysis d
                                join local_tracks lt on lt.id = d.local_track_id join files f on f.id = lt.audio_file_id
                               where d.local_track_id = ${ids.analysed}`;
    expect(needs!['needs']).toBe(true);
  });

  it('a quiet track (no trim: nothing above -45 dBFS, yet a loudness to measure) is marked too', async () => {
    expect(await read(ids.silent)).toMatchObject({ audio_hash: null, mtime: null, size: 1000, trim_start_ms: null, error: null });
  });

  it('a failure is left as it is (the sweep retries it after a week)', async () => {
    expect(await read(ids.failed)).toMatchObject({ mtime: 1700000000000, error: 'ffmpeg: bad' });
  });
});
