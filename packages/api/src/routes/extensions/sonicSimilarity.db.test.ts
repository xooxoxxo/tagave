/**
 * OpenSubsonic `sonicSimilarity` capability probe + delegated Sonic Radio &
 * Sonic Path routes against Postgres and `fakeNavidrome`.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { fakeNavidrome } from '../../testkit/playerFakes.js';

vi.mock('../../boss.js', () => ({
  getBoss: async () => ({ send: async () => 'job' }),
}));
vi.mock('../core/stepUp.js', () => ({ requireFreshStepUp: async () => undefined }));

const PASSWORD = 'nav-sonic-secret';

describe.skipIf(!process.env.TEST_DATABASE_URL)('sonicSimilarity capability & delegated routes', () => {
  let app: FastifyInstance;
  let sql: any;
  let base = '';
  const nav = fakeNavidrome(PASSWORD);

  const ownerId = randomUUID();
  const listenerId = randomUUID();
  const viewerId = randomUUID();
  const libraryId = randomUUID();
  const otherLibraryId = randomUUID();
  const rootId = randomUUID();
  const otherRootId = randomUUID();
  const albumId = randomUUID();
  const otherAlbumId = randomUUID();
  const rgId = randomUUID();
  const releaseId = randomUUID();
  const artistId = randomUUID();
  const t1 = randomUUID();
  const t2 = randomUUID();
  const t3 = randomUUID();
  const tUnmapped = randomUUID();
  const tOtherLib = randomUUID();

  const as = (user: string, role = 'owner') => ({ 'x-test-user': user, 'x-test-role': role });
  const envKeys = ['TAGAVE_PLAYER_URL', 'TAGAVE_PLAYER_USER', 'TAGAVE_PLAYER_PASSWORD', 'APP_SECRET'] as const;
  const savedEnv: Record<string, string | undefined> = {};

  const enableBundled = () => {
    process.env['TAGAVE_PLAYER_URL'] = base;
    process.env['TAGAVE_PLAYER_USER'] = 'admin';
    process.env['TAGAVE_PLAYER_PASSWORD'] = PASSWORD;
  };
  const disableBundled = () => {
    delete process.env['TAGAVE_PLAYER_URL'];
    delete process.env['TAGAVE_PLAYER_USER'];
    delete process.env['TAGAVE_PLAYER_PASSWORD'];
  };

  beforeAll(async () => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
    process.env['APP_SECRET'] = 'sonic-test-secret-'.padEnd(48, 'x');
    await new Promise<void>((r) => nav.server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(nav.server.address() as AddressInfo).port}`;

    const { initDb } = await import('../../db.js');
    const made = await initDb(process.env.TEST_DATABASE_URL!);
    sql = made.client;

    await sql`insert into users (id, email, password_hash) values
      (${ownerId}, ${`o-${ownerId}@t.com`}, 'x'),
      (${listenerId}, ${`l-${listenerId}@t.com`}, 'x'),
      (${viewerId}, ${`v-${viewerId}@t.com`}, 'x')`;
    await sql`insert into libraries (id, owner_user_id, name, settings) values
      (${libraryId}, ${ownerId}, 'Sonic Lib', '{}'::jsonb),
      (${otherLibraryId}, ${ownerId}, 'Other Lib', '{}'::jsonb)`;
    await sql`insert into scan_roots (id, library_id, path, display_name, validation_status) values
      (${rootId}, ${libraryId}, '/mnt/music', 'Music', 'ok'),
      (${otherRootId}, ${otherLibraryId}, '/mnt/other', 'Other', 'ok')`;
    await sql`insert into release_groups (id, mbid, title) values (${rgId}, ${randomUUID()}, 'Sonic Album')`;
    await sql`insert into releases (id, release_group_id, mbid, title) values (${releaseId}, ${rgId}, ${randomUUID()}, 'Sonic Album')`;
    await sql`insert into artists (id, name) values (${artistId}, 'Boards of Canada')`;
    await sql`insert into release_group_artists (release_group_id, artist_id, position, credited_name) values (${rgId}, ${artistId}, 0, 'Boards of Canada')`;
    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, state, release_id, release_group_id) values
      (${albumId}, ${libraryId}, ${`ck-${albumId}`}, 'Sonic Album', 'Boards of Canada', 'matched', ${releaseId}, ${rgId}),
      (${otherAlbumId}, ${otherLibraryId}, ${`ck-${otherAlbumId}`}, 'Other Album', 'Other Artist', 'matched', null, null)`;

    const addTrack = async (trackId: string, lib: string, root: string, alb: string, rel: string, no: number, title: string) => {
      const fileId = randomUUID();
      await sql`insert into files (id, library_id, scan_root_id, rel_path, container, codec, lossless, duration_ms, status, handler)
                values (${fileId}, ${lib}, ${root}, ${rel}, 'flac', 'FLAC', true, 240000, 'present', 'audio')`;
      await sql`insert into local_tracks (id, local_album_id, audio_file_id, disc_no, track_no, title_guess, duration_ms, origin)
                values (${trackId}, ${alb}, ${fileId}, 1, ${no}, ${title}, 240000, 'file')`;
    };

    await addTrack(t1, libraryId, rootId, albumId, 'Boards of Canada/Sonic Album/01 Roygbiv.flac', 1, 'Roygbiv');
    await addTrack(t2, libraryId, rootId, albumId, 'Boards of Canada/Sonic Album/02 Olson.flac', 2, 'Olson');
    await addTrack(t3, libraryId, rootId, albumId, 'Boards of Canada/Sonic Album/03 Peacock Tail.flac', 3, 'Peacock Tail');
    await addTrack(tUnmapped, libraryId, rootId, albumId, 'Boards of Canada/Sonic Album/04 Unmapped.flac', 4, 'Unmapped');
    await addTrack(tOtherLib, otherLibraryId, otherRootId, otherAlbumId, 'Other Artist/Other Album/01 Elsewhere.flac', 1, 'Elsewhere');

    // Pre-map t1, t2, and tOtherLib; leave t3 unmapped so path-tail fallback is also tested, and tUnmapped absent on server
    await sql`insert into player_track_map (local_track_id, server_key, song_id, matched_by) values
      (${t1}, 'bundled', 'song-1', 'path'),
      (${t2}, 'bundled', 'song-2', 'path'),
      (${tOtherLib}, 'bundled', 'song-other', 'path')`;

    nav.state.songs = [
      { id: 'song-1', title: 'Roygbiv', track: 1, discNumber: 1, path: '/music/Boards of Canada/Sonic Album/01 Roygbiv.flac', duration: 240 },
      { id: 'song-2', title: 'Olson', track: 2, discNumber: 1, path: '/music/Boards of Canada/Sonic Album/02 Olson.flac', duration: 240 },
      { id: 'song-3', title: 'Peacock Tail', track: 3, discNumber: 1, path: '/music/Boards of Canada/Sonic Album/03 Peacock Tail.flac', duration: 240 },
      { id: 'song-other', title: 'Elsewhere', track: 1, discNumber: 1, path: '/music/Other Artist/Other Album/01 Elsewhere.flac', duration: 240 },
    ];

    const { errorHandler } = await import('../../middleware/errorHandler.js');
    const { createPlayerRoutes } = await import('./player.js');
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (request) => {
      const id = request.headers['x-test-user'];
      request.user = typeof id === 'string' ? ({ id, email: `${id}@t.com`, role: request.headers['x-test-role'] } as any) : undefined;
    });
    await app.register(createPlayerRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  beforeEach(async () => {
    const { clearCapabilityCache } = await import('../../lib/player.js');
    clearCapabilityCache();
    disableBundled();
    nav.state.openSubsonic = true;
    nav.state.extensions = [];
    nav.state.extensionsCalls = 0;
    nav.state.sonicSimilar.clear();
    nav.state.sonicPaths.clear();
    nav.state.sonicStatusOverride = null;
    await sql`delete from player_track_map where local_track_id in (${t3}, ${tUnmapped})`;
  });

  afterAll(async () => {
    app?.server.closeAllConnections();
    await app?.close();
    nav.server.closeAllConnections();
    await new Promise<void>((r) => nav.server.close(() => r()));
    if (sql) {
      await sql`delete from libraries where id in (${libraryId}, ${otherLibraryId})`;
      await sql`delete from releases where id = ${releaseId}`;
      await sql`delete from release_groups where id = ${rgId}`;
      await sql`delete from artists where id = ${artistId}`;
      await sql`delete from users where id in (${ownerId}, ${listenerId}, ${viewerId})`;
      await sql.end({ timeout: 5 });
    }
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('probes sonicSimilarity on /capabilities only when openSubsonic is true and caches extensions for 15 min', async () => {
    // 1. Not installed -> false
    const none = await app.inject({ method: 'GET', url: `/api/v1/capabilities?libraryId=${libraryId}`, headers: as(ownerId) });
    expect(none.statusCode).toBe(200);
    expect(none.json().sonicSimilarity).toBe(false);

    // 2. Plain Subsonic (openSubsonic: false) -> never probes extensions, returns false
    enableBundled();
    nav.state.openSubsonic = false;
    nav.state.extensions = [{ name: 'sonicSimilarity', versions: [1] }];
    const plain = await app.inject({ method: 'GET', url: `/api/v1/capabilities?libraryId=${libraryId}`, headers: as(ownerId) });
    expect(plain.statusCode).toBe(200);
    expect(plain.json().sonicSimilarity).toBe(false);
    expect(nav.state.extensionsCalls).toBe(0);

    // 3. OpenSubsonic without sonicSimilarity -> false
    const { clearCapabilityCache } = await import('../../lib/player.js');
    clearCapabilityCache();
    nav.state.openSubsonic = true;
    nav.state.extensions = [{ name: 'transcodeOffset', versions: [1] }];
    const without = await app.inject({ method: 'GET', url: `/api/v1/capabilities?libraryId=${libraryId}`, headers: as(ownerId) });
    expect(without.json().sonicSimilarity).toBe(false);
    expect(nav.state.extensionsCalls).toBe(1);

    // 4. OpenSubsonic with sonicSimilarity v1 -> true, and cached across subsequent calls
    clearCapabilityCache();
    nav.state.extensionsCalls = 0;
    nav.state.extensions = [{ name: 'sonicSimilarity', versions: [1] }];
    const withSonic1 = await app.inject({ method: 'GET', url: `/api/v1/capabilities?libraryId=${libraryId}`, headers: as(ownerId) });
    expect(withSonic1.json().sonicSimilarity).toBe(true);
    expect(nav.state.extensionsCalls).toBe(1);

    const withSonic2 = await app.inject({ method: 'GET', url: `/api/v1/capabilities?libraryId=${libraryId}`, headers: as(listenerId, 'listener') });
    expect(withSonic2.json().sonicSimilarity).toBe(true);
    // Cached: no second call to getOpenSubsonicExtensions
    expect(nav.state.extensionsCalls).toBe(1);
  });

  it('returns { supported: false, tracks: [] } when sonicSimilarity is not advertised', async () => {
    enableBundled();
    nav.state.extensions = [];

    const sim = await app.inject({
      method: 'GET',
      url: `/api/v1/player/tracks/${t1}/sonic-similar?count=10`,
      headers: as(listenerId, 'listener'),
    });
    expect(sim.statusCode).toBe(200);
    expect(sim.json()).toEqual({ supported: false, tracks: [] });

    const path = await app.inject({
      method: 'GET',
      url: `/api/v1/player/sonic-path?fromTrackId=${t1}&toTrackId=${t2}&count=6`,
      headers: as(listenerId, 'listener'),
    });
    expect(path.statusCode).toBe(200);
    expect(path.json()).toEqual({ supported: false, tracks: [] });
  });

  it('resolves sonic-similar tracks via player_track_map and path-tail fallback, scoped to the track library', async () => {
    enableBundled();
    nav.state.extensions = [{ name: 'sonicSimilarity', versions: [1] }];
    // Include song-2 (mapped), song-other (different library -> excluded!), song-3 (path fallback), and unknown song
    nav.state.sonicSimilar.set('song-1', [
      { id: 'song-2', similarity: 0.95 },
      { id: 'song-other', similarity: 0.91 },
      { id: 'song-3', similarity: 0.88 },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/player/tracks/${t1}/sonic-similar?count=20`,
      headers: as(listenerId, 'listener'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.supported).toBe(true);
    expect(body.tracks.map((tr: { localTrackId: string }) => tr.localTrackId)).toEqual([t2, t3]);
    expect(body.tracks[0]).toMatchObject({
      localTrackId: t2,
      albumId,
      title: 'Olson',
      available: true,
    });
  });

  it('gracefully returns empty tracks when seed track is not mapped or upstream returns 70/404', async () => {
    enableBundled();
    nav.state.extensions = [{ name: 'sonicSimilarity', versions: [1] }];

    const unmapped = await app.inject({
      method: 'GET',
      url: `/api/v1/player/tracks/${tUnmapped}/sonic-similar`,
      headers: as(ownerId),
    });
    expect(unmapped.statusCode).toBe(200);
    expect(unmapped.json()).toEqual({ supported: true, tracks: [] });

    // Upstream code 70 (track not analyzed yet) -> graceful empty list
    nav.state.sonicStatusOverride = { code: 70, message: 'Not found' };
    const notFound = await app.inject({
      method: 'GET',
      url: `/api/v1/player/tracks/${t1}/sonic-similar`,
      headers: as(ownerId),
    });
    expect(notFound.statusCode).toBe(200);
    expect(notFound.json()).toEqual({ supported: true, tracks: [] });

    // Upstream HTTP 404 (plugin disabled) -> supported: false
    nav.state.sonicStatusOverride = { httpStatus: 404, code: 0, message: 'Not available' };
    const disabled = await app.inject({
      method: 'GET',
      url: `/api/v1/player/tracks/${t1}/sonic-similar`,
      headers: as(ownerId),
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toEqual({ supported: false, tracks: [] });
  });

  it('resolves sonic-path preserving exact transition order and enforces library/auth validation', async () => {
    enableBundled();
    nav.state.extensions = [{ name: 'sonicSimilarity', versions: [1] }];
    nav.state.sonicPaths.set('song-1->song-2', [
      { id: 'song-1', similarity: 1.0 },
      { id: 'song-3', similarity: 0.84 },
      { id: 'song-2', similarity: 0.78 },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/player/sonic-path?fromTrackId=${t1}&toTrackId=${t2}&count=8`,
      headers: as(listenerId, 'listener'),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().supported).toBe(true);
    expect(res.json().tracks.map((tr: { localTrackId: string }) => tr.localTrackId)).toEqual([t1, t3, t2]);

    // Cross-library pair -> 400
    const cross = await app.inject({
      method: 'GET',
      url: `/api/v1/player/sonic-path?fromTrackId=${t1}&toTrackId=${tOtherLib}`,
      headers: as(ownerId),
    });
    expect(cross.statusCode).toBe(400);

    // Viewer lacks player.use -> 403; unauthenticated -> 401
    expect((await app.inject({ method: 'GET', url: `/api/v1/player/tracks/${t1}/sonic-similar`, headers: as(viewerId, 'viewer') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/v1/player/tracks/${t1}/sonic-similar` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/v1/player/sonic-path?fromTrackId=${t1}&toTrackId=${t2}`, headers: as(viewerId, 'viewer') })).statusCode).toBe(403);

    // Invalid params -> 400; missing track -> 404
    expect((await app.inject({ method: 'GET', url: `/api/v1/player/tracks/${t1}/sonic-similar?count=0`, headers: as(ownerId) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/v1/player/tracks/${randomUUID()}/sonic-similar`, headers: as(ownerId) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/v1/player/sonic-path?fromTrackId=bad&toTrackId=${t2}`, headers: as(ownerId) })).statusCode).toBe(400);
  });
});
