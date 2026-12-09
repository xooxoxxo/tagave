import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TunnelRun } from '@tagave/shared/tunnel';
import { envGet } from './envFile.js';
import { verifyRelease, type VerifiedRelease } from './release.js';
import { digest, signed, testKey, testManifest } from './release.testkit.js';
import { assertAllowed } from './argv-guard.testkit.js';
import type { CommandResult, RunOptions } from './runner.js';
import { TUNNEL_ID_SCRIPT, TunnelOperation, proofProbeScript, type TunnelDeps } from './tunnel.js';
import { newTunnelRun } from './tunnelBase.js';
import { TUNNEL_KEYS } from './tunnelEnv.js';

const KEY = testKey();
const PLATFORM = 'linux/arm64';
// No upper case and a slash: redact()'s general rules miss it, only the run's own mask catches it.
const TOKEN = 'abcd1234efgh5678ijkl9012mnop3456/qrst+uvwx=';
/** The tunnel the running cloudflared serves, as its /diag/tunnel says. */
const RUNNING_ID = '99999999-cccc-4ccc-8ccc-999999999999';
const cfToken = (a: string, t: string, s: string) => Buffer.from(JSON.stringify({ a, t, s })).toString('base64');
// The token of the tunnel that runs: it must decode, or it is not used while cloudflared runs.
const OLD_TOKEN = cfToken('acc0009', RUNNING_ID, 'c2F2ZWQtc2VjcmV0');
const ADDRESS = 'https://music.example.com';
const ENV_OFF = [
  'COMPOSE_PROJECT_NAME=t1',
  'COMPOSE_PROFILES=app,files,updater,player',
  'TAGAVE_ROLE=all',
  'TAGAVE_VERSION=0.10.0',
  'PUBLIC_URL=http://192.168.1.10:3100',
  'ALLOWED_ORIGINS=http://192.168.1.10:3100,http://nas.local:3100',
  'APP_SECRET=s',
  '',
].join('\n');
const ENV_ON = [
  'COMPOSE_PROJECT_NAME=t1',
  'COMPOSE_PROFILES=app,files,updater,player,tunnel',
  'TAGAVE_ROLE=all',
  'TAGAVE_VERSION=0.10.0',
  `PUBLIC_URL=${ADDRESS}`,
  'ALLOWED_ORIGINS=http://nas.local:3100',
  'TAGAVE_TUNNEL_URL=http://tunnel:2000',
  'TAGAVE_TUNNEL_USER=',
  'TAGAVE_PLAYER_BIND=127.0.0.1',
  'ALLOW_INSECURE_HTTP=false',
  'TAGAVE_PRE_TUNNEL_URL=http://192.168.1.10:3100',
  `TAGAVE_DIGEST_TUNNEL=${digest('72')}`,
  'APP_SECRET=s',
  '',
].join('\n');

interface ParityCase {
  name: string;
  before: Record<string, string>;
  input: { publicUrl: string; tunnelUser: string; playerLocalOnly: boolean };
  after: Record<string, string>;
  updaterOnly: Record<string, string | null>;
  keptToken?: { docker: 'rootful' | 'rootless'; owner: string; chown: [number, number] };
}
const parity = JSON.parse(readFileSync(new URL('./testdata/tunnel-parity.json', import.meta.url), 'utf8')) as { cases: ParityCase[] };
const envOf = (keys: Record<string, string>) => Object.entries(keys).map(([k, v]) => `${k}=${v}\n`).join('');

function release(withoutTunnel = false): VerifiedRelease {
  const m = testManifest('0.10.0');
  if (withoutTunnel) delete m.images['tunnel'];
  const { text, signature } = signed(KEY, m);
  return verifyRelease(text, signature, [KEY.trusted], { version: '0.10.0' });
}

interface FakeOptions {
  rootless?: boolean;
  noTunnelService?: boolean;
  /** cloudflared's /ready answers (default true). */
  ready?: boolean;
  /** The public address answers (default true). */
  reaches?: boolean;
  /** The proof probe's exit code at the public address (default 0, or 1 when reaches is false). */
  proof?: number;
  /** The token cloudflared's log shows (default the new one). */
  logToken?: string;
  /** cloudflared's log, in place of a refused token's. */
  logText?: string;
  /** The tunnel image `compose config` resolves (default: compose.yml's, pinned by TAGAVE_DIGEST_TUNNEL). */
  image?: string;
  /** The check connector's /ready answers (default true). */
  checkReady?: boolean;
  /** The check connector has exited (docker inspect says so). */
  checkExited?: boolean;
  /** A container already has the check connector's name: one this install left, or somebody else's. */
  nameTaken?: 'ours' | 'other';
  /** Somebody else takes the name right before `docker run`, which then fails. */
  nameRace?: boolean;
  /** `docker container inspect` fails (Docker does not answer). */
  inspectFails?: boolean;
  /** What `compose ps` says runs (default app and player, and the tunnel in 'with the tunnel on'); null: it fails. */
  running?: string[] | null;
  /** From the nth ask for the tunnel's id on, cloudflared is between two restarts: 'restarting', not 'running'. */
  loopsFrom?: number;
  /** What the /diag/tunnel probe prints at its nth ask (default RUNNING_ID); null: no answer. */
  tunnelId?: (ask: number) => string | null;
  /** The check connector survives `docker rm -f`. */
  checkStuck?: boolean;
  /** `docker pull` fails with this on stderr. */
  pullFails?: string;
  /** `docker compose up` of the app fails with this on stderr. */
  upFails?: string;
  /** Reading a container's log fails (Docker answers with an error). */
  logsFail?: boolean;
  /** The networks of `compose config` (default: the compose file's). */
  networks?: { app: string[]; tunnel: string[]; names: Record<string, string> };
}

/** Whether cloudflared runs before the test's runs. */
let tunnelRuns = false;

interface Call {
  args: string[];
  opts?: RunOptions;
}

/** A Docker that answers what a tunnel run asks, recording every argv and option. */
function fakeDocker(o: FakeOptions = {}) {
  const calls: Call[] = [];
  /** What the check connector's mounted token file held when it started. */
  const checkFiles: string[] = [];
  let asked = 0;
  /** The container with the check connector's name, and the label value it carries. */
  let named: string | null = o.nameTaken === 'ours' ? 't1' : o.nameTaken === 'other' ? '' : null;
  const docker = async (args: string[], opts?: RunOptions): Promise<CommandResult> => {
    assertAllowed(args);
    calls.push({ args: [...args], opts });
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    const no = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr });
    if (args[0] === 'info') return ok(o.rootless ? 'name=seccomp,profile=builtin name=rootless name=cgroupns ' : 'name=seccomp,profile=builtin name=cgroupns ');
    if (args[0] === 'pull' && o.pullFails) return no(o.pullFails);
    if (args[0] === 'pull' || args[0] === 'tag') return ok();
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (o.inspectFails) return no('Cannot connect to the Docker daemon');
      return named === null ? no(`Error response from daemon: No such container: ${args.at(-1)}`) : ok(`${named}\n`);
    }
    if (args[0] === 'run') {
      if (o.nameRace) named = '';
      if (named !== null) return { code: 125, stdout: '', stderr: 'Conflict. The container name is already in use' };
      named = args[args.indexOf('--label') + 1]!.split('=')[1] ?? '';
      const mount = args[args.indexOf('-v') + 1]!.split(':')[0]!;
      checkFiles.push(await readFile(mount, 'utf8').catch(() => '(missing)'));
      return ok('c0ffee\n');
    }
    if (args[0] === 'rm' && args[1] === '-f') {
      if (o.checkStuck) return no('Error response from daemon: cannot remove container');
      named = null;
      return ok();
    }
    if (args[0] === 'inspect') return ok(o.checkExited ? 'exited\n' : 'running\n');
    if (args[0] === 'logs' && o.logsFail) return no('Error response from daemon: Unauthorized');
    if (args[0] === 'logs') return ok(o.logText ?? `ERR Couldn't start tunnel error="Unauthorized: Invalid tunnel secret" ${o.logToken ?? TOKEN}\n`);
    if (args[0] === 'image' && args[1] === 'inspect') {
      const [repo, wanted] = args.at(-1)!.split('@') as [string, string];
      return ok(JSON.stringify([`${repo.replace(/:[^/:]+$/, '')}@${wanted}`]));
    }
    if (args[0] !== 'compose') return no(`fake docker does not know: ${args.join(' ')}`);
    let a = args.slice(1);
    if (a[0] === '--profile') a = a.slice(2);
    if (a[0] === 'config' && a[1] === '--format' && a[2] === 'json') {
      // compose.yml's line, interpolated with what the call's environment sets over .env
      const pin = opts?.env?.['TAGAVE_DIGEST_TUNNEL'];
      const n = o.networks ?? { app: ['default', 'updater'], tunnel: ['default'], names: { default: 't1_default', updater: 't1_updater' } };
      const on = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, null]));
      const services: Record<string, unknown> = { app: { image: 'ghcr.io/xooxoxxo/tagave-app:0.10.0', networks: on(n.app) } };
      if (!o.noTunnelService) services['tunnel'] = { image: o.image ?? `cloudflare/cloudflared:2026.10.7${pin ? `@${pin}` : ''}`, networks: on(n.tunnel) };
      return ok(JSON.stringify({ name: 't1', services, networks: Object.fromEntries(Object.entries(n.names).map(([k, name]) => [k, { name }])) }));
    }
    if (a.join(' ') === 'ps --services --status running' && o.loopsFrom !== undefined && asked >= o.loopsFrom) return ok('app\nplayer\n');
    if (a[0] === 'ps') return o.running === null ? no('Cannot connect to the Docker daemon') : ok(`${(o.running ?? ['app', 'player', ...(tunnelRuns ? ['tunnel'] : [])]).join('\n')}\n`);
    if (a[0] === 'up' && o.upFails && a.includes('app')) return no(o.upFails);
    if (a[0] === 'up' || a[0] === 'rm') return ok();
    if (a[0] === 'logs') return ok(o.logText ?? `ERR Couldn't start tunnel error="Unauthorized: Invalid tunnel secret" ${o.logToken ?? TOKEN}\nINF retrying\n`);
    if (a[0] === 'exec') {
      const url = a.find((x) => x.startsWith('TAGAVE_PROBE_URL='))?.slice('TAGAVE_PROBE_URL='.length) ?? '';
      if (url === 'http://tunnel:2000/diag/tunnel') {
        asked++;
        const id = o.tunnelId ? o.tunnelId(asked) : RUNNING_ID;
        return id === null ? no('') : ok(id);
      }
      if (url === 'http://tunnel:2000/ready') return o.ready === false ? no('') : ok();
      if (/^http:\/\/[a-z0-9]+-tunnel-check:2000\/ready$/.test(url)) return o.checkReady === false ? no('') : ok();
      if (url.startsWith('https://') && a.some((x) => /^TAGAVE_PROBE_NONCE=[0-9a-f]{32}$/.test(x))) {
        const code = o.proof ?? (o.reaches === false ? 1 : 0);
        return { code, stdout: '', stderr: '' };
      }
      return no('unknown probe');
    }
    return no(`fake docker does not know: ${args.join(' ')}`);
  };
  const lines = () => calls.map((c) => c.args.join(' '));
  return { docker, calls, lines, checkFiles, named: () => named };
}

/** A clock that moves only when the run sleeps. */
function clock() {
  let t = Date.parse('2026-12-06T10:00:00Z');
  return { now: () => new Date(t), sleep: async (ms: number) => { t += ms; } };
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p)));
    else out.push(p);
  }
  return out;
}

describe('tunnel turn on', () => {
  let dir: string;
  let saved: TunnelRun[];
  let chowns: Array<[string, number, number]>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tagave-tunnel-'));
    await writeFile(join(dir, '.env'), ENV_OFF);
    saved = [];
    chowns = [];
    tunnelRuns = false;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const env = () => readFile(join(dir, '.env'), 'utf8');
  const tokenPath = () => join(dir, 'secrets', 'tunnel-token');
  const turnOn = (
    fake: ReturnType<typeof fakeDocker>,
    input: { token: string | null; playerLocalOnly?: boolean; publicUrl?: string },
    health: TunnelDeps['app']['health'] = async () => ({ ok: true, detail: 'ok' }),
    rel: VerifiedRelease = release(),
    extra: Partial<TunnelDeps> = {},
  ) => {
    const c = clock();
    const deps: TunnelDeps = {
      installDir: dir,
      docker: fake.docker,
      app: { health, versions: async () => null },
      release: rel,
      platform: PLATFORM,
      config: { healthTimeoutMs: 600_000, readyTimeoutMs: 60_000, reachTimeoutMs: 60_000, pollMs: 2_000, commandTimeoutMs: 1000 },
      save: async (r) => { saved.push(r); },
      now: c.now,
      sleep: c.sleep,
      chown: async (p, uid, gid) => { chowns.push([relative(dir, p), uid, gid]); },
      ...extra,
    };
    const run = newTunnelRun('run1', 'enable', input.publicUrl ?? ADDRESS, c.now());
    return new TunnelOperation(deps, run, { token: input.token, playerLocalOnly: input.playerLocalOnly ?? true }).execute();
  };

  it('enable: writes token mode 600, .env keys, recreates tunnel, restarts app, succeeds', async () => {
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('succeeded');
    expect(run.steps.map((s) => `${s.id}:${s.status}`)).toEqual(['preflight:done', 'token:done', 'connect:done', 'reach:done', 'switch:done', 'verify:done', 'rollback:skipped']);
    expect(run.steps.find((s) => s.id === 'reach')!.label).toBe(`Check ${ADDRESS} answers`);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect((await stat(tokenPath())).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'secrets'))).mode & 0o777).toBe(0o700);
    const e = await env();
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(e, 'PUBLIC_URL')).toBe(ADDRESS);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('http://tunnel:2000');
    expect(envGet(e, 'TAGAVE_PLAYER_BIND')).toBe('127.0.0.1');
    expect(envGet(e, 'ALLOW_INSECURE_HTTP')).toBe('false');
    expect(envGet(e, 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://192.168.1.10:3100');
    expect(envGet(e, 'TAGAVE_DIGEST_TUNNEL')).toBe(digest('72'));
    expect(await readFile(join(dir, '.env.bak'), 'utf8')).toBe(ENV_OFF);
    const l = fake.lines();
    const pull = l.indexOf(`pull cloudflare/cloudflared:2026.10.7@${digest('72')}`);
    const up = l.indexOf('compose --profile tunnel up -d --no-deps --force-recreate tunnel');
    const app = l.indexOf('compose up -d app player');
    expect(pull).toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(pull);
    expect(app).toBeGreaterThan(up);
    // the probes go through the app container, the URL in its environment
    const probe = fake.calls.find((c) => c.args.includes('TAGAVE_PROBE_URL=http://tunnel:2000/ready'))!.args;
    expect(probe.slice(0, 7)).toEqual(['compose', 'exec', '-T', '-e', 'TAGAVE_PROBE_URL=http://tunnel:2000/ready', 'app', 'node']);
    expect(probe.at(-1)).toContain('process.env.TAGAVE_PROBE_URL');
    expect(saved.at(-1)!.status).toBe('succeeded');
  });

  it('enable: copies of a token or a snapshot a killed writer left go at the start', async () => {
    await mkdir(join(dir, 'secrets'));
    await mkdir(join(dir, '.updater'));
    const copies = ['secrets/.tunnel.tmp.7.0a1b2c3d', 'secrets/.tunnel-token.tmp.4242', '.updater/.tunnel.tmp.7.0a1b2c3d'];
    for (const n of copies) await writeFile(join(dir, n), TOKEN);
    // a run that ends in preflight too
    expect((await turnOn(fakeDocker(), { token: null })).status).toBe('failed');
    for (const n of copies) await expect(stat(join(dir, n))).rejects.toThrow();
  });

  it('enable: a token never appears in argv, the saved run, any log line, .env or .env.bak', async () => {
    const fake = fakeDocker({ ready: false });
    // the whole dashboard command, as pasted
    const run = await turnOn(fake, { token: `sudo cloudflared service install ${TOKEN}\r\n` });
    expect(run.status).toBe('rolled_back');
    const fake2 = fakeDocker();
    const ok = await turnOn(fake2, { token: `sudo cloudflared service install ${TOKEN}\r\n` });
    expect(ok.status).toBe('succeeded');
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    const seen: string[] = [
      ...[...fake.calls, ...fake2.calls].map((c) => JSON.stringify(c)),
      JSON.stringify(saved),
      JSON.stringify(run),
      JSON.stringify(ok),
    ];
    for (const f of await filesUnder(dir)) if (f !== tokenPath()) seen.push(await readFile(f, 'utf8'));
    for (const text of seen) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('cloudflared service install');
    }
    // the log tail of cloudflared made it in, with the token masked
    expect(run.log.some((l) => l.message.endsWith('Invalid tunnel secret" ***'))).toBe(true);
  });

  it('enable: preflight failure changes nothing', async () => {
    const fake = fakeDocker({ noTunnelService: true });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/no tunnel service.*Nothing was changed\./);
    expect(await env()).toBe(ENV_OFF);
    await expect(stat(join(dir, 'secrets'))).rejects.toThrow();
    await expect(stat(join(dir, '.env.bak'))).rejects.toThrow();
    expect(fake.lines().some((l) => l.includes(' up '))).toBe(false);
  });

  it('a player the owner had stopped is not started, at the switch or in a roll back', async () => {
    const fake = fakeDocker({ running: ['app', 'postgres'] });
    expect((await turnOn(fake, { token: TOKEN })).status).toBe('succeeded');
    expect(fake.lines()).toContain('compose ps --services --status running --status restarting');
    expect(fake.lines().filter((l) => l.startsWith('compose up'))).toEqual(['compose up -d app']);
    await writeFile(join(dir, '.env'), ENV_OFF);
    const back = fakeDocker({ running: ['app', 'postgres'] });
    const health = async () => (envGet(await env(), 'PUBLIC_URL') === ADDRESS ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' });
    expect((await turnOn(back, { token: TOKEN }, health)).status).toBe('rolled_back');
    expect(back.lines().filter((l) => l.startsWith('compose up'))).toEqual(['compose up -d app', 'compose up -d app']);
  });

  it('what runs cannot be read: refused before any change', async () => {
    const run = await turnOn(fakeDocker({ running: null }), { token: TOKEN });
    expect(run).toMatchObject({ status: 'failed' });
    expect(run.reason).toMatch(/^could not read what runs.*Nothing was changed\.$/s);
    expect(await env()).toBe(ENV_OFF);
  });

  it('enable: no token and none saved fails in preflight', async () => {
    const run = await turnOn(fakeDocker(), { token: null });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^No token saved: paste the token/);
  });

  it('enable: not ready → rolled_back, .env and token restored, tunnel removed', async () => {
    const fake = fakeDocker({ ready: false });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(run.reason).toMatch(/^Cloudflare did not accept the new token\. Copy it again from Cloudflare/);
    expect(run.reason).not.toMatch(/Unauthorized|INF|ERR/);
    expect(run.log.map((l) => l.message)).toContain('cloudflared: INF retrying');
    expect(run.steps.find((s) => s.id === 'connect')!.status).toBe('failed');
    expect(run.steps.find((s) => s.id === 'rollback')!.status).toBe('done');
    expect(await env()).toBe(ENV_OFF);
    await expect(stat(tokenPath())).rejects.toThrow();
    expect(fake.lines()).toContain('compose --profile tunnel rm --stop --force tunnel');
    expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
    // asked every pollMs until readyTimeoutMs: 60 s / 2 s
    expect(fake.lines().filter((l) => l.includes('TAGAVE_PROBE_URL=http://tunnel:2000/ready')).length).toBeGreaterThanOrEqual(30);
  });

  it('enable: public address never answers → rolled_back with the route reason, app never restarted', async () => {
    const fake = fakeDocker({ reaches: false });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(run.reason).toContain(`${ADDRESS} does not answer through the tunnel. Check its route: hostname music.example.com, Service URL http://app:3000`);
    expect(await env()).toBe(ENV_OFF);
    expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
    expect(fake.lines()).toContain('compose --profile tunnel rm --stop --force tunnel');
    expect(fake.lines().filter((l) => l.includes(`TAGAVE_PROBE_URL=${ADDRESS} `)).length).toBeGreaterThanOrEqual(30);
  });

  it('first enable, a failure after the swap: rolled back to no token and no cloudflared', async () => {
    const fake = fakeDocker({ reaches: false });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(fake.checkFiles).toEqual([`${TOKEN}\n`]);
    await expect(stat(tokenPath())).rejects.toThrow();
    expect(await readdir(join(dir, 'secrets'))).toEqual([]);
    expect(fake.lines()).toContain('compose --profile tunnel rm --stop --force tunnel');
    expect(await env()).toBe(ENV_OFF);
  });

  it('first enable, the new token never connects: failed, nothing changed, cloudflared never started', async () => {
    const fake = fakeDocker({ checkReady: false });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/Nothing was changed\.$/);
    expect(await env()).toBe(ENV_OFF);
    await expect(stat(tokenPath())).rejects.toThrow();
    await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
    expect(fake.lines().some((l) => l.startsWith('compose --profile tunnel up') || l.startsWith('compose --profile tunnel rm'))).toBe(false);
  });

  it('the check connector is named after the compose project, tagave when .env names none', async () => {
    await writeFile(join(dir, '.env'), ENV_OFF.replace('COMPOSE_PROJECT_NAME=t1\n', ''));
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('succeeded');
    const check = fake.calls.find((c) => c.args[0] === 'run')!.args;
    expect(check.slice(0, 6)).toEqual(['run', '-d', '--name', 'tagave-tunnel-check', '--label', 'tagave.updater.tunnel-check=tagave']);
    expect(fake.lines()).toContain('rm -f tagave-tunnel-check');
  });

  it.each<[string, FakeOptions, ((e: () => Promise<string>) => TunnelDeps['app']['health']) | null]>([
    ['success', {}, null],
    ['the check fails', { checkReady: false }, null],
    ['cloudflared not ready after the swap', { ready: false }, null],
    ['the address never answers', { reaches: false }, null],
    ['the switch fails', {}, (e) => async () => (envGet(await e(), 'PUBLIC_URL') === ADDRESS ? { ok: false, detail: '503' } : { ok: true, detail: 'ok' })],
  ])('the check connector and the .new file are gone at the end: %s', async (_, o, health) => {
    const fake = fakeDocker(o);
    const run = await turnOn(fake, { token: TOKEN }, health ? health(env) : undefined);
    expect(run.finishedAt).not.toBeNull();
    const l = fake.lines();
    expect(l.lastIndexOf('rm -f t1-tunnel-check')).toBeGreaterThan(l.findIndex((x) => x.startsWith('run -d')));
    await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
    await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
  });

  it('the check connector cannot start: failed, nothing changed, the .new file gone', async () => {
    const base = fakeDocker();
    const fake = { ...base, docker: async (args: string[], opts?: RunOptions) => (args[0] === 'run' ? { code: 125, stdout: '', stderr: 'network t1_default not found' } : base.docker(args, opts)) };
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('docker could not start a connector on the new token. The log says why. Nothing was changed.');
    expect(run.log.some((l) => l.message.includes('network t1_default not found'))).toBe(true);
    await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
  });

  it('first enable with a token saved by an earlier disable, a failure after the swap: the saved token file is back as it was', async () => {
    await writeFile(join(dir, '.env'), ENV_ON.replace(',tunnel', '').replace('TAGAVE_TUNNEL_URL=http://tunnel:2000', 'TAGAVE_TUNNEL_URL='));
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    const before = await stat(tokenPath());
    const fake = fakeDocker({ reaches: false });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(fake.checkFiles).toEqual([`${TOKEN}\n`]);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
    const after = await stat(tokenPath());
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
    await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
    await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
    expect(fake.lines()).toContain('compose --profile tunnel rm --stop --force tunnel');
  });

  it('the swap fails and the old token cannot be renamed back: failed, the reason names .tunnel-token.bak', async () => {
    await writeFile(join(dir, '.env'), ENV_ON);
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    const realRename = (await import('node:fs/promises')).rename;
    const rename = async (from: string, to: string) => {
      if (to === tokenPath()) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      return realRename(from, to);
    };
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN }, undefined, undefined, { rename });
    expect(run.status).toBe('failed');
    expect(run.reason).not.toContain('Nothing was changed');
    expect(run.reason).toContain('secrets/.tunnel-token.bak');
    expect(run.reason).toContain('secrets/tunnel-token');
    expect(run.log.some((l) => l.level === 'warn' && l.message.includes('secrets/.tunnel-token.bak'))).toBe(true);
    // the old token is where the reason says, never deleted
    expect(await readFile(join(dir, 'secrets', '.tunnel-token.bak'), 'utf8')).toBe(`${OLD_TOKEN}\n`);
    expect(await env()).toBe(ENV_ON);
    expect(JSON.stringify(run)).not.toContain(OLD_TOKEN);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
  });

  it('preflight refuses while secrets/.tunnel-token.bak is left from an earlier run', async () => {
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${OLD_TOKEN}\n`, { mode: 0o600 });
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.steps.find((s) => s.id === 'preflight')!.status).toBe('failed');
    expect(run.reason).toBe('secrets/.tunnel-token.bak is left from a run that did not finish: put it back as secrets/tunnel-token, or delete it. Nothing was changed.');
    expect(await readFile(join(dir, 'secrets', '.tunnel-token.bak'), 'utf8')).toBe(`${OLD_TOKEN}\n`);
    expect(await env()).toBe(ENV_OFF);
    expect(fake.lines().some((l) => l.startsWith('run ') || l.includes(' up '))).toBe(false);
  });

  it('a cleanup that throws does not skip the others or make the run reject', async () => {
    const spy = vi.spyOn(TunnelOperation.prototype as unknown as { dropTokenBackup: () => Promise<void> }, 'dropTokenBackup').mockRejectedValue(new Error('the disk went away'));
    try {
      const run = await turnOn(fakeDocker(), { token: TOKEN });
      expect(run.status).toBe('succeeded');
      expect(run.finishedAt).not.toBeNull();
      // the snapshot still went after dropTokenBackup threw
      await expect(stat(join(dir, '.updater', 'tunnel-snapshot.json'))).rejects.toThrow();
      expect(run.log.some((l) => l.level === 'warn' && l.message.includes('the disk went away'))).toBe(true);
      expect(saved.at(-1)!.log.some((l) => l.message.includes('the disk went away'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['never connects', {}, 'the new token did not connect to Cloudflare: a wrong token, or outbound connections blocked. Nothing was changed.'],
    ['stops', { checkExited: true }, 'the new token did not connect to Cloudflare: cloudflared stopped. The log says why. Nothing was changed.'],
  ])('the check connector %s and its log names no refused token: one short reason, the lines in the log', async (_, o, reason) => {
    await writeFile(join(dir, '.env'), ENV_ON);
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    const run = await turnOn(fakeDocker({ checkReady: false, ...o, logText: 'ERR failed to dial edge\nINF Retrying connection in up to 4s\n' }), { token: TOKEN });
    expect(run.reason).toBe(reason);
    expect(run.log.map((l) => l.message)).toEqual(expect.arrayContaining(['cloudflared: ERR failed to dial edge', 'cloudflared: INF Retrying connection in up to 4s']));
  });

  it('the check connector log cannot be read: no refused-token verdict from Docker\'s error', async () => {
    const run = await turnOn(fakeDocker({ checkReady: false, logsFail: true }), { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('the new token did not connect to Cloudflare: a wrong token, or outbound connections blocked. Nothing was changed.');
  });

  it('docker cannot download cloudflared: one short reason, Docker\'s words in the log', async () => {
    const stderr = 'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: request canceled';
    const run = await turnOn(fakeDocker({ pullFails: stderr }), { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('docker could not download cloudflared. The log says why. Nothing was changed.');
    expect(run.log.some((l) => l.message.includes('request canceled'))).toBe(true);
  });

  it('the app does not restart: the reason holds no docker output', async () => {
    const stderr = 'Error response from daemon: driver failed programming external connectivity';
    const run = await turnOn(fakeDocker({ upFails: stderr }), { token: TOKEN });
    expect(run.reason).toMatch(/docker compose could not restart app(, player)?\. The log says why/);
    expect(run.reason).not.toContain('driver failed');
  });

  it('the check connector exits: failed at once with its log, the token masked', async () => {
    await writeFile(join(dir, '.env'), ENV_ON);
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    const fake = fakeDocker({ checkReady: false, checkExited: true });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('Cloudflare did not accept the new token. Copy it again from Cloudflare. Nothing was changed.');
    expect(run.log.some((l) => l.message.startsWith('cloudflared: ') && l.message.endsWith('Invalid tunnel secret" ***'))).toBe(true);
    expect(JSON.stringify(run)).not.toContain(TOKEN);
    expect(fake.lines().filter((l) => l.includes('TAGAVE_PROBE_URL=http://t1-tunnel-check:2000/ready'))).toHaveLength(1);
    expect(fake.lines()).toContain('inspect --format {{.State.Status}} t1-tunnel-check');
    expect(fake.lines().at(-2)).toBe('rm -f t1-tunnel-check');
    expect(fake.named()).toBeNull();
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
  });

  it('reach: a redirect (Cloudflare Access) fails at once, without waiting out the timeout', async () => {
    const fake = fakeDocker({ proof: 3 });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(fake.lines().filter((l) => l.includes(`TAGAVE_PROBE_URL=${ADDRESS} `))).toHaveLength(1);
  });

  it('reach: another server keeps being asked until the timeout (DNS may still point at an old one)', async () => {
    const fake = fakeDocker({ proof: 4 });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(fake.lines().filter((l) => l.includes(`TAGAVE_PROBE_URL=${ADDRESS} `)).length).toBeGreaterThanOrEqual(30);
  });

  it('enable: reach and verify send a fresh nonce to the proof probe, nothing secret in argv', async () => {
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('succeeded');
    const probes = fake.calls.filter((c) => c.args.includes(`TAGAVE_PROBE_URL=${ADDRESS}`)).map((c) => c.args);
    expect(probes.length).toBe(2);
    const nonces = probes.map((p) => p.find((x) => x.startsWith('TAGAVE_PROBE_NONCE='))!.slice('TAGAVE_PROBE_NONCE='.length));
    for (const n of nonces) expect(n).toMatch(/^[0-9a-f]{32}$/);
    expect(nonces[0]).not.toBe(nonces[1]);
    expect(probes[0]!.slice(0, 9)).toEqual(['compose', 'exec', '-T', '-e', `TAGAVE_PROBE_URL=${ADDRESS}`, '-e', `TAGAVE_PROBE_NONCE=${nonces[0]}`, 'app', 'node']);
    expect(probes[0]!.at(-1)).toBe(proofProbeScript());
    expect(probes.flat().join(' ')).not.toMatch(/APP_SECRET=/);
  });

  it('enable: the address answers with a redirect → rolled_back naming Cloudflare Access', async () => {
    const fake = fakeDocker({ proof: 3 });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(run.steps.find((s) => s.id === 'reach')!.status).toBe('failed');
    expect(run.reason).toContain(`${ADDRESS} answers with a redirect or a 401/403 (Cloudflare Access?). Let /api/v1/tunnel/proof through Access, or turn the tunnel on with install-tagave.sh`);
    expect(await env()).toBe(ENV_OFF);
    expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
  });

  it('enable: the address gives a wrong proof → rolled_back, another server', async () => {
    const fake = fakeDocker({ proof: 4 });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(run.steps.find((s) => s.id === 'reach')!.status).toBe('failed');
    expect(run.reason).toContain(`${ADDRESS} reaches another server, not this tagave`);
    expect(await env()).toBe(ENV_OFF);
  });

  it('enable: .env.bak cannot be written → rolled_back, .env as this run found it', async () => {
    // A folder where .env.bak goes: the backup write fails before .env changes.
    await mkdir(join(dir, '.env.bak'));
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('rolled_back');
    expect(run.steps.find((s) => s.id === 'connect')!.status).toBe('failed');
    expect(await env()).toBe(ENV_OFF);
    await expect(stat(tokenPath())).rejects.toThrow();
  });

  it('enable from an IPv6 home address: it is kept to go back to', async () => {
    await writeFile(join(dir, '.env'), ENV_OFF.replace('PUBLIC_URL=http://192.168.1.10:3100', 'PUBLIC_URL=http://[fd00::10]:3100'));
    expect((await turnOn(fakeDocker(), { token: TOKEN })).status).toBe('succeeded');
    expect(envGet(await env(), 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://[fd00::10]:3100');
  });

  it('enable: a pasted value that is not a token is refused without garbling the reason', async () => {
    const run = await turnOn(fakeDocker(), { token: 'e' });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('that does not look like a tunnel token. Copy it again from the Cloudflare dashboard. Nothing was changed.');
  });

  it('enable: after disable-tunnel, the same address again restarts the app (TAGAVE_TUNNEL_URL)', async () => {
    // What install-tagave.sh disable-tunnel leaves: profile out, TAGAVE_TUNNEL_URL cleared, the rest kept.
    await writeFile(join(dir, '.env'), ENV_ON.replace(',tunnel', '').replace('TAGAVE_TUNNEL_URL=http://tunnel:2000', 'TAGAVE_TUNNEL_URL='));
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: null });
    expect(run.status).toBe('succeeded');
    expect(envGet(await env(), 'TAGAVE_TUNNEL_URL')).toBe('http://tunnel:2000');
    expect(fake.lines()).toContain('compose up -d app player');
  });

  it('enable: app unhealthy after switch → rolled_back, app restarted on old .env', async () => {
    const fake = fakeDocker();
    const health = async () => {
      const e = await env();
      return envGet(e, 'PUBLIC_URL') === ADDRESS ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' };
    };
    const run = await turnOn(fake, { token: TOKEN }, health);
    expect(run.status).toBe('rolled_back');
    expect(run.steps.find((s) => s.id === 'switch')!.status).toBe('failed');
    expect(await env()).toBe(ENV_OFF);
    expect(fake.lines().filter((l) => l === 'compose up -d app player')).toHaveLength(2);
  });

  it('enable: app never healthy → rollback_failed naming disable-tunnel', async () => {
    const run = await turnOn(fakeDocker(), { token: TOKEN }, async () => ({ ok: false, detail: 'no answer' }));
    expect(run.status).toBe('rollback_failed');
    expect(run.reason).toContain('./install-tagave.sh disable-tunnel');
  });

  describe('with the tunnel on', () => {
    // A new token of the tunnel that runs: no other is taken.
    const TOKEN = cfToken('acc0009', RUNNING_ID, 'cm90YXRlZC1zZWNyZXQ=');
    beforeEach(async () => {
      tunnelRuns = true;
      await writeFile(join(dir, '.env'), ENV_ON);
      await mkdir(join(dir, 'secrets'), { mode: 0o700 });
      await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    });

    it('replace token, same address: tunnel recreated, app not restarted', async () => {
      const fake = fakeDocker();
      const run = await turnOn(fake, { token: TOKEN });
      expect(run.status).toBe('succeeded');
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
      // the old token does not linger once the run succeeded
      await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
      expect(fake.lines()).toContain('compose --profile tunnel up -d --no-deps --force-recreate tunnel');
      expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
      expect(envGet(await env(), 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://192.168.1.10:3100');
    });

    it('replace token, the new token never connects: failed, nothing changed, the old connector untouched', async () => {
      const fake = fakeDocker({ checkReady: false, logToken: TOKEN });
      const before = await stat(tokenPath());
      const run = await turnOn(fake, { token: TOKEN });
      expect(run.status).toBe('failed');
      expect(run.steps.find((s) => s.id === 'connect')!.status).toBe('failed');
      expect(run.steps.find((s) => s.id === 'rollback')!.status).toBe('skipped');
      expect(run.reason).toBe('Cloudflare did not accept the new token. Copy it again from Cloudflare. Nothing was changed.');
      expect(await env()).toBe(ENV_ON);
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
      expect((await stat(tokenPath())).ino).toBe(before.ino);
      await expect(stat(join(dir, '.env.bak'))).rejects.toThrow();
      await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
      await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
      const l = fake.lines();
      expect(l.some((x) => x.includes('--force-recreate'))).toBe(false);
      expect(l.some((x) => x.startsWith('compose --profile tunnel rm'))).toBe(false);
      expect(l.some((x) => x.startsWith('compose up'))).toBe(false);
      expect(l.lastIndexOf('rm -f t1-tunnel-check')).toBeGreaterThan(l.findIndex((x) => x.startsWith('run -d')));
      // asked for 60 s, every 2 s
      expect(l.filter((x) => x.includes('TAGAVE_PROBE_URL=http://t1-tunnel-check:2000/ready')).length).toBeGreaterThanOrEqual(30);
      // the check connector's log, token masked
      expect(run.log.some((l) => l.message.endsWith('Invalid tunnel secret" ***'))).toBe(true);
    });

    it('replace token, proved: the check connector runs on the .new file, then the swap', async () => {
      const fake = fakeDocker();
      const run = await turnOn(fake, { token: TOKEN });
      expect(run.status).toBe('succeeded');
      const check = fake.calls.find((c) => c.args[0] === 'run')!.args;
      expect(check).toEqual([
        'run', '-d', '--name', 't1-tunnel-check', '--label', 'tagave.updater.tunnel-check=t1', '--network', 't1_default', '--user', '65532:65532',
        '-v', `${dir}/secrets/.tunnel-token.new:/run/secrets/tunnel-token:ro`,
        `cloudflare/cloudflared:2026.10.7@${digest('72')}`,
        'tunnel', '--no-autoupdate', '--metrics', '0.0.0.0:2000', 'run', '--token-file', '/run/secrets/tunnel-token',
      ]);
      expect(fake.checkFiles).toEqual([`${TOKEN}\n`]);
      const l = fake.lines();
      const started = l.indexOf(check.join(' '));
      const ready = l.findIndex((x) => x.includes('TAGAVE_PROBE_URL=http://t1-tunnel-check:2000/ready'));
      const removed = l.lastIndexOf('rm -f t1-tunnel-check');
      const recreated = l.indexOf('compose --profile tunnel up -d --no-deps --force-recreate tunnel');
      expect(ready).toBeGreaterThan(started);
      expect(removed).toBeGreaterThan(ready);
      expect(recreated).toBeGreaterThan(removed);
      expect(fake.calls.find((c) => c.args.includes('TAGAVE_PROBE_URL=http://t1-tunnel-check:2000/ready'))!.args.slice(0, 7))
        .toEqual(['compose', 'exec', '-T', '-e', 'TAGAVE_PROBE_URL=http://t1-tunnel-check:2000/ready', 'app', 'node']);
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
      expect((await stat(tokenPath())).mode & 0o777).toBe(0o600);
      expect(chowns).toContainEqual(['secrets/.tunnel-token.new', 65532, 65532]);
      await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
      await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
    });

    it('replace token, cloudflared not ready after the swap: the new token is kept, cloudflared recreated on it', async () => {
      const fake = fakeDocker({ ready: false });
      const run = await turnOn(fake, { token: TOKEN });
      expect(run.status).toBe('rolled_back');
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
      expect(await env()).toBe(ENV_ON);
      expect(fake.lines().filter((l) => l === 'compose --profile tunnel up -d --no-deps --force-recreate tunnel')).toHaveLength(2);
      expect(fake.lines()).not.toContain('compose --profile tunnel rm --stop --force tunnel');
      await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
      await expect(stat(join(dir, 'secrets', '.tunnel-token.new'))).rejects.toThrow();
      expect(run.leftChanged).toBe(true);
      // M3: the ending says the run did not put everything back
      expect(run.reason).toMatch(/\. The new token is kept\.$/);
    });

    // I3: Settings sends playerLocalOnly false for a bind that is not loopback (empty included)
    for (const [name, bind] of [['empty', 'TAGAVE_PLAYER_BIND=\n'], ['absent', '']] as const) {
      it(`replace token with the player's bind ${name}: no app setting changes, the app not restarted`, async () => {
        await writeFile(join(dir, '.env'), ENV_ON.replace('TAGAVE_PLAYER_BIND=127.0.0.1\n', bind));
        const fake = fakeDocker();
        const run = await turnOn(fake, { token: TOKEN, playerLocalOnly: false });
        expect(run.status).toBe('succeeded');
        expect(envGet(await env(), 'TAGAVE_PLAYER_BIND') ?? '').toBe('');
        expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
        expect(run.log.some((l) => l.message.includes('no restart'))).toBe(true);
      });
    }

    it('the snapshot: written mode 600 before the first change, never a token, the swap noted; gone once the run ended', async () => {
      const fake = fakeDocker();
      const snapPath = join(dir, '.updater', 'tunnel-snapshot.json');
      const seen: Array<{ at: string; text: string; mode: number; tokenFile: string }> = [];
      const docker: typeof fake.docker = async (args, opts) => {
        const j = args.join(' ');
        // before the check connector (nothing swapped yet) and once cloudflared is recreated (after the swap)
        if (args[0] === 'run' || j === 'compose --profile tunnel up -d --no-deps --force-recreate tunnel') {
          seen.push({ at: args[0]!, text: await readFile(snapPath, 'utf8'), mode: (await stat(snapPath)).mode & 0o777, tokenFile: await readFile(tokenPath(), 'utf8') });
        }
        return fake.docker(args, opts);
      };
      const run = await turnOn({ ...fake, docker }, { token: TOKEN });
      expect(run.status).toBe('succeeded');
      expect(seen).toHaveLength(2);
      const [before, after] = seen.map((x) => ({ ...x, snap: JSON.parse(x.text) as Record<string, unknown> }));
      expect(before!.mode).toBe(0o600);
      // .env and the old token as they were when the snapshot was taken
      expect(before!.tokenFile).toBe(`${OLD_TOKEN}\n`);
      expect(before!.snap).toMatchObject({ runId: 'run1', action: 'enable', env: ENV_ON, running: ['app', 'player', 'tunnel'], deleteToken: false });
      expect(before!.snap['token']).toMatchObject({ existed: true, mode: 0o600 });
      expect(before!.snap['done']).toEqual(['preflight', 'token']);
      // the replacement is on disk before it starts
      expect(after!.snap['done']).toEqual(['preflight', 'token', 'swapping', 'token swapped', 'replacing']);
      expect(after!.snap['lastStep']).toBe('replacing');
      for (const x of seen) {
        expect(x.text).not.toContain(TOKEN);
        expect(x.text).not.toContain(OLD_TOKEN);
      }
      await expect(stat(snapPath)).rejects.toThrow();
    });

    it('the snapshot stays after a roll back that did not finish, without a token', async () => {
      const run = await turnOn(fakeDocker(), { token: TOKEN, publicUrl: 'https://new.example.com' }, async () => ({ ok: false, detail: 'no answer' }));
      expect(run.status).toBe('rollback_failed');
      const text = await readFile(join(dir, '.updater', 'tunnel-snapshot.json'), 'utf8');
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(OLD_TOKEN);
      expect(JSON.parse(text)).toMatchObject({ env: ENV_ON });
    });

    it('replace token and address, the switch fails: .env and the address back, the new token and the running cloudflared kept', async () => {
      const fake = fakeDocker();
      const NEXT = 'https://tagave.example.org';
      const health = async () => (envGet(await env(), 'PUBLIC_URL') === NEXT ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' });
      const run = await turnOn(fake, { token: TOKEN, publicUrl: NEXT }, health);
      expect(run.status).toBe('rolled_back');
      expect(run.steps.find((s) => s.id === 'switch')!.status).toBe('failed');
      expect(await env()).toBe(ENV_ON);
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
      // recreated once, on the new token, and left running
      expect(fake.lines().filter((l) => l === 'compose --profile tunnel up -d --no-deps --force-recreate tunnel')).toHaveLength(1);
      expect(fake.lines()).not.toContain('compose --profile tunnel rm --stop --force tunnel');
      expect(fake.lines().filter((l) => l === 'compose up -d app player')).toHaveLength(2);
      expect(run.log.at(-1)!.message).toMatch(/new token/);
      expect(run.log.map((l) => l.message)).toContain('the new token stays in secrets/tunnel-token (Cloudflare may refuse the old one already)');
      await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
    });

    describe('a token of another tunnel', () => {
      const OTHER_ID = '22222222-bbbb-4bbb-8bbb-222222222222';
      const NOW_ON = cfToken('acc0001', RUNNING_ID, 'b2xkLXNlY3JldA==');
      const ROTATED = cfToken('acc0001', RUNNING_ID, 'bmV3LXNlY3JldA==');
      const OTHER = cfToken('acc0001', OTHER_ID, 'b3RoZXItc2VjcmV0');
      const OTHER_ROTATED = cfToken('acc0001', OTHER_ID, 'b3RoZXItcm90YXRlZA==');
      const OTHER_ACCOUNT = cfToken('acc0002', RUNNING_ID, 'b3RoZXItc2VjcmV0');
      const ANOTHER = 'This token is for another tunnel. Turn the tunnel off first, then turn it on with this token. Nothing was changed.';
      const SAVED_ANOTHER = 'The saved token is for another tunnel than the one running. Replace it with a token of the running tunnel, or turn the tunnel off first, then turn it on again. Nothing was changed.';
      const CANT_TELL = "tagave can't tell which tunnel is running. Turn the tunnel off first, then turn it on with this token. Nothing was changed.";
      const CANT_TELL_SAVED = "tagave can't tell which tunnel is running. Turn the tunnel off first, then turn it on again. Nothing was changed.";
      const moved = (fake: ReturnType<typeof fakeDocker>) => fake.lines().filter((l) => /^(run|rm|compose (--profile tunnel )?(up|rm|stop)) /.test(l));
      beforeEach(() => writeFile(tokenPath(), `${NOW_ON}\n`, { mode: 0o600 }));

      // Final review: install-tagave.sh enable-tunnel --no-start saves another tunnel's token while the old connector serves.
      it.each([
        ['another tunnel', NOW_ON, OTHER, ANOTHER],
        ["the saved token's tunnel, not the running one", OTHER, OTHER_ROTATED, ANOTHER],
        ['the address changes with a saved token of another tunnel', OTHER, null, SAVED_ANOTHER],
      ])('%s: refused in preflight; cloudflared, .env and the token file untouched', async (_, savedToken, token, why) => {
        await writeFile(tokenPath(), `${savedToken}\n`);
        const before = await stat(tokenPath());
        const fake = fakeDocker();
        const run = await turnOn(fake, { token, publicUrl: token === null ? 'https://new.example.com' : ADDRESS });
        expect(run).toMatchObject({ status: 'failed', leftChanged: false });
        expect(run.reason).toBe(why);
        expect(run.steps.find((x) => x.id === 'preflight')!.status).toBe('failed');
        // no check connector, nothing started, stopped or removed
        expect(fake.checkFiles).toEqual([]);
        expect(fake.lines().filter((l) => /^(run|rm|pull|compose (--profile tunnel )?(up|rm|stop)) /.test(l))).toEqual([]);
        const after = await stat(tokenPath());
        expect([after.ino, after.mtimeMs, after.uid, after.gid, after.mode]).toEqual([before.ino, before.mtimeMs, before.uid, before.gid, before.mode]);
        expect(await env()).toBe(ENV_ON);
        expect(await readdir(join(dir, 'secrets'))).toEqual(['tunnel-token']);
        expect(chowns).toEqual([]);
        for (const text of [JSON.stringify(run), JSON.stringify(saved), JSON.stringify(fake.calls)]) {
          for (const secret of [NOW_ON, OTHER, OTHER_ROTATED, 'acc000', RUNNING_ID, OTHER_ID, 'b2xkLXNlY3JldA', 'b3RoZXItc2VjcmV0']) expect(text).not.toContain(secret);
        }
      });

      it('a token of the running tunnel is taken though the saved one is of another', async () => {
        await writeFile(tokenPath(), `${OTHER}\n`);
        expect((await turnOn(fakeDocker(), { token: ROTATED })).status).toBe('succeeded');
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${ROTATED}\n`);
      });

      it.each([
        ['no answer, or not JSON', null],
        ['no uuid', '99999999-cccc'],
        ['the zero uuid', '00000000-0000-0000-0000-000000000000'],
      ])('the running connector does not say its tunnel (%s): refused with a new token and with the saved one', async (_, id) => {
        for (const [token, why] of [[ROTATED, CANT_TELL], [null, CANT_TELL_SAVED]] as const) {
          const fake = fakeDocker({ tunnelId: () => id });
          const run = await turnOn(fake, { token });
          expect(run).toMatchObject({ status: 'failed', leftChanged: false, reason: why });
          expect(moved(fake)).toEqual([]);
          expect(await env()).toBe(ENV_ON);
          expect(await readFile(tokenPath(), 'utf8')).toBe(`${NOW_ON}\n`);
        }
      });

      // Review r4: cloudflared gives up on a refused token and Docker restarts it; it reads the saved file each time.
      it.each([
        ['from the start', 1, () => null],
        ['after the pull', 2, (n: number) => (n === 1 ? RUNNING_ID : null)],
      ])('cloudflared restarts in a loop %s and says no tunnel: compared with the saved token', async (_, loopsFrom, tunnelId) => {
        const other = fakeDocker({ loopsFrom, tunnelId });
        expect(await turnOn(other, { token: OTHER })).toMatchObject({ status: 'failed', leftChanged: false, reason: ANOTHER });
        expect(moved(other)).toEqual([]);
        // Change address: the saved token is proved, and refused
        expect((await turnOn(fakeDocker({ loopsFrom, tunnelId, checkReady: false, checkExited: true }), { token: null })).reason).toMatch(/^Cloudflare did not accept the saved token/);
        const fake = fakeDocker({ loopsFrom, tunnelId });
        expect((await turnOn(fake, { token: ROTATED })).status).toBe('succeeded');
        expect(fake.checkFiles).toEqual([`${ROTATED}\n`]);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${ROTATED}\n`);
      });

      it('a connector that answers a moment later is waited for', async () => {
        expect((await turnOn(fakeDocker({ tunnelId: (n) => (n < 3 ? null : RUNNING_ID) }), { token: ROTATED })).status).toBe('succeeded');
      });

      it('asked again after the pull: another tunnel running by then is refused, nothing changed', async () => {
        for (const [token, why] of [[ROTATED, ANOTHER], [null, SAVED_ANOTHER]] as const) {
          const fake = fakeDocker({ tunnelId: (n) => (n === 1 ? RUNNING_ID : OTHER_ID) });
          const run = await turnOn(fake, { token });
          expect(run).toMatchObject({ status: 'failed', leftChanged: false, reason: why });
          expect(fake.lines().some((l) => l.startsWith('pull '))).toBe(true);
          expect(moved(fake)).toEqual([]);
          expect(await readFile(tokenPath(), 'utf8')).toBe(`${NOW_ON}\n`);
        }
      });

      it('the profile on but cloudflared stopped: compared with the saved token (its tunnel and account), the connector is not asked', async () => {
        for (const token of [OTHER, OTHER_ACCOUNT]) {
          const fake = fakeDocker({ running: ['app', 'player'], tunnelId: () => null });
          expect((await turnOn(fake, { token })).reason).toBe(ANOTHER);
          expect(fake.lines().some((l) => l.includes('/diag/tunnel'))).toBe(false);
        }
        expect((await turnOn(fakeDocker({ running: ['app', 'player'], tunnelId: () => null }), { token: ROTATED })).status).toBe('succeeded');
      });

      it('a rotated token of the same tunnel is taken, and kept after a roll back', async () => {
        const run = await turnOn(fakeDocker({ proof: 4 }), { token: ROTATED });
        expect(run).toMatchObject({ status: 'rolled_back', leftChanged: true });
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${ROTATED}\n`);
      });

      it('with the tunnel off it is taken; a roll back puts the saved one back', async () => {
        tunnelRuns = false;
        await writeFile(join(dir, '.env'), ENV_OFF);
        const run = await turnOn(fakeDocker({ proof: 4 }), { token: OTHER });
        expect(run).toMatchObject({ status: 'rolled_back', leftChanged: false });
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${NOW_ON}\n`);
        expect((await turnOn(fakeDocker(), { token: OTHER })).status).toBe('succeeded');
      });

      // Codex r2: a running cloudflared outlives its token file
      it.each([['garbled', 'garbled\n'], ['missing', null]])('the saved token is %s: while cloudflared runs only a token of its tunnel is taken; any when it does not', async (_, text) => {
        const put = () => (text === null ? rm(tokenPath(), { force: true }) : writeFile(tokenPath(), text));
        await put();
        const fake = fakeDocker();
        expect(await turnOn(fake, { token: OTHER })).toMatchObject({ status: 'failed', leftChanged: false, reason: ANOTHER });
        expect(moved(fake)).toEqual([]);
        expect(await env()).toBe(ENV_ON);
        expect(await readFile(tokenPath(), 'utf8').catch(() => null)).toBe(text);
        expect((await turnOn(fakeDocker(), { token: ROTATED })).status).toBe('succeeded');
        await put();
        tunnelRuns = false;
        expect((await turnOn(fakeDocker(), { token: OTHER })).status).toBe('succeeded');
      });

      it('a token that does not say its tunnel, pasted or saved, is refused while cloudflared runs', async () => {
        const GARBLED = 'abcd1234efgh5678ijkl9012mnop3456/qrst+uvwx=';
        expect((await turnOn(fakeDocker(), { token: GARBLED })).reason).toBe(CANT_TELL);
        await writeFile(tokenPath(), `${GARBLED}\n`);
        const fake = fakeDocker();
        expect((await turnOn(fake, { token: null })).reason).toBe(CANT_TELL_SAVED);
        expect(moved(fake)).toEqual([]);
      });

      it('cloudflared runs though the profile is off in .env: another tunnel is refused too', async () => {
        await writeFile(join(dir, '.env'), ENV_OFF);
        expect((await turnOn(fakeDocker(), { token: OTHER })).reason).toMatch(/^This token is for another tunnel/);
      });

      it('.tunnel-token.bak is there until the run is saved as ended', async () => {
        const bak: Array<[string, boolean]> = [];
        const run = await turnOn(fakeDocker(), { token: ROTATED }, undefined, undefined, {
          save: async (r) => { bak.push([r.status, await stat(join(dir, 'secrets', '.tunnel-token.bak')).then(() => true, () => false)]); },
        });
        expect(run.status).toBe('succeeded');
        expect(bak.find(([s]) => s === 'succeeded')).toEqual(['succeeded', true]);
        await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
      });
    });

    // Codex r1 #4
    it('a kept new token: TAGAVE_TUNNEL_USER follows its owner, the rest of .env is as it was', async () => {
      const before = ENV_ON.replace('TAGAVE_TUNNEL_USER=\n', 'TAGAVE_TUNNEL_USER=1000:1000\n');
      await writeFile(join(dir, '.env'), before);
      const run = await turnOn(fakeDocker({ reaches: false }), { token: TOKEN });
      expect(run.status).toBe('rolled_back');
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
      expect(chowns).toContainEqual(['secrets/.tunnel-token.new', 65532, 65532]);
      expect(await env()).toBe(ENV_ON);
      // also when the run failed between the swap and its .env write
      await writeFile(join(dir, '.env'), before);
      await writeFile(tokenPath(), `${OLD_TOKEN}\n`);
      await rm(join(dir, '.env.bak'), { force: true });
      await mkdir(join(dir, '.env.bak'));
      expect((await turnOn(fakeDocker({ rootless: true }), { token: TOKEN })).status).toBe('rolled_back');
      expect(await env()).toBe(ENV_ON.replace('TAGAVE_TUNNEL_USER=\n', 'TAGAVE_TUNNEL_USER=0:0\n'));
    });

    // Final review: until its replacement begins, the connector on the old token is left alone.
    it.each([
      ['.env.bak cannot be written', async () => { await mkdir(join(dir, '.env.bak')); }],
      ["'replacing' cannot be saved", async () => {
        vi.spyOn(TunnelOperation.prototype as unknown as { note: (point: string) => Promise<void> }, 'note').mockImplementation(async (point) => { if (point === 'replacing') throw new Error('ENOSPC'); });
      }],
    ])('a failure between the token swap and the replacement (%s): cloudflared is not recreated, the new token kept', async (_, breakIt) => {
      await breakIt();
      const fake = fakeDocker();
      const run = await turnOn(fake, { token: TOKEN }).finally(() => vi.restoreAllMocks());
      expect(run).toMatchObject({ status: 'rolled_back', leftChanged: true });
      expect(run.reason).toMatch(/^unexpected error: .*\. The new token is kept\. To use it, run docker compose up -d --force-recreate tunnel in the install folder\.$/);
      expect(run.log.at(-1)!.message).toBe("rolled back: tagave's address is as before; the tunnel stays on, cloudflared was not restarted");
      expect(fake.lines().some((l) => /^compose .*(up|rm) /.test(l))).toBe(false);
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
      expect(await env()).toBe(ENV_ON);
    });

    // Codex r1 #6
    it("the check connector's name is somebody else's container: refused naming it, never removed", async () => {
      for (const o of [{ nameTaken: 'other' }, { nameRace: true }] as FakeOptions[]) {
        const fake = fakeDocker(o);
        const run = await turnOn(fake, { token: TOKEN });
        expect(run.status).toBe('failed');
        expect(run.reason).toMatch(/Nothing was changed\.$/);
        expect(fake.lines().some((l) => l.startsWith('rm '))).toBe(false);
        expect(fake.named()).toBe('');
        if (o.nameTaken) expect(run.reason).toBe('a container named t1-tunnel-check is already here and is not this install\'s: rename or remove it, then try again. Nothing was changed.');
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
      }
    });

    it('a check connector this install left is removed first; with no answer from Docker nothing is removed', async () => {
      const left = fakeDocker({ nameTaken: 'ours' });
      expect((await turnOn(left, { token: TOKEN })).status).toBe('succeeded');
      expect(left.lines().filter((l) => l === 'rm -f t1-tunnel-check')).toHaveLength(2);
      await writeFile(tokenPath(), `${OLD_TOKEN}\n`);
      const down = fakeDocker({ inspectFails: true });
      const run = await turnOn(down, { token: TOKEN });
      expect(run.status).toBe('failed');
      expect(run.reason).toContain('t1-tunnel-check');
      expect(down.lines().some((l) => l.startsWith('rm ') || l.startsWith('run '))).toBe(false);
    });

    // Codex r2
    const LEFT = 'The check connector t1-tunnel-check may still run. Remove it with docker rm -f t1-tunnel-check, or turn the tunnel off with ./install-tagave.sh disable-tunnel in the install folder.';
    it.each([
      ['the new token never connects', { checkReady: false }, /^Cloudflare did not accept the new token/],
      ['the new token connects', {}, /^could not remove the check connector/],
      ['an earlier run left it', { nameTaken: 'ours' }, /^could not remove the check connector/],
    ] as Array<[string, FakeOptions, RegExp]>)('a check connector that stays (%s): an incomplete roll back naming it, the old token serving', async (_, o, why) => {
      const fake = fakeDocker({ ...o, checkStuck: true });
      const run = await turnOn(fake, { token: TOKEN });
      expect(run).toMatchObject({ status: 'rolled_back', leftChanged: true });
      expect(run.steps.find((s) => s.id === 'rollback')!.status).toBe('failed');
      expect(run.reason).toMatch(why);
      expect(run.reason!.endsWith(LEFT)).toBe(true);
      expect(run.reason).not.toContain('Nothing was changed');
      expect(saved.filter((r) => r.status !== 'running').every((r) => r.leftChanged)).toBe(true);
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
      expect(fake.lines().some((l) => l.includes('--force-recreate'))).toBe(false);
    });

    it('a cloudflared the owner had stopped stays stopped after a roll back; .env and the token are as they were', async () => {
      for (const o of [{ proof: 4 }, { ready: false }] as FakeOptions[]) {
        const fake = fakeDocker({ ...o, running: ['app', 'player'] });
        const run = await turnOn(fake, { token: TOKEN });
        expect(run).toMatchObject({ status: 'rolled_back', leftChanged: false });
        expect(await env()).toBe(ENV_ON);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
        const l = fake.lines();
        expect(l.lastIndexOf('compose --profile tunnel rm --stop --force tunnel')).toBeGreaterThan(l.lastIndexOf('compose --profile tunnel up -d --no-deps --force-recreate tunnel'));
      }
    });

    it('the check connector joins the network app and tunnel share, by its resolved name', async () => {
      const fake = fakeDocker({ networks: { app: ['updater', 'default'], tunnel: ['default', 'edge'], names: { default: 'music-net', edge: 'edge-net', updater: 't1_updater' } } });
      expect((await turnOn(fake, { token: TOKEN })).status).toBe('succeeded');
      const check = fake.calls.find((c) => c.args[0] === 'run')!.args;
      expect(check[check.indexOf('--network') + 1]).toBe('music-net');
    });

    it.each(['[::1]', '::1', '192.168.1.10', '[fd00::10]'])("replace token with the player's bind %s: kept as it is, no restart", async (bind) => {
      const before = ENV_ON.replace('TAGAVE_PLAYER_BIND=127.0.0.1', `TAGAVE_PLAYER_BIND=${bind}`);
      await writeFile(join(dir, '.env'), before);
      const fake = fakeDocker();
      expect((await turnOn(fake, { token: TOKEN, playerLocalOnly: bind.includes('::1') && !bind.includes('fd00') })).status).toBe('succeeded');
      expect(await env()).toBe(before);
      expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
    });

    it('the end cannot be saved: the snapshot and .tunnel-token.bak stay', async () => {
      const run = await turnOn(fakeDocker(), { token: TOKEN }, undefined, undefined, {
        save: async (r) => { if (r.status !== 'running') throw new Error('ENOSPC'); },
      });
      expect(run.status).toBe('succeeded');
      expect(await readFile(join(dir, 'secrets', '.tunnel-token.bak'), 'utf8')).toBe(`${OLD_TOKEN}\n`);
      expect(JSON.parse(await readFile(join(dir, '.updater', 'tunnel-snapshot.json'), 'utf8')).done).toContain('verify');
    });

    // Codex r1 #11
    it('a snapshot kept from a roll back that did not finish is neither deleted nor replaced', async () => {
      const path = join(dir, '.updater', 'tunnel-snapshot.json');
      await mkdir(join(dir, '.updater'));
      await writeFile(path, '{"runId":"earlier"}');
      await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${OLD_TOKEN}\n`, { mode: 0o600 });
      expect((await turnOn(fakeDocker(), { token: TOKEN })).reason).toContain('.tunnel-token.bak is left');
      expect(await readFile(path, 'utf8')).toBe('{"runId":"earlier"}');
      await rm(join(dir, 'secrets', '.tunnel-token.bak'));
      const run = await turnOn(fakeDocker(), { token: TOKEN });
      expect(run.status).toBe('failed');
      expect(run.reason).toBe('.updater/tunnel-snapshot.json is left from a run that did not finish: it holds .env from before that run. Put .env right, then delete it. Nothing was changed.');
      expect(await readFile(path, 'utf8')).toBe('{"runId":"earlier"}');
    });

    it('a value .env cannot take back is refused in preflight, not at the switch', async () => {
      await writeFile(join(dir, '.env'), ENV_ON.replace('http://nas.local:3100', 'http://*.local:3100'));
      const fake = fakeDocker();
      const run = await turnOn(fake, { token: TOKEN });
      expect(run.status).toBe('failed');
      expect(run.reason).toMatch(/^refusing to write ALLOWED_ORIGINS: .*\. Nothing was changed\.$/);
      expect(fake.lines().some((l) => l.startsWith('run ') || l.includes(' up '))).toBe(false);
    });

    it('rootless: the check connector runs as 0:0', async () => {
      const fake = fakeDocker({ rootless: true });
      const run = await turnOn(fake, { token: TOKEN });
      expect(run.status).toBe('succeeded');
      const check = fake.calls.find((c) => c.args[0] === 'run')!.args;
      expect(check[check.indexOf('--user') + 1]).toBe('0:0');
      expect(chowns).toEqual([]);
    });

    it('both tokens stay out of argv, the saved run, logs and every file but the token file', async () => {
      const bad = fakeDocker({ checkReady: false, logToken: TOKEN });
      const r1 = await turnOn(bad, { token: `sudo cloudflared service install ${TOKEN}\r\n` });
      expect(r1.status).toBe('failed');
      const late = fakeDocker({ ready: false, logToken: OLD_TOKEN });
      const r2 = await turnOn(late, { token: TOKEN });
      expect(r2.status).toBe('rolled_back');
      const seen = [...[...bad.calls, ...late.calls].map((c) => JSON.stringify(c)), JSON.stringify(saved), JSON.stringify(r1), JSON.stringify(r2)];
      for (const f of await filesUnder(dir)) if (f !== tokenPath()) seen.push(await readFile(f, 'utf8'));
      for (const text of seen) {
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(OLD_TOKEN);
      }
    });

    it('kept token, cloudflared not ready: the saved token is masked too', async () => {
      // one only the run's own mask catches
      const OLD_TOKEN = 'zyxw9876vuts5432rqpo1098nmlk7654/jihg+fedc=';
      await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
      // not running: one that does not decode is not used while cloudflared runs
      const fake = fakeDocker({ ready: false, logToken: OLD_TOKEN, running: ['app', 'player'] });
      const run = await turnOn(fake, { token: null });
      expect(run.status).toBe('rolled_back');
      // nothing was pasted: the fix is Replace token, not copy it again
      expect(run.reason).toMatch(/^Cloudflare did not accept the saved token\. Copy a new token from Cloudflare/);
      expect(run.log.some((l) => l.message.endsWith('Invalid tunnel secret" ***'))).toBe(true);
      for (const text of [JSON.stringify(run), JSON.stringify(saved), ...fake.calls.map((c) => JSON.stringify(c))]) expect(text).not.toContain(OLD_TOKEN);
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
    });

    // Review r4: the tunnel id says which tunnel, not whether the saved token still works.
    it.each([
      ['never connects', { checkReady: false }, /^Cloudflare did not accept the saved token\. Copy a new token from Cloudflare\. Nothing/],
      ['is refused', { checkReady: false, checkExited: true }, /^Cloudflare did not accept the saved token\. Copy a new token from Cloudflare\. Nothing/],
    ])('change address, the saved token %s: failed, nothing changed, the serving connector and the token file untouched', async (_, o, why) => {
      for (const rootless of [false, true]) {
        const before = await stat(tokenPath());
        chowns = [];
        const fake = fakeDocker({ ...o, rootless, logToken: OLD_TOKEN });
        const run = await turnOn(fake, { token: null, publicUrl: 'https://new.example.com' });
        expect(run).toMatchObject({ status: 'failed', leftChanged: false });
        expect(run.reason).toMatch(why);
        expect(run.reason).toMatch(/Nothing was changed\.$/);
        expect(fake.checkFiles).toEqual([`${OLD_TOKEN}\n`]);
        expect(fake.named()).toBeNull();
        expect(fake.lines().filter((l) => /^compose (--profile tunnel )?(up|rm|stop) /.test(l))).toEqual([]);
        // a copy is proved, as the user cloudflared will run as: the saved file keeps its owner and mode throughout
        expect(chowns).toEqual(rootless ? [] : [['secrets/.tunnel-token.new', 65532, 65532]]);
        const after = await stat(tokenPath());
        expect([after.ino, after.ctimeMs, after.mode]).toEqual([before.ino, before.ctimeMs, before.mode]);
        expect(await readdir(join(dir, 'secrets'))).toEqual(['tunnel-token']);
        expect(await env()).toBe(ENV_ON);
        expect(JSON.stringify([run, saved, fake.calls])).not.toContain(OLD_TOKEN);
      }
    });

    it('change address: the saved token is proved, its copy deleted, then the file handed over and cloudflared recreated; a later failure hands it back', async () => {
      for (const [o, status] of [[{}, 'succeeded'], [{ proof: 4 }, 'rolled_back']] as const) {
        const { uid, gid } = await stat(tokenPath());
        chowns = [];
        const fake = fakeDocker(o);
        expect((await turnOn(fake, { token: null, publicUrl: 'https://new.example.com' })).status).toBe(status);
        expect(chowns).toEqual([['secrets/.tunnel-token.new', 65532, 65532], ['secrets/tunnel-token', 65532, 65532], ...(status === 'rolled_back' ? [['secrets/tunnel-token', uid, gid]] : [])]);
        const l = fake.lines();
        expect(l.indexOf('rm -f t1-tunnel-check')).toBeGreaterThan(l.findIndex((x) => x.startsWith('run -d')));
        expect(l.indexOf('compose --profile tunnel up -d --no-deps --force-recreate tunnel')).toBeGreaterThan(l.indexOf('rm -f t1-tunnel-check'));
        expect(await readdir(join(dir, 'secrets'))).toEqual(['tunnel-token']);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
        await writeFile(join(dir, '.env'), ENV_ON);
      }
    });

    it('a saved token is not proved when cloudflared does not run: nothing serves that a bad one could take down', async () => {
      const fake = fakeDocker({ running: ['app', 'player'] });
      expect((await turnOn(fake, { token: null })).status).toBe('succeeded');
      expect(fake.checkFiles).toEqual([]);
    });

    it('change address, no token: token file untouched, old https address kept in ALLOWED_ORIGINS', async () => {
      const fake = fakeDocker();
      const before = await stat(tokenPath());
      const run = await turnOn(fake, { token: null, publicUrl: 'HTTPS://Tagave.Example.org/' });
      expect(run.status).toBe('succeeded');
      expect(run.steps.find((s) => s.id === 'token')!.status).not.toBe('failed');
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
      expect((await stat(tokenPath())).mtimeMs).toBe(before.mtimeMs);
      await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
      const e = await env();
      expect(envGet(e, 'PUBLIC_URL')).toBe('https://tagave.example.org');
      expect(envGet(e, 'ALLOWED_ORIGINS')).toBe(`http://nas.local:3100,${ADDRESS}`);
      expect(envGet(e, 'TAGAVE_PRE_TUNNEL_URL')).toBe('http://192.168.1.10:3100');
      expect(fake.lines()).toContain('compose up -d app player');
    });
  });

  it('rootful: chown 65532 and TAGAVE_TUNNEL_USER empty; rootless: no chown and 0:0', async () => {
    const rootful = await turnOn(fakeDocker(), { token: TOKEN });
    expect(rootful.status).toBe('succeeded');
    expect(chowns).toContainEqual(['secrets/.tunnel-token.new', 65532, 65532]);
    expect(envGet(await env(), 'TAGAVE_TUNNEL_USER')).toBe('');

    await writeFile(join(dir, '.env'), ENV_OFF);
    await rm(join(dir, 'secrets'), { recursive: true });
    chowns = [];
    const rootless = await turnOn(fakeDocker({ rootless: true }), { token: TOKEN });
    expect(rootless.status).toBe('succeeded');
    expect(chowns).toEqual([]);
    expect(envGet(await env(), 'TAGAVE_TUNNEL_USER')).toBe('0:0');
  });

  it('enable: preflight asks compose which image cloudflared would run, with the pin, before anything is written', async () => {
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('succeeded');
    const at = fake.lines().indexOf('compose --profile tunnel config --format json');
    expect(at).toBeGreaterThan(-1);
    // compose reads the pin this run writes, over whatever .env holds now
    expect(fake.calls[at]!.opts?.env).toEqual({ TAGAVE_DIGEST_TUNNEL: digest('72') });
    expect(at).toBeLessThan(fake.lines().indexOf('compose --profile tunnel up -d --no-deps --force-recreate tunnel'));
  });

  it.each([
    ['an override with another tag', 'cloudflare/cloudflared:latest'],
    ["a digest that is not the release's", `cloudflare/cloudflared:2026.10.7@${digest('99')}`],
  ])('enable: compose would run %s → refused in preflight, naming the image, nothing changed', async (_, image) => {
    const fake = fakeDocker({ image });
    const run = await turnOn(fake, { token: TOKEN });
    expect(run.status).toBe('failed');
    expect(run.steps.find((s) => s.id === 'preflight')!.status).toBe('failed');
    expect(run.reason).toContain(image);
    expect(run.reason).toContain(`cloudflare/cloudflared:2026.10.7@${digest('72')}`);
    expect(run.reason).toMatch(/Nothing was changed\.$/);
    expect(await env()).toBe(ENV_OFF);
    await expect(stat(join(dir, 'secrets'))).rejects.toThrow();
    await expect(stat(join(dir, '.env.bak'))).rejects.toThrow();
    expect(fake.lines().some((l) => l.includes(' up '))).toBe(false);
  });

  it('enable: a release that pins no cloudflared is refused in preflight, readably', async () => {
    const fake = fakeDocker();
    const run = await turnOn(fake, { token: TOKEN }, undefined, release(true));
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('the 0.10.0 release does not pin cloudflared; update tagave first. Nothing was changed.');
    expect(await env()).toBe(ENV_OFF);
  });

  it('TunnelOperation takes enable runs only', () => {
    const run = newTunnelRun('x', 'disable', 'http://192.168.1.10:3100', new Date());
    expect(() => new TunnelOperation({ installDir: dir } as TunnelDeps, run, { token: null, playerLocalOnly: true })).toThrow(/turns the tunnel off/);
  });

  const kept = parity.cases.find((c) => c.keptToken)!;
  it(`parity: ${kept.name}`, async () => {
    await writeFile(join(dir, '.env'), envOf({ TAGAVE_VERSION: '0.10.0', ...kept.before }));
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(tokenPath(), `${OLD_TOKEN}\n`, { mode: 0o600 });
    // the test user stands in for 4321: anyone but cloudflared's own user
    expect((await stat(tokenPath())).uid).not.toBe(65532);
    const fake = fakeDocker({ rootless: kept.keptToken!.docker === 'rootless' });
    const run = await turnOn(fake, { token: null, playerLocalOnly: kept.input.playerLocalOnly, publicUrl: kept.input.publicUrl });
    expect(run.status).toBe('succeeded');
    expect(chowns).toEqual([['secrets/tunnel-token', ...kept.keptToken!.chown]]);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${OLD_TOKEN}\n`);
    const e = await env();
    expect(envGet(e, 'TAGAVE_TUNNEL_USER')).toBe(kept.input.tunnelUser);
    for (const k of TUNNEL_KEYS) expect([k, envGet(e, k)]).toEqual([k, kept.after[k] ?? null]);
    for (const [k, v] of Object.entries(kept.updaterOnly)) expect([k, envGet(e, k)]).toEqual([k, v]);
  });
});

describe('TUNNEL_ID_SCRIPT (run with node against a local server)', () => {
  it('prints the tunnel id of the answer and nothing else; nothing at all without one', async () => {
    let body = '';
    let status = 200;
    const server = createServer((_, res) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }); res.end(body); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/diag/tunnel`;
    const probe = () => new Promise<[boolean, string]>((resolve) => {
      execFile(process.execPath, ['-e', TUNNEL_ID_SCRIPT], { env: { PATH: process.env['PATH'] ?? '', TAGAVE_PROBE_URL: url }, timeout: 15_000 }, (err, out, stderr) => resolve([err === null, `${out}${stderr}`]));
    });
    try {
      // as cloudflared 2026.10.7 answers
      body = `{"tunnelID":"${RUNNING_ID}","connectorID":"5641bca7-a776-4029-9c8b-6036b25f6f02","icmp_sources":["172.21.0.2","::1"]}\n`;
      expect(await probe()).toEqual([true, RUNNING_ID]);
      status = 500;
      expect(await probe()).toEqual([false, '']);
      status = 200;
      for (body of ['404 page not found', 'null', '{}', '{"tunnelID":7}', `{"tunnelID":"${RUNNING_ID} x"}`]) expect(await probe()).toEqual([false, '']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('proofProbeScript (run with node against a local server)', () => {
  const SECRET = 'b'.repeat(64);
  const NONCE = '00112233445566778899aabbccddeeff';
  const good = createHmac('sha256', SECRET).update(`tagave-tunnel-proof\n${NONCE}`).digest('hex');
  let server: Server;
  let base: string;
  let answer: (url: string) => { status: number; headers?: Record<string, string>; body?: string };
  const seen: string[] = [];

  beforeEach(async () => {
    seen.length = 0;
    server = createServer((req, res) => {
      seen.push(req.url ?? '');
      const a = answer(req.url ?? '');
      res.writeHead(a.status, a.headers ?? {});
      res.end(a.body ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const probe = (env: Record<string, string> = {}) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(
        process.execPath,
        ['-e', proofProbeScript()],
        { env: { PATH: process.env['PATH'] ?? '', APP_SECRET: SECRET, TAGAVE_PROBE_URL: base, TAGAVE_PROBE_NONCE: NONCE, ...env }, timeout: 15_000 },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: `${stdout}${stderr}` }),
      );
    });

  it('exits 0 on a 200 JSON with the right proof, asking /api/v1/tunnel/proof?n=<nonce>', async () => {
    answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof: good }) });
    const r = await probe();
    expect(r.code).toBe(0);
    expect(seen).toEqual([`/api/v1/tunnel/proof?n=${NONCE}`]);
    expect(r.out).toBe('');
  });

  it('exits 3 on a redirect, without following it', async () => {
    answer = (url) => (url.startsWith('/api/') ? { status: 302, headers: { location: '/cdn-cgi/access/login' } } : { status: 200, body: JSON.stringify({ proof: good }) });
    const r = await probe();
    expect(r.code).toBe(3);
    expect(seen).toEqual([`/api/v1/tunnel/proof?n=${NONCE}`]);
    expect(r.out).toBe('');
  });

  it('exits 4 on a wrong proof (another tagave) or a 200 that is not the proof', async () => {
    const other = createHmac('sha256', 'c'.repeat(64)).update(`tagave-tunnel-proof\n${NONCE}`).digest('hex');
    answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof: other }) });
    const r = await probe();
    expect(r.code).toBe(4);
    expect(r.out).not.toContain(good);
    expect(r.out).not.toContain(SECRET);
    answer = () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>sign in</html>' });
    expect((await probe()).code).toBe(4);
  });

  it.each([401, 403])('exits 3 on a %i (Cloudflare Access answering a non-browser fetch)', async (status) => {
    answer = () => ({ status, body: 'Forbidden' });
    expect((await probe()).code).toBe(3);
  });

  it('exits 4 on a proof of the right length in characters but not in bytes', async () => {
    answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proof: 'é'.repeat(good.length) }) });
    const r = await probe();
    expect(r.code).toBe(4);
    expect(r.out).toBe('');
  });

  it('exits 1 on anything else: a 404, no server, no APP_SECRET, a bad nonce', async () => {
    answer = () => ({ status: 404, body: 'not found' });
    expect((await probe()).code).toBe(1);
    answer = () => ({ status: 200, body: JSON.stringify({ proof: good }) });
    expect((await probe({ APP_SECRET: '' })).code).toBe(1);
    expect((await probe({ TAGAVE_PROBE_NONCE: 'x' })).code).toBe(1);
    expect((await probe({ TAGAVE_PROBE_URL: 'http://127.0.0.1:1' })).code).toBe(1);
  });
});
