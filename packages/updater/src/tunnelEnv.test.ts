import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as shared from '@tagave/shared/tunnel';
import { envGet, envSet } from './envFile.js';
import * as base from './tunnelBase.js';
import {
  LOOPBACK_BIND_RE,
  TUNNEL_ADDRESS_RE,
  TUNNEL_BACK_ADDRESS_RE,
  TUNNEL_KEYS,
  TUNNEL_TOKEN_RE,
  hasProfile,
  mergeOrigins,
  normalizeTunnelAddress,
  tunnelConnectEnv,
  isLoopbackBind,
  isOtherTunnel,
  originOf,
  tunnelOffEnv,
  tunnelStopEnv,
  tunnelSwitchBackEnv,
  tunnelOnEnv,
  tunnelTokenFrom,
} from './tunnelEnv.js';

interface ParityCase {
  name?: string;
  before: Record<string, string>;
  input: { publicUrl: string; tunnelUser: string; playerLocalOnly: boolean };
  /** TUNNEL_KEYS as enable-tunnel writes them. */
  after: Record<string, string>;
  /** What only the updater writes, compared apart from the installer's keys (null: not written). */
  updaterOnly: Record<string, string | null>;
}
interface Parity extends ParityCase {
  /** Cases the installer test does not run: the updater's tests only. */
  cases: ParityCase[];
}
const parity = JSON.parse(readFileSync(new URL('./testdata/tunnel-parity.json', import.meta.url), 'utf8')) as Parity;

const envOf = (keys: Record<string, string>) => Object.entries(keys).map(([k, v]) => `${k}=${v}\n`).join('');
const keysOf = (env: string) => Object.fromEntries(TUNNEL_KEYS.map((k) => [k, envGet(env, k)]));

describe('mergeOrigins (merge_origins in install-tagave.sh)', () => {
  it('lists each origin once, in order, without the excluded one, empty ones or trailing slashes', () => {
    expect(mergeOrigins('https://music.example.com', 'http://localhost:3100,,https://Music.Example.com/', 'https://nas.tail.ts.net'))
      .toBe('http://localhost:3100,https://nas.tail.ts.net');
    expect(mergeOrigins('', ' HTTP://LOCALHOST:3100/ , http://localhost:3100', '')).toBe('http://localhost:3100');
    expect(mergeOrigins('HTTPS://NAS.tail.ts.net/', 'https://nas.tail.ts.net,https://a.example.com//')).toBe('https://a.example.com');
    expect(mergeOrigins('x', '', '')).toBe('');
  });
});

describe('tunnelOnEnv', () => {
  it('writes what enable-tunnel --yes --no-start writes (testdata/tunnel-parity.json)', () => {
    const out = tunnelOnEnv(envOf(parity.before), parity.input);
    expect(keysOf(out)).toEqual(Object.fromEntries(TUNNEL_KEYS.map((k) => [k, parity.after[k] ?? null])));
  });

  it.each(parity.cases.map((c) => [c.name, c] as const))('parity: %s', (_, c) => {
    const out = tunnelOnEnv(envOf(c.before), c.input);
    expect(keysOf(out)).toEqual(Object.fromEntries(TUNNEL_KEYS.map((k) => [k, c.after[k] ?? null])));
  });

  it('keeps TAGAVE_PRE_TUNNEL_URL out of the installer keys and checks it apart', () => {
    expect(TUNNEL_KEYS).not.toContain('TAGAVE_PRE_TUNNEL_URL');
    expect(Object.keys(parity.after)).not.toContain('TAGAVE_PRE_TUNNEL_URL');
    expect(parity.cases.length).toBeGreaterThanOrEqual(2);
    for (const c of [parity, ...parity.cases]) {
      expect(Object.keys(c.updaterOnly)).toEqual(['TAGAVE_PRE_TUNNEL_URL']);
      const out = tunnelOnEnv(envOf(c.before), c.input);
      expect(envGet(out, 'TAGAVE_PRE_TUNNEL_URL')).toBe(c.updaterOnly['TAGAVE_PRE_TUNNEL_URL']);
    }
  });

  it('changes nothing when run again on its own output', () => {
    const once = tunnelOnEnv(envOf(parity.before), parity.input);
    const twice = tunnelOnEnv(once, parity.input);
    expect(twice).toBe(once);
    expect(envGet(twice, 'COMPOSE_PROFILES')!.split(',').filter((p) => p === 'tunnel')).toHaveLength(1);
  });

  it('drops an old http address from the origins and keeps it as the address to go back to', () => {
    const env = 'COMPOSE_PROFILES=app,player\nPUBLIC_URL=http://192.168.1.10:3100\nALLOWED_ORIGINS=http://192.168.1.10:3100,http://localhost:3100\n';
    const out = tunnelOnEnv(env, { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly: true });
    expect(envGet(out, 'ALLOWED_ORIGINS')).toBe('http://localhost:3100');
    expect(envGet(out, 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://192.168.1.10:3100');
    expect(envGet(out, 'PUBLIC_URL')).toBe('https://music.example.com');
    expect(envGet(out, 'COMPOSE_PROFILES')).toBe('app,player,tunnel');
    expect(envGet(out, 'TAGAVE_TUNNEL_USER')).toBe('');
  });

  const o = { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly: true };

  it('records no address to go back to when the tunnel is already on (turned on by the installer)', () => {
    const env = 'COMPOSE_PROFILES=app,tunnel\nPUBLIC_URL=https://old.example.com\n';
    const moved = tunnelOnEnv(env, o);
    expect(envGet(moved, 'TAGAVE_PRE_TUNNEL_URL')).toBeNull();
    expect(envGet(moved, 'ALLOWED_ORIGINS')).toBe('https://old.example.com');
  });

  it('replaces a stale address to go back to when the tunnel was off', () => {
    const env = 'COMPOSE_PROFILES=app\nPUBLIC_URL=http://192.168.1.20:3100\nTAGAVE_PRE_TUNNEL_URL=http://192.168.1.10:3100\n';
    expect(envGet(tunnelOnEnv(env, o), 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://192.168.1.20:3100');
  });

  it('leaves the address to go back to as it is while the tunnel is on, and records none when the address stays', () => {
    const env = 'COMPOSE_PROFILES=app,tunnel\nPUBLIC_URL=https://old.example.com\nTAGAVE_PRE_TUNNEL_URL=http://192.168.1.10:3100\n';
    expect(envGet(tunnelOnEnv(env, o), 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://192.168.1.10:3100');
    const same = tunnelOnEnv('PUBLIC_URL=https://music.example.com\n', { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly: true });
    expect(envGet(same, 'TAGAVE_PRE_TUNNEL_URL')).toBeNull();
  });

  it('publishes the player on the network when not local only (as --keep-player-port)', () => {
    const o = { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly: false };
    expect(envGet(tunnelOnEnv('TAGAVE_PLAYER_BIND=127.0.0.1\n', o), 'TAGAVE_PLAYER_BIND')).toBe('');
    expect(envGet(tunnelOnEnv('PUBLIC_URL=http://h:3100\n', o), 'TAGAVE_PLAYER_BIND')).toBe('');
    expect(envGet(tunnelOnEnv('TAGAVE_PLAYER_BIND=192.168.1.10\n', o), 'TAGAVE_PLAYER_BIND')).toBe('192.168.1.10');
    expect(envGet(tunnelOnEnv('TAGAVE_PLAYER_BIND=\n', { ...o, playerLocalOnly: true }), 'TAGAVE_PLAYER_BIND')).toBe('127.0.0.1');
  });

  it("keeps the player's bind as written unless the choice changes, IPv6 included", () => {
    const set = (bind: string, playerLocalOnly: boolean) => envGet(tunnelOnEnv(`TAGAVE_PLAYER_BIND=${bind}\n`, { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly }), 'TAGAVE_PLAYER_BIND');
    for (const bind of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
      expect(set(bind, true)).toBe(bind);
      expect(set(bind, false)).toBe('');
    }
    for (const bind of ['', '0.0.0.0', '[::]', '[fd00::10]']) {
      expect(set(bind, false)).toBe(bind);
      expect(set(bind, true)).toBe('127.0.0.1');
    }
  });

  it('no choice sent: the line as it is, absent included', () => {
    for (const line of ['', 'TAGAVE_PLAYER_BIND=\n', 'TAGAVE_PLAYER_BIND="[::1]"\n', 'TAGAVE_PLAYER_BIND=LOCALHOST\n', 'TAGAVE_PLAYER_BIND=192.168.1.10\n']) {
      const out = tunnelOnEnv(`COMPOSE_PROFILES=app\n${line}`, { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly: null });
      expect(out.split('\n').filter((l) => l.includes('TAGAVE_PLAYER_BIND')).map((l) => `${l}\n`).join('')).toBe(line);
    }
  });

  it('normalises the address and refuses one with a path', () => {
    const out = tunnelOnEnv('', { publicUrl: ' HTTPS://Music.Example.com/ ', tunnelUser: '', playerLocalOnly: true });
    expect(envGet(out, 'PUBLIC_URL')).toBe('https://music.example.com');
    expect(() => tunnelOnEnv('', { publicUrl: 'https://x.com/tagave', tunnelUser: '', playerLocalOnly: true })).toThrow();
    expect(() => tunnelOnEnv('', { publicUrl: 'http://x.com', tunnelUser: '', playerLocalOnly: true })).toThrow();
  });
});

describe('tunnelConnectEnv', () => {
  it('adds only the profile, the tunnel URL and its user', () => {
    const env = 'COMPOSE_PROFILES=app,player\nPUBLIC_URL=http://192.168.1.10:3100\n';
    const out = tunnelConnectEnv(env, '0:0');
    expect(out).toBe('COMPOSE_PROFILES=app,player,tunnel\nPUBLIC_URL=http://192.168.1.10:3100\nTAGAVE_TUNNEL_URL=http://tunnel:2000\nTAGAVE_TUNNEL_USER=0:0\n');
    expect(tunnelConnectEnv(out, '0:0')).toBe(out);
  });
});

describe('tunnelOffEnv', () => {
  const on = () =>
    tunnelOnEnv(envOf({ COMPOSE_PROFILES: 'app,player', PUBLIC_URL: 'http://192.168.1.10:3100', ALLOWED_ORIGINS: 'http://nas.local:3100' }), {
      publicUrl: 'https://music.example.com',
      tunnelUser: '',
      playerLocalOnly: true,
    });

  it('takes the profile out, goes back to the given address and drops the tunnel address from the origins', () => {
    const before = envSet(on(), 'ALLOWED_ORIGINS', 'http://nas.local:3100,https://music.example.com');
    const out = tunnelOffEnv(before, 'HTTP://192.168.1.10:3100/');
    expect(envGet(out, 'COMPOSE_PROFILES')).toBe('app,player');
    expect(envGet(out, 'PUBLIC_URL')).toBe('http://192.168.1.10:3100');
    expect(envGet(out, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    // as disable-tunnel: the app must not look for a tunnel that is gone
    expect(envGet(out, 'TAGAVE_TUNNEL_URL')).toBe('');
    for (const k of ['TAGAVE_TUNNEL_USER', 'TAGAVE_PLAYER_BIND', 'ALLOW_INSECURE_HTTP', 'TAGAVE_PRE_TUNNEL_URL']) {
      expect(envGet(out, k)).toBe(envGet(before, k));
    }
  });

  it('does not add the tunnel address as an origin', () => {
    expect(envGet(tunnelOffEnv(on(), 'http://192.168.1.10:3100'), 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
  });

  it('is the switch and then the stop', () => {
    const e = on();
    expect(tunnelOffEnv(e, 'http://192.168.1.10:3100')).toBe(tunnelStopEnv(tunnelSwitchBackEnv(e, 'http://192.168.1.10:3100')));
  });

  it('refuses an address with a path', () => {
    expect(() => tunnelOffEnv('COMPOSE_PROFILES=app,tunnel\n', 'http://h:3100/x')).toThrow();
  });
});

describe('tunnelSwitchBackEnv', () => {
  it('moves the address back and drops the tunnel origin, the profile kept, the tunnel URL cleared', () => {
    const e = envOf({
      COMPOSE_PROFILES: 'app,player,tunnel',
      PUBLIC_URL: 'https://music.example.com',
      ALLOWED_ORIGINS: 'https://music.example.com,http://nas.local:3100,https://old.example.com',
      TAGAVE_TUNNEL_URL: 'http://tunnel:2000',
    });
    const out = tunnelSwitchBackEnv(e, 'http://192.168.1.10:3100/');
    expect(envGet(out, 'COMPOSE_PROFILES')).toBe('app,player,tunnel');
    // the app's last restart: it must not go on checking a cloudflared that is about to go
    expect(envGet(out, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(envGet(out, 'PUBLIC_URL')).toBe('http://192.168.1.10:3100');
    expect(envGet(out, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100,https://old.example.com');
  });

  it('refuses an address with a path', () => {
    expect(() => tunnelSwitchBackEnv('PUBLIC_URL=https://a.com\n', 'http://h:3100/x')).toThrow();
  });
});

describe('tunnelStopEnv', () => {
  it('takes only the profile out and clears the tunnel URL', () => {
    const e = envOf({ COMPOSE_PROFILES: 'app,tunnel,player', PUBLIC_URL: 'http://h:3100', TAGAVE_TUNNEL_URL: 'http://tunnel:2000', ALLOWED_ORIGINS: 'http://x' });
    expect(tunnelStopEnv(e)).toBe(envOf({ COMPOSE_PROFILES: 'app,player', PUBLIC_URL: 'http://h:3100', TAGAVE_TUNNEL_URL: '', ALLOWED_ORIGINS: 'http://x' }));
  });
});

describe('the copies of the shared tunnel rules', () => {
  const addresses = [
    'https://music.example.com', ' HTTPS://Music.Example.com/ ', 'https://x.com/tagave', 'http://192.168.1.10:3100',
    'http://192.168.1.10:3100/', 'https://h:8443', 'ftp://h', '', 'https://', 'https://a_b.com', 'HTTP://LOCALHOST:3100//',
    'http://[fd00::10]:3100', 'http://[FD00::10]:3100/', 'https://[::1]', 'http://[fd00::10%25en0]', 'http://fd00::10:3100', 'http://[nas]:3100',
  ];
  it('normalise and check addresses as @tagave/shared/tunnel does', () => {
    for (const raw of addresses) {
      expect(normalizeTunnelAddress(raw)).toBe(shared.normalizeTunnelAddress(raw));
      const n = normalizeTunnelAddress(raw);
      expect(TUNNEL_ADDRESS_RE.test(n)).toBe(shared.TUNNEL_ADDRESS_RE.test(n));
      expect(TUNNEL_BACK_ADDRESS_RE.test(n)).toBe(shared.tunnelDisableSchema.safeParse({ publicUrl: raw, deleteToken: false }).success);
    }
    expect(TUNNEL_ADDRESS_RE.source).toBe(shared.TUNNEL_ADDRESS_RE.source);
  });

  it('tell a loopback bind as @tagave/shared/tunnel does', () => {
    for (const b of ['127.0.0.1', '127.0.0.2', '127.255.1.1', 'localhost', ' LOCALHOST ', '::1', '[::1]']) expect([b, isLoopbackBind(b), shared.isLoopbackBind(b)]).toEqual([b, true, true]);
    for (const b of ['', '0.0.0.0', '::', '[::]', '[fd00::10]', '192.168.1.10', '127.0.0.1.example.com', '1127.0.0.1', '127.0.0']) expect([b, isLoopbackBind(b), shared.isLoopbackBind(b)]).toEqual([b, false, false]);
    expect(LOOPBACK_BIND_RE.source).toBe(shared.LOOPBACK_BIND_RE.source);
  });

  it('take the token from pasted text as @tagave/shared/tunnel does', () => {
    const pasted = [
      'sudo cloudflared service install eyJhIjoib2ZmbGluZXRlc3QifQ==\r\n', 'eyJhIjoib2ZmbGluZXRlc3QifQ==', '  abc\tdef  ', '', 'short',
      'eyJ!notatoken-but-long-enough', 'a_b-c+d/e=fghijklmnopqrst',
    ];
    for (const raw of pasted) {
      expect(tunnelTokenFrom(raw)).toBe(shared.tunnelTokenFrom(raw));
      const t = tunnelTokenFrom(raw);
      expect(TUNNEL_TOKEN_RE.test(t)).toBe(shared.TUNNEL_TOKEN_RE.test(t));
    }
    expect(TUNNEL_TOKEN_RE.source).toBe(shared.TUNNEL_TOKEN_RE.source);
  });
});

// M9: one hasProfile, which reads a profile list with spaces in it
describe('hasProfile', () => {
  it('trims each profile, and tunnelBase uses the same one', () => {
    expect(hasProfile('COMPOSE_PROFILES=app, tunnel\n', 'tunnel')).toBe(true);
    expect(hasProfile('COMPOSE_PROFILES=app,tunnels\n', 'tunnel')).toBe(false);
    expect(hasProfile('', 'tunnel')).toBe(false);
    expect(base.hasProfile).toBe(hasProfile);
  });

  it('turning on does not add the profile twice when it is listed with a space', () => {
    const env = 'COMPOSE_PROFILES=app, tunnel\nPUBLIC_URL=https://music.example.com\n';
    expect(envGet(tunnelConnectEnv(env, ''), 'COMPOSE_PROFILES')).toBe('app, tunnel');
  });
});

describe('addresses and profile lists as they come (Codex r1)', () => {
  it('originOf compares as a browser does', () => {
    for (const same of ['https://music.example.com', 'https://music.example.com:443', 'HTTPS://Music.Example.com/']) expect(originOf(same)).toBe('https://music.example.com');
    expect(originOf('http://h:80')).toBe('http://h');
    expect(originOf('https://h:8443')).not.toBe(originOf('https://h'));
    expect(originOf('http://[fd00:0::10]:3100')).toBe('http://[fd00::10]:3100');
    expect(originOf('http://[:::]')).toBeNull();
    expect(originOf('')).toBeNull();
  });

  it('the retired address leaves ALLOWED_ORIGINS with its default port written out too', () => {
    const e = envOf({ PUBLIC_URL: 'https://music.example.com', ALLOWED_ORIGINS: 'https://music.example.com:443,https://music.example.com:8443' });
    expect(envGet(tunnelSwitchBackEnv(e, 'http://h:3100'), 'ALLOWED_ORIGINS')).toBe('https://music.example.com:8443');
  });

  it('a profile list with spaces: the tunnel comes out, and goes in', () => {
    expect(envGet(tunnelStopEnv('COMPOSE_PROFILES=app, tunnel\n'), 'COMPOSE_PROFILES')).toBe('app');
    expect(envGet(tunnelStopEnv('COMPOSE_PROFILES=app , tunnel, player\n'), 'COMPOSE_PROFILES')).toBe('app,player');
    expect(envGet(tunnelConnectEnv('COMPOSE_PROFILES=app, player\n', ''), 'COMPOSE_PROFILES')).toBe('app,player,tunnel');
  });

  it('an IPv6 home address makes the round trip', () => {
    const home = 'http://[fd00::10]:3100';
    const before = envOf({ COMPOSE_PROFILES: 'app', PUBLIC_URL: home, ALLOWED_ORIGINS: 'http://[fd00::11]:3100' });
    const on = tunnelOnEnv(before, { publicUrl: 'https://music.example.com', tunnelUser: '', playerLocalOnly: true });
    expect(envGet(on, 'TAGAVE_PRE_TUNNEL_URL')).toBe(home);
    expect(envGet(on, 'ALLOWED_ORIGINS')).toBe('http://[fd00::11]:3100');
    const off = tunnelOffEnv(on, envGet(on, 'TAGAVE_PRE_TUNNEL_URL')!);
    expect(envGet(off, 'PUBLIC_URL')).toBe(home);
  });
});

describe('isOtherTunnel', () => {
  const token = (a: unknown, t: unknown, s = 'c2VjcmV0', enc: BufferEncoding = 'base64') => Buffer.from(JSON.stringify({ a, t, s })).toString(enc);
  it('the same account and tunnel with another secret is the same tunnel', () => {
    expect(isOtherTunnel(token('acc', 'tun', 'b2xk'), token('acc', 'tun', 'bmV3'))).toBe(false);
    expect(isOtherTunnel(token('acc', 'tun'), token('acc', 'tun', 'x?>~', 'base64url'))).toBe(false);
  });
  it('another tunnel, or another account, is another tunnel', () => {
    expect(isOtherTunnel(token('acc', 'tun'), token('acc', 'tun2'))).toBe(true);
    expect(isOtherTunnel(`${token('acc', 'tun')}\n`, token('acc2', 'tun'))).toBe(true);
  });
  it('a token that cannot be read says nothing', () => {
    for (const bad of ['', 'abcd1234efgh5678ijkl9012mnop3456', token(1, 'tun'), token('acc', ''), Buffer.from('null').toString('base64'), Buffer.from('[]').toString('base64')]) {
      expect(isOtherTunnel(bad, token('acc', 'tun'))).toBe(false);
      expect(isOtherTunnel(token('acc', 'tun'), bad)).toBe(false);
    }
  });
});
