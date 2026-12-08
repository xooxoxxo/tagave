/**
 * Settings › Updates, when the opt-in updater runs (compose profile
 * "updater", TAGAVE_UPDATER_URL set): the app talks to it over the internal
 * network, signing every call with a key derived from APP_SECRET.
 *
 *   GET  /api/v1/updater          owner: is it installed and reachable, and its current or last run
 *   POST /api/v1/updater/update   owner + fresh step-up: { version } starts an update
 *   POST /api/v1/updater/repair   owner (no step-up: Repair changes no version, setting or
 *                                 data): starts a repair; an audit entry (db › repairAudit.ts)
 *
 * The updater holds the state of a run, so the page keeps polling the GET
 * while the app restarts and picks the run up again afterwards.
 *
 * And for the updater (no session, signed by it instead):
 *
 *   GET  /api/v1/internal/updater/versions   the app's version and the live workers' heartbeats
 *   POST /api/v1/internal/updater/repair     { status, cause }: how a repair settled, an audit
 *                                            entry with fixed codes (anything else is a 400)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readBuildInfo } from '@tagave/core';
import { hasProxyHeaders, isPrivateClientAddress } from '@tagave/core/net';
import { parseRepairEnd, recordRepairEnd, recordRepairStart } from '@tagave/db';
import { startUpdateSchema, type UpdateRun, type UpdaterStatus, type UpdaterView } from '@tagave/shared';
import type { RepairRun } from '@tagave/shared/updater';
import { SIGNATURE_HEADER, SignatureVerifier, TIME_HEADER, signRequest } from '@tagave/updater/token';
import { ApiError } from '../../middleware/errorHandler.js';
import { getAuthHandle } from '../../middleware/auth.js';
import { liveWorkers } from './updates.js';
import { fetchReleaseFiles } from '../../lib/releaseFiles.js';
import { requireFreshStepUp } from './stepUp.js';

const CALL_TIMEOUT_MS = 8000;

export function updaterUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env['TAGAVE_UPDATER_URL']?.trim();
  return raw ? raw.replace(/\/$/, '') : null;
}

function appSecret(): string {
  const s = process.env['APP_SECRET'];
  if (!s) throw new ApiError(500, 'Internal Server Error', 'APP_SECRET is not set');
  return s;
}

/** `restarting`: the updater refused because it is replacing itself on a new version (409). `field`: the body field its 400 names (the tunnel routes). */
export type CallResult<T> = { ok: true; status: number; body: T } | { ok: false; status: number; error: string; restarting?: boolean; check?: string; field?: string };

/** The title of the 409 the page shows as "restarting the updater". */
export const UPDATER_RESTARTING_TITLE = 'Updater restarting';
/** The title of a 422 the updater sends when a signed release does not check out. */
export const RELEASE_REFUSED_TITLE = 'Release refused';

export async function callUpdater<T>(base: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<CallResult<T>> {
  const text = body === undefined ? '' : JSON.stringify(body);
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...signRequest(appSecret(), method, path, text), ...(text ? { 'content-type': 'application/json' } : {}) },
      ...(text ? { body: text } : {}),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string; selfReplace?: unknown; check?: string; field?: unknown };
    if (!res.ok) {
      const error = json.error ?? `the updater answered ${res.status}`;
      if (res.status === 409 && json.selfReplace) return { ok: false, status: 409, error, restarting: true };
      return { ok: false, status: res.status, error, ...(json.check ? { check: json.check } : {}), ...(typeof json.field === 'string' ? { field: json.field } : {}) };
    }
    return { ok: true, status: res.status, body: json };
  } catch (err) {
    return { ok: false, status: 502, error: `the updater does not answer at ${base} (${(err as Error).message})` };
  }
}

/**
 * A run that succeeded, with the app now on its target, needs no Done: the
 * view marks it settled for every browser. Failed, rolled back or cut off
 * runs, and a success the app does not run (yet), stay until dismissed.
 */
export function runSettled(run: UpdateRun | null | undefined, appVersion: string): boolean {
  return !!run && run.status === 'succeeded' && run.target === appVersion;
}

export function requireOwner(request: FastifyRequest) {
  if (!request.user) throw new ApiError(401, 'Unauthorized', 'Authentication required');
  if (request.user.role !== 'owner') throw new ApiError(403, 'Forbidden', 'Only the owner can update tagave');
  return request.user;
}

export async function createUpdaterRoutes(fastify: FastifyInstance) {
  fastify.get('/updater', async (request: FastifyRequest, reply: FastifyReply) => {
    requireOwner(request);
    const base = updaterUrl();
    if (!base) return reply.send({ installed: false, reachable: false, error: null, updater: null } satisfies UpdaterView);
    const res = await callUpdater<UpdaterStatus>(base, 'GET', '/v1/status');
    return reply.send((res.ok
      ? { installed: true, reachable: true, error: null, updater: res.body, runSettled: runSettled(res.body.run, readBuildInfo().version) }
      : { installed: true, reachable: false, error: res.error, updater: null }) satisfies UpdaterView);
  });

  fastify.post('/updater/update', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireOwner(request);
    const parsed = startUpdateSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Bad Request', parsed.error.issues[0]?.message ?? 'Invalid body');
    const base = updaterUrl();
    if (!base) throw new ApiError(409, 'Conflict', 'The updater is not installed on this server');
    await requireFreshStepUp(request);
    // The signed manifest of the target: the updater checks it before it uses anything.
    let files: { manifest: string; signature: string };
    try {
      files = await fetchReleaseFiles(parsed.data.version);
    } catch (err) {
      throw new ApiError(502, 'Bad Gateway', `The signed manifest of ${parsed.data.version} could not be downloaded: ${(err as Error).message}. Nothing was changed.`);
    }
    const res = await callUpdater<{ run: UpdateRun }>(base, 'POST', '/v1/update', { version: parsed.data.version, ...files });
    if (!res.ok && res.status === 422) throw new ApiError(422, RELEASE_REFUSED_TITLE, res.error);
    if (!res.ok) throwRefusal(res);
    request.log.info({ event: 'update.started', userId: user.id, version: parsed.data.version, runId: res.body.run.id }, 'in-app update started');
    return reply.status(202).send(res.body);
  });

  fastify.post('/updater/repair', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireOwner(request);
    const base = updaterUrl();
    if (!base) throw new ApiError(409, 'Conflict', 'The updater is not installed on this server');
    const res = await callUpdater<{ run: RepairRun }>(base, 'POST', '/v1/repair');
    if (!res.ok) throwRefusal(res);
    await recordRepairStart(getAuthHandle().sql, user.id);
    request.log.info({ event: 'updater.repair.start', userId: user.id, runId: res.body.run.id }, 'repair started');
    return reply.status(202).send(res.body);
  });
}

/** The updater said no: restarting itself, busy (409), a bad body (400), or it did not answer (502). */
function throwRefusal(res: Extract<CallResult<unknown>, { ok: false }>): never {
  if (res.restarting) throw new ApiError(409, UPDATER_RESTARTING_TITLE, res.error);
  throw new ApiError(res.status === 409 || res.status === 400 ? res.status : 502, res.status === 409 ? 'Conflict' : 'Bad Gateway', res.error);
}

/**
 * The internal routes answer only a direct call from the private network (the
 * updater sidecar): a request that came through a proxy, or from a public
 * address, gets the normal 404 before any signature is looked at.
 */
export function refuseNonPrivate(request: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void): void {
  if (hasProxyHeaders(request.headers) || !isPrivateClientAddress(request.ip)) {
    void reply.status(404).send({ status: 404, title: 'Not Found', detail: `Route ${request.method}:${request.url} not found` });
    return;
  }
  done();
}

let verifier: SignatureVerifier | null = null;

function verifyUpdater(request: FastifyRequest, method: 'GET' | 'POST', body: string): void {
  if (!updaterUrl()) throw new ApiError(404, 'Not Found', 'The updater is not installed on this server');
  verifier ??= new SignatureVerifier(appSecret());
  const header = (n: string) => {
    const v = request.headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const auth = verifier.verify({ method, path: request.url, body, time: header(TIME_HEADER), signature: header(SIGNATURE_HEADER) });
  if (!auth.ok) throw new ApiError(401, 'Unauthorized', auth.reason);
}

/** Registered outside the signed-in routes: the updater signs instead of holding a session. */
export async function createUpdaterInternalRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', refuseNonPrivate);

  fastify.post('/internal/updater/repair', async (request: FastifyRequest) => {
    // the updater signs the JSON it sent; parsed and written again it is the same text
    verifyUpdater(request, 'POST', request.body === undefined ? '' : JSON.stringify(request.body));
    const end = parseRepairEnd(request.body);
    if (!end) throw new ApiError(400, 'Bad Request', 'status repaired, waiting, needs_you or failed, and a known cause or null');
    await recordRepairEnd(getAuthHandle().sql, end);
    request.log.info({ event: 'updater.repair', ...end }, 'repair settled');
    return { ok: true };
  });

  fastify.get('/internal/updater/versions', { logLevel: 'warn' }, async (request: FastifyRequest, reply: FastifyReply) => {
    verifyUpdater(request, 'GET', '');
    const workers = await liveWorkers();
    return reply.send({
      app: readBuildInfo().version,
      workers: workers.map((w) => ({ workerId: w.workerId, version: w.version, lastSeenAt: w.lastSeenAt })),
    });
  });
}
