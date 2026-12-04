import { describe, expect, it } from 'vitest';
import { hasProxyHeaders, isPrivateClientAddress, isPublicHost } from './publicAddress.js';

describe('isPrivateClientAddress', () => {
  it.each(['127.0.0.1', '::1', '10.1.2.3', '172.20.0.5', '192.168.1.10', '100.101.102.103', 'fd7a:115c:a1e0::1', '::ffff:192.168.1.2', '169.254.1.1'])('%s is private', (ip) => {
    expect(isPrivateClientAddress(ip)).toBe(true);
  });
  it.each(['8.8.8.8', '203.0.113.7', '2001:db8::1', '172.32.0.1', '100.128.0.1'])('%s is public', (ip) => {
    expect(isPrivateClientAddress(ip)).toBe(false);
  });
});

describe('isPublicHost', () => {
  it.each(['music.example.com', 'tagave.duckdns.org', '203.0.113.7'])('%s is a public host', (h) => {
    expect(isPublicHost(h)).toBe(true);
  });
  it.each(['localhost', '192.168.1.10', 'nas.local', 'box.lan', 'x.home.arpa', 'svc.internal', 'nas.tail1234.ts.net', '[::1]', 'MUSIC.LAN'])('%s is not public', (h) => {
    expect(isPublicHost(h)).toBe(false);
  });
});

describe('hasProxyHeaders', () => {
  it('sees any proxy header', () => {
    expect(hasProxyHeaders({ 'x-forwarded-for': '1.2.3.4' })).toBe(true);
    expect(hasProxyHeaders({ forwarded: 'for=1.2.3.4' })).toBe(true);
    expect(hasProxyHeaders({ 'cf-connecting-ip': '1.2.3.4' })).toBe(true);
    expect(hasProxyHeaders({ 'x-forwarded-proto': 'https' })).toBe(true);
    expect(hasProxyHeaders({ 'x-forwarded-host': 'music.example.com' })).toBe(true);
    expect(hasProxyHeaders({ 'x-real-ip': '1.2.3.4' })).toBe(true);
    expect(hasProxyHeaders({ host: 'x' })).toBe(false);
  });
});
