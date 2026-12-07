import { describe, expect, it } from 'vitest';
import { redactUrl, requestSerializer } from './logRedact.js';

describe('redactUrl', () => {
  it('hides invite and set-password tokens in the path', () => {
    expect(redactUrl('/api/v1/invites/AbC_123-xyz')).toBe('/api/v1/invites/[redacted]');
    expect(redactUrl('/api/v1/invites/AbC_123-xyz/accept')).toBe('/api/v1/invites/[redacted]/accept');
    expect(redactUrl('/invite/AbC_123-xyz')).toBe('/invite/[redacted]');
  });
  it('hides a cast link token, keeps the cast-url route and the query', () => {
    expect(redactUrl('/api/v1/player/cast/v1.t.abc.def.123.sig?format=original')).toBe('/api/v1/player/cast/[redacted]?format=original');
    expect(redactUrl('/api/v1/player/cast-cover/v1.c.abc.def.123.sig')).toBe('/api/v1/player/cast-cover/[redacted]');
    expect(redactUrl('/api/v1/player/cast-url')).toBe('/api/v1/player/cast-url');
  });
  it('hides the Last.fm token and state in the query, keeps the rest', () => {
    expect(redactUrl('/api/v1/me/listening/lastfm/callback?token=secret&state=1.sig&x=1'))
      .toBe('/api/v1/me/listening/lastfm/callback?token=%5Bredacted%5D&state=%5Bredacted%5D&x=1');
  });
  it('hides an OAuth code, verifier and tokens (the Music Connections callback)', () => {
    expect(redactUrl('/api/v1/me/connections/callback?code=mcx_secret&state=s1&x=1'))
      .toBe('/api/v1/me/connections/callback?code=%5Bredacted%5D&state=%5Bredacted%5D&x=1');
    const all = redactUrl('/x?code_verifier=v&refresh_token=r&access_token=a&client_secret=c&Code=up');
    for (const v of ['=v&', '=r&', '=a&', '=c&', '=up']) expect(all).not.toContain(v);
  });
  it('hides a terminal sign-in\'s user code', () => {
    expect(redactUrl('/api/auth/device?user_code=ABCD2345')).toBe('/api/auth/device?user_code=%5Bredacted%5D');
    expect(redactUrl('/device?user_code=ABCD-2345&x=1')).toBe('/device?user_code=%5Bredacted%5D&x=1');
  });
  it('hides a signed device code', () => {
    expect(redactUrl('/api/auth/device/token?device_code=AbC123.s-_ig&x=1')).toBe('/api/auth/device/token?device_code=%5Bredacted%5D&x=1');
  });
  it('hides a phone app\'s password, token and salt on the Subsonic gateway, and only there', () => {
    const out = redactUrl('/rest/ping.view?u=anna&p=enc:7365&t=abc&s=salt&apiKey=k&v=1.16.1&c=Symfonium');
    expect(out).toBe('/rest/ping.view?u=anna&p=%5Bredacted%5D&t=%5Bredacted%5D&s=%5Bredacted%5D&apiKey=%5Bredacted%5D&v=1.16.1&c=Symfonium');
    expect(redactUrl('/REST%2Fping?p=secret')).not.toContain('secret');
    expect(redactUrl('/api/v1/search?p=2&s=x')).toBe('/api/v1/search?p=2&s=x');
  });
  it('hides the new password of Subsonic changePassword, createUser and updateUser', () => {
    for (const method of ['changePassword', 'createUser', 'updateUser']) {
      const out = redactUrl(`/rest/${method}.view?u=anna&t=tok&s=salt&username=bob&password=enc:6e6577&Password=plain99&v=1.16.1&c=x`);
      expect(out).toContain('username=bob');
      expect(out).not.toContain('6e6577');
      expect(out).not.toContain('plain99');
      expect(out).toContain('password=%5Bredacted%5D');
    }
    expect(redactUrl('/rest/createUser?username=bob&password=pw42&email=b%40x')).not.toContain('pw42');
  });
  it('hides them on a rest path that misses the gateway (trailing slash, sub-path)', () => {
    expect(redactUrl('//rest/ping?u=a&p=x')).toBe('//rest/ping?u=a&p=%5Bredacted%5D');
    const sub = redactUrl('/x/rest/ping?u=a&t=tok123&s=salt99');
    expect(sub).not.toContain('tok123');
    expect(sub).not.toContain('salt99');
    expect(redactUrl('/elsewhere?u=a&p=pw42')).not.toContain('pw42');
  });
  it('leaves other URLs alone', () => {
    expect(redactUrl('/api/v1/libraries/abc/albums?limit=50')).toBe('/api/v1/libraries/abc/albums?limit=50');
    expect(redactUrl('/api/v1/users/invites')).toBe('/api/v1/users/invites');
  });
  it('serializes a request like Fastify, with the URL redacted', () => {
    expect(requestSerializer({ method: 'GET', url: '/invite/tok', host: 'h', ip: '1.2.3.4', socket: { remotePort: 5 } }))
      .toEqual({ method: 'GET', url: '/invite/[redacted]', host: 'h', remoteAddress: '1.2.3.4', remotePort: 5 });
  });
});
