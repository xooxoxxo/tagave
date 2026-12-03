/**
 * Saved views, playable smart views queue, Navidrome .nsp export, and .nsp sync
 * settings route integration tests (db).
 */
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthHandle } from '@tagave/auth';
import { closeDb, initDb } from '../../db.js';
import { initAuth } from '../../middleware/auth.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { clearCapabilityCache } from '../../lib/player.js';
import { TEST_APP_SECRET, TEST_PUBLIC_URL, testAuth } from '../../testkit/authApp.js';
import { createViewRoutes } from './views.js';
import { createPlayerRoutes } from '../extensions/player.js';
import { createPlayerQueueRoutes } from '../extensions/playerQueue.js';

const bossSent: Array<{ queue: string; data: unknown }> = [];
vi.mock('../../boss.js', () => ({
  getBoss: async () => ({
    createQueue: async () => undefined,
    send: async (queue: string, data: unknown) => {
      bossSent.push({ queue, data });
      return 'job-id';
    },
  }),
}));

function startSubsonicStub() {
  const songs: Array<{ id: string; title: string; path: string; albumId: string; album: string; artist: string; track: number }> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ep = url.pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
    res.setHeader('content-type', 'application/json');
    if (ep === 'ping') {
      res.end(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', type: 'navidrome', serverVersion: '0.54.0' } }));
      return;
    }
    if (ep === 'search3') {
      res.end(JSON.stringify({
        'subsonic-response': {
          status: 'ok',
          searchResult3: {
            album: [...new Map(songs.map((s) => [s.albumId, { id: s.albumId, name: s.album, artist: s.artist }])).values()],
            song: songs,
          },
        },
      }));
      return;
    }
    if (ep === 'getAlbum') {
      const id = url.searchParams.get('id');
      const albumSongs = songs.filter((s) => s.albumId === id);
      res.end(JSON.stringify({
        'subsonic-response': {
          status: 'ok',
          album: {
            id,
            name: albumSongs[0]?.album ?? 'Album',
            artist: albumSongs[0]?.artist ?? 'Artist',
            song: albumSongs,
          },
        },
      }));
      return;
    }
    res.end(JSON.stringify({ 'subsonic-response': { status: 'ok' } }));
  });
  return { server, songs };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('saved views, playable queue & .nsp routes (db)', () => {
  let sql: any;
  let authHandle: AuthHandle;
  let app: FastifyInstance;
  let stub: { server: Server; songs: any[] };
  let stubUrl: string;
  const savedEnv: Record<string, string | undefined> = {};

  const owner = randomUUID();
  const listener = randomUUID();
  const ownerSessionId = randomUUID();
  const staleSessionId = randomUUID();
  const libraryId = randomUUID();
  const writableRootId = randomUUID();
  const readOnlyRootId = randomUUID();
  const album1 = randomUUID();
  const album2 = randomUUID();
  const track1 = randomUUID();
  const track2 = randomUUID();
  const track3 = randomUUID();

  const headersFor = (userId: string, role: 'owner' | 'listener' = 'owner', sessionId?: string) => ({
    'x-test-user': userId,
    'x-test-role': role,
    ...(sessionId ? { 'x-test-session': sessionId } : {}),
    origin: TEST_PUBLIC_URL,
  });

  beforeAll(async () => {
    for (const k of ['APP_SECRET', 'PUBLIC_URL', 'TAGAVE_PLAYER_URL', 'TAGAVE_PLAYER_USER', 'TAGAVE_PLAYER_PASSWORD']) {
      savedEnv[k] = process.env[k];
    }
    process.env['APP_SECRET'] = TEST_APP_SECRET;
    process.env['PUBLIC_URL'] = TEST_PUBLIC_URL;

    stub = startSubsonicStub();
    await new Promise<void>((resolve) => stub.server.listen(0, '127.0.0.1', resolve));
    const addr = stub.server.address() as { port: number };
    stubUrl = `http://127.0.0.1:${addr.port}`;
    process.env['TAGAVE_PLAYER_URL'] = stubUrl;
    process.env['TAGAVE_PLAYER_USER'] = 'admin';
    process.env['TAGAVE_PLAYER_PASSWORD'] = 'secret';

    const made = await initDb(process.env.TEST_DATABASE_URL!);
    sql = made.client;
    authHandle = testAuth(process.env.TEST_DATABASE_URL!, TEST_APP_SECRET);
    initAuth(authHandle);

    await sql`insert into users (id, email, password_hash, role) values
      (${owner}, ${`v-owner-${owner}@test.com`}, 'x', 'owner'),
      (${listener}, ${`v-listener-${listener}@test.com`}, 'x', 'listener')`;
    await sql`insert into auth_sessions (id, token, user_id, created_at, expires_at) values
      (${ownerSessionId}, ${`tok-${ownerSessionId}`}, ${owner}, now(), now() + interval '1 day'),
      (${staleSessionId}, ${`tok-${staleSessionId}`}, ${owner}, now() - interval '2 hours', now() + interval '1 day')`;
    await sql`insert into auth_step_ups (session_id, user_id, method, verified_at)
      values (${ownerSessionId}, ${owner}, 'password', now())`;
    await sql`insert into libraries (id, owner_user_id, name, settings)
      values (${libraryId}, ${owner}, 'Views Test', '{}'::jsonb)`;
    await sql`insert into scan_roots (id, library_id, path, display_name, writable) values
      (${writableRootId}, ${libraryId}, '/mnt/music', 'Writable Root', true),
      (${readOnlyRootId}, ${libraryId}, '/mnt/ro', 'ReadOnly Root', false)`;

    await sql`insert into local_albums (id, library_id, cluster_key, title_guess, artist_guess, year_guess, formats, state) values
      (${album1}, ${libraryId}, ${`ck-${album1}`}, 'Kind of Blue', 'Miles Davis', 1959, '{flac}', 'matched'),
      (${album2}, ${libraryId}, ${`ck-${album2}`}, 'In a Silent Way', 'Miles Davis', 1969, '{flac}', 'matched')`;

    const f1 = randomUUID();
    const f2 = randomUUID();
    const f3 = randomUUID();
    await sql`insert into files (id, library_id, scan_root_id, rel_path, container, codec, lossless, bit_depth, sample_rate, duration_ms, status, handler) values
      (${f1}, ${libraryId}, ${writableRootId}, 'Miles/KOB/01.flac', 'flac', 'FLAC', true, 24, 96000, 180000, 'present', 'audio'),
      (${f2}, ${libraryId}, ${writableRootId}, 'Miles/KOB/02.flac', 'flac', 'FLAC', true, 24, 96000, 190000, 'present', 'audio'),
      (${f3}, ${libraryId}, ${writableRootId}, 'Miles/IASW/01.flac', 'flac', 'FLAC', true, 16, 44100, 200000, 'present', 'audio')`;
    await sql`insert into local_tracks (id, local_album_id, audio_file_id, disc_no, track_no, title_guess, artist_guess, duration_ms, origin) values
      (${track1}, ${album1}, ${f1}, 1, 1, 'So What', 'Miles Davis', 180000, 'file'),
      (${track2}, ${album1}, ${f2}, 1, 2, 'Freddie Freeloader', 'Miles Davis', 190000, 'file'),
      (${track3}, ${album2}, ${f3}, 1, 1, 'Shhh / Peaceful', 'Miles Davis', 200000, 'file')`;

    stub.songs.push(
      { id: 's-1', title: 'So What', path: 'Miles/KOB/01.flac', albumId: 'al-1', album: 'Kind of Blue', artist: 'Miles Davis', track: 1 },
      { id: 's-2', title: 'Freddie Freeloader', path: 'Miles/KOB/02.flac', albumId: 'al-1', album: 'Kind of Blue', artist: 'Miles Davis', track: 2 },
      { id: 's-3', title: 'Shhh / Peaceful', path: 'Miles/IASW/01.flac', albumId: 'al-2', album: 'In a Silent Way', artist: 'Miles Davis', track: 1 },
    );

    clearCapabilityCache();
    app = Fastify({ logger: false });
    await errorHandler(app);
    app.addHook('preHandler', async (req) => {
      const id = req.headers['x-test-user'];
      const role = (req.headers['x-test-role'] as string | undefined) ?? 'listener';
      const sid = req.headers['x-test-session'];
      req.user = typeof id === 'string' ? ({ id, email: `${id}@t.com`, role } as any) : undefined;
      req.sessionId = typeof sid === 'string' ? sid : undefined;
    });
    await app.register(createViewRoutes, { prefix: '/api/v1' });
    await app.register(createPlayerRoutes, { prefix: '/api/v1' });
    await app.register(createPlayerQueueRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await authHandle?.close();
    await new Promise<void>((resolve) => stub.server.close(() => resolve()));
    await sql`delete from libraries where id = ${libraryId}`;
    await sql`delete from users where id in (${owner}, ${listener})`;
    await closeDb();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('enforces saved view ownership across PATCH, .nsp download, queue, and DELETE', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/saved-views`,
      headers: headersFor(owner, 'owner'),
      payload: {
        name: 'Hi-Res Miles',
        query: { resolution: ['hi_res'], label: ['Columbia'] },
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = createRes.json();
    expect(created.nspSync).toBe(false);

    // Another user cannot see, patch, export, queue, or delete owner's view
    expect((await app.inject({ method: 'GET', url: `/api/v1/saved-views/${created.id}/nsp`, headers: headersFor(listener, 'listener') })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/saved-views/${created.id}`, headers: headersFor(listener, 'listener'), payload: { name: 'Stolen' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/saved-views/${created.id}/queue`, headers: headersFor(listener, 'listener'), payload: { mode: 'order' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/saved-views/${created.id}`, headers: headersFor(listener, 'listener') })).statusCode).toBe(404);

    // Preview JSON returns compiled .nsp + tagave-only warnings
    const previewRes = await app.inject({
      method: 'GET',
      url: `/api/v1/saved-views/${created.id}/nsp?preview=1`,
      headers: headersFor(owner, 'owner'),
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview.filename).toBe('hi-res-miles.nsp');
    expect(preview.warnings.some((w: string) => w.includes('Columbia'))).toBe(true);

    // Attachment download sets Content-Disposition and X-Tagave-Nsp-Warnings
    const dlRes = await app.inject({
      method: 'GET',
      url: `/api/v1/saved-views/${created.id}/nsp`,
      headers: headersFor(owner, 'owner'),
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.headers['content-disposition']).toBe('attachment; filename="hi-res-miles.nsp"');
    expect(dlRes.headers['x-tagave-nsp-warnings']).toContain('Columbia');

    // Toggling nspSync fails with 409 while library nspSync is disabled
    const conflictRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/saved-views/${created.id}`,
      headers: headersFor(owner, 'owner'),
      payload: { nspSync: true },
    });
    expect(conflictRes.statusCode).toBe(409);

    // Clean up view
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/saved-views/${created.id}`, headers: headersFor(owner, 'owner') })).statusCode).toBe(200);
  });

  it('queues tracks from Focus queries and saved views with truncation and shuffle', async () => {
    const qRes = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/albums/queue`,
      headers: headersFor(listener, 'listener'),
      payload: { query: { resolution: ['hi_res'] }, mode: 'order', maxTracks: 10 },
    });
    expect(qRes.statusCode, qRes.body).toBe(200);
    const qBody = qRes.json();
    expect(qBody.totalMatchingAlbums).toBe(1);
    expect(qBody.truncated).toBe(false);
    expect(qBody.tracks.map((t: any) => t.localTrackId)).toEqual([track1, track2]);

    // Truncation when maxTracks < matching tracks
    const capRes = await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/albums/queue`,
      headers: headersFor(listener, 'listener'),
      payload: { query: {}, mode: 'shuffle', maxTracks: 2 },
    });
    expect(capRes.statusCode, capRes.body).toBe(200);
    const capBody = capRes.json();
    expect(capBody.totalMatchingAlbums).toBe(2);
    expect(capBody.truncated).toBe(true);
    expect(capBody.tracks).toHaveLength(2);

    // Saved view queue
    const view = (await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/saved-views`,
      headers: headersFor(listener, 'listener'),
      payload: { name: 'Sixties', query: { year_from: 1960, year_to: 1969 } },
    })).json();
    const svq = await app.inject({
      method: 'POST',
      url: `/api/v1/saved-views/${view.id}/queue`,
      headers: headersFor(listener, 'listener'),
      payload: { mode: 'order' },
    });
    expect(svq.statusCode, svq.body).toBe(200);
    expect(svq.json().tracks.map((t: any) => t.localTrackId)).toEqual([track3]);
  });

  it('validates PUT /player/nsp-sync (step-up, writable root, relDir safety, audit log) and allows PATCH nspSync', async () => {
    // Rejects listener role and stale step-up
    expect((await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/nsp-sync`,
      headers: headersFor(listener, 'listener'),
      payload: { enabled: true, scanRootId: writableRootId, relDir: '_Playlists' },
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/nsp-sync`,
      headers: headersFor(owner, 'owner', staleSessionId),
      payload: { enabled: true, scanRootId: writableRootId, relDir: '_Playlists' },
    })).statusCode).toBe(403);

    // Rejects path traversal & leading slash
    expect((await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/nsp-sync`,
      headers: headersFor(owner, 'owner', ownerSessionId),
      payload: { enabled: true, scanRootId: writableRootId, relDir: '../escape' },
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/nsp-sync`,
      headers: headersFor(owner, 'owner', ownerSessionId),
      payload: { enabled: true, scanRootId: writableRootId, relDir: '/abs/path' },
    })).statusCode).toBe(400);

    // Rejects read-only scan root
    expect((await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/nsp-sync`,
      headers: headersFor(owner, 'owner', ownerSessionId),
      payload: { enabled: true, scanRootId: readOnlyRootId, relDir: '_Playlists' },
    })).statusCode).toBe(400);

    // Succeeds with fresh step-up + writable root + writes audit log
    const ok = await app.inject({
      method: 'PUT',
      url: `/api/v1/libraries/${libraryId}/player/nsp-sync`,
      headers: headersFor(owner, 'owner', ownerSessionId),
      payload: { enabled: true, scanRootId: writableRootId, relDir: '_Playlists' },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().nspSync).toEqual({ enabled: true, scanRootId: writableRootId, relDir: '_Playlists' });

    const audits = await sql`select action, payload from audit_log where library_id = ${libraryId} and action = 'player.nsp_sync.update'`;
    expect(audits).toHaveLength(1);

    // Now toggling nspSync on a saved view succeeds and enqueues nsp.sync
    bossSent.length = 0;
    const view = (await app.inject({
      method: 'POST',
      url: `/api/v1/libraries/${libraryId}/saved-views`,
      headers: headersFor(owner, 'owner'),
      payload: { name: 'Synced View', query: { resolution: ['hi_res'] } },
    })).json();
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/saved-views/${view.id}`,
      headers: headersFor(owner, 'owner'),
      payload: { nspSync: true },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().nspSync).toBe(true);
    expect(bossSent.some((j) => j.queue === 'nsp.sync')).toBe(true);
  });
});
