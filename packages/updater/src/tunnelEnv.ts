/**
 * The install's .env for the Cloudflare Tunnel, as `install-tagave.sh
 * enable-tunnel` and `disable-tunnel` write it. Pure text in, text out: the
 * tunnel run (tunnel.ts) reads, backs up and writes the file.
 *
 * testdata/tunnel-parity.json holds what enable-tunnel wrote in
 * scripts/test-installer.sh; both test suites check against it, so the two
 * stay in step.
 *
 * The address and token rules are copies of @tagave/shared/tunnel (kept here
 * so the image needs no runtime packages); tunnelEnv.test.ts compares them.
 */
import { envGet, envSet } from './envFile.js';

/** The settings enable-tunnel writes (TAGAVE_PRE_TUNNEL_URL is the updater's own). */
export const TUNNEL_KEYS = [
  'COMPOSE_PROFILES',
  'PUBLIC_URL',
  'ALLOWED_ORIGINS',
  'TAGAVE_TUNNEL_URL',
  'TAGAVE_TUNNEL_USER',
  'TAGAVE_PLAYER_BIND',
  'ALLOW_INSECURE_HTTP',
] as const;

/** Where the app reaches cloudflared's metrics (TUNNEL_URL in install-tagave.sh). */
export const TUNNEL_URL = 'http://tunnel:2000';

/** Same rule as @tagave/shared TUNNEL_ADDRESS_RE. */
export const TUNNEL_ADDRESS_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/;
/** Same rule as @tagave/shared TUNNEL_TOKEN_RE. */
export const TUNNEL_TOKEN_RE = /^[A-Za-z0-9+/=_-]{20,}$/;
/** The address to go back to when the tunnel turns off: http or https, no path (@tagave/shared tunnelDisableSchema). */
export const TUNNEL_BACK_ADDRESS_RE = /^https?:\/\/[a-z0-9.-]+(:[0-9]+)?$/;

/** Same as @tagave/shared normalizeTunnelAddress: trimmed, lower case, no trailing slashes. */
export function normalizeTunnelAddress(raw: string): string {
  return raw.trim().toLowerCase().replace(/\/+$/, '');
}

/** Same as @tagave/shared tunnelTokenFrom: the last word of the pasted text, carriage returns removed. */
export function tunnelTokenFrom(raw: string): string {
  const words = raw.replace(/\r/g, '').trim().split(/\s+/);
  return words[words.length - 1] ?? '';
}

/**
 * merge_origins EXCLUDE LIST... in install-tagave.sh: the origins of the
 * comma-separated lists, once each and in order, lower case, without
 * surrounding space, trailing slashes, empty entries or `exclude`.
 */
export function mergeOrigins(exclude: string, ...lists: string[]): string {
  const ex = exclude.replace(/\/$/, '').toLowerCase();
  const seen = new Set<string>();
  for (const raw of lists.join('\n').split(/[,\n]/)) {
    const origin = raw.toLowerCase().trim().replace(/\/+$/, '');
    if (origin === '' || origin === ex) continue;
    seen.add(origin);
  }
  return [...seen].join(',');
}

/** COMPOSE_PROFILES in `env` lists `profile` (each entry trimmed). The one copy: tunnelBase.ts re-exports it. */
export function hasProfile(env: string, profile: string): boolean {
  return (envGet(env, 'COMPOSE_PROFILES') ?? '').split(',').map((p) => p.trim()).includes(profile);
}

function withTunnelProfile(env: string): string {
  if (hasProfile(env, 'tunnel')) return env;
  const profiles = envGet(env, 'COMPOSE_PROFILES') ?? '';
  return envSet(env, 'COMPOSE_PROFILES', profiles ? `${profiles},tunnel` : 'tunnel');
}

/** PUBLIC_URL as enable-tunnel compares it: lower case, one trailing slash dropped. */
function currentUrl(env: string): string {
  return (envGet(env, 'PUBLIC_URL') ?? '').toLowerCase().replace(/\/$/, '');
}

/**
 * Everything enable-tunnel writes, as `enable-tunnel --yes` would for
 * `publicUrl`: the profile once, the new PUBLIC_URL (an old https one stays
 * in ALLOWED_ORIGINS for password sign-in, an old http one leaves it), the
 * tunnel URL and user, the player's port on this computer only unless
 * `playerLocalOnly` is false (then as --keep-player-port), no first-account
 * setup over plain http. When the tunnel was off, the old address
 * becomes TAGAVE_PRE_TUNNEL_URL: turning the tunnel off goes back to it.
 */
export function tunnelOnEnv(env: string, o: { publicUrl: string; tunnelUser: string; playerLocalOnly: boolean }): string {
  const publicUrl = normalizeTunnelAddress(o.publicUrl);
  if (!TUNNEL_ADDRESS_RE.test(publicUrl)) throw new Error('the tunnel address must be https with no path');
  const oldUrl = currentUrl(env);
  let keepOld = '';
  let dropOld = '';
  if (oldUrl !== '' && oldUrl !== publicUrl) {
    if (oldUrl.startsWith('https://')) keepOld = oldUrl;
    else dropOld = oldUrl;
  }
  const origins = mergeOrigins(publicUrl, mergeOrigins(dropOld, envGet(env, 'ALLOWED_ORIGINS') ?? ''), keepOld);

  let bind = envGet(env, 'TAGAVE_PLAYER_BIND') ?? '127.0.0.1';
  if (o.playerLocalOnly) bind = '127.0.0.1';
  else if (bind === '127.0.0.1' || bind === 'localhost' || bind === '::1') bind = '';

  let out = withTunnelProfile(env);
  out = envSet(out, 'PUBLIC_URL', publicUrl);
  out = envSet(out, 'ALLOWED_ORIGINS', origins);
  out = envSet(out, 'TAGAVE_TUNNEL_URL', TUNNEL_URL);
  out = envSet(out, 'TAGAVE_TUNNEL_USER', o.tunnelUser);
  out = envSet(out, 'TAGAVE_PLAYER_BIND', bind);
  out = envSet(out, 'ALLOW_INSECURE_HTTP', 'false');
  // Only when the tunnel was off, replacing any older value: with it on (the
  // installer's enable-tunnel never writes this key) PUBLIC_URL is a tunnel address.
  if (!hasProfile(env, 'tunnel') && oldUrl !== '' && oldUrl !== publicUrl) {
    out = envSet(out, 'TAGAVE_PRE_TUNNEL_URL', oldUrl);
  }
  return out;
}

/**
 * Only what cloudflared needs to start beside the app as it is: the profile,
 * the tunnel URL and the user it runs as. The app's address changes later
 * (tunnelOnEnv), once the tunnel is connected.
 */
export function tunnelConnectEnv(env: string, tunnelUser: string): string {
  let out = withTunnelProfile(env);
  out = envSet(out, 'TAGAVE_TUNNEL_URL', TUNNEL_URL);
  return envSet(out, 'TAGAVE_TUNNEL_USER', tunnelUser);
}

/**
 * Turn off's first stage: the app back at `publicUrl` while cloudflared keeps
 * running (the profile and TAGAVE_TUNNEL_URL stay). The tunnel's address
 * (PUBLIC_URL until now) leaves ALLOWED_ORIGINS, so a retired address is no
 * longer trusted; other origins stay.
 */
export function tunnelSwitchBackEnv(env: string, publicUrl: string): string {
  const back = normalizeTunnelAddress(publicUrl);
  if (!TUNNEL_BACK_ADDRESS_RE.test(back)) throw new Error('the address to go back to must be http or https with no path');
  const tunnelUrl = currentUrl(env);
  const out = envSet(env, 'PUBLIC_URL', back);
  return envSet(out, 'ALLOWED_ORIGINS', mergeOrigins(back, mergeOrigins(tunnelUrl, envGet(env, 'ALLOWED_ORIGINS') ?? '')));
}

/**
 * Turn off's second stage, once cloudflared is gone: the profile out and
 * TAGAVE_TUNNEL_URL cleared (as disable-tunnel does), so the app stops
 * checking a tunnel that is gone. Nothing else changes.
 */
export function tunnelStopEnv(env: string): string {
  const profiles = (envGet(env, 'COMPOSE_PROFILES') ?? '').split(',').filter((p) => p !== 'tunnel').join(',');
  return envSet(envSet(env, 'COMPOSE_PROFILES', profiles), 'TAGAVE_TUNNEL_URL', '');
}

/**
 * The tunnel off in one go: the app back at `publicUrl` with the tunnel's
 * address dropped from ALLOWED_ORIGINS (tunnelSwitchBackEnv), then the
 * profile out and TAGAVE_TUNNEL_URL cleared (tunnelStopEnv). Every other
 * setting (player bind, tunnel user, ALLOW_INSECURE_HTTP) stays.
 * disable-tunnel in install-tagave.sh leaves PUBLIC_URL and ALLOWED_ORIGINS as
 * they are.
 */
export function tunnelOffEnv(env: string, publicUrl: string): string {
  return tunnelStopEnv(tunnelSwitchBackEnv(env, publicUrl));
}
