/**
 * Settings › Remote access (owner only): a Cloudflare Tunnel, turned on and
 * off by the updater as a run (packages/updater/src/tunnel.ts, tunnelOff.ts).
 *
 *   GET  /api/v1/tunnel           the updater's view of the tunnel, the connection
 *                                 (the doctor's Tunnel check) and who a new address affects
 *   POST /api/v1/tunnel/enable    owner + step-up re-proved in this session (R5) + a way to
 *                                 sign in and re-verify at the new address (R2): { publicUrl, token?, playerLocalOnly? } (202);
 *                                 an updater without the release manifest gets it first, as
 *                                 Settings › Modules hands it over (cloudflared is pinned there)
 *   POST /api/v1/tunnel/disable   the same checks: { publicUrl, deleteToken } (202)
 *   POST /api/v1/tunnel/confirm   owner, a new browser sign-in at the return address (R3): { runId } (200)
 *
 * The token passes through to the updater and nowhere else: the request log
 * carries no body (lib/logRedact.ts requestSerializer), the route logs no
 * body field but the address, and every refusal is built from field names
 * and fixed text, never from what was sent.
 *
 * Without the updater the view comes from the environment (`updater:
 * false`) and the page shows the installer's commands. An updater that
 * answers 404 at /v1/tunnel is too old (`'old'`); one that does not answer
 * is `'unreachable'` (R11).
 */
import { lookup } from 'node:dns/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { passkeysCanWork, readOidcSettingsView, stepUpMethods } from '@tagave/auth';
import { checkTunnel } from '@tagave/doctor';
import {
  tunnelConfirmSchema, tunnelDisableSchema, tunnelEnableSchema,
  type TunnelConnection, type TunnelRun, type TunnelView, type UpdaterModules, type UpdaterTunnel,
} from '@tagave/shared';
import type { ZodError } from 'zod';
import { ApiError } from '../../middleware/errorHandler.js';
import { getAuthHandle } from '../../middleware/auth.js';
import { RELEASE_REFUSED_TITLE, UPDATER_RESTARTING_TITLE, callUpdater, requireOwner, updaterUrl, type CallResult } from './updater.js';
import { requireReprovedStepUp } from './stepUp.js';
import { bringRelease } from './modules.js';
import { backendFor } from '../../lib/player.js';

// Owner only: requireOwner below. With the permission layer these are
// 'GET /api/v1/tunnel' and 'POST /api/v1/tunnel/:action' → system.manage.

const SIGN_IN_GUARD_TITLE = 'Add a password first';
const STEP_UP_GUARD_TITLE = 'Add an authenticator app first';
const OLD_UPDATER = 'the updater here is older than the tunnel; update tagave first';
const NO_UPDATER = 'The updater is not installed on this server; run ./install-tagave.sh enable-tunnel or disable-tunnel in the install folder';

/** A 400 that names the field and says what it needs; never quotes what was sent. */
function badField(reply: FastifyReply, err: ZodError) {
  const issue = err.issues[0];
  const field = typeof issue?.path[0] === 'string' ? issue.path[0] : undefined;
  return reply.status(400).send({
    title: 'Bad Request',
    status: 400,
    detail: issue?.code === 'custom' || issue?.code === 'invalid_format' ? issue.message : `${field ?? 'body'} is missing or not valid`,
    ...(field ? { field } : {}),
  });
}

/** A host `new URL` refuses, or one with an empty label ("https://..", "a..b"): the regexes let these through. */
function badHost(raw: string): boolean {
  try {
    return new URL(raw).hostname.split('.').some((label) => label === '');
  } catch {
    return true;
  }
}

/** The updater has no signed manifest of the running release (it pins cloudflared): bring it, as Settings › Modules does. */
async function handOverRelease(base: string): Promise<void> {
  const status = await callUpdater<UpdaterModules>(base, 'GET', '/v1/modules');
  if (!status.ok || status.body.verified) return;
  const brought = await bringRelease(base, status.body);
  if (typeof brought === 'string') throw new ApiError(422, RELEASE_REFUSED_TITLE, `${brought.replace(/[.\s]+$/, '')}. Nothing was changed.`);
}

/** The updater said no: restarting itself, busy (409), a bad field (400, its field passed on), no signed release (422), too old (404), or no answer (502). */
function refusal(reply: FastifyReply, res: Extract<CallResult<unknown>, { ok: false }>) {
  if (res.restarting) throw new ApiError(409, UPDATER_RESTARTING_TITLE, res.error);
  if (res.status === 400) return reply.status(400).send({ title: 'Bad Request', status: 400, detail: res.error, ...(res.field ? { field: res.field } : {}) });
  if (res.status === 409) throw new ApiError(409, 'Conflict', res.error);
  if (res.status === 422) throw new ApiError(422, RELEASE_REFUSED_TITLE, res.error);
  if (res.status === 404) throw new ApiError(409, 'Conflict', OLD_UPDATER);
  throw new ApiError(502, 'Bad Gateway', res.error);
}

/** Active people other than `selfId` with no password, and everyone with a phone password on the bundled player (the gateway serves no other). */
async function people(selfId: string): Promise<Pick<TunnelView, 'passkeyOnlyPeople' | 'oidcOnlyPeople' | 'phonePeople'>> {
  const player = backendFor({});
  const playerKey = player?.managed === 'bundled' ? player.key : null;
  const [row] = await getAuthHandle().sql<Array<{ passkey_only: number; oidc_only: number; phone: number }>>`
    with others as (
      select exists (select 1 from auth_accounts a where a.user_id = u.id and a.provider_id = 'credential' and a.password is not null) as password,
             exists (select 1 from auth_accounts a where a.user_id = u.id and a.provider_id = 'oidc') as oidc,
             exists (select 1 from auth_passkeys p where p.user_id = u.id) as passkey
        from users u
       where u.disabled_at is null and u.removed_at is null and u.id <> ${selfId}
    )
    select (select count(*)::int from others where not password and not oidc and passkey) as passkey_only,
           (select count(*)::int from others where not password and oidc) as oidc_only,
           (select count(distinct pu.user_id)::int
              from player_users pu join users u on u.id = pu.user_id
             where pu.server_key = ${playerKey} and pu.phone_password and pu.state = 'active' and u.disabled_at is null and u.removed_at is null) as phone`;
  return { passkeyOnlyPeople: row?.passkey_only ?? 0, oidcOnlyPeople: row?.oidc_only ?? 0, phonePeople: row?.phone ?? 0 };
}

async function connection(): Promise<{ connection: TunnelConnection; connectionDetail: string | null }> {
  const check = await checkTunnel(process.env, fetch);
  if (check.status === 'pass') return { connection: 'connected', connectionDetail: check.detail };
  if (check.status === 'fail') return { connection: 'not_connected', connectionDetail: check.detail };
  return { connection: 'off', connectionDetail: null };
}

/**
 * R2: moving to another address (origin) must leave the owner a way to sign
 * in and a way to re-verify there. Passkeys keep working only while the host
 * name stays and the address is https or localhost; the login service may
 * refuse the new callback, so it never counts. Re-verifying follows
 * stepUpMethods: a password alone is no method for an account with a passkey.
 */
async function signInGuard(userId: string, target: string): Promise<void> {
  const { sql, env } = getAuthHandle();
  const to = new URL(target);
  if (to.origin === env.publicUrl.origin) return;
  const current = env.publicUrl.hostname;
  const [row] = await sql<Array<{ password: boolean; passkey: boolean; oidc: boolean }>>`
    select exists (select 1 from auth_accounts where user_id = ${userId} and provider_id = 'credential' and password is not null) as password,
           exists (select 1 from auth_passkeys where user_id = ${userId} and (rp_id is null or rp_id = ${current})) as passkey,
           exists (select 1 from auth_accounts where user_id = ${userId} and provider_id = 'oidc') as oidc`;
  const sameHost = to.hostname === current;
  const passkeyWorks = Boolean(row?.passkey) && sameHost && passkeysCanWork({ origin: to.origin, hostname: to.hostname, secure: to.protocol === 'https:' });
  if (!row?.password && !passkeyWorks) {
    throw new ApiError(409, SIGN_IN_GUARD_TITLE,
      row?.passkey ? (sameHost ? `Passkeys do not work at ${target}: it is plain http.` : `Your passkeys only work at ${current}.`)
      : row?.oidc ? `The login service may refuse ${target}.`
      : 'You have no password.');
  }
  if ((await stepUpMethods(sql, userId, passkeyWorks)).length === 0) {
    throw new ApiError(409, STEP_UP_GUARD_TITLE, `Your passkeys do not work at ${target}, and an account with a passkey cannot confirm with its password.`);
  }
}

/**
 * A browser signed in after `since`: the session itself is newer (a
 * re-verification does not count), and it came by cookie, not as a bearer
 * token. A session kind that is no browser (a terminal) belongs here too.
 */
async function newBrowserSignIn(request: FastifyRequest, since: string): Promise<boolean> {
  if (!request.sessionId || /^bearer\b/i.test(request.headers.authorization ?? '')) return false;
  const [row] = await getAuthHandle().sql<Array<{ created_at: Date }>>`select created_at from auth_sessions where id = ${request.sessionId}`;
  return row !== undefined && new Date(row.created_at).getTime() > Date.parse(since);
}

function originOf(raw: string): string | null {
  try {
    return new URL(raw.trim().toLowerCase()).origin;
  } catch {
    return null;
  }
}

/** An IP address as one spelling: lower case, no zone, an IPv4-mapped IPv6 one as IPv4. */
const ip = (raw: string) => raw.toLowerCase().replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/, '');

/**
 * The request came from cloudflared itself: its socket peer (never a
 * forwarded address) is the compose service `tunnel`. No such name: no
 * cloudflared runs. Throws a 502, which the page tries again, when Docker's
 * DNS does not say.
 */
async function throughTunnel(request: FastifyRequest, addresses: TunnelAddresses): Promise<boolean> {
  try {
    const peer = ip(request.socket.remoteAddress ?? '');
    return (await addresses()).some((a) => ip(a) === peer);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') return false;
    throw new ApiError(502, 'Bad Gateway', `Could not check how this page reached tagave (${code ?? 'no answer'})`);
  }
}

type TunnelAddresses = () => Promise<string[]>;
const composeTunnel: TunnelAddresses = async () => (await lookup('tunnel', { all: true })).map((a) => a.address);

/** `tunnelAddresses`: the addresses of cloudflared's container (tests). */
export async function createTunnelRoutes(fastify: FastifyInstance, { tunnelAddresses = composeTunnel }: { tunnelAddresses?: TunnelAddresses } = {}) {
  fastify.get('/tunnel', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = requireOwner(request);
    const base = updaterUrl();
    const [state, conn, who, oidcView] = await Promise.all([
      base ? callUpdater<UpdaterTunnel>(base, 'GET', '/v1/tunnel') : Promise.resolve(null),
      connection(),
      people(user.id),
      readOidcSettingsView(getAuthHandle().sql),
    ]);
    const shared = { ...conn, ...who, oidc: oidcView !== null, openJoining: Boolean(oidcView?.enabled && oidcView.joinEnabled), joinGroup: oidcView?.joinGroup || null };
    if (state?.ok) return reply.send({ ...state.body, updater: true, ...shared, problem: null } satisfies TunnelView);
    // R2/R12: no (usable) updater: what the app's own environment says.
    const fromEnv = { on: Boolean(process.env['TAGAVE_TUNNEL_URL']?.trim()), publicUrl: process.env['PUBLIC_URL']?.trim() || null };
    if (!state) return reply.send({ ...fromEnv, updater: false, ...shared, problem: null } satisfies TunnelView);
    const old = state.status === 404;
    return reply.send({ ...fromEnv, updater: old ? 'old' : 'unreachable', ...shared, problem: old ? OLD_UPDATER : state.error } satisfies TunnelView);
  });

  fastify.post<{ Params: { action: string } }>('/tunnel/:action', async (request, reply) => {
    const user = requireOwner(request);
    const { action } = request.params;
    if (action === 'confirm') return confirm(request, reply, tunnelAddresses);
    if (action !== 'enable' && action !== 'disable') throw new ApiError(404, 'Not Found', 'No such tunnel action');

    const parsed = action === 'enable' ? tunnelEnableSchema.safeParse(request.body ?? {}) : tunnelDisableSchema.safeParse(request.body ?? {});
    if (!parsed.success) return badField(reply, parsed.error);
    if (badHost(parsed.data.publicUrl)) {
      return reply.status(400).send({ title: 'Bad Request', status: 400, detail: 'That address has no valid host name or port', field: 'publicUrl' });
    }
    if (action === 'disable' && originOf(parsed.data.publicUrl) === getAuthHandle().env.publicUrl.origin) {
      // The tunnel's address, or the return address of a turn-off whose stop failed.
      return reply.status(400).send({ title: 'Bad Request', status: 400, detail: 'tagave already uses that address. If it goes through the tunnel, use one that works without it, like http://192.168.1.10:3100. If not, run ./install-tagave.sh disable-tunnel in the install folder', field: 'publicUrl' });
    }
    const base = updaterUrl();
    if (!base) throw new ApiError(409, 'Conflict', NO_UPDATER);
    await requireReprovedStepUp(request);
    await signInGuard(user.id, parsed.data.publicUrl);
    if (action === 'enable') await handOverRelease(base);

    // Only the checked fields go on; a token left out is left out (the updater keeps the saved one).
    const res = await callUpdater<{ run: TunnelRun }>(base, 'POST', `/v1/tunnel/${action}`, parsed.data);
    if (!res.ok) return refusal(reply, res);
    request.log.info({
      event: `tunnel.${action}`, userId: user.id, runId: res.body.run.id, publicUrl: parsed.data.publicUrl,
      ...('token' in parsed.data ? { newToken: parsed.data.token !== undefined } : {}),
    }, `tunnel ${action} started`);
    return reply.status(202).send(res.body);
  });
}

/**
 * R3: the owner signed in at the return address. Only a page there confirms
 * (its Origin header; no guess from the host), with a browser sign-in made
 * after the switch: that is the proof the address works. A return address
 * that itself goes through the tunnel proves nothing: refused. No step-up,
 * since the sign-in was just made.
 */
async function confirm(request: FastifyRequest, reply: FastifyReply, tunnelAddresses: TunnelAddresses) {
  const user = requireOwner(request);
  const parsed = tunnelConfirmSchema.safeParse(request.body ?? {});
  if (!parsed.success) return badField(reply, parsed.error);
  const base = updaterUrl();
  if (!base) throw new ApiError(409, 'Conflict', NO_UPDATER);
  const state = await callUpdater<UpdaterTunnel>(base, 'GET', '/v1/tunnel');
  if (!state.ok) return refusal(reply, state);
  const run = state.body.run;
  if (!run || run.id !== parsed.data.runId || run.action !== 'disable') throw new ApiError(409, 'Conflict', 'That run is not waiting for a sign-in');
  const switched = run.steps.find((s) => s.id === 'switch')?.finishedAt;
  if (!switched) throw new ApiError(409, 'Conflict', 'That run is not waiting for a sign-in');
  const from = originOf(request.headers.origin ?? '');
  const signInAgain = new ApiError(403, 'Sign in again', `Sign in again at ${run.publicUrl}`);
  if (from === null || from !== originOf(run.publicUrl)) throw signInAgain;
  if (await throughTunnel(request, tunnelAddresses)) {
    throw new ApiError(403, 'Forbidden', `${run.publicUrl} goes through the tunnel you are turning off. Use an address that works without it.`);
  }
  if (!(await newBrowserSignIn(request, switched))) throw signInAgain;
  const res = await callUpdater<{ run: TunnelRun }>(base, 'POST', '/v1/tunnel/confirm', { runId: run.id });
  if (!res.ok) return refusal(reply, res);
  request.log.info({ event: 'tunnel.confirm', userId: user.id, runId: run.id }, 'tunnel turn-off confirmed');
  return reply.send(res.body);
}
