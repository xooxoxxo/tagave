import { describe, expect, it } from 'vitest';
import { setupCodeRequired } from './setupCode.js';

describe('setupCodeRequired', () => {
  it('is not required for a direct private client on a private PUBLIC_URL', () => {
    expect(setupCodeRequired({ ip: '10.0.0.5', headers: {} }, '192.168.1.10')).toBe(false);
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
