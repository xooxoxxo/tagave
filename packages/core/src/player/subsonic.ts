/**
 * A small Subsonic API client for the player module: the bundled Navidrome
 * or any Subsonic-compatible server the owner points tagave at.
 *
 * Every call uses token authentication: t = md5(password + salt) with a fresh
 * random salt per request, so the password itself never travels (Navidrome
 * keeps it encrypted at rest and checks the token). The client runs only on
 * the server side; nothing here is ever sent to a browser.
 */
import { createHash, randomBytes } from 'node:crypto';

export interface SubsonicServer {
  /** base URL, e.g. http://player:4533 (no trailing /rest) */
  url: string;
  username: string;
  password: string;
}

/** Subsonic API version tagave speaks (Navidrome implements 1.16.1). */
export const SUBSONIC_API_VERSION = '1.16.1';
/** The client name the server sees; Navidrome keeps a "player" per client name. */
export const SUBSONIC_CLIENT = 'tagave';

const DEFAULT_TIMEOUT_MS = 10_000;
/** Cap Subsonic JSON responses at 2 MiB to prevent memory exhaustion from misconfigured/malicious servers. */
export const MAX_SUBSONIC_RESPONSE_BYTES = 2 * 1024 * 1024;

export class SubsonicError extends Error {
  /** Subsonic error code (40 wrong credentials, 70 not found, ...), when the server answered one */
  readonly code: number | null;
  /** HTTP status, when the server answered at all */
  readonly httpStatus: number | null;
  constructor(message: string, opts: { code?: number | null; httpStatus?: number | null } = {}) {
    super(message);
    this.name = 'SubsonicError';
    this.code = opts.code ?? null;
    this.httpStatus = opts.httpStatus ?? null;
  }
}

export function baseUrl(server: Pick<SubsonicServer, 'url'>): string {
  return server.url.trim().replace(/\/+$/, '').replace(/\/rest$/, '');
}

/** The authentication query parameters for one request (fresh salt each time). */
export function authParams(server: SubsonicServer, salt: string = randomBytes(8).toString('hex')): URLSearchParams {
  const token = createHash('md5').update(server.password + salt, 'utf8').digest('hex');
  return new URLSearchParams({ u: server.username, t: token, s: salt, v: SUBSONIC_API_VERSION, c: SUBSONIC_CLIENT, f: 'json' });
}

type Params = Record<string, string | number | boolean | Array<string | number> | undefined | null>;

/** The URL of a Subsonic method, with authentication. */
export function methodUrl(server: SubsonicServer, method: string, params: Params = {}): string {
  const q = authParams(server);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const item of v) q.append(k, String(item));
    else q.set(k, String(v));
  }
  return `${baseUrl(server)}/rest/${method}?${q.toString()}`;
}

/** Plain words for the common Subsonic error codes. */
export function describeSubsonicError(code: number | null, fallback: string): string {
  switch (code) {
    case 40: return 'The server refused the username or password';
    case 41: return 'The server does not accept token sign-in for this user (an LDAP account?)';
    case 50: return 'This user is not allowed to do that on the server';
    case 70: return 'The server does not have that item';
    case 20: case 30: return 'The server speaks an incompatible Subsonic API version';
    default: return fallback;
  }
}

interface SubsonicEnvelope {
  'subsonic-response'?: {
    status?: string;
    version?: string;
    type?: string;
    serverVersion?: string;
    openSubsonic?: boolean;
    error?: { code?: number; message?: string };
    [key: string]: unknown;
  };
}

export type SubsonicResponse = NonNullable<SubsonicEnvelope['subsonic-response']>;

async function readCappedText(res: Response, maxBytes: number): Promise<string> {
  const clHeader = res.headers.get('content-length');
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new SubsonicError('The player server sent a response that was too large', { httpStatus: res.status });
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new SubsonicError('The player server sent a response that was too large', { httpStatus: res.status });
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new SubsonicError('The player server sent a response that was too large', { httpStatus: res.status });
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

/** Calls a Subsonic method and returns the `subsonic-response` object; throws SubsonicError on any failure. */
export async function subsonicCall(
  server: SubsonicServer,
  method: string,
  params: Params = {},
  opts: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch; maxResponseBytes?: number } = {},
): Promise<SubsonicResponse> {
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)])
    : AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(methodUrl(server, method, params), {
      signal,
      redirect: 'manual',
      headers: { accept: 'application/json' },
    });
  } catch (err) {
    const e = err as Error;
    const why = e.name === 'TimeoutError' ? 'did not answer in time' : 'could not be reached';
    throw new SubsonicError(`The player server ${why}`);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new SubsonicError('The player server redirected the request; enter its final address instead', { httpStatus: res.status });
  }
  const rawText = await readCappedText(res, opts.maxResponseBytes ?? MAX_SUBSONIC_RESPONSE_BYTES);
  let body: SubsonicEnvelope;
  try {
    body = JSON.parse(rawText) as SubsonicEnvelope;
  } catch {
    throw new SubsonicError(`The player server answered ${res.status} without a Subsonic response; is this the right address?`, { httpStatus: res.status });
  }
  const r = body['subsonic-response'];
  if (!r) throw new SubsonicError('The server is not a Subsonic-compatible server', { httpStatus: res.status });
  if (r.status !== 'ok') {
    const code = typeof r.error?.code === 'number' ? r.error.code : null;
    // Never echo raw upstream error strings back to clients (mask unknown messages).
    throw new SubsonicError(describeSubsonicError(code, 'The player server refused the request'), { code, httpStatus: res.status });
  }
  return r;
}

export interface PingResult {
  /** OpenSubsonic server name ("navidrome"), or null for a plain Subsonic server */
  type: string | null;
  serverVersion: string | null;
  apiVersion: string | null;
  openSubsonic: boolean;
}

export async function ping(server: SubsonicServer, opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}): Promise<PingResult> {
  const r = await subsonicCall(server, 'ping', {}, opts);
  return {
    type: typeof r.type === 'string' ? r.type : null,
    serverVersion: typeof r.serverVersion === 'string' ? r.serverVersion : null,
    apiVersion: typeof r.version === 'string' ? r.version : null,
    openSubsonic: r.openSubsonic === true,
  };
}

/** A song as the server lists it (Subsonic `Child`, with the OpenSubsonic fields tagave uses). */
export interface ServerSong {
  id: string;
  title: string;
  album: string | null;
  albumId: string | null;
  artist: string | null;
  track: number | null;
  discNumber: number | null;
  /** seconds */
  duration: number | null;
  /** the file path; real when the server reports real paths, otherwise a made-up artist/album/title one */
  path: string | null;
  suffix: string | null;
  contentType: string | null;
  /** OpenSubsonic: the recording MBID */
  musicBrainzId: string | null;
  /** this user's plays of it (absent until the first) */
  playCount?: number | null;
  /** OpenSubsonic: when this user last played it (ISO) */
  played?: string | null;
  starred?: string | null;
  userRating?: number | null;
}

export interface ServerAlbum {
  id: string;
  name: string;
  artist: string | null;
  songCount: number | null;
  /** OpenSubsonic: the release MBID */
  musicBrainzId: string | null;
  playCount?: number | null;
  /** OpenSubsonic: when this user last played a song of it (ISO) */
  played?: string | null;
  userRating?: number | null;
  /** the album artist's id on the server */
  artistId?: string | null;
  /** when this user starred it (ISO) */
  starred?: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function toServerSong(raw: Record<string, unknown>): ServerSong {
  return {
    id: String(raw['id']),
    title: str(raw['title']) ?? '',
    album: str(raw['album']),
    albumId: str(raw['albumId']),
    artist: str(raw['artist']),
    track: num(raw['track']),
    discNumber: num(raw['discNumber']),
    duration: num(raw['duration']),
    path: str(raw['path']),
    suffix: str(raw['suffix']),
    contentType: str(raw['contentType']),
    musicBrainzId: str(raw['musicBrainzId']),
    playCount: num(raw['playCount']),
    played: str(raw['played']),
    starred: str(raw['starred']),
    userRating: num(raw['userRating']),
  };
}

function toServerAlbum(raw: Record<string, unknown>): ServerAlbum {
  return {
    id: String(raw['id']),
    name: str(raw['name']) ?? str(raw['title']) ?? '',
    artist: str(raw['artist']),
    songCount: num(raw['songCount']),
    musicBrainzId: str(raw['musicBrainzId']),
    playCount: num(raw['playCount']),
    played: str(raw['played']),
    userRating: num(raw['userRating']),
    artistId: str(raw['artistId']),
    starred: str(raw['starred']),
  };
}

/** Words for search3: Subsonic servers search by words, so punctuation only gets in the way. */
export function searchWords(text: string): string {
  return text.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).slice(0, 8).join(' ');
}

export async function search3(
  server: SubsonicServer,
  query: string,
  counts: { albums?: number; songs?: number },
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ albums: ServerAlbum[]; songs: ServerSong[] }> {
  const r = await subsonicCall(server, 'search3', {
    query: searchWords(query),
    albumCount: counts.albums ?? 0,
    songCount: counts.songs ?? 0,
    artistCount: 0,
  }, opts);
  const result = (r['searchResult3'] ?? {}) as { album?: Record<string, unknown>[]; song?: Record<string, unknown>[] };
  return { albums: (result.album ?? []).map(toServerAlbum), songs: (result.song ?? []).map(toServerSong) };
}

export async function getAlbum(server: SubsonicServer, id: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<{ album: ServerAlbum; songs: ServerSong[] }> {
  const r = await subsonicCall(server, 'getAlbum', { id }, opts);
  const raw = (r['album'] ?? {}) as Record<string, unknown> & { song?: Record<string, unknown>[] };
  return { album: toServerAlbum(raw), songs: (raw.song ?? []).map(toServerSong) };
}

export interface ScanStatus {
  scanning: boolean;
  count: number | null;
  lastScan: string | null;
}

export async function getScanStatus(server: SubsonicServer, opts: { fetchImpl?: typeof fetch } = {}): Promise<ScanStatus> {
  const r = await subsonicCall(server, 'getScanStatus', {}, opts);
  const s = (r['scanStatus'] ?? {}) as Record<string, unknown>;
  return { scanning: s['scanning'] === true, count: num(s['count']), lastScan: str(s['lastScan']) };
}

/**
 * Asks the server to look for changes. `targets` (Navidrome ≥ 0.59) limits
 * the scan to folders, as "libraryId:path/relative/to/the/library".
 */
export async function startScan(server: SubsonicServer, opts: { targets?: string[]; fetchImpl?: typeof fetch } = {}): Promise<ScanStatus> {
  const r = await subsonicCall(server, 'startScan', opts.targets?.length ? { target: opts.targets } : {}, { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), timeoutMs: 15_000 });
  const s = (r['scanStatus'] ?? {}) as Record<string, unknown>;
  return { scanning: s['scanning'] === true, count: num(s['count']), lastScan: str(s['lastScan']) };
}

export async function getMusicFolders(server: SubsonicServer, opts: { fetchImpl?: typeof fetch } = {}): Promise<Array<{ id: number; name: string }>> {
  const r = await subsonicCall(server, 'getMusicFolders', {}, opts);
  const list = ((r['musicFolders'] ?? {}) as { musicFolder?: Array<Record<string, unknown>> }).musicFolder ?? [];
  return list.map((f) => ({ id: Number(f['id']), name: str(f['name']) ?? '' })).filter((f) => Number.isInteger(f.id));
}

/** The stream URL for a song: `raw` passes the file through; anything else transcodes. */
export function streamUrl(
  server: SubsonicServer,
  songId: string,
  opts: { format: 'raw' | 'opus' | 'aac' | 'mp3'; maxBitRate?: number; timeOffset?: number },
): string {
  return methodUrl(server, 'stream', {
    id: songId,
    format: opts.format,
    ...(opts.format !== 'raw' && opts.maxBitRate ? { maxBitRate: opts.maxBitRate } : {}),
    ...(opts.format !== 'raw' && opts.timeOffset ? { timeOffset: opts.timeOffset } : {}),
  });
}

type CallOpts = { fetchImpl?: typeof fetch; timeoutMs?: number };

/**
 * Tells the server about a play as this user: `submission` false is "now
 * playing", true counts the play (Navidrome then bumps this user's play
 * count and sets `played` to `time`, exactly). Navidrome does not dedupe:
 * two submissions with the same time count twice.
 */
export async function scrobble(server: SubsonicServer, songId: string, opts: { submission: boolean; time?: number } & CallOpts): Promise<void> {
  await subsonicCall(server, 'scrobble', { id: songId, submission: opts.submission, ...(opts.time ? { time: Math.round(opts.time) } : {}) }, opts);
}

export interface NowPlayingEntry {
  song: ServerSong;
  username: string;
  minutesAgo: number;
  playerName: string | null;
}

/** What every user is playing right now (Navidrome lists all users to anyone who asks). */
export async function getNowPlaying(server: SubsonicServer, opts: CallOpts = {}): Promise<NowPlayingEntry[]> {
  const r = await subsonicCall(server, 'getNowPlaying', {}, opts);
  const list = ((r['nowPlaying'] ?? {}) as { entry?: Array<Record<string, unknown>> }).entry ?? [];
  return list.map((e) => ({
    song: toServerSong(e),
    username: str(e['username']) ?? '',
    minutesAgo: num(e['minutesAgo']) ?? 0,
    playerName: str(e['playerName']),
  }));
}

/** Albums of one list type for this user ("recent": by the time this user last played them, newest first). */
export async function getAlbumList2(server: SubsonicServer, type: 'recent' | 'frequent' | 'alphabeticalByName' | 'newest', opts: { size?: number; offset?: number } & CallOpts = {}): Promise<ServerAlbum[]> {
  const r = await subsonicCall(server, 'getAlbumList2', { type, size: opts.size ?? 20, offset: opts.offset ?? 0 }, opts);
  const list = ((r['albumList2'] ?? {}) as { album?: Array<Record<string, unknown>> }).album ?? [];
  return list.map(toServerAlbum);
}

export async function getSong(server: SubsonicServer, id: string, opts: CallOpts = {}): Promise<ServerSong> {
  const r = await subsonicCall(server, 'getSong', { id }, opts);
  return toServerSong((r['song'] ?? {}) as Record<string, unknown>);
}

/** 1 to 5; 0 clears this user's rating. */
export async function setRating(server: SubsonicServer, id: string, rating: number, opts: CallOpts = {}): Promise<void> {
  await subsonicCall(server, 'setRating', { id, rating: Math.max(0, Math.min(5, Math.round(rating))) }, opts);
}

export async function star(server: SubsonicServer, ids: string[], opts: CallOpts = {}): Promise<void> {
  if (ids.length) await subsonicCall(server, 'star', { id: ids }, opts);
}

export async function unstar(server: SubsonicServer, ids: string[], opts: CallOpts = {}): Promise<void> {
  if (ids.length) await subsonicCall(server, 'unstar', { id: ids }, opts);
}

/** An artist this user starred. */
export interface ServerArtist {
  id: string;
  name: string;
  /** OpenSubsonic: the artist MBID */
  musicBrainzId: string | null;
  starred: string | null;
}

/** Everything this user starred (songs, albums, artists), each with when. */
export async function getStarred2(server: SubsonicServer, opts: CallOpts = {}): Promise<{ songs: ServerSong[]; albums: ServerAlbum[]; artists: ServerArtist[] }> {
  const r = await subsonicCall(server, 'getStarred2', {}, opts);
  const s = (r['starred2'] ?? {}) as { song?: Record<string, unknown>[]; album?: Record<string, unknown>[]; artist?: Record<string, unknown>[] };
  return {
    songs: (s.song ?? []).map(toServerSong),
    albums: (s.album ?? []).map(toServerAlbum),
    artists: (s.artist ?? []).map((a) => ({ id: String(a['id']), name: str(a['name']) ?? '', musicBrainzId: str(a['musicBrainzId']), starred: str(a['starred']) })),
  };
}

/** star / unstar by kind: songs by id, albums by albumId, artists by artistId. */
export async function starItems(server: SubsonicServer, kind: 'song' | 'album' | 'artist', ids: string[], on: boolean, opts: CallOpts = {}): Promise<void> {
  if (ids.length === 0) return;
  const key = kind === 'song' ? 'id' : kind === 'album' ? 'albumId' : 'artistId';
  await subsonicCall(server, on ? 'star' : 'unstar', { [key]: ids }, opts);
}

// -- OpenSubsonic extensions & sonicSimilarity (Navidrome v0.62+ / AudioMuse-AI) ------

export interface OpenSubsonicExtension {
  name: string;
  versions: number[];
}

export interface SonicMatch {
  song: ServerSong;
  /** Normalized similarity score (0..1) when reported by the server, else null */
  similarity: number | null;
}

/**
 * Probes advertised OpenSubsonic extensions (`rest/getOpenSubsonicExtensions`).
 * Inherits redirect: 'manual', timeout, 2 MiB body cap, and error masking via `subsonicCall`.
 */
export async function getOpenSubsonicExtensions(
  server: SubsonicServer,
  opts: CallOpts = {},
): Promise<OpenSubsonicExtension[]> {
  const r = await subsonicCall(server, 'getOpenSubsonicExtensions', {}, opts);
  const raw = r['openSubsonicExtensions'];
  if (!Array.isArray(raw)) return [];
  const out: OpenSubsonicExtension[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = str(obj['name']);
    if (!name) continue;
    const versions = Array.isArray(obj['versions'])
      ? obj['versions'].filter((v): v is number => typeof v === 'number' && Number.isInteger(v))
      : [];
    out.push({ name, versions });
  }
  return out;
}

/** Whether an advertised OpenSubsonic extension list includes `name` at version >= `minVersion`. */
export function hasOpenSubsonicExtension(
  extensions: readonly OpenSubsonicExtension[],
  name: string,
  minVersion = 1,
): boolean {
  return extensions.some((ext) => ext.name === name && ext.versions.some((v) => v >= minVersion));
}

function parseSonicMatchList(raw: unknown): SonicMatch[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj['sonicMatch'])) list = obj['sonicMatch'];
    else if (Array.isArray(obj['song'])) list = obj['song'];
    else if (Array.isArray(obj['entry'])) list = obj['entry'];
  }
  const out: SonicMatch[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const entry = obj['entry'] && typeof obj['entry'] === 'object'
      ? (obj['entry'] as Record<string, unknown>)
      : obj;
    if (entry['id'] === undefined || entry['id'] === null || String(entry['id']).trim() === '') continue;
    out.push({
      song: toServerSong(entry),
      similarity: num(obj['similarity']),
    });
  }
  return out;
}

/**
 * OpenSubsonic `sonicSimilarity` v1: tracks sonically similar to `songId`.
 */
export async function getSonicSimilarTracks(
  server: SubsonicServer,
  songId: string,
  count = 20,
  opts: CallOpts = {},
): Promise<SonicMatch[]> {
  const clamped = Math.max(1, Math.min(100, Math.round(count)));
  const r = await subsonicCall(server, 'getSonicSimilarTracks', { id: songId, count: clamped }, opts);
  const container =
    r['sonicMatches'] ??
    r['sonicMatch'] ??
    r['sonicSimilarTracks'] ??
    r['similarSongs2'] ??
    r['similarSongs'];
  return parseSonicMatchList(container);
}

/**
 * OpenSubsonic `sonicSimilarity` v1: smooth sonic transition path between two songs.
 */
export async function findSonicPath(
  server: SubsonicServer,
  fromSongId: string,
  toSongId: string,
  count = 8,
  opts: CallOpts = {},
): Promise<SonicMatch[]> {
  const clamped = Math.max(2, Math.min(50, Math.round(count)));
  const r = await subsonicCall(
    server,
    'findSonicPath',
    { startSongId: fromSongId, endSongId: toSongId, count: clamped },
    opts,
  );
  const container =
    r['sonicMatches'] ??
    r['sonicMatch'] ??
    r['sonicPath'] ??
    r['songs'];
  return parseSonicMatchList(container);
}
