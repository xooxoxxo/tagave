/**
 * Terminal sign-in (RFC 8628), tagave's side of Better Auth's
 * device-authorization endpoints (betterAuth.ts forwards them):
 *
 *   POST /api/auth/device/code     { client_id: 'tagave-cli', client_name? }   the terminal asks
 *   GET  /api/auth/device?user_code=…                                           the browser claims the code
 *   POST /api/auth/device/approve  { userCode }   fresh step-up                 the browser approves
 *   POST /api/auth/device/deny     { userCode }                                  the browser refuses
 *   POST /api/auth/device/token    { grant_type, device_code, client_id }        the terminal polls
 *
 * Here: the one guard on approve and deny, the terminal's name (kept on the
 * code, shown when it is claimed, copied onto the session), the signatures on
 * what the terminal holds, and the session marked as a terminal's. A decision
 * and its audit row are written by @tagave/auth (decideDeviceCode).
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type postgres from 'postgres';
import { deviceCodeByUserCode, deviceCredential, openDeviceCredential, terminalCredential } from '@tagave/auth';
import { getAuthHandle, resolveSession } from '../../middleware/auth.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { requirePermission } from '../../permissions/guard.js';
import { RateLimiter, RateLimitError } from '../../lib/rateLimit.js';
import { markTerminalSession, terminalName, TERMINAL_SESSION_MS } from '../../lib/terminalSessions.js';
import { requireFreshStepUp } from './stepUp.js';

export const DEVICE_PATHS = {
  code: '/device/code',
  token: '/device/token',
  verify: '/device',
  approve: '/device/approve',
  deny: '/device/deny',
} as const;

const DEVICE_SUBPATHS: ReadonlySet<string> = new Set(Object.values(DEVICE_PATHS));

export function isDevicePath(subPath: string): boolean {
  return DEVICE_SUBPATHS.has(subPath);
}

/** Approvals and denials per person, whatever address they come from. */
export const DEVICE_DECISIONS_PER_PERSON = 10;
const DEVICE_DECISIONS_WINDOW_MS = 15 * 60 * 1000;
const decisions = new RateLimiter(DEVICE_DECISIONS_PER_PERSON, DEVICE_DECISIONS_WINDOW_MS);

/** Tests only. */
export function resetDeviceDecisionLimits(): void {
  decisions.reset();
}

/** Expired codes kept this long, so a terminal still polling hears expired_token rather than invalid_grant. */
const EXPIRED_CODE_GRACE = '1 minute';

/** The fields of a JSON or form body (empty when it is neither). */
export function bodyFields(body: string | undefined, contentType: string | undefined): Record<string, unknown> {
  if (!body) return {};
  if (isForm(contentType)) {
    return Object.fromEntries(new URLSearchParams(body));
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The one guard on approve and deny, on the canonical sub-path: a browser's
 * cookie session (a terminal never approves a terminal), a person who may
 * play, at most ten decisions per person in fifteen minutes, and for approval
 * a sign-in or re-verification from the last five minutes.
 */
export async function deviceGuard(request: FastifyRequest, reply: FastifyReply, subPath: string): Promise<void> {
  if (request.method !== 'POST' || (subPath !== DEVICE_PATHS.approve && subPath !== DEVICE_PATHS.deny)) return;
  await resolveSession(request, reply);
  if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
  if (request.clientKind !== 'browser') throw new ApiError(403, 'Forbidden', 'Approve a sign-in on tagave in a browser.');
  const user = requirePermission(request, 'player.use');
  // step-up first: a stale session's 403 does not use up a try
  if (subPath === DEVICE_PATHS.approve) await requireFreshStepUp(request);
  const key = `user:${user.id}`;
  if (!decisions.allow(key)) throw new RateLimitError(decisions.retryAfterS(key), 'Too many tries. Wait 15 minutes and try again.');
}

/** A refusal in RFC 8628's shape, before Better Auth is asked. */
export interface DeviceRefusal {
  status: number;
  body: { error: string; error_description: string };
}

/** The code a request names, as stored. */
interface CodeRow {
  id: string;
  user_id: string | null;
  client_name: string | null;
  /** The token call: its person's users.updated_at, read with the code (endTerminalSignIns moves it). */
  user_stamp?: string | null;
}

/** What the request carries that the answer needs (the code, its name). */
export interface DeviceRequest {
  subPath: string;
  /** On the token call exactly what Better Auth is sent, as JSON (it takes no form there). */
  fields: Record<string, unknown>;
  code: CodeRow | null;
  clientName: string | null;
}

async function codeByUserCode(userCode: unknown): Promise<CodeRow | null> {
  if (typeof userCode !== 'string' || !userCode) return null;
  return deviceCodeByUserCode<CodeRow & postgres.Row>(getAuthHandle().sql, 'id, user_id, client_name', userCode);
}

async function codeByDeviceCode(deviceCode: unknown): Promise<CodeRow | null> {
  if (typeof deviceCode !== 'string' || !deviceCode) return null;
  const [row] = await getAuthHandle().sql<CodeRow[]>`
    select c.id, c.user_id, c.client_name, u.updated_at::text as user_stamp
      from auth_device_codes c left join users u on u.id = c.user_id
     where c.device_code = ${deviceCode}`;
  return row ?? null;
}

/**
 * A field named twice in a query or a form body (`user_id=<id>&user_id=`):
 * tagave reads the last value, Better Auth the first that is not empty, so
 * the two would act on different values.
 */
export function repeatedField(params: URLSearchParams): string | null {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return null;
}

function isForm(contentType: string | undefined): boolean {
  return (contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded');
}

/** Read the request; a code bound to someone up front (`user_id`), or a field sent twice, is refused. */
export async function readDeviceRequest(
  request: FastifyRequest,
  subPath: string,
  body: string | undefined,
): Promise<DeviceRequest | DeviceRefusal> {
  const params = request.method === 'GET'
    ? new URL(request.url, 'http://x').searchParams
    : isForm(request.headers['content-type']) ? new URLSearchParams(body ?? '') : null;
  const twice = params ? repeatedField(params) : null;
  if (twice) {
    return { status: 400, body: { error: 'invalid_request', error_description: `${twice} is sent more than once` } };
  }
  const fields = request.method === 'GET'
    ? Object.fromEntries(params!)
    : bodyFields(body, request.headers['content-type']);
  switch (subPath) {
    case DEVICE_PATHS.code:
      // Better Auth would bind the code to that account without its consent
      // being asked in the browser; a code is always claimed by who signs in.
      if (fields.user_id !== undefined && fields.user_id !== '') {
        return { status: 400, body: { error: 'invalid_request', error_description: 'user_id is not accepted' } };
      }
      return { subPath, fields, code: null, clientName: terminalName(fields.client_name) };
    case DEVICE_PATHS.token: {
      // Better Auth gets the code as stored; '' (no such code) when the signature is missing or wrong
      const device_code = typeof fields.device_code === 'string'
        ? openDeviceCredential(getAuthHandle().env, fields.device_code) ?? ''
        : undefined;
      const code = await codeByDeviceCode(device_code);
      return { subPath, fields: { grant_type: fields.grant_type, device_code, client_id: fields.client_id }, code, clientName: code?.client_name ?? null };
    }
    case DEVICE_PATHS.verify: {
      const code = await codeByUserCode(fields.user_code);
      return { subPath, fields, code, clientName: code?.client_name ?? null };
    }
    case DEVICE_PATHS.approve:
    case DEVICE_PATHS.deny: {
      const code = await codeByUserCode(fields.userCode);
      // claimed by someone else: Better Auth refuses it too; never forwarded
      if (code?.user_id && request.user && code.user_id !== request.user.id) {
        return { status: 403, body: { error: 'access_denied', error_description: 'This code belongs to another person.' } };
      }
      return { subPath, fields, code, clientName: code?.client_name ?? null };
    }
    default:
      return { subPath, fields, code: null, clientName: null };
  }
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * After a successful answer: keep the name on a new code, mark the session a
 * token call made. Returns the body to send (changed for the code, the token
 * and the claim), or a refusal when the person's sign-ins were
 * ended while the token call ran.
 */
export async function finishDeviceResponse(request: FastifyRequest, req: DeviceRequest, text: string): Promise<string | DeviceRefusal> {
  const { sql, env } = getAuthHandle();
  const out = parseJson(text);
  if (!out) return text;
  switch (req.subPath) {
    case DEVICE_PATHS.code: {
      const code = out.device_code;
      if (typeof code === 'string') {
        await sql`update auth_device_codes set client_name = ${req.clientName} where device_code = ${code}`;
      }
      // codes nobody took
      await sql`delete from auth_device_codes where expires_at < now() - ${EXPIRED_CODE_GRACE}::interval`;
      if (typeof code !== 'string' || typeof out.user_code !== 'string' || typeof out.verification_uri_complete !== 'string') {
        throw new Error('device code: unexpected answer');
      }
      // XXXX-XXXX in the link: the web router would read a code like 234567E2 as a number
      const link = new URL(out.verification_uri_complete);
      link.searchParams.set('user_code', `${out.user_code.slice(0, 4)}-${out.user_code.slice(4)}`);
      return JSON.stringify({ ...out, device_code: deviceCredential(env, code), verification_uri_complete: link.toString() });
    }
    case DEVICE_PATHS.token: {
      if (typeof out.access_token !== 'string') return text;
      const token = out.access_token;
      const [session] = await sql<Array<{ id: string; user_id: string }>>`
        select id, user_id from auth_sessions where token = ${token}`;
      let kept = false;
      try {
        // Better Auth's exchange joins no transaction of ours. Its session
        // counts only once this one, holding the person's row as a revocation
        // does, has seen that none ran since the code was read.
        if (session) {
          kept = await sql.begin(async (tx) => {
            const [u] = await tx<Array<{ stamp: string }>>`
              select updated_at::text as stamp from users where id = ${session.user_id} for no key update`;
            if (!u || req.code?.user_id !== session.user_id || req.code.user_stamp !== u.stamp) return false;
            return markTerminalSession(tx, session.id, req.clientName ?? '');
          });
        }
      } finally {
        // never hand out a token for a session that is not marked a terminal's
        if (!kept) await sql`delete from auth_sessions where token = ${token}`;
      }
      if (!session || !kept) {
        request.log.warn({ event: 'auth.device.revoked_in_flight', userId: req.code?.user_id }, 'terminal sign-in ended before its token was sent');
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid device code' } };
      }
      request.log.info({ event: 'auth.device.signed_in', userId: session.user_id, sessionId: session.id }, 'terminal signed in');
      return JSON.stringify({ ...out, access_token: await terminalCredential(env, token), expires_in: Math.floor(TERMINAL_SESSION_MS / 1000) });
    }
    case DEVICE_PATHS.verify: {
      // the name only to the person who claimed the code (Better Auth adds client_id for them alone),
      // and whose account it is: the page may have been opened as someone else
      if (out.client_id === undefined) return text;
      const [claimed] = await sql<Array<{ email: string }>>`
        select u.email from auth_device_codes c join users u on u.id = c.user_id where c.id = ${req.code?.id ?? null}`;
      return JSON.stringify({ ...out, client_name: req.clientName, account: claimed?.email });
    }
    case DEVICE_PATHS.approve:
    case DEVICE_PATHS.deny: {
      const action = req.subPath === DEVICE_PATHS.approve ? 'device_auth.approved' : 'device_auth.denied';
      request.log.info({ event: `auth.${action}`, userId: request.user?.id, codeId: req.code?.id }, action);
      return text;
    }
    default:
      return text;
  }
}
