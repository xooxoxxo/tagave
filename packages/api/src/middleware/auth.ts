import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionUser } from '@tagave/shared/auth';
import {
  CLIENT_IP_HEADER,
  LEGACY_SESSION_COOKIE,
  activeSessionCookieName,
  fromNodeHeaders,
  sessionCookieNames,
  type AuthHandle,
} from '@tagave/auth';
import { enforceRoutePermission } from '../permissions/guard.js';
import { ApiError } from './errorHandler.js';
import { slideTerminalSession, terminalSlideDue, terminalTouchDue, touchTerminalSession } from '../lib/terminalSessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser | undefined;
    /** The Better Auth session id (auth_sessions.id). */
    sessionId?: string | undefined;
    /** What kind of client holds that session: a browser (cookie) or a terminal (bearer). */
    clientKind?: 'browser' | 'terminal' | undefined;
  }
}

let handle: AuthHandle | undefined;

export function initAuth(h: AuthHandle): void {
  handle = h;
}

export function tryGetAuthHandle(): AuthHandle | undefined {
  return handle;
}

export function getAuthHandle(): AuthHandle {
  if (!handle) throw new Error('auth used before initAuth()');
  return handle;
}

/** A role as stored; anything unknown is the least (listener). */
export function toRole(role: unknown): SessionUser['role'] {
  return role === 'owner' || role === 'editor' ? role : 'listener';
}

/** Better Auth's user, as every route has always seen it (`request.user`). */
export function toSessionUser(user: {
  id: string;
  email: string;
  name?: string | null;
  role?: unknown;
  createdAt: Date | string;
}): SessionUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.name || user.email,
    role: toRole(user.role),
    createdAt: new Date(user.createdAt).toISOString(),
  };
}

/** Copy Better Auth's Set-Cookie headers onto a Fastify reply. */
export function forwardSetCookies(reply: FastifyReply, headers: Headers | null | undefined): void {
  if (!headers) return;
  const cookies = headers.getSetCookie();
  if (cookies.length === 0) return;
  const existing = reply.getHeader('set-cookie');
  const prior = existing === undefined ? [] : Array.isArray(existing) ? existing.map(String) : [String(existing)];
  reply.header('set-cookie', [...prior, ...cookies]);
}

function hasSessionCookie(request: FastifyRequest): boolean {
  return sessionCookieNames().some((n) => Boolean(request.cookies[n]));
}

/**
 * The one reading of `Authorization` every route and Better Auth share.
 *
 *   bearer     `Bearer <token>`, the scheme in any case (RFC 7235), one
 *              space, the token in the b64token alphabet (RFC 6750) with at
 *              most one dot: a session token, its signed form
 *              (`token.signature`), an MC feed token
 *   malformed  anything else that starts like a bearer (any spacing,
 *              trailing bytes such as U+00A0, a second header): refused with
 *              400 before any route runs. Better Auth's bearer plugin reads
 *              `bearer ` loosely and trims, so a looser header must never
 *              reach it.
 *   other      some other scheme (Basic for connect), or a bearer with two
 *              or more dots: a JWT a proxy adds (oauth2-proxy
 *              --pass-authorization-header, Traefik ForwardAuth), never a
 *              tagave token. Dropped before Better Auth, like Basic.
 *   none       no header
 */
export type AuthorizationParse =
  | { kind: 'none' }
  | { kind: 'bearer'; token: string }
  | { kind: 'malformed' }
  | { kind: 'other' };

const BEARERISH = /^\s*bearer(?![^\s])/i;
const STRICT_BEARER = /^bearer ([A-Za-z0-9._~+/-]+=*)$/i;

function authorizationValues(request: FastifyRequest): string[] {
  const raw = request.raw?.rawHeaders;
  const values: string[] = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i]!.toLowerCase() === 'authorization') values.push(raw[i + 1]!);
  }
  const header = request.headers.authorization;
  if (values.length === 0 && typeof header === 'string') values.push(header);
  return values;
}

export function parseAuthorization(request: FastifyRequest): AuthorizationParse {
  const values = authorizationValues(request);
  if (values.length === 0) return { kind: 'none' };
  const bearerish = values.some((v) => BEARERISH.test(v));
  if (values.length > 1) return bearerish ? { kind: 'malformed' } : { kind: 'other' };
  const m = STRICT_BEARER.exec(values[0]!);
  // what Node made of the header must be the very same string
  if (m && request.headers.authorization === values[0]) {
    // a tagave bearer is `token` or `token.signature`: two dots or more is a proxy's JWT
    return m[1]!.split('.').length > 2 ? { kind: 'other' } : { kind: 'bearer', token: m[1]! };
  }
  return bearerish ? { kind: 'malformed' } : { kind: 'other' };
}

/** `Authorization: Bearer <session token>`, as the tagave CLI sends it (the strict form only; any case). */
export function hasBearer(request: FastifyRequest): boolean {
  return parseAuthorization(request).kind === 'bearer';
}

/** The row's token in a raw token or a signed value (`token.signature`; the signature after the last dot). */
function rowToken(value: string): string | null {
  const dot = value.lastIndexOf('.');
  return (dot < 0 ? value : value.slice(0, dot)) || null;
}

/** The session row's token a bearer names: the raw token, or the signed cookie value (`token.signature`). */
export function bearerSessionToken(request: FastifyRequest): string | null {
  const p = parseAuthorization(request);
  return p.kind === 'bearer' ? rowToken(p.token) : null;
}

/**
 * The session rows' tokens the session cookies name, under either spelling
 * (signatures are not checked here); `active` is the one under the name
 * Better Auth reads (activeSessionCookieName).
 */
export function cookieSessionTokens(request: FastifyRequest): { all: string[]; active: string | null } {
  const activeName = activeSessionCookieName(getAuthHandle().env);
  const all: string[] = [];
  let active: string | null = null;
  for (const n of sessionCookieNames()) {
    const v = request.cookies[n];
    const t = v ? rowToken(v) : null;
    if (!t) continue;
    all.push(t);
    if (n === activeName) active = t;
  }
  return { all, active };
}

/** The session a request presents (bearer or cookie), as stored. */
export interface PresentedSession {
  id: string;
  userId: string;
  kind: 'browser' | 'terminal';
  name: string | null;
}

/**
 * Look up the session the bearer or the cookies name, without Better Auth:
 * what kind it is decides what it may reach, whichever header carried it.
 * Every session cookie present counts, under either spelling: if any names a
 * terminal's session, the request is a terminal's (a junk cookie under one
 * name never hides a terminal's under the other). Otherwise it is the
 * session under the name Better Auth reads.
 */
export async function presentedSession(request: FastifyRequest): Promise<PresentedSession | null> {
  const bearer = bearerSessionToken(request);
  const cookies = bearer ? { all: [], active: null } : cookieSessionTokens(request);
  const tokens = bearer ? [bearer] : cookies.all;
  if (tokens.length === 0) return null;
  const rows = await getAuthHandle().sql<Array<{ id: string; user_id: string; token: string; kind: string; name: string | null }>>`
    select id, user_id, token, client_kind as kind, client_name as name from auth_sessions where token = any(${tokens})`;
  const row = rows.find((r) => r.kind === 'terminal') ?? rows.find((r) => r.token === (bearer ?? cookies.active));
  if (!row) return null;
  return { id: row.id, userId: row.user_id, kind: row.kind === 'terminal' ? 'terminal' : 'browser', name: row.name };
}

/**
 * The request's headers for Better Auth, with `Authorization` rebuilt from
 * the strict parse (`Bearer <token>`) or dropped: the client's own header is
 * never handed on as sent.
 */
export function authRequestHeaders(request: FastifyRequest): Headers {
  const headers = fromNodeHeaders(request.headers);
  canonicalAuthorization(request, headers);
  return headers;
}

export function canonicalAuthorization(request: FastifyRequest, headers: Headers): void {
  const p = parseAuthorization(request);
  headers.delete('authorization');
  if (p.kind === 'bearer') headers.set('authorization', `Bearer ${p.token}`);
}

export const MALFORMED_AUTHORIZATION = 'Send exactly one Authorization header: Bearer <token>.';

/**
 * Root onRequest hook: a header that starts like a bearer but is not exactly
 * `Bearer <token>` is 400 on every route. Another scheme passes, and so does
 * a JWT: a proxy's HTTP Basic sign-in (nginx auth_basic, Caddy basicauth) or
 * forwarded identity token comes on every request, and Better Auth never
 * sees it (canonicalAuthorization drops it).
 */
export async function refuseMalformedAuthorization(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  if (parseAuthorization(request).kind === 'malformed') {
    await reply.status(400).send({ status: 400, title: 'Bad Request', detail: MALFORMED_AUTHORIZATION });
    return reply;
  }
}

export const COOKIE_AND_BEARER = 'Send a session cookie or a bearer token, not both.';

export const ODD_SESSION_COOKIE = 'Send the session cookie as it was set.';

/**
 * A session cookie that the two cookie parsers would read apart: a `"` or a
 * byte at or above 0x80 (U+00A0 included) in its name or value. Fastify's
 * parser keeps them, Better Auth's trims and unquotes them, so the session
 * tagave checks and the one Better Auth signs in could differ. Read from the
 * raw header (latin1), so neither parser decides it. Better Auth never sets
 * such a value.
 */
export function oddSessionCookie(request: FastifyRequest): boolean {
  const raw = request.raw?.headers?.cookie;
  if (typeof raw !== 'string') return false;
  const names = sessionCookieNames();
  const odd = /["\u0080-\uffff]/;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    const name = eq < 0 ? part : part.slice(0, eq);
    const value = eq < 0 ? '' : part.slice(eq + 1);
    // the name either parser could take it for
    if (!names.includes(name.replace(/[\s"\u0080-\uffff]/g, ''))) continue;
    if (odd.test(name) || odd.test(value)) return true;
  }
  return false;
}

/** 400 for a session cookie the two parsers would read apart (oddSessionCookie). */
export function refuseOddSessionCookie(request: FastifyRequest): void {
  if (oddSessionCookie(request)) throw new ApiError(400, 'Bad Request', ODD_SESSION_COOKIE);
}

/** A request may carry one session: a cookie (browser) or a bearer (terminal). */
export function refuseCookieAndBearer(request: FastifyRequest): void {
  if (hasSessionCookie(request) && hasBearer(request)) throw new ApiError(400, 'Bad Request', COOKIE_AND_BEARER);
}

/**
 * The path as sent, before the query. A path with `.` or `..` segments, a
 * doubled slash or a backslash is not the path it reaches once resolved
 * (new URL), so Better Auth's routes refuse it outright.
 */
export function rawPath(url: string): string {
  const q = url.indexOf('?');
  return q < 0 ? url : url.slice(0, q);
}

/** `/api/auth` itself or anything under `/api/auth/` (not `/api/authx`). */
export function isAuthPath(path: string): boolean {
  return path === '/api/auth' || path.startsWith('/api/auth/');
}

export function isCanonicalPath(path: string): boolean {
  if (path.includes('//')) return false;
  try {
    return new URL(path, 'http://x').pathname === path;
  } catch {
    return false;
  }
}

/** Root onRequest hook: /api/auth/* only on its canonical path (400 otherwise). */
export async function refuseUncanonicalAuthPath(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const path = rawPath(request.url);
  if (isCanonicalPath(path)) return;
  let resolved = path;
  try {
    resolved = new URL(path, 'http://x').pathname;
  } catch {
    // unparseable: refused below when it claims to be an auth path
  }
  const lower = (p: string) => p.toLowerCase().replace(/\/+/g, '/');
  if (isAuthPath(lower(path)) || isAuthPath(lower(resolved))) {
    await reply.status(400).send({ status: 400, title: 'Bad Request', detail: 'Use the canonical path.' });
    return reply;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Bridged {
  setCookies: string[];
  /** name=value of the new session cookie, as a Cookie request header carries it */
  cookiePair: string;
  userId: string;
}

// Parallel first requests after the upgrade carry the same legacy cookie: they
// share one bridge (one new session) instead of racing to delete the row.
const inflight = new Map<string, Promise<Bridged | null>>();
const INFLIGHT_KEEP_MS = 60_000;

async function bridgeOnce(h: AuthHandle, legacyId: string, request: FastifyRequest): Promise<Bridged | null> {
  const rows = await h.sql<{ user_id: string; created_at: Date; expires_at: Date }[]>`
    select s.user_id, s.created_at, s.expires_at
      from sessions s join users u on u.id = s.user_id
     where s.id = ${legacyId}`;
  const row = rows[0];
  if (!row) return null;
  if (row.expires_at.getTime() < Date.now()) {
    await h.sql`delete from sessions where id = ${legacyId}`;
    return null;
  }
  const res = await h.auth.api.bridgeLegacySession({
    body: { userId: row.user_id, createdAt: row.created_at },
    returnHeaders: true,
  });
  const setCookies = res.headers.getSetCookie();
  const names = sessionCookieNames();
  const sessionCookie = setCookies.find((c) => names.some((n) => c.startsWith(`${n}=`)));
  if (!sessionCookie) throw new Error('session bridge: Better Auth set no session cookie');
  await h.sql`delete from sessions where id = ${legacyId}`;
  // Keyward's audit table arrives with L5; until then the bridge is logged.
  request.log.info({ event: 'auth.session.bridged', userId: row.user_id, sessionId: res.response.sessionId }, 'legacy session bridged to Better Auth');
  return { setCookies, cookiePair: sessionCookie.split(';')[0]!, userId: row.user_id };
}

/**
 * One-release bridge from the 0.6.x cookie (`sessionId`, a raw uuid) to a
 * Better Auth session, so nobody is signed out by the upgrade. Runs before
 * routing; the request that carries the legacy cookie is already served with
 * the new session. Removed in the release that drops the `sessions` table.
 */
export async function bridgeLegacySession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const legacyId = request.cookies[LEGACY_SESSION_COOKIE];
  if (!legacyId) return;
  reply.clearCookie(LEGACY_SESSION_COOKIE, { path: '/' });
  if (hasSessionCookie(request) || !UUID_RE.test(legacyId)) return;

  const h = getAuthHandle();
  let pending = inflight.get(legacyId);
  if (!pending) {
    pending = bridgeOnce(h, legacyId, request);
    inflight.set(legacyId, pending);
    const forget = () => setTimeout(() => inflight.delete(legacyId), INFLIGHT_KEEP_MS).unref();
    pending.then(forget, () => inflight.delete(legacyId));
  }
  const bridged = await pending;
  if (!bridged) return;

  forwardSetCookies(reply, new Headers(bridged.setCookies.map((c) => ['set-cookie', c] as [string, string])));
  // This very request continues signed in.
  request.headers.cookie = request.headers.cookie ? `${request.headers.cookie}; ${bridged.cookiePair}` : bridged.cookiePair;
  const eq = bridged.cookiePair.indexOf('=');
  request.cookies[bridged.cookiePair.slice(0, eq)] = decodeURIComponent(bridged.cookiePair.slice(eq + 1));
}

/** Resolve `request.user` from the Better Auth session, by cookie or bearer token (refreshing the cookie when due). */
export async function resolveSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  request.user = undefined;
  request.sessionId = undefined;
  request.clientKind = undefined;
  refuseCookieAndBearer(request);
  refuseOddSessionCookie(request);
  const bearer = hasBearer(request);
  if (!hasSessionCookie(request) && !bearer) return;
  const { auth } = getAuthHandle();
  const { headers, response } = await auth.api.getSession({
    headers: authRequestHeaders(request),
    returnHeaders: true,
  });
  if (!response) return;
  const kind = (response.session as { clientKind?: unknown }).clientKind === 'terminal' ? 'terminal' : 'browser';
  // A bearer is a terminal's; a browser's session token sent as one is not accepted.
  if (bearer && kind !== 'terminal') return;
  // only a browser gets a cookie (a terminal's session held as a cookie is a terminal's)
  if (!bearer && kind === 'browser') forwardSetCookies(reply, headers);
  // Turned off or removed: their sessions are deleted at that moment; this
  // covers a session that raced the change.
  const u = response.user as { disabledAt?: unknown; removedAt?: unknown };
  if (u.disabledAt || u.removedAt) return;
  request.sessionId = response.session.id;
  request.clientKind = kind;
  request.user = toSessionUser(response.user);
  // A terminal's session lasts a year from its last use, moved at most once a
  // day; its last use (updated_at, Settings › Security) at most once an hour.
  // The kind, the end and the last use come with the session (no query for browsers).
  const s = response.session as { expiresAt: Date | string; updatedAt: Date | string };
  if (kind === 'terminal') {
    if (terminalSlideDue(s.expiresAt)) await slideTerminalSession(getAuthHandle().sql, response.session.id);
    else if (terminalTouchDue(s.updatedAt)) await touchTerminalSession(getAuthHandle().sql, response.session.id);
  }
}

/**
 * Root hooks, in order: the legacy-cookie bridge, the session, then the
 * route's permission (permissions/guard.ts). All before the body is read, so
 * a refused request never gets that far.
 */
/**
 * The client's address for Better Auth (its limiter, trusted devices):
 * request.ip, which TRUST_PROXY decides, replacing whatever the client sent.
 */
export async function setClientIpHeader(request: FastifyRequest): Promise<void> {
  request.headers[CLIENT_IP_HEADER] = request.ip;
}

export async function authMiddleware(fastify: FastifyInstance) {
  fastify.addHook('onRequest', refuseUncanonicalAuthPath);
  fastify.addHook('onRequest', refuseMalformedAuthorization);
  fastify.addHook('onRequest', setClientIpHeader);
  fastify.addHook('onRequest', bridgeLegacySession);
  fastify.addHook('onRequest', async (request, reply) => {
    // Better Auth's own routes resolve the session themselves.
    if (!request.url.startsWith('/api/auth/')) await resolveSession(request, reply);
    return enforceRoutePermission(request, reply);
  });
}
