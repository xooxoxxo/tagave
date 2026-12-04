/**
 * The opt-in player module (bundled Navidrome, or a Subsonic-compatible
 * server the owner runs):
 *
 *   GET    /api/v1/capabilities?libraryId=…             is a player set up, and does it answer
 *   GET    /api/v1/libraries/:libraryId/player          Settings › Modules › Player (never a password)
 *   PUT    /api/v1/libraries/:libraryId/player/server   owner: bring your own server (tested before it is saved)
 *   DELETE /api/v1/libraries/:libraryId/player/server   owner: forget it
 *   POST   /api/v1/libraries/:libraryId/player/scan     owner: ask the server to look for changes now
 *   GET    /api/v1/libraries/:libraryId/player/scan-status  is the server scanning, and how far (first scan: a percent)
 *   GET    /api/v1/player/albums/:albumId/availability  can Play start on this album now (read-only, never scans)
 *   GET    /api/v1/player/albums/:albumId/queue         the album as a play queue (tracks matched to songs)
 *   GET    /api/v1/player/stream/:localTrackId          the audio, proxied (ranges for the original file)
 *   POST   /api/v1/player/cast-url                      a signed link to one track (and its cover) for a cast device
 *   GET    /api/v1/player/cast/:token                   the same audio for that device, by the token alone (lib/castTokens.ts)
 *   POST   /api/v1/player/events                        now playing / completed / skipped (playerSync turns them into plays)
 *
 * Every signed-in person may play (player.use); the server settings are the
 * owner's (system.manage). Streams and play reports use the person's own
 * account on the server (lib/playerPeople.ts), never the admin's.
 *
 * The browser only ever talks to tagave: the server's address and password
 * stay here, every stream needs a tagave session, and each user may hold a
 * few streams at once.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sealSecret } from '@tagave/core';
import { baseUrl, findSonicPath, getSonicSimilarTracks, ping, streamUrl, SubsonicError, type PlayerBackend, type SonicMatch } from '@tagave/core/player';
import {
  can,
  castUrlRequestSchema,
  DEFAULT_NSP_SYNC_SETTINGS,
  nspSyncSettingsSchema,
  playEventSchema,
  savePlayerServerSchema,
  sonicPathQuerySchema,
  sonicSimilarQuerySchema,
  streamQuerySchema,
  type CapabilitiesView,
  type CastUrlView,
  type PlayerSettingsView,
  type SonicTracksView,
  type StreamQuery,
} from '@tagave/shared';
import { auditLog, trackLiveSql } from '@tagave/db';
import { ApiError } from '../../middleware/errorHandler.js';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import {
  StreamLimiter,
  WindowLimiter,
  albumAvailability,
  albumById,
  albumQueue,
  backendFor,
  capabilitiesOf,
  capabilityOf,
  clearCapabilityCache,
  firstLibrary,
  forgetSong,
  libraryById,
  nspSyncSettingsOf,
  playerScanStatus,
  requestPlayerScan,
  songIdFor,
  supportsSonicSimilarity,
  trackById,
  trackFileOffline,
  type PlayerLibrarySettings,
  type TrackForUser,
} from '../../lib/player.js';
import { queueTracks } from '../../lib/playQueue.js';
import { createProblemDetails } from '@tagave/shared/problem';
import { hasPlayerPermission, permission, requirePlayer } from '../../lib/playerAccess.js';
import { PlayerAccountError, personServer } from '../../lib/playerPeople.js';
import { kickPlayerSync } from '../../lib/playerSync.js';
import { castBase, castLink, castReach, mintCastToken, verifyCastToken } from '../../lib/castTokens.js';
import { RateLimiter } from '../../lib/rateLimit.js';
import { NavidromeError } from '@tagave/core/player';
import { sameSite } from '../../lib/sameSite.js';
import { requireFreshStepUp } from '../core/stepUp.js';

function intEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Per user: the track playing, the next one preloading, and a seek overlapping them. */
export const userStreams = new StreamLimiter(intEnv('TAGAVE_PLAYER_MAX_STREAMS', 4));
/** For the whole server, so a few users cannot tie up the player server. */
export const allStreams = new StreamLimiter(intEnv('TAGAVE_PLAYER_MAX_STREAMS_TOTAL', 24));
const eventLimit = new WindowLimiter(120, 60_000);
/** Cast links per person: one per track change, a few retries; a loop that asks for more is refused. */
export const castMintLimit = new RateLimiter(60, 60_000);
/** Server connection test/save mutations per user (SSRF/probing protection). */
export const serverMutationLimit = new RateLimiter(10, 60_000);
/** Headers from the player server must arrive within this. */
export const UPSTREAM_HEADERS_MS = 20_000;
/** A stream that sends nothing for this long is cut (a stalled server or a stuck transcode). */
export const UPSTREAM_IDLE_MS = 60_000;

const PASSTHROUGH_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

const requireUser = (request: FastifyRequest) => requirePlayer(request, 'player.use');
const requireOwnerRole = (request: FastifyRequest) => requirePlayer(request, 'system.manage');

const notInstalled = () => new ApiError(404, 'Not Found', 'The player is not installed on this server');

function appSecretValue(): string {
  const s = process.env['APP_SECRET'];
  if (!s) throw new ApiError(500, 'Internal Server Error', 'APP_SECRET is not set');
  return s;
}

/**
 * The person a cast token names, checked on every request: still there, not
 * turned off, still allowed to play. A token outlives none of these.
 */
async function requireCastPerson(userId: string): Promise<void> {
  const [row] = await getSql()<{ role: string | null; disabled_at: Date | null; removed_at: Date | null }[]>`
    select role, disabled_at, removed_at from users where id = ${userId}`;
  if (!row || row.disabled_at || row.removed_at || !can(row.role ?? 'listener', 'player.use')) {
    throw new ApiError(403, 'Forbidden', 'This cast link is not valid or has expired');
  }
}

/**
 * A cast device's receiver is a page on another origin (Google's, for a
 * Chromecast): it may read the audio and its ranges. The token is the
 * credential, so allowing any origin gives away nothing the link does not.
 */
export function castHeaders(reply: FastifyReply): void {
  reply.header('access-control-allow-origin', '*');
  reply.header('access-control-expose-headers', 'content-length, content-range, accept-ranges');
  reply.header('cross-origin-resource-policy', 'cross-origin');
  reply.header('referrer-policy', 'no-referrer');
}

async function settingsView(settings: PlayerLibrarySettings, fresh = false): Promise<PlayerSettingsView> {
  const backend = backendFor(settings);
  const capability = await capabilityOf(backend, { fresh });
  const bundled = backend?.managed === 'bundled';
  const external = typeof settings.playerUrl === 'string' && typeof settings.playerUser === 'string'
    // never any part of the password (QA 2026-10-26 Q-36), only that one is saved
    ? { url: settings.playerUrl, username: settings.playerUser, passwordSaved: typeof settings.playerPassword === 'string' }
    : null;
  const nspSync = nspSyncSettingsOf(settings);
  return { capability, bundled, external, lastScan: settings.playerLastScan ?? null, nspSync };
}

/**
 * The audio of one track, proxied from the player server as this person
 * (their own account there): ranges for the original file, a transcode from
 * `offset` otherwise. /player/stream (the session) and /player/cast/:token
 * (a cast device, by its token) both answer with this.
 */
async function streamTrack(request: FastifyRequest, reply: FastifyReply, userId: string, localTrackId: string, query: StreamQuery) {
  const sql = getSql();
  const track = await trackById(sql, localTrackId);
  if (!track) throw new ApiError(404, 'Not Found', 'Track not found');
  const backend = backendFor(track.settings);
  if (!backend) throw notInstalled();
  // the file's music folder is offline: say so before the server is asked anything
  if (await trackFileOffline(sql, track)) {
    return reply.status(409).send(createProblemDetails(409, 'Files offline', 'The music folder with this file is offline.', 'files_offline'));
  }
  // the stream is this person's on the server (their account, made on their first play)
  let person;
  try {
    person = await personServer(sql, backend, userId, { create: true });
  } catch (err) {
    if (err instanceof PlayerAccountError) throw new ApiError(err.status, err.status === 403 ? 'Forbidden' : 'Conflict', err.message);
    if (err instanceof NavidromeError) throw new ApiError(502, 'Bad Gateway', `The player could not make your account: ${err.message}`);
    throw err;
  }
  const as = person!.server;

  const releaseUser = userStreams.acquire(userId);
  if (!releaseUser) {
    reply.header('retry-after', '2');
    throw new ApiError(429, 'Too Many Requests', `At most ${userStreams.max} streams at once per user`);
  }
  const releaseAll = allStreams.acquire('*');
  if (!releaseAll) {
    releaseUser();
    reply.header('retry-after', '5');
    throw new ApiError(429, 'Too Many Requests', 'The player is busy; try again in a moment');
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseUser();
    releaseAll();
  };
  const upstreamAbort = new AbortController();
  // the listener left (skipped, seeked, closed the tab): stop reading from the server
  reply.raw.on('close', () => {
    upstreamAbort.abort();
    release();
  });

  try {
    const resolve = async (): Promise<string | null> => {
      const known = await songIdFor(sql, localTrackId, backend.key);
      if (known) return known;
      const album = await albumById(sql, track.local_album_id);
      if (!album) return null;
      await albumQueue({ sql, boss: await getBoss().catch(() => null) }, backend, album);
      return songIdFor(sql, localTrackId, backend.key);
    };
    const { format, maxBitRate, offset } = query;
    const range = typeof request.headers.range === 'string' ? request.headers.range : undefined;

    const open = async (songId: string) => {
      const timer = setTimeout(() => upstreamAbort.abort(), UPSTREAM_HEADERS_MS);
      try {
        return await fetch(streamUrl(as, songId, {
          format: format === 'original' ? 'raw' : format,
          ...(maxBitRate ? { maxBitRate } : {}),
          ...(offset ? { timeOffset: offset } : {}),
        }), {
          signal: upstreamAbort.signal,
          // a transcode is a new stream each time: only the original file can be read by ranges
          headers: format === 'original' && range ? { range } : {},
        });
      } finally {
        clearTimeout(timer);
      }
    };
    /** A Subsonic error comes back as JSON instead of audio. */
    const failure = async (res: Response): Promise<SubsonicError | null> => {
      const type = res.headers.get('content-type') ?? '';
      if (res.ok && !/json|xml/i.test(type)) return null;
      const body = await res.json().catch(() => null) as { 'subsonic-response'?: { error?: { code?: number; message?: string } } } | null;
      const e = body?.['subsonic-response']?.error;
      return new SubsonicError(e?.message ?? `The player server answered ${res.status}`, { code: e?.code ?? null, httpStatus: res.status });
    };

    let songId = await resolve();
    if (!songId) throw new ApiError(409, 'Conflict', 'This track is not on the player yet; tagave asked it to scan. Try again in a minute.');
    let res = await open(songId);
    let err = await failure(res);
    if (err?.code === 70) {
      // the server gave the file a new id (re-read after a tag change): match it again once
      await forgetSong(sql, localTrackId);
      songId = await resolve();
      if (!songId) throw new ApiError(409, 'Conflict', 'This track is not on the player yet; tagave asked it to scan. Try again in a minute.');
      res = await open(songId);
      err = await failure(res);
    }
    if (err) {
      if (err.code === 70 || /^data not found$/i.test(err.message.trim())) {
        throw new ApiError(502, 'Player track unavailable', 'The player could not find this track for your account. Check your player account’s access to this music library.', request.id);
      }
      throw new ApiError(502, 'Bad Gateway', err.message, request.id);
    }
    if (!res.body) throw new ApiError(502, 'Bad Gateway', 'The player server sent no audio');

    reply.status(res.status);
    for (const h of PASSTHROUGH_HEADERS) {
      const v = res.headers.get(h);
      if (v) reply.header(h, v);
    }
    if (format === 'original' && !res.headers.get('accept-ranges')) reply.header('accept-ranges', 'bytes');
    reply.header('cache-control', 'private, no-cache');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-disposition', 'inline');

    // Streamed through as it arrives (pipe applies backpressure: nothing is
    // read from the server faster than the browser takes it); cut when the
    // server goes quiet.
    const body = Readable.fromWeb(res.body as never);
    let idle = setTimeout(() => body.destroy(new Error('the player server stopped sending')), UPSTREAM_IDLE_MS);
    body.on('data', () => {
      clearTimeout(idle);
      idle = setTimeout(() => body.destroy(new Error('the player server stopped sending')), UPSTREAM_IDLE_MS);
    });
    body.on('close', () => { clearTimeout(idle); release(); });
    body.on('error', () => { clearTimeout(idle); upstreamAbort.abort(); release(); });
    return reply.send(body);
  } catch (err) {
    release();
    if (err instanceof ApiError) throw err;
    if ((err as Error).name === 'AbortError') {
      if (reply.raw.destroyed) return reply;
      throw new ApiError(504, 'Gateway Timeout', 'The player server did not answer in time');
    }
    if (err instanceof SubsonicError) throw new ApiError(502, 'Bad Gateway', err.message);
    throw new ApiError(502, 'Bad Gateway', `The player server could not be reached (${(err as Error).message})`);
  }
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

async function resolveMappedSongId(
  sql: ReturnType<typeof getSql>,
  backend: PlayerBackend,
  track: TrackForUser,
): Promise<string | null> {
  const known = await songIdFor(sql, track.id, backend.key);
  if (known) return known;
  const album = await albumById(sql, track.local_album_id);
  if (!album) return null;
  await albumQueue({ sql, boss: null }, backend, album, { requestScan: false }).catch(() => undefined);
  return songIdFor(sql, track.id, backend.key);
}

/**
 * Maps OpenSubsonic sonic matches back to live `local_tracks.id` rows in the
 * same library, preserving exact server order and deduplicating.
 */
async function mapSonicMatchesToLocalTrackIds(
  sql: ReturnType<typeof getSql>,
  serverKey: string,
  libraryId: string,
  matches: readonly SonicMatch[],
): Promise<string[]> {
  const songIds = [...new Set(matches.map((m) => m.song.id).filter(Boolean))];
  if (songIds.length === 0) return [];
  const mappedRows = await sql<Array<{ song_id: string; local_track_id: string }>>`
    select ptm.song_id, ptm.local_track_id::text as local_track_id
      from player_track_map ptm
      join local_tracks lt on lt.id = ptm.local_track_id
      join local_albums la on la.id = lt.local_album_id
     where ptm.server_key = ${serverKey}
       and la.library_id = ${libraryId}::uuid
       and ptm.song_id = any(${songIds}::text[])
       and ${sql.unsafe(trackLiveSql('lt.audio_file_id'))}`;
  const bySongId = new Map(mappedRows.map((r) => [r.song_id, r.local_track_id]));

  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of matches) {
    let localTrackId = bySongId.get(match.song.id) ?? null;
    if (!localTrackId && match.song.path) {
      const parts = match.song.path.normalize('NFC').replace(/\\/g, '/').split('/').filter(Boolean);
      if (parts.length >= 2) {
        const tail = parts.slice(-3).join('/');
        const rows = await sql<Array<{ id: string }>>`
          select lt.id::text as id
            from local_tracks lt
            join local_albums la on la.id = lt.local_album_id
            join files af on af.id = lt.audio_file_id
           where la.library_id = ${libraryId}::uuid
             and lt.origin <> 'cue'
             and ${sql.unsafe(trackLiveSql('af.id'))}
             and (af.rel_path = ${tail} or af.rel_path like ${`%/${likeEscape(tail)}`})
           limit 2`;
        if (rows.length === 1) {
          localTrackId = rows[0]!.id;
          bySongId.set(match.song.id, localTrackId);
          await sql`
            insert into player_track_map (local_track_id, server_key, song_id, server_album_id, server_path, matched_by)
            values (${localTrackId}::uuid, ${serverKey}, ${match.song.id}, ${match.song.albumId}, ${match.song.path}, 'path')
            on conflict (local_track_id) do nothing`;
        }
      }
    }
    if (localTrackId && !seen.has(localTrackId)) {
      seen.add(localTrackId);
      out.push(localTrackId);
    }
  }
  return out;
}

export async function createPlayerRoutes(fastify: FastifyInstance) {
  fastify.get('/capabilities', permission('player.use'), async (request: FastifyRequest) => {
    requireUser(request);
    const sql = getSql();
    const q = request.query as { libraryId?: string };
    const settings: PlayerLibrarySettings | null = (q.libraryId ? await libraryById(sql, q.libraryId) : await firstLibrary(sql))?.settings ?? null;
    const backend = settings ? backendFor(settings) : backendFor({});
    return (await capabilitiesOf(backend)) satisfies CapabilitiesView;
  });

  fastify.get('/libraries/:libraryId/player', permission('player.use'), async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { libraryId } = request.params as { libraryId: string };
    const lib = await libraryById(getSql(), libraryId);
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');
    const view = await settingsView(lib.settings, (request.query as { fresh?: string }).fresh === '1');
    if (hasPlayerPermission(user.role, 'system.manage')) return view;
    return {
      ...view,
      external: null,
      nspSync: { ...DEFAULT_NSP_SYNC_SETTINGS, enabled: view.nspSync?.enabled ?? false },
    };
  });

  fastify.put('/libraries/:libraryId/player/nsp-sync', permission('system.manage'), async (request: FastifyRequest) => {
    sameSite(request);
    const user = requireOwnerRole(request);
    await requireFreshStepUp(request);
    const { libraryId } = request.params as { libraryId: string };
    const parsed = nspSyncSettingsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid .nsp sync settings');
    }
    const sql = getSql();
    const lib = await libraryById(sql, libraryId);
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');

    const next = parsed.data;
    if (next.enabled && !next.scanRootId) {
      throw new ApiError(400, 'Bad Request', 'Choose a writable scan root before enabling .nsp sync');
    }
    if (next.scanRootId) {
      const [root] = await sql<Array<{ id: string; writable: boolean }>>`
        select id::text as id, writable from scan_roots
         where id = ${next.scanRootId}::uuid and library_id = ${libraryId}::uuid`;
      if (!root) throw new ApiError(400, 'Bad Request', 'Scan root not found in this library');
      if (next.enabled && !root.writable) {
        throw new ApiError(400, 'Bad Request', 'Scan root must be writable to sync .nsp playlists');
      }
    }

    const [updated] = await sql<Array<{ settings: PlayerLibrarySettings }>>`
      update libraries
         set settings = jsonb_set(
               coalesce(settings, '{}'::jsonb),
               '{player}',
               coalesce(settings -> 'player', '{}'::jsonb) || jsonb_build_object('nspSync', ${JSON.stringify(next)}::text::jsonb),
               true
             )
       where id = ${libraryId}::uuid
      returning settings`;

    await getDb().insert(auditLog).values({
      libraryId,
      actorUserId: user.id,
      action: 'player.nsp_sync.update',
      subjectType: 'library',
      subjectId: libraryId,
      payload: next,
    });

    if (next.enabled) {
      try {
        const boss = await getBoss();
        await boss.createQueue('nsp.sync');
        await boss.send('nsp.sync', { libraryId, action: 'sync_all' }, { singletonKey: `nsp.sync:lib:${libraryId}` });
      } catch (err) {
        request.log.warn({ err, libraryId }, 'could not enqueue nsp.sync after settings update');
      }
    }

    return settingsView(updated?.settings ?? { ...lib.settings, player: { ...lib.settings.player, nspSync: next } });
  });

  fastify.put('/libraries/:libraryId/player/server', permission('system.manage'), async (request: FastifyRequest) => {
    sameSite(request);
    const user = requireOwnerRole(request);
    await requireFreshStepUp(request);
    serverMutationLimit.check(user.id, Date.now(), 'Too many player server changes. Wait a minute and try again.');
    const { libraryId } = request.params as { libraryId: string };
    const parsed = savePlayerServerSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid body');
    const sql = getSql();
    const lib = await libraryById(sql, libraryId);
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');
    if (backendFor({})?.managed === 'bundled') {
      throw new ApiError(409, 'Conflict', 'This install runs the bundled player; its address and password are set in .env');
    }
    const url = baseUrl({ url: parsed.data.url });
    const saved = backendFor(lib.settings);
    // Reuse the saved password ONLY when the normalized target URL matches the saved server URL (B-07).
    const sameSavedUrl = saved?.managed === 'external' && baseUrl({ url: saved.server.url }) === url;
    const password = parsed.data.password ?? (sameSavedUrl ? saved.server.password : undefined);
    if (!password) throw new ApiError(400, 'Bad Request', 'Enter the password for this user');
    try {
      await ping({ url, username: parsed.data.username, password }, { timeoutMs: 8000 });
    } catch (err) {
      request.log.warn({ err, libraryId }, 'player server ping failed');
      const detail = err instanceof SubsonicError ? err.message : 'Could not connect to the player server';
      throw new ApiError(400, 'Bad Request', detail);
    }
    // Atomic JSONB merge (B-27): update only the player server keys and drop any pre-0.13.2 hint.
    const patch = {
      playerUrl: url,
      playerUser: parsed.data.username,
      playerPassword: sealSecret(password, appSecretValue()),
    };
    const [updated] = await sql<Array<{ settings: PlayerLibrarySettings }>>`
      update libraries
         set settings = (coalesce(settings, '{}'::jsonb) - 'playerPasswordHint')
                        || ${JSON.stringify(patch)}::text::jsonb
       where id = ${libraryId}
      returning settings`;
    clearCapabilityCache();
    return settingsView(updated?.settings ?? { ...lib.settings, ...patch }, true);
  });

  fastify.delete('/libraries/:libraryId/player/server', permission('system.manage'), async (request: FastifyRequest) => {
    sameSite(request);
    const user = requireOwnerRole(request);
    await requireFreshStepUp(request);
    serverMutationLimit.check(user.id, Date.now(), 'Too many player server changes. Wait a minute and try again.');
    const { libraryId } = request.params as { libraryId: string };
    const sql = getSql();
    const lib = await libraryById(sql, libraryId);
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');
    const [updated] = await sql<Array<{ settings: PlayerLibrarySettings }>>`
      update libraries
         set settings = coalesce(settings, '{}'::jsonb) - 'playerUrl' - 'playerUser' - 'playerPassword' - 'playerPasswordHint'
       where id = ${libraryId}
      returning settings`;
    clearCapabilityCache();
    return settingsView(updated?.settings ?? {}, true);
  });

  fastify.post('/libraries/:libraryId/player/scan', permission('system.manage'), async (request: FastifyRequest, reply: FastifyReply) => {
    requireOwnerRole(request);
    const { libraryId } = request.params as { libraryId: string };
    const sql = getSql();
    const lib = await libraryById(sql, libraryId);
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');
    if (!backendFor(lib.settings)) throw notInstalled();
    await requestPlayerScan(sql, await getBoss(), libraryId, [''], 0);
    return reply.status(202).send({ requested: true });
  });

  fastify.get('/libraries/:libraryId/player/scan-status', permission('player.use'), async (request: FastifyRequest) => {
    requireUser(request);
    const { libraryId } = request.params as { libraryId: string };
    const sql = getSql();
    const lib = await libraryById(sql, libraryId);
    if (!lib) throw new ApiError(404, 'Not Found', 'Library not found');
    const backend = backendFor(lib.settings);
    if (!backend) throw notInstalled();
    try {
      return await playerScanStatus(sql, backend, libraryId);
    } catch (err) {
      if (err instanceof SubsonicError) throw new ApiError(502, 'Bad Gateway', err.message);
      throw err;
    }
  });

  fastify.get('/player/albums/:albumId/availability', permission('player.use'), async (request: FastifyRequest) => {
    requireUser(request);
    const { albumId } = request.params as { albumId: string };
    const sql = getSql();
    const album = await albumById(sql, albumId);
    if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
    const lib = await libraryById(sql, album.library_id);
    const backend = backendFor(lib?.settings);
    if (!backend) throw notInstalled();
    try {
      return await albumAvailability({ sql, boss: null }, backend, album);
    } catch (err) {
      if (err instanceof SubsonicError) throw new ApiError(502, 'Bad Gateway', err.message);
      throw err;
    }
  });

  fastify.get('/player/albums/:albumId/queue', permission('player.use'), async (request: FastifyRequest) => {
    requireUser(request);
    const { albumId } = request.params as { albumId: string };
    const sql = getSql();
    const album = await albumById(sql, albumId);
    if (!album) throw new ApiError(404, 'Not Found', 'Album not found');
    const lib = await libraryById(sql, album.library_id);
    const backend = backendFor(lib?.settings);
    if (!backend) throw notInstalled();
    try {
      return await albumQueue({ sql, boss: await getBoss().catch(() => null) }, backend, album);
    } catch (err) {
      if (err instanceof SubsonicError) throw new ApiError(502, 'Bad Gateway', err.message);
      throw err;
    }
  });

  fastify.get('/player/tracks/:localTrackId/sonic-similar', permission('player.use'), async (request: FastifyRequest): Promise<SonicTracksView> => {
    requireUser(request);
    const { localTrackId } = request.params as { localTrackId: string };
    const parsed = sonicSimilarQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid query');
    const sql = getSql();
    const track = await trackById(sql, localTrackId);
    if (!track) throw new ApiError(404, 'Not Found', 'Track not found');
    const backend = backendFor(track.settings);
    if (!backend) throw notInstalled();
    if (!(await supportsSonicSimilarity(backend))) {
      return { supported: false, tracks: [] };
    }
    const songId = await resolveMappedSongId(sql, backend, track);
    if (!songId) {
      return { supported: true, tracks: [] };
    }
    let matches: SonicMatch[];
    try {
      matches = await getSonicSimilarTracks(backend.server, songId, parsed.data.count);
    } catch (err) {
      if (err instanceof SubsonicError) {
        if (err.httpStatus === 404) return { supported: false, tracks: [] };
        if (err.code === 70) return { supported: true, tracks: [] };
        throw new ApiError(502, 'Bad Gateway', err.message);
      }
      throw err;
    }
    const localIds = await mapSonicMatchesToLocalTrackIds(sql, backend.key, track.library_id, matches);
    if (localIds.length === 0) return { supported: true, tracks: [] };
    const tracks = await queueTracks({ sql, boss: null }, localIds);
    return { supported: true, tracks };
  });

  fastify.get('/player/sonic-path', permission('player.use'), async (request: FastifyRequest): Promise<SonicTracksView> => {
    requireUser(request);
    const parsed = sonicPathQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid query');
    const { fromTrackId, toTrackId, count } = parsed.data;
    const sql = getSql();
    const [fromTrack, toTrack] = await Promise.all([trackById(sql, fromTrackId), trackById(sql, toTrackId)]);
    if (!fromTrack || !toTrack) throw new ApiError(404, 'Not Found', 'Track not found');
    if (fromTrack.library_id !== toTrack.library_id) {
      throw new ApiError(400, 'Bad Request', 'Both tracks must belong to the same library');
    }
    const backend = backendFor(fromTrack.settings);
    if (!backend) throw notInstalled();
    if (!(await supportsSonicSimilarity(backend))) {
      return { supported: false, tracks: [] };
    }
    const [fromSongId, toSongId] = await Promise.all([
      resolveMappedSongId(sql, backend, fromTrack),
      resolveMappedSongId(sql, backend, toTrack),
    ]);
    if (!fromSongId || !toSongId) {
      return { supported: true, tracks: [] };
    }
    let matches: SonicMatch[];
    try {
      matches = await findSonicPath(backend.server, fromSongId, toSongId, count);
    } catch (err) {
      if (err instanceof SubsonicError) {
        if (err.httpStatus === 404) return { supported: false, tracks: [] };
        if (err.code === 70) return { supported: true, tracks: [] };
        throw new ApiError(502, 'Bad Gateway', err.message);
      }
      throw err;
    }
    const localIds = await mapSonicMatchesToLocalTrackIds(sql, backend.key, fromTrack.library_id, matches);
    if (localIds.length === 0) return { supported: true, tracks: [] };
    const tracks = await queueTracks({ sql, boss: null }, localIds);
    return { supported: true, tracks };
  });

  fastify.get('/player/stream/:localTrackId', { exposeHeadRoute: false, ...permission('player.use') }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    const { localTrackId } = request.params as { localTrackId: string };
    const query = streamQuerySchema.safeParse(request.query ?? {});
    if (!query.success) throw new ApiError(400, 'Bad Request', query.error.issues[0]?.message ?? 'Invalid query');
    return streamTrack(request, reply, user.id, localTrackId, query.data);
  });

  fastify.post('/player/cast-url', permission('player.use'), async (request: FastifyRequest) => {
    const user = requireUser(request);
    castMintLimit.check(user.id, Date.now(), 'Too many cast links. Wait a minute and try again.');
    const parsed = castUrlRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid body');
    const { localTrackId, format, maxBitRate } = parsed.data;
    const sql = getSql();
    const track = await trackById(sql, localTrackId);
    if (!track) throw new ApiError(404, 'Not Found', 'Track not found');
    if (!backendFor(track.settings)) throw notInstalled();
    const base = castBase();
    const audio = mintCastToken('t', track.id, user.id);
    const q = new URLSearchParams({ format });
    if (format !== 'original' && maxBitRate) q.set('maxBitRate', String(maxBitRate));
    const [cover] = await sql<{ has: boolean }[]>`
      select exists (select 1 from images where local_album_id = ${track.local_album_id} and kind = 'front') as has`;
    const coverToken = cover?.has ? mintCastToken('c', track.local_album_id, user.id).token : null;
    return {
      url: base ? castLink(base, `/api/v1/player/cast/${audio.token}?${q.toString()}`) : null,
      coverUrl: base && coverToken ? castLink(base, `/api/v1/player/cast-cover/${coverToken}`) : null,
      expiresAt: audio.expiresAt.toISOString(),
      reach: castReach(),
    } satisfies CastUrlView;
  });

  // A cast device's request: no session, the token is the whole credential.
  fastify.get('/player/cast/:token', { exposeHeadRoute: false }, async (request: FastifyRequest, reply: FastifyReply) => {
    const { token } = request.params as { token: string };
    const grant = verifyCastToken(token, 't');
    if (!grant) throw new ApiError(403, 'Forbidden', 'This cast link is not valid or has expired');
    await requireCastPerson(grant.userId);
    const query = streamQuerySchema.safeParse(request.query ?? {});
    if (!query.success) throw new ApiError(400, 'Bad Request', query.error.issues[0]?.message ?? 'Invalid query');
    castHeaders(reply);
    return streamTrack(request, reply, grant.userId, grant.id, query.data);
  });

  fastify.post('/player/events', permission('player.use'), async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(request);
    if (!eventLimit.allow(user.id)) throw new ApiError(429, 'Too Many Requests', 'Too many play events');
    const parsed = playEventSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid body');
    const e = parsed.data;
    const sql = getSql();
    const track = await trackById(sql, e.localTrackId);
    if (!track) throw new ApiError(404, 'Not Found', 'Track not found');
    const backend = backendFor(track.settings);
    const songId = backend ? await songIdFor(sql, e.localTrackId, backend.key) : null;
    // the client's clock is a hint: a time more than a day away is replaced by now
    const now = Date.now();
    const at = e.at ? Date.parse(e.at) : now;
    const occurredAt = new Date(Number.isFinite(at) && Math.abs(at - now) < 86_400_000 ? at : now);
    await sql`
      insert into player_events (user_id, library_id, local_track_id, local_album_id, release_id, recording_mbid,
                                 server_key, server_song_id, queue_id, kind, played_ms, position_ms, duration_ms, occurred_at)
      values (${user.id}, ${track.library_id}, ${track.id}, ${track.local_album_id}, ${track.release_id}, ${track.recording_mbid},
              ${backend?.key ?? null}, ${songId}, ${e.queueId}, ${e.kind}, ${e.playedMs}, ${e.positionMs}, ${track.duration_ms}, ${occurredAt.toISOString()})`;
    // plays, now playing and scrobbles go out within seconds
    kickPlayerSync();
    return reply.status(202).send({ recorded: true });
  });
}

