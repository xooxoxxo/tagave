/**
 * DJ (the dj module) against the real server on a scratch database: the
 * engine's contract (DjTrackInfo, peaks), who may call the routes, the asks
 * for the next tracks, and the plug/unplug round trip (Module Composition
 * Principle rule 5).
 *
 *   off            off from the start: every /me/dj route answers 404, nothing queued
 *   on             the owner turns it on (the sweep starts); tracks without
 *                  analysis come back with nulls and are queued at the
 *                  player's priority, measured ones with their values, in
 *                  the order asked; a failed one is served as missing
 *   peaks          0–1, ~900 bins; [] until measured
 *   analyze        only the asked tracks that need it, ahead of the sweep
 *   delete data    exactly the module's rows go, the core is as before
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import postgres from 'postgres';
import { getTableColumns } from 'drizzle-orm';
import { DJ_TABLES, djTrackAnalysis, setDjEnabled, syncInstalledModules } from '@tagave/db';
import { ledgerEntries } from '@tagave/core/facets';
import type { AuthHandle } from '@tagave/auth';
import type { DjMixesWellView, DjTrackInfo } from '@tagave/shared';

const sent: Array<{ name: string; data: unknown; opts: { singletonKey?: string; priority?: number } }> = [];
vi.mock('../../boss.js', () => ({ getBoss: async () => ({ send: async (name: string, data: unknown, opts: { singletonKey?: string }) => { sent.push({ name, data, opts }); return 'job'; } }) }));

const { registerApiRoutes } = await import('../../app.js');
const { initAuth } = await import('../../middleware/auth.js');
const { TEST_PUBLIC_URL, createScratchDb, migrateAll, testAuth } = await import('../../testkit/authApp.js');
const { createTestUser } = await import('../../testkit/users.js');
const { initDb } = await import('../../db.js');
type TestUser = Awaited<ReturnType<typeof createTestUser>>;

const adminUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!adminUrl)('dj: the engine’s contract, the asks, the module switch, plug in and out (integration)', () => {
  let admin: postgres.Sql;
  let db: { url: string; name: string };
  let handle: AuthHandle;
  let sql: postgres.Sql;
  let app: FastifyInstance;
  let owner: TestUser;
  let anna: TestUser;
  let libraryId: string;
  const albumId = randomUUID();
  const [measured, missing, failed, gone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const peaks = Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 7) % 256));

  const as = (u: TestUser) => ({ cookie: u.cookie, origin: TEST_PUBLIC_URL });
  const get = (u: TestUser | null, url: string) => app.inject({ method: 'GET', url, headers: u ? { cookie: u.cookie } : {} });
  const tracks = (u: TestUser | null, ids: string[]) => get(u, `/api/v1/me/dj/tracks?ids=${ids.join(',')}`);
  const analyze = (u: TestUser, localTrackIds: unknown) => app.inject({ method: 'POST', url: '/api/v1/me/dj/analyze', headers: as(u), payload: { localTrackIds } });
  const turn = (u: TestUser, enabled: boolean) => app.inject({ method: 'PUT', url: '/api/v1/settings/dj', headers: as(u), payload: { enabled } });
  const coreSnapshot = async () => ({
    tracks: await sql`select * from local_tracks order by id`,
    files: await sql`select * from files order by id`,
    albums: await sql`select id, title_guess from local_albums order by id`,
  });

  beforeAll(async () => {
    admin = postgres(adminUrl!, { max: 1, onnotice: () => undefined });
    db = await createScratchDb(adminUrl!, admin);
    await migrateAll(db.url);
    await initDb(db.url);
    handle = testAuth(db.url);
    initAuth(handle);
    sql = postgres(db.url, { max: 2, onnotice: () => undefined });
    await syncInstalledModules(sql, ledgerEntries());
    owner = await createTestUser(handle, { role: 'owner' });
    anna = await createTestUser(handle, { role: 'listener' });
    const [lib] = await sql<Array<{ id: string }>>`insert into libraries (owner_user_id, name) values (${owner.userId}, 'Music') returning id::text as id`;
    libraryId = lib!.id;
    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, state) values (${albumId}, ${libraryId}, ${`ck-${albumId}`}, 'Mix', 'DJ', 'matched')`;
    const rootId = randomUUID();
    await sql`insert into scan_roots (id, library_id, path, display_name, validation_status) values (${rootId}, ${libraryId}, '/nowhere', 'dj', 'ok')`;
    for (const [i, t] of [measured, missing, failed, gone].entries()) {
      const fileId = randomUUID();
      await sql`insert into files (id, library_id, scan_root_id, rel_path, handler, size_bytes, mtime, status, duration_ms)
                values (${fileId}, ${libraryId}, ${rootId}, ${`DJ/${i}.flac`}, 'audio', 1000, 5, ${t === gone ? 'missing' : 'present'}, 241000)`;
      await sql`insert into local_tracks (id, local_album_id, audio_file_id, track_no, disc_no, title_guess, duration_ms)
                values (${t}, ${albumId}, ${fileId}, ${i + 1}, 1, ${`T${i}`}, ${i === 0 ? 240500 : null})`;
    }
    await sql`insert into dj_track_analysis (local_track_id, audio_hash, file_size_bytes, file_mtime, duration_ms, bpm, bpm_confidence, first_beat_ms, trim_start_ms, trim_end_ms, peaks,
                                             lufs_integrated, true_peak_dbtp, camelot_key, musical_key, key_confidence)
              values (${measured}, ${'a'.repeat(64)}, 1000, 5, 240480, 124.5, 0.91, 312, 40, 239000, ${peaks}, -9.5, -0.8, '8A', 'A minor', 0.7)`;
    // the integrity lab measured the same file (same size and mtime): its loudness is the one served
    await sql`insert into file_audio_analysis (file_id, library_id, file_size_bytes, file_mtime, lufs_integrated, true_peak_dbtp)
              select audio_file_id, ${libraryId}, 1000, 5, -10.2, -1.1 from local_tracks where id = ${measured}`;
    await sql`insert into dj_track_analysis (local_track_id, file_size_bytes, file_mtime, error) values (${failed}, 1000, 5, 'ffmpeg could not decode the audio')`;
    app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    await registerApiRoutes(app, { backupService: { dir: '/nonexistent' } as never });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await handle?.close();
    await sql?.end({ timeout: 2 });
    if (db) await admin.unsafe(`drop database if exists ${db.name} with (force)`).catch(() => undefined);
    await admin?.end({ timeout: 2 });
  });

  it('the drizzle schema has every column 0086 made', async () => {
    expect([...DJ_TABLES]).toEqual(['dj_track_analysis']);
    const inDb = (await sql<Array<{ c: string }>>`select column_name as c from information_schema.columns where table_name = 'dj_track_analysis'`).map((r) => r.c).sort();
    expect(Object.values(getTableColumns(djTrackAnalysis)).map((c) => c.name).sort()).toEqual(inDb);
  });

  it('off from the start: every /me/dj route answers 404 and nothing is queued', async () => {
    const facets = (await get(anna, '/api/v1/facets')).json();
    expect(facets.modules.find((m: { id: string }) => m.id === 'dj')).toMatchObject({ enabled: false, builtIn: false });
    sent.length = 0;
    expect((await tracks(anna, [measured])).statusCode).toBe(404);
    expect((await get(anna, `/api/v1/me/dj/peaks/${measured}`)).statusCode).toBe(404);
    expect((await analyze(anna, [missing])).statusCode).toBe(404);
    expect(sent).toEqual([]);
  });

  it('only the owner switches it; on, the sweep starts', async () => {
    expect((await turn(anna, true)).statusCode).toBe(403);
    expect((await get(anna, '/api/v1/settings/dj')).statusCode).toBe(403);
    sent.length = 0;
    const res = await turn(owner, true);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: true, analyzed: 1, tracks: 4, settings: {} });
    expect(sent).toEqual([{ name: 'dj.analyze', data: { sweep: true }, opts: expect.objectContaining({ singletonKey: 'dj:sweep', priority: 0 }) }]);
  });

  it('tracks: the contract, in the order asked; nulls where analysis is missing, which is queued at the player’s priority', async () => {
    sent.length = 0;
    const res = await tracks(anna, [missing, measured, randomUUID(), failed, gone]);
    expect(res.statusCode).toBe(200);
    const body = res.json() as DjTrackInfo[];
    const none = { bpm: null, bpmConfidence: null, firstBeatMs: null, trimStartMs: null, trimEndMs: null, lufsIntegrated: null, truePeakDbtp: null, camelotKey: null, musicalKey: null };
    expect(body).toEqual([
      // not measured yet, and on its way: pending
      { localTrackId: missing, ...none, durationMs: 241000, albumKey: albumId, trackNo: 2, discNo: 1, analysisPending: true },
      { localTrackId: measured, bpm: 124.5, bpmConfidence: expect.closeTo(0.91, 5), firstBeatMs: 312, trimStartMs: 40, trimEndMs: 239000,
        lufsIntegrated: -10.2, truePeakDbtp: -1.1, camelotKey: '8A', musicalKey: 'A minor', durationMs: 240500, albumKey: albumId, trackNo: 1, discNo: 1, analysisPending: false },
      // a failure is served as missing; it is not asked for again within the week
      { localTrackId: failed, ...none, durationMs: 241000, albumKey: albumId, trackNo: 3, discNo: 1, analysisPending: false },
      // a file that is gone: its facts, nothing queued
      { localTrackId: gone, ...none, durationMs: 241000, albumKey: albumId, trackNo: 4, discNo: 1, analysisPending: false },
    ]);
    expect(Object.keys(body[0]!).sort()).toEqual(['albumKey', 'analysisPending', 'bpm', 'bpmConfidence', 'camelotKey', 'discNo', 'durationMs', 'firstBeatMs', 'localTrackId', 'lufsIntegrated', 'musicalKey', 'trackNo', 'trimEndMs', 'trimStartMs', 'truePeakDbtp']);
    expect(sent).toEqual([{ name: 'dj.analyze', data: { localTrackId: missing }, opts: expect.objectContaining({ singletonKey: `dj:now:${missing}`, priority: 10 }) }]);
    // a changed file keeps its analysis while dj.analyze checks it (a re-tag), and is queued
    await sql`update files set mtime = 6 where id = (select audio_file_id from local_tracks where id = ${measured})`;
    sent.length = 0;
    const changed = (await tracks(anna, [measured])).json()[0];
    expect(changed.bpm).toBe(124.5);
    // both loudness measurements are of the file as it was (it may be other audio now): none is served until it is measured again
    expect(changed).toMatchObject({ lufsIntegrated: null, truePeakDbtp: null, camelotKey: '8A', analysisPending: true });
    expect(sent.map((s) => (s.data as { localTrackId: string }).localTrackId)).toEqual([measured]);
    await sql`update files set mtime = 5 where id = (select audio_file_id from local_tracks where id = ${measured})`;
  });

  it('tracks: ids are required, track ids, at most 50; signed out: 401', async () => {
    expect((await get(anna, '/api/v1/me/dj/tracks')).statusCode).toBe(400);
    expect((await tracks(anna, ['nope'])).statusCode).toBe(400);
    expect((await tracks(anna, Array.from({ length: 51 }, () => randomUUID()))).statusCode).toBe(400);
    expect((await tracks(anna, Array.from({ length: 50 }, () => randomUUID()))).json()).toEqual([]);
    expect((await tracks(null, [measured])).statusCode).toBe(401);
  });

  it('peaks: 0–1, 900 bins; [] until measured (and queued); unknown: 404', async () => {
    const res = (await get(anna, `/api/v1/me/dj/peaks/${measured}`)).json();
    expect(res.peaks).toHaveLength(900);
    expect(res.peaks[0]).toBe(0);
    expect(res.peaks[1]).toBeCloseTo(7 / 255, 3);
    expect(res.peaks.every((v: number) => v >= 0 && v <= 1)).toBe(true);
    sent.length = 0;
    expect((await get(anna, `/api/v1/me/dj/peaks/${missing}`)).json()).toEqual({ peaks: [] });
    expect(sent.map((s) => s.name)).toEqual(['dj.analyze']);
    expect((await get(anna, `/api/v1/me/dj/peaks/${randomUUID()}`)).statusCode).toBe(404);
    expect((await get(anna, '/api/v1/me/dj/peaks/nope')).statusCode).toBe(404);
  });

  it('analyze: the asked tracks that need it, in order, ahead of the sweep', async () => {
    sent.length = 0;
    const res = await analyze(anna, [failed, missing, measured, gone]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ queued: 1 });
    expect(sent).toEqual([{ name: 'dj.analyze', data: { localTrackId: missing }, opts: expect.objectContaining({ priority: 10 }) }]);
    // a failure a week old is tried again
    await sql`update dj_track_analysis set analyzed_at = now() - interval '8 days' where local_track_id = ${failed}`;
    sent.length = 0;
    expect((await analyze(anna, [failed, missing])).json()).toEqual({ queued: 2 });
    expect(sent.map((s) => (s.data as { localTrackId: string }).localTrackId)).toEqual([failed, missing]);
    expect((await analyze(anna, [])).statusCode).toBe(400);
    expect((await analyze(anna, ['nope'])).statusCode).toBe(400);
  });

  describe('mixes well', () => {
    const envKeys = ['TAGAVE_PLAYER_URL', 'TAGAVE_PLAYER_USER', 'TAGAVE_PLAYER_PASSWORD', 'APP_SECRET'] as const;
    const savedEnv: Record<string, string | undefined> = {};
    const libs: string[] = [];
    const madeTracks: string[] = [];
    const madeFiles: string[] = [];
    const T: Record<string, string> = {};
    const mixesWell = (u: TestUser | null, id: string, q = '') => get(u, `/api/v1/me/dj/mixes-well/${id}${q}`);
    const ids = (body: DjMixesWellView) => body.items.map((i) => i.track.localTrackId);

    interface Seed { lib: string; root: string; album: string | null; bpm?: number | null; key?: string | null; artist?: string; error?: string; analysed?: boolean; cue?: boolean }
    const add = async (name: string, s: Seed) => {
      const id = randomUUID();
      const fileId = randomUUID();
      T[name] = id;
      madeTracks.push(id);
      madeFiles.push(fileId);
      await sql`insert into files (id, library_id, scan_root_id, rel_path, handler, size_bytes, mtime, status, duration_ms)
                values (${fileId}, ${s.lib}, ${s.root}, ${`Mix/${name}.flac`}, 'audio', 1000, 5, 'present', 200000)`;
      await sql`insert into local_tracks (id, local_album_id, audio_file_id, track_no, disc_no, title_guess, artist_guess, duration_ms, origin, cue_start_ms)
                values (${id}, ${s.album}, ${fileId}, ${madeTracks.length}, 1, ${name}, ${s.artist ?? 'Nobody'}, 200000, ${s.cue ? 'cue' : 'file'}, ${s.cue ? 0 : null})`;
      await sql`insert into player_track_map (local_track_id, server_key, song_id, matched_by) values (${id}, 'bundled', ${`song-${name}`}, 'path')`;
      if (s.analysed === false) return;
      await sql`insert into dj_track_analysis (local_track_id, file_size_bytes, file_mtime, duration_ms, bpm, camelot_key, error)
                values (${id}, 1000, 5, 200000, ${s.bpm ?? null}, ${s.key ?? null}, ${s.error ?? null})`;
    };

    beforeAll(async () => {
      // on, whichever tests ran before (a filtered run skips the one that turns it on)
      await setDjEnabled(sql, true);
      for (const k of envKeys) savedEnv[k] = process.env[k];
      process.env['TAGAVE_PLAYER_URL'] = 'http://127.0.0.1:9';
      process.env['TAGAVE_PLAYER_USER'] = 'admin';
      process.env['TAGAVE_PLAYER_PASSWORD'] = 'pw';
      process.env['APP_SECRET'] ??= 'dj-mixes-well-secret-'.padEnd(48, 'x');
      const lib = async (name: string) => {
        const [l] = await sql<Array<{ id: string }>>`insert into libraries (owner_user_id, name) values (${owner.userId}, ${name}) returning id::text as id`;
        libs.push(l!.id);
        const root = randomUUID();
        await sql`insert into scan_roots (id, library_id, path, display_name, validation_status) values (${root}, ${l!.id}, ${`/${name}`}, ${name}, 'ok')`;
        return { lib: l!.id, root };
      };
      const album = async (where: { lib: string }, artist: string, genres: string[]) => {
        const id = randomUUID();
        await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, state) values (${id}, ${where.lib}, ${`ck-${id}`}, ${`${artist} album`}, ${artist}, 'matched')`;
        await sql`insert into album_filter_counts (album_id, library_id, state, format, genres) values (${id}, ${where.lib}, 'matched', 'flac', ${genres})`;
        return id;
      };
      const m = await lib('Mixes');
      const o = await lib('Elsewhere');
      const src = { ...m, album: await album(m, 'Daft Punk', ['house']) };
      // a music folder that is offline: its tracks cannot be queued
      const awayRoot = randomUUID();
      await sql`insert into scan_roots (id, library_id, path, display_name, validation_status, reach) values (${awayRoot}, ${m.lib}, '/away', 'away', 'ok', 'offline')`;
      const away = { lib: m.lib, root: awayRoot, album: await album(m, 'Away', ['jazz']) };
      const plain = { ...m, album: await album(m, 'Nobody', ['jazz']) };
      const genre = { ...m, album: await album(m, 'Someone', ['house', 'disco']) };
      const other = { ...o, album: await album(o, 'Daft Punk', ['house']) };
      await add('s1', { ...src, bpm: 122, key: '8A', artist: 'Daft Punk' });
      await add('s2', { ...src, bpm: 170, key: '8A', artist: 'Daft Punk' });
      await add('s3', { ...src, bpm: 90, key: '8A', artist: 'Daft Punk' });
      await add('keyless', { ...src, bpm: 122, key: null, artist: 'Daft Punk' });
      await add('noBpm', { ...src, bpm: null, key: '8A' });
      await add('unmeasured', { ...src, analysed: false });
      await add('sameNear', { ...plain, bpm: 121, key: '8A' });
      await add('same', { ...plain, bpm: 120, key: '8A' });
      await add('adjacent', { ...plain, bpm: 124, key: '9A' });
      await add('relative', { ...plain, bpm: 122, key: '8B' });
      await add('byArtist', { ...plain, bpm: 125, key: '8A', artist: 'DAFT PUNK' });
      await add('byGenre', { ...genre, bpm: 125, key: '8A', artist: 'Someone' });
      await add('plain', { ...plain, bpm: 125, key: '8A' });
      await add('half', { ...plain, bpm: 85, key: '8A' });
      await add('double', { ...plain, bpm: 178, key: '8A' });
      await add('slow', { ...plain, bpm: 61, key: '8A' });
      await add('farKey', { ...plain, bpm: 122, key: '10A' });
      await add('tooFast', { ...plain, bpm: 135, key: '8A' });
      await add('otherLib', { ...other, bpm: 122, key: '8A', artist: 'Daft Punk' });
      await add('queued', { ...plain, bpm: 121.5, key: '8A' });
      await add('failed', { ...plain, bpm: 122, key: '8A', error: 'ffmpeg could not decode the audio' });
      await add('cue', { ...plain, bpm: 100, key: '3B', cue: true });
      // a source with more matches than a short limit, the closest of which cannot play
      await add('s7', { ...src, bpm: 140, key: '5B' });
      await add('cueMatch', { ...plain, bpm: 140, key: '5B', cue: true });
      await add('noAlbum', { ...plain, album: null, bpm: 140, key: '5B' });
      await add('offline', { ...away, bpm: 140, key: '5B' });
      await add('play1', { ...plain, bpm: 141, key: '5B' });
      await add('play2', { ...plain, bpm: 142, key: '5B' });
      await add('play3', { ...plain, bpm: 143, key: '5B' });
      await add('play4', { ...plain, bpm: 144, key: '5B' });
      // limit 1 behind three better matches that cannot play: an offline folder, a file marked for deletion
      await add('sp', { ...src, bpm: 160, key: '6A' });
      await add('off1', { ...away, bpm: 160.5, key: '6A' });
      await add('off2', { ...away, bpm: 161, key: '6A' });
      await add('marked', { ...plain, bpm: 161.5, key: '6A' });
      await sql`insert into file_deletions (file_id, library_id, scan_root_id, kind, state, rel_path)
                select f.id, f.library_id, f.scan_root_id, 'mark', 'marked', f.rel_path from files f join local_tracks lt on lt.audio_file_id = f.id where lt.id = ${T.marked!}`;
      await add('pPlay', { ...plain, bpm: 163, key: '6A' });
      // a match whose album has a song the server lacks: looking it up must not ask the server to scan
      const lonely = { ...m, album: await album(m, 'Lonely', ['ambient']) };
      await add('sx', { ...src, bpm: 100, key: '11B' });
      await add('scanMate', { ...lonely, bpm: 101, key: '11B' });
      await add('unmapped', { ...lonely, analysed: false });
      await sql`delete from player_track_map where local_track_id = ${T.unmapped!}`;
      // a source behind five pages of matches the server cannot play (not on it yet), then one it can
      const unplayable = { ...m, album: await album(m, 'Unplayable', ['ambient']) };
      await add('sCap', { ...src, bpm: 150, key: '2A' });
      for (let i = 1; i <= 15; i++) {
        await add(`cap${i}`, { ...unplayable, bpm: 150 + i / 10, key: '2A' });
        await sql`delete from player_track_map where local_track_id = ${T[`cap${i}`]!}`;
      }
      await add('capPlay', { ...plain, bpm: 157, key: '2A' });
      // four matches on one album the server does not have: limit 1 walks them all, the album looked up once
      const ghosts = { ...m, album: await album(m, 'Ghosts', ['ambient']) };
      await add('sa', { ...src, bpm: 110, key: '1A' });
      // fifteen matches, each on its own album the server does not have: the request's lookups are bounded
      await add('sb', { ...src, bpm: 95, key: '4B' });
      for (let i = 0; i < 15; i++) {
        const far = { ...m, album: await album(m, `Far ${i}`, ['ambient']) };
        await add(`far${i}`, { ...far, bpm: 95 + i * 0.1, key: '4B' });
        await sql`delete from player_track_map where local_track_id = ${T[`far${i}`]!}`;
      }
      for (const [i, bpm] of [110.5, 111, 111.5, 112].entries()) await add(`ghost${i}`, { ...ghosts, bpm, key: '1A' });
      await sql`delete from player_track_map where local_track_id = any(${[0, 1, 2, 3].map((i) => T[`ghost${i}`]!)}::uuid[])`;
      await sql`insert into player_queue_state (user_id, items, device_id) values
        (${anna.userId}, ${sql.json([{ id: T.queued, origin: 'queued' }])}, 'phone'),
        (${owner.userId}, ${sql.json([{ id: T.sameNear, origin: 'queued' }])}, 'laptop')`;
    });

    afterAll(async () => {
      await sql`delete from player_queue_state where user_id in (${anna.userId}, ${owner.userId})`;
      await sql`delete from file_audio_analysis where file_id = any(${madeFiles}::uuid[])`;
      await sql`delete from file_deletions where file_id = any(${madeFiles}::uuid[])`;
      await sql`delete from local_tracks where id = any(${madeTracks}::uuid[])`;
      await sql`delete from files where id = any(${madeFiles}::uuid[])`;
      await sql`delete from local_albums where library_id = any(${libs}::uuid[])`;
      await sql`delete from libraries where id = any(${libs}::uuid[])`;
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    });

    it('a cue track never takes the lab’s loudness (it is a window of the file)', async () => {
      await sql`update dj_track_analysis set lufs_integrated = -8, true_peak_dbtp = -0.5 where local_track_id = ${T.cue!}`;
      await sql`insert into file_audio_analysis (file_id, library_id, file_size_bytes, file_mtime, lufs_integrated, true_peak_dbtp)
                select audio_file_id, ${libs[0]!}, 1000, 5, -12, -2 from local_tracks where id = ${T.cue!}`;
      expect((await tracks(anna, [T.cue!])).json()[0]).toMatchObject({ lufsIntegrated: -8, truePeakDbtp: -0.5, camelotKey: '3B', musicalKey: null });
    });

    it('a lab row without a LUFS lends nothing: both values are the analysis’ own', async () => {
      await sql`update dj_track_analysis set lufs_integrated = -7, true_peak_dbtp = -0.3 where local_track_id = ${T.same!}`;
      await sql`insert into file_audio_analysis (file_id, library_id, file_size_bytes, file_mtime, lufs_integrated, true_peak_dbtp)
                select audio_file_id, ${libs[0]!}, 1000, 5, null, -2 from local_tracks where id = ${T.same!}`;
      expect((await tracks(anna, [T.same!])).json()[0]).toMatchObject({ lufsIntegrated: -7, truePeakDbtp: -0.3 });
    });

    it('a track the lab measured but dj.analyze has not: the lab’s loudness is served, the analysis pending', async () => {
      await sql`insert into file_audio_analysis (file_id, library_id, file_size_bytes, file_mtime, lufs_integrated, true_peak_dbtp)
                select audio_file_id, ${libs[0]!}, 1000, 5, -12.5, -1.5 from local_tracks where id = ${T.unmeasured!}`;
      expect((await tracks(anna, [T.unmeasured!])).json()[0]).toMatchObject({ bpm: null, camelotKey: null, lufsIntegrated: -12.5, truePeakDbtp: -1.5, analysisPending: true });
    });

    it('a row analysed before key and loudness (0105 cleared its mtime): its tempo served, the analysis pending; a keyless finished row is not', async () => {
      await sql`update dj_track_analysis set file_mtime = null, audio_hash = null where local_track_id = ${T.s3!}`;
      expect((await tracks(anna, [T.s3!, T.keyless!])).json()).toEqual([
        expect.objectContaining({ localTrackId: T.s3, bpm: 90, analysisPending: true }),
        expect.objectContaining({ localTrackId: T.keyless, bpm: 122, camelotKey: null, analysisPending: false }),
      ]);
      await sql`update dj_track_analysis set file_mtime = 5 where local_track_id = ${T.s3!}`;
    });

    it('same library, ±6% BPM, a mixing key; best first, a shared artist or genre ahead of an equal track', async () => {
      const res = await mixesWell(anna, T.s1!);
      expect(res.statusCode).toBe(200);
      const body = res.json() as DjMixesWellView;
      expect(body.source).toEqual({ localTrackId: T.s1, bpm: 122, camelotKey: '8A' });
      // never: another key, > 6% off, another library, the caller's queue, the source, a failed row, under 80 BPM
      expect(ids(body)).toEqual(['sameNear', 'byArtist', 'relative', 'byGenre', 'same', 'plain', 'adjacent'].map((n) => T[n]));
      expect(body.items.map((i) => [i.camelotKey, i.keyMatch, i.tempo, i.bpm])).toEqual([
        ['8A', 'same', 'same', 121], ['8A', 'same', 'same', 125], ['8B', 'relative', 'same', 122], ['8A', 'same', 'same', 125],
        ['8A', 'same', 'same', 120], ['8A', 'same', 'same', 125], ['9A', 'adjacent', 'same', 124],
      ]);
      expect(body.items[0]!.track).toMatchObject({ localTrackId: T.sameNear, title: 'sameNear', albumId: expect.any(String), available: true });
      expect(Object.keys(body.items[0]!).sort()).toEqual(['bpm', 'camelotKey', 'keyMatch', 'tempo', 'track']);
    });

    it('only tracks that can play, and still as many as asked: no cue track, none without an album, none on an offline folder', async () => {
      const body = (await mixesWell(anna, T.s7!, '?limit=3')).json() as DjMixesWellView;
      expect(ids(body)).toEqual([T.play1, T.play2, T.play3]);
      expect(body.items.every((i) => i.track.available)).toBe(true);
      const all = ids((await mixesWell(anna, T.s7!, '?limit=20')).json());
      for (const n of ['cueMatch', 'noAlbum', 'offline']) expect(all).not.toContain(T[n]);
    });

    it('limit 1 behind three better matches that cannot play: the playable one, not none', async () => {
      const body = (await mixesWell(anna, T.sp!, '?limit=1')).json() as DjMixesWellView;
      expect(ids(body)).toEqual([T.pPlay]);
    });

    it('reads at most five pages: behind them, what it has (here none)', async () => {
      const ok = () => new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', searchResult3: {}, album: { song: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      vi.stubGlobal('fetch', vi.fn(async () => ok()));
      try {
        // limit 1: pages of 3, the playable match is on the sixth
        expect(ids((await mixesWell(anna, T.sCap!, '?limit=1')).json())).toEqual([]);
        // limit 20: one page holds it
        expect(ids((await mixesWell(anna, T.sCap!, '?limit=20')).json())).toEqual([T.capPlay]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('looking up suggestions never asks the server for a scan', async () => {
      const ok = () => new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', searchResult3: {}, album: { song: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      vi.stubGlobal('fetch', vi.fn(async () => ok()));
      try {
        const before = (await sql`select count(*)::int as n from player_scan_requests`)[0]!.n;
        const res = await mixesWell(anna, T.sx!);
        expect(res.statusCode).toBe(200);
        expect(ids(res.json())).toContain(T.scanMate);
        expect((await sql`select count(*)::int as n from player_scan_requests`)[0]!.n).toBe(before);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('each candidate album is resolved once per request, across batches and pages, unavailable tracks included', async () => {
      const ok = () => new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', searchResult3: {}, album: { song: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      const fetchSpy = vi.fn(async (_url: string | URL | Request) => ok());
      vi.stubGlobal('fetch', fetchSpy);
      try {
        const res = await mixesWell(anna, T.sa!, '?limit=1');
        expect(res.statusCode).toBe(200);
        expect(ids(res.json())).toEqual([]);
        // the album search (albumCount=20) for 'Ghosts album': once, not once per candidate
        const albumSearches = fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('search3') && u.includes('albumCount=20'));
        expect(albumSearches).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('player-server lookups are bounded: at most 12 albums the server lacks per request', async () => {
      const ok = () => new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', searchResult3: {}, album: { song: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      const fetchSpy = vi.fn(async (_url: string | URL | Request) => ok());
      vi.stubGlobal('fetch', fetchSpy);
      try {
        const res = await mixesWell(anna, T.sb!, '?limit=20');
        expect(res.statusCode).toBe(200);
        const albumSearches = fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('search3') && u.includes('albumCount=20'));
        expect(albumSearches).toHaveLength(12);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('player-server lookups are bounded in time too: about 3 s, then the matches found so far', async () => {
      const slow = async () => {
        await new Promise((r) => setTimeout(r, 400));
        return new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', searchResult3: {}, album: { song: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const fetchSpy = vi.fn(async (_url: string | URL | Request) => slow());
      vi.stubGlobal('fetch', fetchSpy);
      try {
        const started = Date.now();
        const res = await mixesWell(anna, T.sb!, '?limit=20');
        expect(res.statusCode).toBe(200);
        const albumSearches = fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('search3') && u.includes('albumCount=20'));
        expect(albumSearches.length).toBeLessThan(12);
        expect(Date.now() - started).toBeLessThan(6000);
      } finally {
        vi.unstubAllGlobals();
      }
    }, 20_000);

    it('every suggestion once, in rank order', async () => {
      for (const [s, q] of [[T.s1!, '?limit=20'], [T.keyless!, '?limit=20'], [T.s7!, '?limit=3'], [T.sp!, '?limit=1']] as const) {
        const got = ids((await mixesWell(anna, s, q)).json());
        expect(new Set(got).size).toBe(got.length);
      }
    });

    it('half and double time, inside 80–180 BPM', async () => {
      const s2 = (await mixesWell(anna, T.s2!)).json() as DjMixesWellView;
      expect(s2.items.find((i) => i.track.localTrackId === T.half)).toMatchObject({ tempo: 'half', bpm: 85 });
      const s3 = (await mixesWell(anna, T.s3!)).json() as DjMixesWellView;
      expect(s3.items.find((i) => i.track.localTrackId === T.double)).toMatchObject({ tempo: 'double', bpm: 178 });
      for (const s of [T.s1!, T.s2!, T.s3!, T.keyless!]) {
        expect(ids((await mixesWell(anna, s, '?limit=20')).json())).not.toContain(T.slow);
      }
    });

    it('limit: 1–20, 12 by default', async () => {
      expect(ids((await mixesWell(anna, T.s1!, '?limit=2')).json())).toEqual([T.sameNear, T.byArtist]);
      for (const bad of ['0', '21', 'x', '2.5']) expect((await mixesWell(anna, T.s1!, `?limit=${bad}`)).statusCode).toBe(400);
      const keyless = (await mixesWell(anna, T.keyless!)).json() as DjMixesWellView;
      expect(keyless.items.length).toBeLessThanOrEqual(12);
    });

    it('a source without a key: BPM alone, keyMatch null', async () => {
      const body = (await mixesWell(anna, T.keyless!, '?limit=20')).json() as DjMixesWellView;
      expect(body.source).toEqual({ localTrackId: T.keyless, bpm: 122, camelotKey: null });
      expect(body.items.find((i) => i.track.localTrackId === T.farKey)).toMatchObject({ camelotKey: '10A', keyMatch: null, tempo: 'same' });
      expect(body.items.every((i) => i.keyMatch === null)).toBe(true);
      expect(ids(body)).not.toContain(T.tooFast);
      expect(ids(body)).not.toContain(T.otherLib);
      expect(ids(body)).not.toContain(T.keyless);
    });

    it('no BPM or no analysis: no suggestions; unknown: 404', async () => {
      for (const s of [T.noBpm!, T.unmeasured!]) {
        const res = await mixesWell(anna, s);
        expect(res.statusCode).toBe(200);
        expect(res.json().items).toEqual([]);
      }
      expect((await mixesWell(anna, randomUUID())).statusCode).toBe(404);
      expect((await mixesWell(anna, 'nope')).statusCode).toBe(404);
      expect((await mixesWell(null, T.s1!)).statusCode).toBe(401);
    });

    it('only the caller’s own queue is left out', async () => {
      const mine = ids((await mixesWell(owner, T.s1!, '?limit=20')).json());
      expect(mine).toContain(T.queued);
      expect(mine).not.toContain(T.sameNear);
    });

    it('off: 404', async () => {
      await turn(owner, false);
      expect((await mixesWell(anna, T.s1!)).statusCode).toBe(404);
      await turn(owner, true);
      expect((await mixesWell(anna, T.s1!)).statusCode).toBe(200);
    });
  });

  it('off: 404 again, nothing queued, the rows stay', async () => {
    expect((await turn(owner, false)).json()).toMatchObject({ enabled: false, analyzed: 1 });
    sent.length = 0;
    expect((await tracks(anna, [missing])).statusCode).toBe(404);
    expect(sent).toEqual([]);
    expect((await sql`select count(*)::int as n from dj_track_analysis`)[0]!.n).toBe(2);
  });

  it('plugged out: "delete its data" removes exactly its rows, the core is as it was, and nothing in the core points at it', async () => {
    await turn(owner, true);
    const before = await coreSnapshot();
    const res = await app.inject({ method: 'POST', url: '/api/v1/settings/dj/remove-data', headers: as(owner) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: false, analyzed: 0, removed: { dj_track_analysis: 2 } });
    expect(await coreSnapshot()).toEqual(before);
    const fks = await sql<Array<{ from: string; to: string; rule: string }>>`
      select c.conrelid::regclass::text as from, c.confrelid::regclass::text as to, c.confdeltype as rule
        from pg_constraint c where c.contype = 'f' and (c.conrelid::regclass::text like 'dj\\_%' or c.confrelid::regclass::text like 'dj\\_%')`;
    expect(fks).toEqual([{ from: 'dj_track_analysis', to: 'local_tracks', rule: 'c' }]);
    // a deleted track takes its row
    await sql`insert into dj_track_analysis (local_track_id, audio_hash) values (${measured}, ${'b'.repeat(64)})`;
    await sql`delete from local_tracks where id = ${measured}`;
    expect((await sql`select count(*)::int as n from dj_track_analysis`)[0]!.n).toBe(0);
  });
});
