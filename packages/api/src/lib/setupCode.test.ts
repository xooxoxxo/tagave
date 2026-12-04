import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupCodeRequired, setGatewayLookup } from './setupCode.js';
import { parseIpv4DefaultGateways, parseIpv6DefaultGateways, readDefaultGateways } from './defaultGateway.js';

const GW = ['172.18.0.1', 'fd00:dead:beef:0000:0000:0000:0000:0001'];
const gw = () => GW;

describe('setupCodeRequired', () => {
  beforeAll(() => setGatewayLookup(gw));
  afterAll(() => setGatewayLookup());

  it('is not required for a direct private client on a private PUBLIC_URL', () => {
    expect(setupCodeRequired({ ip: '10.0.0.5', headers: {} }, '192.168.1.10')).toBe(false);
  });

  it('is required for a client arriving from the default gateway (Docker hides its address)', () => {
    expect(setupCodeRequired({ ip: '172.18.0.1', headers: {} }, '192.168.1.10', gw)).toBe(true);
    expect(setupCodeRequired({ ip: '::ffff:172.18.0.1', headers: {} }, '192.168.1.10', gw)).toBe(true);
    expect(setupCodeRequired({ ip: 'fd00:dead:beef::1', headers: {} }, '192.168.1.10', gw)).toBe(true);
    expect(setupCodeRequired({ ip: '172.18.0.2', headers: {} }, '192.168.1.10', gw)).toBe(false);
  });

  it('is required for any non-loopback client when the gateway cannot be read', () => {
    expect(setupCodeRequired({ ip: '192.168.1.20', headers: {} }, '192.168.1.10', () => null)).toBe(true);
    expect(setupCodeRequired({ ip: '127.0.0.1', headers: {} }, '192.168.1.10', () => null)).toBe(false);
    expect(setupCodeRequired({ ip: '::1', headers: {} }, '192.168.1.10', () => null)).toBe(false);
  });

  it('is required when the request came through a proxy', () => {
    expect(setupCodeRequired({ ip: '10.0.0.5', headers: { 'x-forwarded-for': '203.0.113.7' } }, '192.168.1.10')).toBe(true);
  });

  it('is required when PUBLIC_URL is a public name, even from a private client', () => {
    expect(setupCodeRequired({ ip: '10.0.0.5', headers: {} }, 'music.example.com')).toBe(true);
  });

  it('is required for a public client', () => {
    expect(setupCodeRequired({ ip: '8.8.8.8', headers: {} }, 'nas.lan')).toBe(true);
  });
});

describe('default gateways', () => {
  const route = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
  ].join('\n');
  const route6 = [
    'fd00deadbeef00000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001 eth0',
    '00000000000000000000000000000000 00 00000000000000000000000000000000 00 fd00deadbeef00000000000000000001 00000400 00000001 00000000 00000003 eth0',
    '00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200 lo',
  ].join('\n');

  it('reads the IPv4 default gateway (little-endian hex)', () => {
    expect(parseIpv4DefaultGateways(route)).toEqual(['172.18.0.1']);
  });

  it('reads the IPv6 default next hop and skips the unreachable default on lo', () => {
    expect(parseIpv6DefaultGateways(route6)).toEqual(['fd00:dead:beef:0000:0000:0000:0000:0001']);
  });

  it('is null when /proc/net/route cannot be read, and IPv4-only without ipv6_route', () => {
    expect(readDefaultGateways(() => { throw new Error('ENOENT'); })).toBeNull();
    expect(readDefaultGateways((p) => { if (p.endsWith('ipv6_route')) throw new Error('ENOENT'); return route; })).toEqual(['172.18.0.1']);
    expect(readDefaultGateways((p) => (p.endsWith('ipv6_route') ? route6 : route))).toEqual(['172.18.0.1', 'fd00:dead:beef:0000:0000:0000:0000:0001']);
  });
});
