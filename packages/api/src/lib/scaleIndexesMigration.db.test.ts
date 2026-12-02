/**
 * Migration 0100 (`0100_scale_indexes_and_unaccent.sql` + `autotagger/0003_decider_decisions_album_idx.sql`)
 * and O-01 / O-04 / O-07 / O-08 / O-10 / O-20 / O-23 Postgres verification:
 *   - applies cleanly from scratch AND cleanly on top of 0099 with data (plus re-run idempotency)
 *   - EXPLAIN plans use the new GIN trigram / dir_paths / genres_lower indexes
 *   - files statement-level trigger logs once per album per statement and skips no-op updates
 *   - files fillfactor = 85 and local_albums.total_duration_ms is bigint (> int4 max)
 *   - O-20 query fixes: filterCounts genres_lower, artists liked=yes via artist_list,
 *     artistRows LIKE escaping, likes GET pure read-only, collection suggestions % operator
 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, fetchArtistRows, makeDb } from '@tagave/db';
import { createScratchDb, migrateAll, migrateUpTo } from '../testkit/authApp.js';
import { readArtistListPage } from './artistList.js';
import { summaryFilterCounts } from './filterCounts.js';
import { likeKeys, likedSongs } from './likes.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('0100 scale indexes, immutable_unaccent search, files trigger, and O-20 fixes (db)', () => {
  let admin: postgres.Sql;
  let upgradeDb: { url: string; name: string };
  let freshDb: { url: string; name: string };
  let sql: postgres.Sql;
  let ormDb: Awaited<ReturnType<typeof makeDb>>['db'];
  let ormClient: Awaited<ReturnType<typeof makeDb>>['client'];
  let appliedOnUpgrade: string[];

  const ids = {
    user: randomUUID(),
    lib: randomUUID(),
    root: randomUUID(),
    rg1: randomUUID(),
    rg2: randomUUID(),
    rel1: randomUUID(),
    album1: randomUUID(),
    album2: randomUUID(),
    album3: randomUUID(),
    album4: randomUUID(),
    artist1: randomUUID(),
    artist2: randomUUID(),
    artist3: randomUUID(),
    artist4: randomUUID(),
    artist5: randomUUID(),
    ct1: randomUUID(),
    recMbid1: randomUUID(),
    file1: randomUUID(),
    file2: randomUUID(),
    file3: randomUUID(),
    track1: randomUUID(),
    track2: randomUUID(),
    track3: randomUUID(),
    source: randomUUID(),
    collItem: randomUUID(),
  };

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    upgradeDb = await createScratchDb(url!, admin);
    freshDb = await createScratchDb(url!, admin);

    // 1. Apply full chain from scratch on freshDb
    const freshApplied = await migrateAll(freshDb.url);
    expect(freshApplied).toContain('0100_scale_indexes_and_unaccent.sql');
    expect(freshApplied).toContain('autotagger/0003_decider_decisions_album_idx.sql');

    // 2. Migrate upgradeDb up to 0099, seed pre-0100 data, then apply 0100 + module chains
    await migrateUpTo(upgradeDb.url, '0100');
    sql = postgres(upgradeDb.url, { max: 4, onnotice: () => undefined });
    await sql`insert into users (id, email, display_name, password_hash, role)
      values (${ids.user}, ${`scale-${ids.user}@test.com`}, 'Scale', 'x', 'owner')`;
    await sql`insert into libraries (id, owner_user_id, name, settings)
      values (${ids.lib}, ${ids.user}, 'Scale Library', '{}'::jsonb)`;
    await sql`insert into scan_roots (id, library_id, path, display_name, validation_status)
      values (${ids.root}, ${ids.lib}, '/mnt/scale', 'Scale', 'ok')`;

    appliedOnUpgrade = await migrateAll(upgradeDb.url);

    const made = await makeDb(upgradeDb.url);
    ormDb = made.db;
    ormClient = made.client;

    // Seed rich test fixtures after upgrade
    await sql`insert into artists (id, mbid, name, sort_name) values
      (${ids.artist1}, ${randomUUID()}, '100% Pure', '100% Pure'),
      (${ids.artist2}, ${randomUUID()}, '1000 Pure', '1000 Pure'),
      (${ids.artist3}, ${randomUUID()}, 'A_B', 'A_B'),
      (${ids.artist4}, ${randomUUID()}, 'AxB', 'AxB'),
      (${ids.artist5}, ${randomUUID()}, 'Björk', 'Björk')`;

    await sql`insert into release_groups (id, mbid, title) values
      (${ids.rg1}, ${randomUUID()}, 'Ágætis byrjun'),
      (${ids.rg2}, ${randomUUID()}, 'Homogenic')`;
    await sql`insert into release_group_artists (release_group_id, artist_id, position) values
      (${ids.rg1}, ${ids.artist1}, 0),
      (${ids.rg2}, ${ids.artist5}, 0)`;
    await sql`insert into releases (id, release_group_id, mbid, title) values
      (${ids.rel1}, ${ids.rg2}, ${randomUUID()}, 'Homogenic')`;
    await sql`insert into canonical_tracks (id, release_id, medium_no, position, title, recording_mbid) values
      (${ids.ct1}, ${ids.rel1}, 1, 1, 'Hunter', ${ids.recMbid1})`;

    await sql`insert into local_albums (id, library_id, cluster_key, dir_paths, title_guess, artist_guess, state, release_id, release_group_id, track_count, total_duration_ms) values
      (${ids.album1}, ${ids.lib}, 'ck-1', array['Sigur Ros/Agaetis byrjun'], 'Ágætis byrjun', 'Sigur Rós', 'matched', null, ${ids.rg1}, 2, 3600000),
      (${ids.album2}, ${ids.lib}, 'ck-2', array['Bjork/Homogenic'], 'Homogenic', 'Björk', 'matched', ${ids.rel1}, ${ids.rg2}, 1, 5000000000),
      (${ids.album3}, ${ids.lib}, 'ck-3', array['Pure/1000'], 'Thousand', '1000 Pure', 'unidentified', null, null, 1, 180000),
      (${ids.album4}, ${ids.lib}, 'ck-4', array['AB/AxB'], 'Cross', 'AxB', 'unidentified', null, null, 1, 180000)`;

    // Attach 100% Pure, A_B via tag-only albums too so canon & guess paths are covered
    await sql`insert into local_albums (id, library_id, cluster_key, dir_paths, title_guess, artist_guess, state, track_count) values
      (${randomUUID()}, ${ids.lib}, 'ck-ab', array['AB/A_B'], 'Under', 'A_B', 'unidentified', 1)`;

    await sql`insert into files (id, library_id, scan_root_id, rel_path, container, codec, lossless, duration_ms, status, handler) values
      (${ids.file1}, ${ids.lib}, ${ids.root}, 'Sigur Ros/Agaetis byrjun/01.flac', 'flac', 'FLAC', true, 200000, 'present', 'audio'),
      (${ids.file2}, ${ids.lib}, ${ids.root}, 'Sigur Ros/Agaetis byrjun/02.flac', 'flac', 'FLAC', true, 200000, 'present', 'audio'),
      (${ids.file3}, ${ids.lib}, ${ids.root}, 'Bjork/Homogenic/01.flac', 'flac', 'FLAC', true, 250000, 'present', 'audio')`;

    await sql`insert into local_tracks (id, local_album_id, audio_file_id, disc_no, track_no, title_guess, artist_guess, duration_ms, origin, canonical_track_id) values
      (${ids.track1}, ${ids.album1}, ${ids.file1}, 1, 1, 'Svefn-g-englar', 'Sigur Rós', 200000, 'file', null),
      (${ids.track2}, ${ids.album1}, ${ids.file2}, 1, 2, 'Starálfur', 'Sigur Rós', 200000, 'file', null),
      (${ids.track3}, ${ids.album2}, ${ids.file3}, 1, 1, 'Hunter', 'Björk', 250000, 'file', ${ids.ct1})`;
  }, 120_000);

  afterAll(async () => {
    await ormClient?.end({ timeout: 2 });
    await sql?.end({ timeout: 2 });
    if (upgradeDb) await admin.unsafe(`drop database if exists ${upgradeDb.name} with (force)`).catch(() => undefined);
    if (freshDb) await admin.unsafe(`drop database if exists ${freshDb.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  it('applies 0100 cleanly on top of 0099 and is idempotent when re-run', async () => {
    expect(appliedOnUpgrade[0]).toBe('0100_scale_indexes_and_unaccent.sql');
    expect(appliedOnUpgrade).toContain('autotagger/0003_decider_decisions_album_idx.sql');

    // Re-running 0100 inside a transaction must succeed with no errors
    const body = await readFile(`${MIGRATIONS_DIR}/0100_scale_indexes_and_unaccent.sql`, 'utf8');
    await sql.begin((tx) => tx.unsafe(body));
  });

  it('creates all expected scale/FK/trigram indexes, drops redundant indexes and search_documents, sets fillfactor=85 and bigint total_duration_ms', async () => {
    const indexes = new Set(
      (await sql<Array<{ indexname: string }>>`select indexname from pg_indexes where schemaname = 'public'`).map((r) => r.indexname),
    );

    const expectedPresent = [
      // O-01: 6 unaccent trigram GIN indexes
      'idx_local_albums_title_unaccent_trgm',
      'idx_local_albums_artist_unaccent_trgm',
      'idx_local_tracks_title_unaccent_trgm',
      'idx_local_tracks_artist_unaccent_trgm',
      'idx_artists_name_unaccent_trgm',
      'idx_artists_sort_name_unaccent_trgm',
      // O-04, O-08, O-10, O-20 composite / array indexes
      'idx_local_albums_dir_paths_gin',
      'idx_local_albums_lib_state',
      'idx_local_albums_lib_created',
      'idx_field_locks_library_scope_id',
      'idx_gaps_lib_state_kind_seen',
      'idx_match_candidates_album_dist',
      'idx_job_runs_lib_created',
      'idx_job_runs_lib_type_created',
      'idx_sidecar_files_root_cue',
      'idx_sidecar_files_root_image_path',
      'idx_album_filter_counts_genres_lower',
      'idx_artist_list_library_artist',
      // O-08 missing FK indexes
      'idx_local_albums_release',
      'idx_match_candidates_release',
      'idx_album_matches_release',
      'idx_player_plays_track',
      'idx_player_plays_album',
      'idx_player_plays_listen',
      'idx_player_events_track',
      'idx_player_events_album',
      'idx_player_listens_album',
      'idx_collection_items_local_album',
      'idx_collection_items_release',
      'idx_cluster_overrides_file',
      'idx_cluster_overrides_album',
      'idx_decider_decisions_album',
      'idx_likes_album_fk',
      'idx_likes_rg_fk',
      'idx_likes_artist_fk',
      'idx_album_splits_file',
      'idx_album_moves_target',
      'idx_credits_artist',
    ];
    for (const name of expectedPresent) expect(indexes.has(name), `missing index ${name}`).toBe(true);

    const expectedDropped = [
      'idx_artists_mbid',
      'idx_release_groups_mbid',
      'idx_releases_mbid',
      'idx_recordings_mbid',
      'idx_labels_mbid',
      'idx_releases_discogs_release_id',
      'idx_release_groups_discogs_master_id',
      'idx_local_tracks_audio_file',
      'idx_files_scan_root',
      'idx_external_ids_entity',
      'idx_gaps_library',
      'idx_gaps_library_state_kind',
      'idx_playlist_items_order',
      'idx_credentials_library',
      'idx_job_runs_library',
      'idx_local_albums_title_trgm',
      'idx_local_albums_artist_trgm',
      'idx_local_tracks_title_trgm',
      'idx_local_tracks_artist_trgm',
      'idx_album_filter_counts_genres',
    ];
    for (const name of expectedDropped) expect(indexes.has(name), `redundant index still exists: ${name}`).toBe(false);

    // Dead search_documents table is dropped
    const [sd] = await sql`select to_regclass('public.search_documents') as t`;
    expect(sd!['t']).toBeNull();

    // O-07: files fillfactor = 85
    const [ff] = await sql<Array<{ reloptions: string[] | null }>>`
      select reloptions from pg_class where oid = 'public.files'::regclass`;
    expect(ff!.reloptions).toContain('fillfactor=85');

    // O-07: local_albums.total_duration_ms is bigint and stores > int4 max (5_000_000_000)
    const [col] = await sql<Array<{ data_type: string }>>`
      select data_type from information_schema.columns
       where table_schema = 'public' and table_name = 'local_albums' and column_name = 'total_duration_ms'`;
    expect(col!.data_type).toBe('bigint');
    const [dur] = await sql<Array<{ total_duration_ms: string }>>`
      select total_duration_ms::text from local_albums where id = ${ids.album2}`;
    expect(Number(dur!.total_duration_ms)).toBe(5_000_000_000);
  });

  it('uses GIN index scans for immutable_unaccent search, dir_paths overlap, and immutable_lower_array genres', async () => {
    const planText = async (queryFn: (tx: postgres.TransactionSql) => Promise<Array<{ 'QUERY PLAN': string }>>) =>
      sql.begin(async (tx) => {
        await tx`set local enable_seqscan = off`;
        const rows = await queryFn(tx);
        return rows.map((r) => r['QUERY PLAN']).join('\n');
      });

    const likePlan = await planText((tx) => tx`
      explain select id from local_albums
       where immutable_unaccent(lower(title_guess)) like immutable_unaccent(lower('%agaetis%'::text))`);
    expect(likePlan).toContain('idx_local_albums_title_unaccent_trgm');

    const simPlan = await planText((tx) => tx`
      explain select id from local_albums
       where immutable_unaccent(lower(title_guess)) % immutable_unaccent(lower('homogenic'::text))`);
    expect(simPlan).toContain('idx_local_albums_title_unaccent_trgm');

    const dirPlan = await planText((tx) => tx`
      explain select id from local_albums
       where dir_paths && array['Bjork/Homogenic']::text[]`);
    expect(dirPlan).toContain('idx_local_albums_dir_paths_gin');

    const genrePlan = await planText((tx) => tx`
      explain select album_id from album_filter_counts
       where immutable_lower_array(genres) && array['post-rock']::text[]`);
    expect(genrePlan).toContain('idx_album_filter_counts_genres_lower');
  });

  it('files trigger (O-07) is statement-level, deduplicates bulk updates to one facet_changes row per album, and skips no-op updates', async () => {
    // Verify trigger is FOR EACH STATEMENT (bit 0 of tgtype is ROW; 0 = STATEMENT)
    const [trg] = await sql<Array<{ tgtype: number }>>`
      select tgtype from pg_trigger where tgrelid = 'public.files'::regclass and tgname = 'facet_files_upd'`;
    expect(trg!.tgtype & 1).toBe(0);

    const countFor = async (rg: string) =>
      Number((await sql`select count(*)::int as n from facet_changes where facet = 'album.collection@1' and key = ${rg}`)[0]!['n']);

    const beforeRg1 = await countFor(ids.rg1);
    const beforeRg2 = await countFor(ids.rg2);

    // No-op update touching last_seen_at and leaving status/codec unchanged logs 0 rows
    await sql`update files set last_seen_at = now(), status = status where id in (${ids.file1}, ${ids.file2}, ${ids.file3})`;
    expect(await countFor(ids.rg1)).toBe(beforeRg1);
    expect(await countFor(ids.rg2)).toBe(beforeRg2);

    // Bulk status update affecting 2 files in album1 and 1 file in album2 logs exactly 1 row per album
    await sql`update files set status = 'missing' where id in (${ids.file1}, ${ids.file2}, ${ids.file3})`;
    expect(await countFor(ids.rg1)).toBe(beforeRg1 + 1);
    expect(await countFor(ids.rg2)).toBe(beforeRg2 + 1);

    // Codec change also logs 1 row per album
    await sql`update files set codec = 'ALAC' where id in (${ids.file1}, ${ids.file2})`;
    expect(await countFor(ids.rg1)).toBe(beforeRg1 + 2);

    // Restore present status for subsequent tests
    await sql`update files set status = 'present', codec = 'FLAC' where id in (${ids.file1}, ${ids.file2}, ${ids.file3})`;
  });

  it('O-20 artistRows escapes % and _ wildcards and matches diacritics via immutable_unaccent', async () => {
    const pct = await fetchArtistRows(ormDb, ids.lib, '100%');
    expect(pct.map((r) => r.name)).toEqual(['100% Pure']);

    const under = await fetchArtistRows(ormDb, ids.lib, 'A_B');
    expect(under.map((r) => r.name)).toEqual(['A_B']);

    const accented = await fetchArtistRows(ormDb, ids.lib, 'bjork');
    expect(accented.map((r) => r.name)).toEqual(['Björk']);
  });

  it('O-20 artists liked=yes reads through artist_list JOIN likes', async () => {
    await sql`insert into artist_list (library_id, pos_name, pos_albums, pos_recent, artist_id, name, sort_name, resolved, album_count, track_count, group_key) values
      (${ids.lib}, 0, 0, 0, ${ids.artist1}, '100% Pure', '100% Pure', true, 1, 2, '0-9'),
      (${ids.lib}, 1, 1, 1, ${ids.artist5}, 'Björk', 'Björk', true, 1, 1, 'B')`;
    await sql`insert into filter_rail_state (library_id, computed_at, artists_at) values (${ids.lib}, now(), now())
      on conflict (library_id) do update set artists_at = now(), dirty_at = null`;
    await sql`insert into likes (user_id, kind, artist_id) values (${ids.user}, 'artist', ${ids.artist5})`;

    const page = await readArtistListPage(ormDb, ids.lib, { sort: 'name', group: null, offset: 0, limit: 50, likedByUserId: ids.user });
    expect(page).not.toBeNull();
    expect(page!.total).toBe(1);
    expect(page!.items.map((a) => a.name)).toEqual(['Björk']);
    expect(page!.groups).toEqual([{ key: 'B', count: 1 }]);

    const groupMiss = await readArtistListPage(ormDb, ids.lib, { sort: 'name', group: '0-9', offset: 0, limit: 50, likedByUserId: ids.user });
    expect(groupMiss!.items).toEqual([]);
    expect(groupMiss!.total).toBe(0);
    expect(groupMiss!.groups).toEqual([{ key: 'B', count: 1 }]);
  });

  it('O-20 filterCounts matches genres case-insensitively through immutable_lower_array', async () => {
    await sql`insert into album_filter_counts (album_id, library_id, release_group_id, state, format, genres) values
      (${ids.album1}, ${ids.lib}, ${ids.rg1}, 'matched', 'lossless', array['Post-Rock', 'AMBIENT']),
      (${ids.album2}, ${ids.lib}, ${ids.rg2}, 'matched', 'lossless', array['Electronic'])`;

    const res = await summaryFilterCounts(ormDb, ids.lib, ids.user, { genre: 'post-rock' });
    expect(res.total).toBe(1);
    expect(res.genres.map((g) => g.value)).toContain('post-rock');
  });

  it('O-20 likes GET (likeKeys & likedSongs) executes zero writes even inside a READ ONLY transaction', async () => {
    // Create a song like whose local_track_id is null (simulating split/re-import), resolvable only via recording_mbid
    await sql`insert into likes (user_id, kind, local_track_id, recording_mbid, title, artist, album)
      values (${ids.user}, 'song', null, ${ids.recMbid1}, 'Hunter', 'Björk', 'Homogenic')`;

    const result = await sql.begin('read only', async (tx) => {
      const k = await likeKeys(tx as unknown as postgres.Sql, ids.user);
      const s = await likedSongs(tx as unknown as postgres.Sql, ids.user);
      return { k, s };
    });

    expect(result.k.songs).toContain(ids.track3);
    expect(result.s.items.find((i) => i.title === 'Hunter')?.localTrackId).toBe(ids.track3);
    // Still un-mutated on disk because GET is pure read-only
    const [row] = await sql`select local_track_id from likes where user_id = ${ids.user} and recording_mbid = ${ids.recMbid1}`;
    expect(row!['local_track_id']).toBeNull();
  });

  it('O-20 collection suggestions uses indexed textMatches and % trigram similarity', async () => {
    const { initDb, closeDb } = await import('../db.js');
    await closeDb(2);
    await initDb(upgradeDb.url);
    const { errorHandler } = await import('../middleware/errorHandler.js');
    const { createCollectionRoutes } = await import('../routes/music/collection.js');
    const app: FastifyInstance = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      request.user = { id: ids.user, email: 'scale@test.com', role: 'owner' } as any;
    });
    await app.register(createCollectionRoutes);
    await app.ready();

    try {
      await sql`insert into collection_sources (id, library_id, provider, username)
        values (${ids.source}, ${ids.lib}, 'discogs', 'tester')`;
      // Punctuation mismatch with no artist: LIKE '%homogenic!%' is false, so only trigram `%` similarity finds album2
      await sql`insert into collection_items (id, library_id, collection_source_id, provider_item_id, basic_info)
        values (${ids.collItem}, ${ids.lib}, ${ids.source}, 'p-1', ${sql.json({ title: 'Homogenic!', artists: [] })})`;

      const res = await app.inject({ method: 'GET', url: `/collection-items/${ids.collItem}/suggestions` });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { suggestions: Array<{ id: string; title: string }> };
      expect(body.suggestions.map((s) => s.id)).toContain(ids.album2);

      // Accented match via immutable_unaccent textMatches
      const accentedItem = randomUUID();
      await sql`insert into collection_items (id, library_id, collection_source_id, provider_item_id, basic_info)
        values (${accentedItem}, ${ids.lib}, ${ids.source}, 'p-2', ${sql.json({ title: 'Agaetis byrjun', artists: ['Sigur Ros'] })})`;
      const res2 = await app.inject({ method: 'GET', url: `/collection-items/${accentedItem}/suggestions` });
      expect(res2.statusCode, res2.body).toBe(200);
      const body2 = res2.json() as { suggestions: Array<{ id: string; title: string }> };
      expect(body2.suggestions.map((s) => s.id)).toContain(ids.album1);
    } finally {
      await app.close();
      await closeDb(2);
    }
  });
});
