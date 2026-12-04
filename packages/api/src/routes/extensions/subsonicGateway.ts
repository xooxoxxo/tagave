/**
 * The Subsonic gateway: phone apps (Symfonium, Amperfy, play:Sub, …) reach
 * the bundled player through tagave's own address.
 *
 *   GET  /rest/*   a Subsonic call, checked here, then forwarded unchanged
 *   POST /rest/*   the same with a form body
 *
 * On only while the bundled player is on (404 otherwise): a server the owner
 * runs is theirs to expose. The route table lists these as public; the
 * gateway does its own authentication before anything reaches the player:
 *
 * - the person's phone password (u with t and s, or u with p, plain or
 *   enc:), against their sealed player_users password, in constant time;
 * - they set a phone password, their player account is active, and their
 *   tagave account is neither disabled nor removed. The player's admin has
 *   no player_users row and is refused by name as well;
 * - failures are counted per address (30 in 15 minutes) and, for an
 *   address under its limit, per username (10 in 15 minutes); a success
 *   gives its hits back. Over either: 429 with Retry-After, and a username
 *   reaching its limit writes one audit row. A credential proven right in
 *   the last minute (a live credential-cache entry) skips both counts, so a
 *   stranger's wrong guesses cannot stop a phone that is already signed in;
 * - an auth parameter sent twice (query and form body together) is refused,
 *   so tagave and the player can never read different values.
 *
 * Forwarding: only /rest/<method> (one plain path segment), with the query
 * or form body exactly as sent; only a short list of request headers (never
 * cookies, Authorization or tagave's own); the answer streams back with
 * Range and 206 passed through, under the stream proxy's header and idle
 * timeouts. stream, download and hls count against a per-person cap and one
 * for the whole server (phone apps download several tracks at once when
 * they sync for offline use, so the cap is not the browser's).
 * Every answer is `Cache-Control: private, no-store`.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { openSecret } from '@tagave/core';
import { baseUrl, isPlayerUserName, type PlayerBackend } from '@tagave/core/player';
import { getSql } from '../../db.js';
import { StreamLimiter, backendFor } from '../../lib/player.js';
import { appSecret } from '../../lib/playerPeople.js';
import { RateLimiter, TtlCache } from '../../lib/rateLimit.js';
import {
  credentialCacheKey,
  credentialMatches,
  parseSubsonicCredential,
  subsonicError,
  type SubsonicCredential,
} from '../../lib/subsonicGateway/credentials.js';
import { cachedGatewayUser, rememberGatewayUser } from '../../lib/subsonicGateway/cache.js';
import { UPSTREAM_HEADERS_MS, UPSTREAM_IDLE_MS } from './player.js';

function intEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const WINDOW_MS = 15 * 60_000;
/** Failed phone sign-ins per username (the same as tagave's own sign-in). */
const userTries = new RateLimiter(10, WINDOW_MS);
/** Failed phone sign-ins per client address. */
const ipTries = new RateLimiter(30, WINDOW_MS);
/** How long a sign-in waits for checks already running for its name or address before it is told to retry. */
const VERIFY_WAIT_MS = 5_000;

/**
 * Sign-in checks running now, per limiter key. Each holds a hit in the failure
 * count until it settles, so a burst of right passwords can find the count
 * full without one failure: those wait here instead of being refused.
 */
class InFlight {
  private readonly counts = new Map<string, number>();
  private readonly waiters = new Map<string, Set<() => void>>();

  count(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  start(key: string): void {
    this.counts.set(key, this.count(key) + 1);
  }

  end(key: string): void {
    const n = this.count(key) - 1;
    if (n > 0) this.counts.set(key, n);
    else this.counts.delete(key);
    const wake = this.waiters.get(key);
    if (!wake) return;
    this.waiters.delete(key);
    for (const w of wake) w();
  }

  /** Resolves when a check for the key settles, or after `ms`. */
  settled(key: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let set = this.waiters.get(key);
      if (!set) this.waiters.set(key, (set = new Set()));
      const done = () => {
        clearTimeout(timer);
        set!.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      set.add(done);
    });
  }

  reset(): void {
    this.counts.clear();
    this.waiters.clear();
  }
}
const verifying = new InFlight();

/** Usernames whose lock was written to the audit log in this window (one row per lock). */
const lockAudited = new TtlCache<true>(WINDOW_MS);

/**
 * Per person: Symfonium's "Max simultaneous downloads" is the person's own
 * setting, and offline sync runs several at once; 6 leaves room for that
 * and a track playing.
 */
const phoneStreams = new StreamLimiter(intEnv('TAGAVE_PHONE_MAX_STREAMS', 6));
/** For the whole server, so a few phones syncing cannot tie up the player. */
const allPhoneStreams = new StreamLimiter(intEnv('TAGAVE_PHONE_MAX_STREAMS_TOTAL', 48));

const STREAM_METHODS = new Set(['stream', 'download', 'hls']);
const AUTH_PARAMS = ['u', 'p', 't', 's', 'apiKey'];
/** /rest/<method> or /rest/<method>.view: nothing else is a Subsonic call. */
const METHOD_PATH = /^\/rest\/([A-Za-z0-9]+)(?:\.view)?$/;
const FORWARD_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since', 'user-agent', 'accept'];
const PASSTHROUGH_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'content-disposition'];
const FORM = 'application/x-www-form-urlencoded';
const FORM_BODY_LIMIT = 64 * 1024;
/** Compared against when there is no password to compare with, so a miss costs what a hit does. */
const NO_PASSWORD = 'tagave-gateway-no-password';

/** Tests: forget every count. */
export function resetGatewayLimits(): void {
  userTries.reset();
  ipTries.reset();
  verifying.reset();
  lockAudited.reset();
}

/** Tests: the person's streams open through the gateway now. */
export function phoneStreamCount(userId: string): number {
  return phoneStreams.count(userId);
}

function sendError(reply: FastifyReply, status: number, code: number, message: string, format: string | null) {
  const { contentType, body } = subsonicError(code, message, format);
  return reply.status(status).header('content-type', contentType).send(body);
}

const wrongLogin = (reply: FastifyReply, format: string | null) => sendError(reply, 200, 40, 'Wrong username or password', format);

interface GatewayRow { user_id: string; password_sealed: string; phone_password: boolean; state: string; off: boolean }

/** The tagave person this credential belongs to, or null. Never says which part was wrong. */
async function verify(cred: SubsonicCredential, backend: PlayerBackend): Promise<string | null> {
  let row: GatewayRow | undefined;
  if (cred.username !== backend.server.username.toLowerCase()) {
    [row] = await getSql()<GatewayRow[]>`
      select pu.user_id, pu.password_sealed, pu.phone_password, pu.state,
             (u.disabled_at is not null or u.removed_at is not null) as off
        from player_users pu
        join users u on u.id = pu.user_id
       where pu.server_key = ${backend.key} and lower(pu.username) = ${cred.username}`;
  }
  let plain = '';
  if (row) {
    try { plain = openSecret(row.password_sealed, appSecret()); } catch { plain = ''; }
  }
  // an empty password would accept md5(salt) alone: never a match
  const matches = credentialMatches(cred, plain || NO_PASSWORD);
  if (!row || !matches || plain === '' || !row.phone_password || row.state !== 'active' || row.off) return null;
  rememberGatewayUser(credentialCacheKey(cred), row.user_id);
  return row.user_id;
}

async function auditLock(request: FastifyRequest, backend: PlayerBackend, username: string): Promise<void> {
  if (lockAudited.has(username)) return;
  lockAudited.set(username, true);
  try {
    const sql = getSql();
    const [who] = await sql<{ user_id: string }[]>`
      select user_id from player_users where server_key = ${backend.key} and lower(username) = ${username}`;
    await sql`insert into audit_log (library_id, actor_user_id, action, subject_type, payload)
      values (null, ${who?.user_id ?? null}, 'phone_login_locked', 'player_user', ${JSON.stringify({ username, ip: request.ip })}::text::jsonb)`;
  } catch (err) {
    request.log.warn({ err: (err as Error).message, username }, 'phone app lock: audit row not written');
  }
}

async function handle(request: FastifyRequest, reply: FastifyReply) {
  const backend = backendFor({});
  if (!backend || backend.managed !== 'bundled') {
    return reply.status(404).send({ status: 404, title: 'Not Found', detail: 'The player is not installed on this server' });
  }
  const rawUrl = request.raw.url ?? request.url;
  const q = rawUrl.indexOf('?');
  const rawPath = q < 0 ? rawUrl : rawUrl.slice(0, q);
  const rawQuery = q < 0 ? '' : rawUrl.slice(q + 1);
  const query = new URLSearchParams(rawQuery);
  const pathMatch = METHOD_PATH.exec(rawPath);
  if (!pathMatch) return sendError(reply, 404, 70, 'Not found', query.get('f'));
  const method = pathMatch[1]!;

  // the form body, as sent (POST); any other body is not a Subsonic call
  const contentType = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  let formBody: string | null = null;
  if (request.method === 'POST' && request.body !== undefined && request.body !== null && request.body !== '') {
    if (contentType !== FORM || typeof request.body !== 'string') return sendError(reply, 200, 10, 'Required parameter is missing', query.get('f'));
    formBody = request.body;
  }
  const form = new URLSearchParams(formBody ?? '');
  const params = new URLSearchParams([...query, ...form]);
  const format = params.get('f');

  for (const k of AUTH_PARAMS) {
    if (query.getAll(k).length + form.getAll(k).length > 1) return sendError(reply, 200, 10, 'Required parameter is missing', format);
  }
  const cred = parseSubsonicCredential(params);
  if ('error' in cred) {
    return cred.error === 42
      ? sendError(reply, 200, 42, 'Authentication mechanism not supported', format)
      : sendError(reply, 200, 10, 'Required parameter is missing', format);
  }

  // a name tagave never makes (too long, other characters) is wrong without a
  // lookup; it counts against the address but is never kept as a key or logged
  if (!isPlayerUserName(cred.username)) {
    const ipKey = `phone:ip:${request.ip}`;
    const at = Date.now();
    if (!ipTries.allow(ipKey, at)) {
      ipTries.release(ipKey, at);
      reply.header('retry-after', String(ipTries.retryAfterS(ipKey, at)));
      return sendError(reply, 429, 0, 'Too many failed sign-ins; try again later', format);
    }
    request.log.info({ ip: request.ip }, 'phone app sign-in failed: not a phone user name');
    return wrongLogin(reply, format);
  }

  // proven right in the last minute: no count (a wrong credential is never in the cache)
  let userId = cachedGatewayUser(credentialCacheKey(cred));
  if (!userId) {
    // a hit before the try (tries at once cannot all pass), handed back on success;
    // the username's only when the address is under its limit, so one address
    // past its 30 cannot go on locking any name it sends
    const ipKey = `phone:ip:${request.ip}`;
    const userKey = `phone:user:${cred.username}`;
    const waitUntil = Date.now() + VERIFY_WAIT_MS;
    let triedAt: number;
    for (;;) {
      triedAt = Date.now();
      const ipOk = ipTries.allow(ipKey, triedAt);
      const userOk = ipOk && userTries.allow(userKey, triedAt);
      if (userOk) break;
      // this request tries nothing: hand back what allow took, so refusals never count as failures
      ipTries.release(ipKey, triedAt);
      if (ipOk) userTries.release(userKey, triedAt);
      // over the limit only while checks for the same name or address are still running
      // (a phone fetching art with fresh salts): wait for one to settle and look again
      const busyKey = ipOk ? userKey : ipKey;
      if (verifying.count(busyKey) > 0) {
        if (Date.now() < waitUntil) {
          await verifying.settled(busyKey, waitUntil - Date.now());
          continue;
        }
        reply.header('retry-after', '2');
        return sendError(reply, 429, 0, 'Signing in; try again in a moment', format);
      }
      request.log.info({ username: cred.username, ip: request.ip }, 'phone app sign-in refused: too many failures');
      if (ipOk) await auditLock(request, backend, cred.username);
      const retry = ipOk ? userTries.retryAfterS(userKey, triedAt) : ipTries.retryAfterS(ipKey, triedAt);
      reply.header('retry-after', String(retry));
      return sendError(reply, 429, 0, 'Too many failed sign-ins; try again later', format);
    }
    verifying.start(ipKey);
    verifying.start(userKey);
    try {
      try {
        userId = await verify(cred, backend);
      } catch (err) {
        // the server failed (database down), not the credential: hand both hits back
        ipTries.release(ipKey, triedAt);
        userTries.release(userKey, triedAt);
        throw err;
      }
      if (!userId) {
        request.log.info({ username: cred.username, ip: request.ip }, 'phone app sign-in failed');
        return wrongLogin(reply, format);
      }
      ipTries.release(ipKey, triedAt);
      userTries.release(userKey, triedAt);
    } finally {
      // after the hand-back, so a request waiting on this one sees the count it left
      verifying.end(ipKey);
      verifying.end(userKey);
    }
  }

  let release = () => {};
  if (STREAM_METHODS.has(method.toLowerCase())) {
    const releaseUser = phoneStreams.acquire(userId);
    if (!releaseUser) {
      reply.header('retry-after', '2');
      return sendError(reply, 429, 0, `At most ${phoneStreams.max} streams at once per person`, format);
    }
    const releaseAll = allPhoneStreams.acquire('*');
    if (!releaseAll) {
      releaseUser();
      reply.header('retry-after', '5');
      return sendError(reply, 429, 0, 'The player is busy; try again in a moment', format);
    }
    let released = false;
    release = () => {
      if (released) return;
      released = true;
      releaseUser();
      releaseAll();
    };
  }

  const upstreamAbort = new AbortController();
  // the phone left (skipped, closed the app, lost the network): stop reading from the player
  reply.raw.on('close', () => {
    upstreamAbort.abort();
    release();
  });
  // it may have left already, during the lookup: 'close' will not fire again
  if (reply.raw.destroyed) {
    upstreamAbort.abort();
    release();
    return reply;
  }

  const root = baseUrl(backend.server);
  const target = `${root}${rawPath}${rawQuery ? `?${rawQuery}` : ''}`;
  // a second look at what the URL parser makes of it: still the player's /rest/<method>
  if (new URL(target).pathname !== `${new URL(root).pathname.replace(/\/$/, '')}${rawPath}`) {
    release();
    return sendError(reply, 404, 70, 'Not found', format);
  }
  const headers: Record<string, string> = { 'accept-encoding': 'identity' };
  for (const h of FORWARD_REQUEST_HEADERS) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  if (formBody !== null) headers['content-type'] = FORM;

  let res: Response;
  const timer = setTimeout(() => upstreamAbort.abort(), UPSTREAM_HEADERS_MS);
  try {
    res = await fetch(target, {
      method: request.method === 'HEAD' ? 'HEAD' : request.method,
      headers,
      ...(formBody !== null ? { body: formBody } : {}),
      redirect: 'manual',
      signal: upstreamAbort.signal,
    });
  } catch (err) {
    release();
    if (reply.raw.destroyed) return reply;
    if ((err as Error).name === 'AbortError') return sendError(reply, 504, 0, 'The player server did not answer in time', format);
    return sendError(reply, 502, 0, 'The player server could not be reached', format);
  } finally {
    clearTimeout(timer);
  }

  reply.status(res.status);
  for (const h of PASSTHROUGH_HEADERS) {
    const v = res.headers.get(h);
    if (v) reply.header(h, v);
  }
  reply.header('x-content-type-options', 'nosniff');
  if (!res.body) {
    release();
    return reply.send();
  }
  // streamed through as it arrives, with backpressure; cut when the player goes quiet
  const body = Readable.fromWeb(res.body as never);
  const stalled = () => body.destroy(new Error('the player server stopped sending'));
  let idle = setTimeout(stalled, UPSTREAM_IDLE_MS);
  body.on('data', () => {
    clearTimeout(idle);
    idle = setTimeout(stalled, UPSTREAM_IDLE_MS);
  });
  body.on('close', () => { clearTimeout(idle); release(); });
  body.on('error', () => { clearTimeout(idle); upstreamAbort.abort(); release(); });
  return reply.send(body);
}

export async function createSubsonicGatewayRoutes(fastify: FastifyInstance) {
  // the form body is kept as sent: it is forwarded unchanged
  fastify.addContentTypeParser(FORM, { parseAs: 'string', bodyLimit: FORM_BODY_LIMIT }, (_request, body, done) => done(null, body));
  // no front (a CDN, a tunnel's cache) may keep any answer of the gateway, a refusal included
  fastify.addHook('onSend', async (_request, reply, payload) => {
    reply.header('cache-control', 'private, no-store');
    return payload;
  });
  fastify.get('/rest/*', handle);
  fastify.post('/rest/*', handle);
}
