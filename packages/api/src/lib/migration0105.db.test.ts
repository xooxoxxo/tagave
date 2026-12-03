/**
 * Migration 0105 adds the harmonic DJ columns (loudness and key) to
 * dj_track_analysis and the indexes the listening ledger reads: the columns and
 * indexes exist afterwards, and running the file a second time changes nothing.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '@tagave/db';
import { createScratchDb, migrateAll } from '../testkit/authApp.js';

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
