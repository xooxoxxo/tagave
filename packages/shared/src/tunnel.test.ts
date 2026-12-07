import { describe, expect, it } from 'vitest';
import {
  normalizeTunnelAddress,
  TUNNEL_DISABLE_STEPS,
  TUNNEL_ENABLE_STEPS,
  tunnelDisableSchema,
  tunnelEnableSchema,
  tunnelTokenFrom,
} from './tunnel.js';

describe('tunnel shapes', () => {
  it('lists the steps in order', () => {
    expect(TUNNEL_ENABLE_STEPS).toEqual(['preflight', 'token', 'connect', 'reach', 'switch', 'verify', 'rollback']);
    expect(TUNNEL_DISABLE_STEPS).toEqual(['preflight', 'switch', 'confirm', 'stop', 'rollback']);
  });

  it('takes the token from a pasted dashboard command', () => {
    expect(tunnelTokenFrom('sudo cloudflared service install eyJhIjoiYWJjZGVmZ2hpams\r\n')).toBe('eyJhIjoiYWJjZGVmZ2hpams');
  });

  it('takes a bare pasted token as it is', () => {
    expect(tunnelTokenFrom('  eyJhIjoiYWJjZGVmZ2hpams  ')).toBe('eyJhIjoiYWJjZGVmZ2hpams');
  });

  it('normalises the address', () => {
    expect(normalizeTunnelAddress(' HTTPS://Music.Example.com/ ')).toBe('https://music.example.com');
  });

  it('refuses an address with a path or http', () => {
    expect(tunnelEnableSchema.safeParse({ publicUrl: 'https://x.com/tagave', playerLocalOnly: true }).success).toBe(false);
    expect(tunnelEnableSchema.safeParse({ publicUrl: 'http://x.com', playerLocalOnly: true }).success).toBe(false);
  });

  it('refuses a short token', () => {
    expect(tunnelEnableSchema.safeParse({ publicUrl: 'https://x.com', token: 'abc', playerLocalOnly: true }).success).toBe(false);
  });

  it('accepts an enable request and normalises it', () => {
    const parsed = tunnelEnableSchema.parse({
      publicUrl: ' https://Music.Example.com:8443/ ',
      token: 'cloudflared service install eyJhIjoiYWJjZGVmZ2hpams\n',
      playerLocalOnly: false,
    });
    expect(parsed).toEqual({ publicUrl: 'https://music.example.com:8443', token: 'eyJhIjoiYWJjZGVmZ2hpams', playerLocalOnly: false });
  });

  it('lets enable leave the token out (one already saved)', () => {
    expect(tunnelEnableSchema.parse({ publicUrl: 'https://x.com', playerLocalOnly: true }).token).toBeUndefined();
    expect(tunnelEnableSchema.parse({ publicUrl: 'https://x.com' })).toEqual({ publicUrl: 'https://x.com' });
    expect(tunnelEnableSchema.safeParse({ publicUrl: 'https://x.com', playerLocalOnly: 'yes' }).success).toBe(false);
  });

  it('lets disable go back to a LAN http address', () => {
    expect(tunnelDisableSchema.parse({ publicUrl: 'http://192.168.1.10:3100/', deleteToken: false }).publicUrl).toBe('http://192.168.1.10:3100');
  });

  it('refuses a disable address with a path or another scheme', () => {
    expect(tunnelDisableSchema.safeParse({ publicUrl: 'http://192.168.1.10:3100/tagave', deleteToken: false }).success).toBe(false);
    expect(tunnelDisableSchema.safeParse({ publicUrl: 'ftp://192.168.1.10', deleteToken: false }).success).toBe(false);
  });
});
