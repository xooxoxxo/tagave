import { describe, expect, it } from 'vitest';
import { checkPlayerBind, checkPublicHttps, checkTunnel } from './publicChecks.js';

const pub = 'https://music.example.com';

describe('checkPublicHttps', () => {
  it('fails a public address on http', () => {
    expect(checkPublicHttps({ PUBLIC_URL: 'http://music.example.com' })).toMatchObject({
      id: 'publicHttps', title: 'Public address https', status: 'fail', detail: 'music.example.com is a public address over http',
    });
  });
  it('passes https', () => {
    expect(checkPublicHttps({ PUBLIC_URL: pub })).toMatchObject({ status: 'pass' });
  });
  it('skips a private address, or none', () => {
    expect(checkPublicHttps({ PUBLIC_URL: 'http://192.168.1.10:3100' }).status).toBe('skip');
    expect(checkPublicHttps({}).status).toBe('skip');
  });
});

describe('checkPlayerBind', () => {
  const on = { PUBLIC_URL: pub, TAGAVE_PLAYER_URL: 'http://player:4533' };
  it('warns when the player port is open to the world', () => {
    expect(checkPlayerBind(on)).toMatchObject({ id: 'playerBind', title: 'Player port', status: 'warn' });
    expect(checkPlayerBind({ ...on, TAGAVE_PLAYER_BIND: '0.0.0.0' }).status).toBe('warn');
  });
  it('names the published player port', () => {
    expect(checkPlayerBind(on).detail).toBe('Port 4533 listens on 0.0.0.0');
    expect(checkPlayerBind({ ...on, TAGAVE_PLAYER_PORT: '14533' }).detail).toBe('Port 14533 listens on 0.0.0.0');
  });
  it('passes on loopback', () => {
    expect(checkPlayerBind({ ...on, TAGAVE_PLAYER_BIND: '127.0.0.1' }).status).toBe('pass');
  });
  it('skips with the player off or a private address', () => {
    expect(checkPlayerBind({ PUBLIC_URL: pub }).status).toBe('skip');
    expect(checkPlayerBind({ ...on, PUBLIC_URL: 'http://192.168.1.10:3100' }).status).toBe('skip');
  });
});

describe('checkTunnel', () => {
  const env = { PUBLIC_URL: pub, TAGAVE_TUNNEL_URL: 'http://tunnel:2000' };
  const reply = (status: number): typeof fetch => (async (url: unknown) => {
    expect(String(url)).toBe('http://tunnel:2000/ready');
    return new Response('', { status });
  }) as typeof fetch;
  it('passes when ready', async () => {
    expect(await checkTunnel(env, reply(200))).toMatchObject({ id: 'tunnel', title: 'Tunnel', status: 'pass' });
  });
  it('fails on 503', async () => {
    expect((await checkTunnel(env, reply(503))).status).toBe('fail');
  });
  it('fails on a timeout (2 s)', async () => {
    const hang = ((_u: unknown, init?: RequestInit) => new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    })) as typeof fetch;
    const t = Date.now();
    expect((await checkTunnel(env, hang)).status).toBe('fail');
    expect(Date.now() - t).toBeLessThan(4000);
  });
  it('skips offline without asking the tunnel', async () => {
    const never = (async () => { throw new Error('asked'); }) as typeof fetch;
    expect(await checkTunnel(env, never, { offline: true })).toMatchObject({ status: 'skip', detail: 'Skipped (--offline)' });
  });
  it('skips without a tunnel, or on a private address', async () => {
    expect((await checkTunnel({ PUBLIC_URL: pub }, reply(200))).status).toBe('skip');
    expect((await checkTunnel({ ...env, PUBLIC_URL: 'http://localhost:3100' }, reply(200))).status).toBe('skip');
  });
});
