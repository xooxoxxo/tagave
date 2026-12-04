/**
 * The default gateways this process routes through, read from /proc. In a
 * Docker container that is Docker's gateway: Docker Desktop, rootless Docker
 * and IPv6 port mappings hand every outside client to the app from that
 * address, so a request from it cannot be told apart from one from the
 * internet. Setup then asks for the code.
 */
import { readFileSync } from 'node:fs';

/** IPv4 gateways of default routes in /proc/net/route (little-endian hex). */
export function parseIpv4DefaultGateways(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8) continue;
    const [, dest, gw, , , , , mask] = f;
    if (dest !== '00000000' || mask !== '00000000' || !gw || !/^[0-9a-f]{8}$/i.test(gw) || gw === '00000000') continue;
    const n = Number.parseInt(gw, 16);
    out.push([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.'));
  }
  return out;
}

/** IPv6 next hops of default routes (::/0) in /proc/net/ipv6_route. */
export function parseIpv6DefaultGateways(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10) continue;
    const [dest, prefix, , , hop] = f;
    if (!/^0{32}$/.test(dest!) || prefix !== '00' || !hop || !/^[0-9a-f]{32}$/i.test(hop) || /^0{32}$/.test(hop)) continue;
    out.push(hop.toLowerCase().match(/.{4}/g)!.join(':'));
  }
  return out;
}

/**
 * The default gateways, or null when they cannot be read (no /proc/net/route:
 * not Linux, or a locked-down container). A missing ipv6_route only means
 * IPv6 is off, so no IPv6 client can arrive.
 */
export function readDefaultGateways(read: (path: string) => string = (p) => readFileSync(p, 'utf8')): string[] | null {
  let v4: string;
  try {
    v4 = read('/proc/net/route');
  } catch {
    return null;
  }
  let v6 = '';
  try {
    v6 = read('/proc/net/ipv6_route');
  } catch {
    // IPv6 is off
  }
  return [...parseIpv4DefaultGateways(v4), ...parseIpv6DefaultGateways(v6)];
}

let cached: string[] | null | undefined;

/** readDefaultGateways, read once per process. */
export function defaultGateways(): string[] | null {
  if (cached === undefined) cached = readDefaultGateways();
  return cached;
}
