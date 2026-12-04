/**
 * Checks for an install reachable from the internet: they run only when
 * PUBLIC_URL names a public host, and skip otherwise.
 */
import type postgres from 'postgres';
import { isPublicHost } from '@tagave/core/net';
import type { Check } from './checks.js';

const TUNNEL_TIMEOUT_MS = 2000;

function publicUrl(env: NodeJS.ProcessEnv): URL | null {
  const raw = env['PUBLIC_URL']?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return isPublicHost(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

function result(id: string, title: string, start: number) {
  return (status: Check['status'], detail: string): Check => ({ id, title, status, detail, durationMs: Date.now() - start });
}

export function checkPublicHttps(env: NodeJS.ProcessEnv = process.env): Check {
  const done = result('publicHttps', 'Public address https', Date.now());
  const url = publicUrl(env);
  if (!url) return done('skip', 'PUBLIC_URL is not a public address');
  return url.protocol === 'https:'
    ? done('pass', url.origin)
    : done('fail', `${url.host} is a public address over http`);
}

export async function checkSecondFactor(sql: postgres.Sql, env: NodeJS.ProcessEnv = process.env): Promise<Check> {
  const done = result('secondFactor', 'Second sign-in step', Date.now());
  const url = publicUrl(env);
  if (!url) return done('skip', 'PUBLIC_URL is not a public address');
  // An authenticator app guards every sign-in. A passkey guards only its own:
  // Better Auth still signs a password in without a second step, so it counts
  // only on an account with no password. It works only on the RP ID it was
  // made for (checkPublicUrl warns about the others): one made for an earlier
  // host is no second step here. A passkey with no recorded RP ID is counted,
  // as checkPublicUrl does.
  const rpId = url.hostname;
  try {
    const rows = await sql<Array<{ n: number }>>`
      select count(*)::int as n
        from users u
       where u.role in ('owner', 'editor') and u.disabled_at is null and u.removed_at is null
         and not (u.two_factor_enabled and exists (select 1 from auth_two_factors t where t.user_id = u.id and t.verified is not false))
         and (exists (select 1 from auth_accounts a where a.user_id = u.id and a.provider_id = 'credential' and a.password is not null)
              or not exists (select 1 from auth_passkeys p where p.user_id = u.id and (p.rp_id is null or p.rp_id = ${rpId})))`;
    const n = rows[0]?.n ?? 0;
    if (n === 0) return done('pass', 'Every owner and editor has one');
    return done('warn', `${n} ${n === 1 ? 'owner or editor' : 'owners or editors'} can sign in without a second step`);
  } catch (err) {
    return done('warn', `Could not read accounts: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The bundled player is on when the app is told where it is (the signal Settings › Modules uses too). */
export function checkPlayerBind(env: NodeJS.ProcessEnv = process.env): Check {
  const done = result('playerBind', 'Player port', Date.now());
  if (!publicUrl(env)) return done('skip', 'PUBLIC_URL is not a public address');
  if (!env['TAGAVE_PLAYER_URL']?.trim()) return done('skip', 'No bundled player');
  const bind = env['TAGAVE_PLAYER_BIND']?.trim() || '0.0.0.0';
  const port = env['TAGAVE_PLAYER_PORT']?.trim() || '4533';
  return bind === '127.0.0.1' || bind === 'localhost' || bind === '::1'
    ? done('pass', `Listens on ${bind} only`)
    : done('warn', `Port ${port} listens on ${bind}`);
}

/** Offline (the health route, --offline): not asked, so a tunnel that is down adds no wait. */
export async function checkTunnel(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  opts: { offline?: boolean; offlineDetail?: string } = {},
): Promise<Check> {
  const done = result('tunnel', 'Tunnel', Date.now());
  const base = env['TAGAVE_TUNNEL_URL']?.trim();
  if (!publicUrl(env) || !base) return done('skip', 'No tunnel');
  if (opts.offline) return done('skip', opts.offlineDetail ?? 'Skipped (--offline)');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TUNNEL_TIMEOUT_MS);
  try {
    const res = await fetchImpl(new URL('/ready', base).toString(), { signal: ctrl.signal });
    return res.ok ? done('pass', 'Connected') : done('fail', `Not connected (${res.status})`);
  } catch {
    return done('fail', 'Not connected');
  } finally {
    clearTimeout(timer);
  }
}
