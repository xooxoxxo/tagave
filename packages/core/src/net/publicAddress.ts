import { BlockList, isIP } from 'node:net';

/**
 * Any of these means a proxy handled the request. More headers here only make
 * more requests count as proxied, which is the safe side: setup then asks for
 * the code, and the updater's internal routes answer 404.
 */
export const PROXY_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'cf-connecting-ip',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
] as const;

const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT, Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
];

const PRIVATE_V6: Array<[string, number]> = [
  ['::1', 128],
  ['::', 128],
  ['fc00::', 7], // unique local, includes Tailscale fd7a:115c:a1e0::/48
  ['fe80::', 10],
];

const privateRanges = new BlockList();
for (const [net, prefix] of PRIVATE_V4) privateRanges.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of PRIVATE_V6) privateRanges.addSubnet(net, prefix, 'ipv6');

const PRIVATE_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal', '.ts.net', '.localhost'];

/** True for loopback, LAN, link-local, CGNAT/Tailscale and unique-local addresses. */
export function isPrivateClientAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  const address = mapped ? mapped[1]! : ip;
  const family = isIP(address);
  if (family === 0) return false;
  return privateRanges.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** Takes a host name or IP without the port. True only for a name or IP reachable from the public internet. */
export function isPublicHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (!h) return false;
  if (isIP(h) !== 0) return !isPrivateClientAddress(h);
  if (!h.includes('.')) return false;
  return !PRIVATE_SUFFIXES.some((s) => h.endsWith(s));
}

export function hasProxyHeaders(headers: Record<string, string | string[] | undefined>): boolean {
  return PROXY_HEADERS.some((name) => headers[name] !== undefined);
}
