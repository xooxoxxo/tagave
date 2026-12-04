/**
 * When first-run setup asks for the setup code (the file helpers are in
 * @tagave/core/setup-code). Only a direct client on a private address, with
 * PUBLIC_URL on a private host, sets up without it: a proxied request may come
 * from anywhere, and a public PUBLIC_URL means the install is meant to be
 * reached from outside. A client arriving from the default gateway (Docker
 * Desktop, rootless Docker, IPv6 port mappings) may be anyone, so it needs the
 * code too, as does every non-loopback client when the gateway cannot be read.
 */
import os from 'node:os';
import { BlockList, isIP } from 'node:net';
import { defaultCacheDir } from '@tagave/core';
import { ensureSetupCode, formatSetupCode, readSetupCode } from '@tagave/core/setup-code';
import { hasProxyHeaders, isPrivateClientAddress, isPublicHost } from '@tagave/core/net';
import { defaultGateways } from './defaultGateway.js';

/** The plain address: no IPv4-mapped prefix, no IPv6 zone. */
function plainAddress(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped ? mapped[1]! : ip.replace(/%.*$/, '');
}

/** True when `ip` is one of `gateways`, or when the gateways are unknown (null). */
function mayBeGateway(ip: string, gateways: readonly string[] | null): boolean {
  const address = plainAddress(ip);
  const family = isIP(address);
  if (family === 4 ? address.startsWith('127.') : address === '::1') return false; // loopback is never the gateway
  if (gateways === null) return true;
  const list = new BlockList();
  for (const g of gateways) {
    const f = isIP(g);
    if (f !== 0) list.addAddress(g, f === 4 ? 'ipv4' : 'ipv6');
  }
  return family !== 0 && list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

let gatewayLookup: () => readonly string[] | null = defaultGateways;

/** Tests: replace how the default gateways are read (no argument restores /proc). */
export function setGatewayLookup(lookup?: () => readonly string[] | null): void {
  gatewayLookup = lookup ?? defaultGateways;
}

export function setupCodeRequired(
  req: { ip: string; headers: Record<string, string | string[] | undefined> },
  publicUrlHost: string,
  gateways: () => readonly string[] | null = () => gatewayLookup(),
): boolean {
  const direct =
    isPrivateClientAddress(plainAddress(req.ip)) &&
    !hasProxyHeaders(req.headers) &&
    !isPublicHost(publicUrlHost) &&
    !mayBeGateway(req.ip, gateways());
  return !direct;
}

/** CACHE_DIR, then ~/tagave-cache: where the setup code lives (the doctor resolves it the same way). */
export function setupCodeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['CACHE_DIR'] || defaultCacheDir(os.homedir());
}

/** The one log line that shows the code: at start, and when a lost code file is written again. */
export function setupCodeLogLine(code: string): string {
  return `Setup code: ${formatSetupCode(code)} (needed to create the owner unless tagave can tell you are on your network)`;
}

/**
 * Writes a new code when none is pending (the file was removed while the app
 * runs and no owner exists) and logs it, so a remote setup is not refused
 * until a restart.
 */
export async function ensurePendingSetupCode(cacheDir: string, log: { info: (msg: string) => void }): Promise<void> {
  if (await readSetupCode(cacheDir)) return;
  log.info(setupCodeLogLine(await ensureSetupCode(cacheDir)));
}
