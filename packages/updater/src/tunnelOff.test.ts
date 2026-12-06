import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TunnelRun } from '@tagave/shared/tunnel';
import { envGet } from './envFile.js';
import { digest } from './release.testkit.js';
import { assertAllowed } from './argv-guard.testkit.js';
import type { CommandResult, RunOptions } from './runner.js';
import { newTunnelRun, type TunnelBaseDeps } from './tunnelBase.js';
import { TunnelOffOperation, tunnelState } from './tunnelOff.js';

const TOKEN = 'abcd1234efgh5678ijkl9012mnop3456/qrst+uvwx=';
const ADDRESS = 'https://music.example.com';
const BACK = 'http://192.168.1.10:3100';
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
  `TAGAVE_PRE_TUNNEL_URL=${BACK}`,
  `TAGAVE_DIGEST_TUNNEL=${digest('72')}`,
  'APP_SECRET=s',
  '',
].join('\n');

interface FakeOptions {
  /** `docker ps` still lists a cloudflared after every removal. */
  stuck?: boolean;
  /** A cloudflared an older compose file left behind, gone after `docker rm`. */
  leftover?: boolean;
  noTunnelService?: boolean;
  /** No cloudflared container to begin with (it was removed by hand, or never created). */
  absent?: boolean;
  /** `docker compose rm` stops cloudflared, then fails to remove it. */
  rmFails?: boolean;
  /** `docker rm <ids>` fails. */
  dockerRmFails?: boolean;
}

/** A Docker that keeps one fact, whether cloudflared exists, and records every argv. */
function fakeDocker(o: FakeOptions = {}) {
  const calls: Array<{ args: string[]; opts?: RunOptions }> = [];
  let tunnel = !o.absent;
  /** cloudflared runs (it can exist stopped). */
  let up = !o.absent;
  let leftover = o.leftover ?? false;
  const docker = async (args: string[], opts?: RunOptions): Promise<CommandResult> => {
    assertAllowed(args);
    calls.push({ args: [...args], opts });
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    const no = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr });
    if (args[0] === 'ps') {
      const ids = [tunnel || o.stuck ? 'c0ffee000001' : '', leftover ? 'c0ffee000002' : ''].filter(Boolean);
      return ok(ids.map((i) => `${i}\n`).join(''));
    }
    if (args[0] === 'rm') {
      if (o.dockerRmFails) return no('Error response from daemon: removal in progress');
      if (!o.stuck) leftover = false;
      return ok();
    }
    if (args[0] !== 'compose') return no(`fake docker does not know: ${args.join(' ')}`);
    let a = args.slice(1);
    if (a[0] === '--profile') a = a.slice(2);
    if (a[0] === 'config' && a[1] === '--services') return ok(`postgres\napp\nupdater\nplayer\n${o.noTunnelService ? '' : 'tunnel\n'}`);
    if (a[0] === 'rm') {
      up = false;
      if (o.rmFails) return no('Error response from daemon: cannot remove container');
      tunnel = false;
      return ok();
    }
    if (a[0] === 'up') {
      if (a.includes('tunnel')) {
        if (o.noTunnelService) return no('no such service: tunnel');
        tunnel = true;
        up = true;
      }
      return ok();
    }
    return no(`fake docker does not know: ${args.join(' ')}`);
  };
  const lines = () => calls.map((c) => c.args.join(' '));
  return { docker, calls, lines, running: () => up };
}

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

describe('tunnel turn off', () => {
  let dir: string;
  let saved: TunnelRun[];
  let chowns: Array<[string, number, number]>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tagave-tunnel-off-'));
    await writeFile(join(dir, '.env'), ENV_ON);
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    await writeFile(join(dir, 'secrets', 'tunnel-token'), `${TOKEN}\n`, { mode: 0o600 });
    saved = [];
    chowns = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const env = () => readFile(join(dir, '.env'), 'utf8');
  const tokenPath = () => join(dir, 'secrets', 'tunnel-token');
  const turnOff = (
    fake: ReturnType<typeof fakeDocker>,
    input: { deleteToken: boolean; publicUrl?: string },
    health: TunnelBaseDeps['app']['health'] = async () => ({ ok: true, detail: 'ok' }),
  ) => {
    const c = clock();
    const deps: TunnelBaseDeps = {
      installDir: dir,
      docker: fake.docker,
      app: { health, versions: async () => null },
      config: { healthTimeoutMs: 600_000, readyTimeoutMs: 60_000, reachTimeoutMs: 60_000, pollMs: 2_000, commandTimeoutMs: 1000 },
      save: async (r) => { saved.push(r); },
      now: c.now,
      sleep: c.sleep,
      chown: async (p, uid, gid) => { chowns.push([relative(dir, p), uid, gid]); },
    };
    const run = newTunnelRun('off1', 'disable', input.publicUrl ?? BACK, c.now());
    return new TunnelOffOperation(deps, run, { deleteToken: input.deleteToken }).execute();
  };

  it('disable: step labels', () => {
    const run = newTunnelRun('x', 'disable', `${BACK}/`, new Date());
    expect(run.publicUrl).toBe(BACK);
    expect(run.steps.map((s) => [s.id, s.label])).toEqual([
      ['preflight', 'Check the tunnel is on'],
      ['stop', 'Stop cloudflared'],
      ['config', 'Take it out of the configuration'],
      ['verify', 'Restart the app and check it'],
      ['rollback', 'Roll back'],
    ]);
  });

  it('disable: removes tunnel, profile off, PUBLIC_URL set, token kept', async () => {
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('succeeded');
    expect(run.steps.map((s) => `${s.id}:${s.status}`)).toEqual(['preflight:done', 'stop:done', 'config:done', 'verify:done', 'rollback:skipped']);
    const l = fake.lines();
    const rmAt = l.indexOf('compose --profile tunnel rm --stop --force tunnel');
    const psAt = l.lastIndexOf('ps -a -q --filter label=com.docker.compose.project=t1 --filter label=com.docker.compose.service=tunnel');
    const upAt = l.indexOf('compose up -d app player');
    expect(rmAt).toBeGreaterThan(-1);
    expect(psAt).toBeGreaterThan(rmAt);
    expect(upAt).toBeGreaterThan(psAt);
    expect(fake.running()).toBe(false);
    const e = await env();
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe(`http://nas.local:3100,${ADDRESS}`);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect(saved.at(-1)!.status).toBe('succeeded');
  });

  it('disable: a cloudflared an older compose file left is removed by id', async () => {
    const fake = fakeDocker({ leftover: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('succeeded');
    expect(fake.lines()).toContain('rm --force c0ffee000002');
  });

  it('disable with deleteToken: token file gone', async () => {
    await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), 'old\n', { mode: 0o600 });
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: true });
    expect(run.status).toBe('succeeded');
    await expect(stat(tokenPath())).rejects.toThrow();
    await expect(stat(join(dir, 'secrets', '.tunnel-token.bak'))).rejects.toThrow();
  });

  it('disable: tunnel still listed after rm → failed, nothing changed', async () => {
    const fake = fakeDocker({ stuck: true });
    const run = await turnOff(fake, { deleteToken: true });
    expect(run.status).toBe('failed');
    expect(run.steps.find((s) => s.id === 'stop')!.status).toBe('failed');
    expect(run.reason).toMatch(/^cloudflared is still there after removing it.*docker rm --force c0ffee000001.*Nothing was changed\.$/);
    expect(await env()).toBe(ENV_ON);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    await expect(stat(join(dir, '.env.bak'))).rejects.toThrow();
    expect(fake.lines().some((l) => l.startsWith('compose up -d app'))).toBe(false);
    // cloudflared is started again, as it was
    expect(fake.lines().at(-1)).toBe('compose --profile tunnel up -d --no-deps tunnel');
    expect(fake.running()).toBe(true);
  });

  it('disable: the tunnel is off → failed in preflight, nothing sent', async () => {
    await writeFile(join(dir, '.env'), ENV_ON.replace(',tunnel', ''));
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('the tunnel is already off. Nothing was changed.');
    expect(fake.lines().some((l) => l.includes(' rm ') || l.includes(' up '))).toBe(false);
  });

  it('disable: going back to the tunnel address itself is refused', async () => {
    const run = await turnOff(fakeDocker(), { deleteToken: false, publicUrl: `${ADDRESS}/` });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^.*is the tunnel's address/);
    expect(await env()).toBe(ENV_ON);
  });

  it('disable: app never healthy → rolled_back: .env, the deleted token and the tunnel back, app restarted', async () => {
    const fake = fakeDocker();
    const owner = await stat(tokenPath());
    const health = async () => (envGet(await env(), 'PUBLIC_URL') === BACK ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' });
    const run = await turnOff(fake, { deleteToken: true }, health);
    expect(run.status).toBe('rolled_back');
    expect(run.steps.find((s) => s.id === 'verify')!.status).toBe('failed');
    expect(run.steps.find((s) => s.id === 'rollback')!.status).toBe('done');
    expect(run.reason).toMatch(/^the app did not answer healthy after the restart: health answered 503/);
    expect(await env()).toBe(ENV_ON);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect((await stat(tokenPath())).mode & 0o777).toBe(0o600);
    expect(chowns).toEqual([['secrets/tunnel-token', owner.uid, owner.gid]]);
    expect(fake.running()).toBe(true);
    const l = fake.lines();
    const tunnelUp = l.lastIndexOf('compose --profile tunnel up -d --no-deps tunnel');
    expect(tunnelUp).toBeGreaterThan(l.indexOf('compose --profile tunnel rm --stop --force tunnel'));
    expect(l.filter((x) => x === 'compose up -d app player')).toHaveLength(2);
    expect(l.lastIndexOf('compose up -d app player')).toBeGreaterThan(tunnelUp);
  });

  it('disable: roll back that cannot restart the app → rollback_failed naming disable-tunnel', async () => {
    const run = await turnOff(fakeDocker(), { deleteToken: false }, async () => ({ ok: false, detail: 'no answer' }));
    expect(run.status).toBe('rollback_failed');
    expect(run.reason).toContain('./install-tagave.sh disable-tunnel');
  });

  it('disable with deleteToken: the token is never in argv, a log line, the saved run or another file', async () => {
    const fake = fakeDocker();
    const failed = await turnOff(fake, { deleteToken: true }, async () => ({ ok: false, detail: `boom ${TOKEN}` }));
    expect(failed.status).toBe('rollback_failed');
    await writeFile(join(dir, '.env'), ENV_ON);
    const fake2 = fakeDocker();
    const health = async () => (envGet(await env(), 'PUBLIC_URL') === BACK ? { ok: false, detail: `boom ${TOKEN}` } : { ok: true, detail: 'ok' });
    const rolled = await turnOff(fake2, { deleteToken: true }, health);
    expect(rolled.status).toBe('rolled_back');
    const seen = [
      ...[...fake.calls, ...fake2.calls].map((c) => JSON.stringify(c)),
      JSON.stringify(saved),
      JSON.stringify(failed),
      JSON.stringify(rolled),
    ];
    for (const f of await filesUnder(dir)) if (f !== tokenPath()) seen.push(await readFile(f, 'utf8'));
    for (const text of seen) expect(text).not.toContain(TOKEN);
    expect(rolled.reason).toContain('boom ***');
  });
  it('disable: no cloudflared container to begin with → a later failure does not start one', async () => {
    const fake = fakeDocker({ absent: true });
    const health = async () => (envGet(await env(), 'PUBLIC_URL') === BACK ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' });
    const run = await turnOff(fake, { deleteToken: false }, health);
    expect(run.status).toBe('rolled_back');
    expect(await env()).toBe(ENV_ON);
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
    expect(fake.running()).toBe(false);
  });

  it('disable: no tunnel service and no container → nothing removed, the roll back starts none', async () => {
    const fake = fakeDocker({ absent: true, noTunnelService: true });
    const run = await turnOff(fake, { deleteToken: false }, async () => ({ ok: false, detail: 'no answer' }));
    expect(run.status).toBe('rollback_failed');
    expect(run.reason).not.toContain('could not start cloudflared');
    expect(fake.lines().some((l) => l.includes(' rm '))).toBe(false);
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
  });

  it('disable: compose rm stops cloudflared, then fails → started again, failed, nothing changed', async () => {
    const fake = fakeDocker({ rmFails: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^docker compose could not stop and remove cloudflared.*Nothing was changed\.$/);
    expect(await env()).toBe(ENV_ON);
    expect(fake.lines().at(-1)).toBe('compose --profile tunnel up -d --no-deps tunnel');
    expect(fake.running()).toBe(true);
  });

  it('disable: no tunnel service but a leftover container → removed; a later failure starts none and says so', async () => {
    const fake = fakeDocker({ absent: true, leftover: true, noTunnelService: true });
    const health = async () => (envGet(await env(), 'PUBLIC_URL') === BACK ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' });
    const run = await turnOff(fake, { deleteToken: false }, health);
    expect(fake.lines()).toContain('rm --force c0ffee000002');
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
    expect(run.status).toBe('rolled_back');
    expect(await env()).toBe(ENV_ON);
    expect(run.reason).toContain("cloudflared was removed, and this release's compose files cannot start it again");
    expect(run.reason).toContain('./install-tagave.sh enable-tunnel');
  });

  it('disable: docker rm of a leftover fails partway → started again with compose, failed', async () => {
    const fake = fakeDocker({ leftover: true, dockerRmFails: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^docker could not remove cloudflared.*Nothing was changed\.$/);
    expect(fake.lines().at(-1)).toBe('compose --profile tunnel up -d --no-deps tunnel');
    expect(fake.running()).toBe(true);
  });
});

describe('tunnelState', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tagave-tunnel-state-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('tunnelState: on, address, tokenSavedAt from mtime, no token field', async () => {
    await writeFile(join(dir, '.env'), ENV_ON);
    await mkdir(join(dir, 'secrets'), { mode: 0o700 });
    const token = join(dir, 'secrets', 'tunnel-token');
    await writeFile(token, `${TOKEN}\n`, { mode: 0o600 });
    const at = new Date('2026-11-30T08:15:00.000Z');
    await utimes(token, at, at);
    // unreadable: tunnelState only stat()s it, so it answers all the same
    await chmod(token, 0o000);
    // root reads it anyway: the proof holds only for another user
    if (process.getuid?.() !== 0) await expect(readFile(token, 'utf8')).rejects.toThrow();
    const run = newTunnelRun('r', 'enable', ADDRESS, at);
    const s = await tunnelState(dir, run);
    expect(s).toEqual({
      on: true,
      publicUrl: ADDRESS,
      preTunnelUrl: BACK,
      tokenSavedAt: '2026-11-30T08:15:00.000Z',
      playerBind: '127.0.0.1',
      playerOn: true,
      run,
    });
    expect(JSON.stringify(s)).not.toContain(TOKEN);
  });

  it('tunnelState: off, no token, no player, no .env values', async () => {
    await writeFile(join(dir, '.env'), 'COMPOSE_PROFILES=app,files\nPUBLIC_URL=http://nas.local:3100\nTAGAVE_PLAYER_BIND=\n');
    expect(await tunnelState(dir, null)).toEqual({
      on: false,
      publicUrl: 'http://nas.local:3100',
      preTunnelUrl: null,
      tokenSavedAt: null,
      playerBind: null,
      playerOn: false,
      run: null,
    });
  });
});
