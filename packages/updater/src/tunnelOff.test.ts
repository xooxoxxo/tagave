import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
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
import { TunnelRecovery } from './tunnelRecover.js';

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
  /** A check connector a turn-on left running: gone after `docker rm`, or never. */
  check?: 'left' | 'stuck';
  /** `docker compose up tunnel` fails. */
  upTunnelFails?: boolean;
  /** cloudflared's container exists but is stopped. */
  tunnelStopped?: boolean;
  /** The player's container is stopped. */
  playerStopped?: boolean;
}

/** A Docker that keeps one fact, whether cloudflared exists, and records every argv. */
function fakeDocker(o: FakeOptions = {}) {
  const calls: Array<{ args: string[]; opts?: RunOptions }> = [];
  let tunnel = !o.absent;
  /** cloudflared runs (it can exist stopped). */
  let up = !o.absent && !o.tunnelStopped;
  let leftover = o.leftover ?? false;
  let check = o.check !== undefined;
  const docker = async (args: string[], opts?: RunOptions): Promise<CommandResult> => {
    assertAllowed(args);
    calls.push({ args: [...args], opts });
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    const no = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr });
    if (args[0] === 'ps' && args.includes('label=tagave.updater.tunnel-check=t1')) return ok(check ? 'c0ffee0000cc\n' : '');
    if (args[0] === 'rm' && args.includes('c0ffee0000cc')) {
      check = o.check === 'stuck';
      return ok();
    }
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
    if (a[0] === 'ps') return ok(`app\n${o.playerStopped ? '' : 'player\n'}${up ? 'tunnel\n' : ''}`);
    if (a[0] === 'rm') {
      up = false;
      if (o.rmFails) return no('Error response from daemon: cannot remove container');
      tunnel = false;
      return ok();
    }
    if (a[0] === 'up') {
      if (a.includes('tunnel')) {
        if (o.noTunnelService) return no('no such service: tunnel');
        if (o.upTunnelFails) return no('Error response from daemon: port is already allocated');
        tunnel = true;
        up = true;
      }
      return ok();
    }
    return no(`fake docker does not know: ${args.join(' ')}`);
  };
  const lines = () => calls.map((c) => c.args.join(' '));
  return { docker, calls, lines, running: () => up, checkThere: () => check };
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

/** M2: every ending that leaves the tunnel profile on ends with the way out. */
const WAY_OUT_RE = /To finish turning the tunnel off, in the install folder run \.\/install-tagave\.sh disable-tunnel$/;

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
  const confirmRunning = (op: TunnelOffOperation) => op.run.steps.find((s) => s.id === 'confirm')!.status === 'running';

  /**
   * A turn-off run. `confirmAfterMs`: the owner signs in that long after the
   * wait starts (null: never). Every sleep advances the fake clock.
   */
  const start = (
    fake: ReturnType<typeof fakeDocker>,
    input: { deleteToken: boolean; publicUrl?: string; confirmAfterMs?: number | null; confirmCalls?: number },
    health: TunnelBaseDeps['app']['health'] = async () => ({ ok: true, detail: 'ok' }),
    extra: Partial<TunnelBaseDeps> = {},
  ) => {
    let t = Date.parse('2026-12-06T10:00:00Z');
    const now = () => new Date(t);
    const confirmAfter = input.confirmAfterMs === undefined ? 0 : input.confirmAfterMs;
    let waitingSince: number | null = null;
    const confirms: boolean[] = [];
    const holder: { op?: TunnelOffOperation } = {};
    const sleep = async (ms: number) => {
      t += ms;
      const op = holder.op!;
      if (!confirmRunning(op)) return;
      waitingSince ??= t - ms;
      if (confirmAfter !== null && t - waitingSince >= confirmAfter) {
        for (let i = 0; i < (input.confirmCalls ?? 1); i++) confirms.push(await op.confirm());
      }
    };
    const deps: TunnelBaseDeps = {
      installDir: dir,
      docker: fake.docker,
      app: { health, versions: async () => null },
      config: { healthTimeoutMs: 600_000, readyTimeoutMs: 60_000, reachTimeoutMs: 60_000, pollMs: 2_000, commandTimeoutMs: 1000 },
      save: async (r) => { saved.push(r); },
      now,
      sleep,
      chown: async (p, uid, gid) => { chowns.push([relative(dir, p), uid, gid]); },
      ...extra,
    };
    const run = newTunnelRun('off1', 'disable', input.publicUrl ?? BACK, now());
    const op = new TunnelOffOperation(deps, run, { deleteToken: input.deleteToken });
    holder.op = op;
    return { op, confirms, now };
  };
  const turnOff = (...args: Parameters<typeof start>) => start(...args).op.execute();
  const failSwitch = async () => (envGet(await env(), 'PUBLIC_URL') === BACK ? { ok: false, detail: 'health answered 503' } : { ok: true, detail: 'ok' });
  const statuses = (run: TunnelRun) => run.steps.map((s) => `${s.id}:${s.status}`);

  it('a player the owner had stopped is not started, at the switch, in a roll back or in a resumed one', async () => {
    const ok = fakeDocker({ playerStopped: true });
    expect((await turnOff(ok, { deleteToken: false })).status).toBe('succeeded');
    expect(ok.lines().filter((l) => l.startsWith('compose up'))).toEqual(['compose up -d app']);
    await writeFile(join(dir, '.env'), ENV_ON);
    const back = fakeDocker({ playerStopped: true });
    expect((await turnOff(back, { deleteToken: false, confirmAfterMs: null })).status).toBe('rolled_back');
    expect(back.lines().filter((l) => l.startsWith('compose up'))).toEqual(['compose up -d app', 'compose up -d app']);
    const resumed = fakeDocker({ playerStopped: true });
    const { op } = start(resumed, { deleteToken: false, confirmAfterMs: null });
    const run = await op.resume({ runId: 'off1', action: 'disable', env: ENV_ON, token: { existed: true, mode: 0o600, uid: 0, gid: 0 }, tunnelUser: '', running: ['app', 'tunnel'], done: ['preflight', 'switch'], lastStep: 'switch', deleteToken: false });
    expect(run.status).toBe('rolled_back');
    expect(resumed.lines().filter((l) => l.startsWith('compose up'))).toEqual(['compose up -d app']);
  });

  it('disable: step labels', () => {
    const run = newTunnelRun('x', 'disable', `${BACK}/`, new Date());
    expect(run.publicUrl).toBe(BACK);
    expect(run.confirmBy).toBeNull();
    expect(run.steps.map((s) => [s.id, s.label])).toEqual([
      ['preflight', 'Check the tunnel is on'],
      ['switch', "Switch tagave's address and restart"],
      ['confirm', `Sign in at ${BACK}`],
      ['stop', 'Stop cloudflared'],
      ['rollback', 'Roll back'],
    ]);
    expect(newTunnelRun('y', 'enable', ADDRESS, new Date()).confirmBy).toBeNull();
  });

  it('disable: switches the address with cloudflared running, waits for the sign-in, then stops cloudflared', async () => {
    const fake = fakeDocker();
    const runningAtSwitch: boolean[] = [];
    const envAtSwitch: string[] = [];
    const health = async () => {
      runningAtSwitch.push(fake.running());
      envAtSwitch.push(await env());
      return { ok: true, detail: 'ok' };
    };
    const { op, confirms } = start(fake, { deleteToken: false, confirmAfterMs: 60_000 }, health);
    const run = await op.execute();
    expect(run.status).toBe('succeeded');
    expect(statuses(run)).toEqual(['preflight:done', 'switch:done', 'confirm:done', 'stop:done', 'rollback:skipped']);
    expect(confirms).toEqual([true]);
    // the switch: the new address, the tunnel address no longer an origin, cloudflared still running
    expect(runningAtSwitch.length).toBeGreaterThan(0);
    expect(runningAtSwitch.every(Boolean)).toBe(true);
    const sw = envAtSwitch[0]!;
    expect(envGet(sw, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(sw, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(sw, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(sw, 'TAGAVE_TUNNEL_URL')).toBe('');
    // the app restarts once, before cloudflared is stopped
    const l = fake.lines();
    const upAt = l.indexOf('compose up -d app player');
    const rmAt = l.indexOf('compose --profile tunnel rm --stop --force tunnel');
    const psAt = l.lastIndexOf('ps -a -q --filter label=com.docker.compose.project=t1 --filter label=com.docker.compose.service=tunnel');
    expect(l.filter((x) => x === 'compose up -d app player')).toHaveLength(1);
    expect(rmAt).toBeGreaterThan(upAt);
    expect(psAt).toBeGreaterThan(rmAt);
    expect(fake.running()).toBe(false);
    const e = await env();
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect(saved.at(-1)!.status).toBe('succeeded');
    expect(saved.at(-1)!.confirmBy).toBeNull();
  });

  it('disable: the deadline is saved while the run waits at confirm', async () => {
    const { op, now } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: 4_000 });
    const startedAt = now().getTime();
    await op.execute();
    const waiting = saved.find((r) => r.steps.find((s) => s.id === 'confirm')!.status === 'running' && r.confirmBy !== null);
    expect(waiting).toBeDefined();
    // the switch's health check answers at once on this fake clock
    expect(Date.parse(waiting!.confirmBy!)).toBe(startedAt + 10 * 60_000);
  });

  it('disable: nobody signs in within 10 minutes → .env back, the app restarted, cloudflared never stopped', async () => {
    const fake = fakeDocker();
    const { op, confirms } = start(fake, { deleteToken: true, confirmAfterMs: null });
    const run = await op.execute();
    expect(run.status).toBe('rolled_back');
    expect(run.reason).toBe(`Nobody signed in at ${BACK} within 10 minutes`);
    expect(statuses(run)).toEqual(['preflight:done', 'switch:done', 'confirm:failed', 'stop:skipped', 'rollback:done']);
    expect(confirms).toEqual([]);
    expect(await env()).toBe(ENV_ON);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect(fake.running()).toBe(true);
    const l = fake.lines();
    expect(l.some((x) => x.includes(' rm ') || x.startsWith('rm '))).toBe(false);
    expect(l.filter((x) => x === 'compose up -d app player')).toHaveLength(2);
    expect(run.confirmBy).toBeNull();
    expect(await op.confirm()).toBe(false);
  });

  it('disable: a sign-in just before the deadline still stops cloudflared', async () => {
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: false, confirmAfterMs: 10 * 60_000 - 2_000 });
    expect(run.status).toBe('succeeded');
    expect(fake.running()).toBe(false);
  });

  it('disable: a sign-in during the last wait, at the deadline itself, counts', async () => {
    const fake = fakeDocker();
    const { op, confirms } = start(fake, { deleteToken: false, confirmAfterMs: 10 * 60_000 });
    const run = await op.execute();
    expect(confirms).toEqual([true]);
    expect(run.status).toBe('succeeded');
    expect(fake.running()).toBe(false);
  });

  it('disable: confirm() twice while waiting is true both times', async () => {
    const { op, confirms } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: 4_000, confirmCalls: 2 });
    const run = await op.execute();
    expect(confirms).toEqual([true, true]);
    expect(run.status).toBe('succeeded');
  });

  it('disable: confirm() during the timeout roll back is false', async () => {
    const holder: { op?: TunnelOffOperation } = {};
    const duringRollback: boolean[] = [];
    const health = async () => {
      const op = holder.op!;
      if (op.run.steps.find((s) => s.id === 'rollback')!.status === 'running') duringRollback.push(await op.confirm());
      return { ok: true, detail: 'ok' };
    };
    const { op } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: null }, health);
    holder.op = op;
    const run = await op.execute();
    expect(run.status).toBe('rolled_back');
    expect(duringRollback.length).toBeGreaterThan(0);
    expect(duringRollback.every((x) => x === false)).toBe(true);
  });

  it('disable: confirm() is false before the run, during the switch and after it', async () => {
    const fake = fakeDocker();
    let duringSwitch: boolean | null = null;
    const holder: { op?: TunnelOffOperation } = {};
    const health = async () => {
      duringSwitch ??= await holder.op!.confirm();
      return { ok: true, detail: 'ok' };
    };
    const { op } = start(fake, { deleteToken: false }, health);
    holder.op = op;
    expect(await op.confirm()).toBe(false);
    const run = await op.execute();
    expect(run.status).toBe('succeeded');
    expect(duringSwitch).toBe(false);
    expect(await op.confirm()).toBe(false);
  });

  it('disable: the snapshot is taken before the switch, says confirm and stopped, never holds the token, and goes at the end', async () => {
    const fake = fakeDocker();
    const snapPath = join(dir, '.updater', 'tunnel-snapshot.json');
    const texts: string[] = [];
    const grab = async () => {
      const text = await readFile(snapPath, 'utf8').catch(() => null);
      if (text !== null) texts.push(text);
    };
    const docker: typeof fake.docker = async (args, opts) => {
      await grab();
      return fake.docker(args, opts);
    };
    // every save too: the stop's last lines come after its last docker call
    const run = await start({ ...fake, docker }, { deleteToken: true }, undefined, { save: async (r) => { saved.push(r); await grab(); } }).op.execute();
    expect(run.status).toBe('succeeded');
    expect(texts.length).toBeGreaterThan(0);
    const first = JSON.parse(texts[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({ runId: 'off1', action: 'disable', env: ENV_ON, deleteToken: true });
    // nothing done but preflight when it is first on disk
    expect((first['done'] as string[]).filter((d) => d !== 'preflight')).toEqual([]);
    expect((await stat(snapPath).catch(() => null))).toBeNull();
    const dones = texts.map((t) => (JSON.parse(t) as { done: string[] }).done);
    expect(dones.at(-1)).toEqual(['preflight', 'switch', 'signed in', 'confirm', 'stopped', 'stop']);
    // 'stopped' is on disk before the token goes
    expect(dones.some((d) => d.includes('stopped'))).toBe(true);
    for (const t of texts) expect(t).not.toContain(TOKEN);
  });

  // Codex r2: the page stops asking after a 200, so a 200 must outlive this process
  it('disable: confirm() answers only once the sign-in is in the snapshot; one that cannot be saved is refused and can be sent again', async () => {
    const snapPath = join(dir, '.updater', 'tunnel-snapshot.json');
    const seen: string[][] = [];
    let first: unknown = null;
    const holder: { op?: TunnelOffOperation } = {};
    const { op } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: null }, undefined, {
      sleep: async () => {
        const text = await readFile(snapPath, 'utf8');
        if (first === null) {
          await rm(snapPath);
          await mkdir(snapPath);
          first = await holder.op!.confirm().catch((err: unknown) => err);
          await rm(snapPath, { recursive: true });
          await writeFile(snapPath, text);
          return;
        }
        expect(await holder.op!.confirm()).toBe(true);
        seen.push((JSON.parse(await readFile(snapPath, 'utf8')) as { done: string[] }).done);
      },
    });
    holder.op = op;
    expect((await op.execute()).status).toBe('succeeded');
    expect(first).toBeInstanceOf(Error);
    expect(seen).toEqual([['preflight', 'switch', 'signed in']]);
  });

  it('disable: a sign-in after the deadline, before the wait looks again, is refused', async () => {
    let t = Date.parse('2026-12-06T10:00:00Z');
    const holder: { op?: TunnelOffOperation } = {};
    const answers: boolean[] = [];
    const { op } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: null }, undefined, {
      now: () => new Date(t),
      sleep: async () => { t += 10 * 60_000 + 1; answers.push(await holder.op!.confirm()); },
    });
    holder.op = op;
    expect((await op.execute()).status).toBe('rolled_back');
    expect(answers).toEqual([false]);
  });

  it('disable: a sign-in taken in time counts though the deadline passes while it is saved', async () => {
    let t = Date.parse('2026-12-06T10:00:00Z');
    const holder: { op?: TunnelOffOperation } = {};
    let answer: Promise<boolean> | null = null;
    const { op } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: null }, undefined, {
      now: () => new Date(t),
      sleep: async () => { answer ??= holder.op!.confirm(); t += 11 * 60_000; },
    });
    holder.op = op;
    expect((await op.execute()).status).toBe('succeeded');
    expect(await answer!).toBe(true);
  });

  it('disable: resume() with the sign-in saved goes on to the stop, past the deadline too', async () => {
    const { op, now } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: null });
    await writeFile(join(dir, '.env'), ENV_ON.replace(/^PUBLIC_URL=.*$/m, `PUBLIC_URL=${BACK}`));
    op.run.confirmBy = new Date(now().getTime() - 60_000).toISOString();
    const run = await op.resume({ runId: 'off1', action: 'disable', env: ENV_ON, token: { existed: true, mode: 0o600, uid: 0, gid: 0 }, tunnelUser: '', running: ['app', 'tunnel'], done: ['preflight', 'switch', 'signed in'], lastStep: 'signed in', deleteToken: false });
    expect(run.status).toBe('succeeded');
    expect(envGet(await env(), 'COMPOSE_PROFILES')).not.toContain('tunnel');
  });

  it('disable: a cloudflared the owner had stopped is not started after a failed stop', async () => {
    const fake = fakeDocker({ tunnelStopped: true, rmFails: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(WAY_OUT_RE);
    expect(run.reason).not.toContain('started again');
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
    expect(fake.running()).toBe(false);
  });

  it('disable: the end cannot be saved: the snapshot stays', async () => {
    const run = await start(fakeDocker(), { deleteToken: false }, undefined, { save: async (r) => { if (r.status !== 'running') throw new Error('ENOSPC'); } }).op.execute();
    expect(run.status).toBe('succeeded');
    expect(await stat(join(dir, '.updater', 'tunnel-snapshot.json')).catch(() => null)).not.toBeNull();
  });

  it('disable: resume() at confirm after a restart waits until the saved deadline, and confirm() works again', async () => {
    const { op, now } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: 4_000 });
    const switched = ENV_ON.replace(/^PUBLIC_URL=.*$/m, `PUBLIC_URL=${BACK}`);
    await writeFile(join(dir, '.env'), switched);
    for (const s of op.run.steps) if (s.id === 'preflight' || s.id === 'switch') s.status = 'done';
    op.run.steps.find((s) => s.id === 'confirm')!.status = 'running';
    op.run.confirmBy = new Date(now().getTime() + 60_000).toISOString();
    const snapshot = { runId: 'off1', action: 'disable' as const, env: ENV_ON, token: { existed: true, mode: 0o600, uid: 0, gid: 0 }, tunnelUser: '', running: ['app', 'player', 'tunnel'], done: ['preflight', 'switch'], lastStep: 'switch', deleteToken: false };
    const run = await op.resume(snapshot);
    expect(run.status).toBe('succeeded');
    expect(statuses(run)).toEqual(['preflight:done', 'switch:done', 'confirm:done', 'stop:done', 'rollback:skipped']);
    expect(envGet(await env(), 'COMPOSE_PROFILES')).not.toContain('tunnel');
  });

  it('disable: resume() with nobody signing in by the saved deadline rolls back to the snapshot .env', async () => {
    const { op, now } = start(fakeDocker(), { deleteToken: false, confirmAfterMs: null });
    await writeFile(join(dir, '.env'), ENV_ON.replace(/^PUBLIC_URL=.*$/m, `PUBLIC_URL=${BACK}`));
    op.run.steps.find((s) => s.id === 'confirm')!.status = 'running';
    op.run.confirmBy = new Date(now().getTime() + 6_000).toISOString();
    const run = await op.resume({ runId: 'off1', action: 'disable', env: ENV_ON, token: { existed: true, mode: 0o600, uid: 0, gid: 0 }, tunnelUser: '', running: ['app', 'tunnel'], done: ['preflight', 'switch'], lastStep: 'switch', deleteToken: false });
    expect(run.status).toBe('rolled_back');
    expect(run.reason).toContain(`Nobody signed in at ${BACK}`);
    expect(await env()).toBe(ENV_ON);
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

  it('disable: tunnel still listed after rm, after the sign-in → failed: .env stays switched, cloudflared started again, token kept', async () => {
    const fake = fakeDocker({ stuck: true });
    const run = await turnOff(fake, { deleteToken: true });
    expect(run.status).toBe('failed');
    expect(statuses(run)).toEqual(['preflight:done', 'switch:done', 'confirm:done', 'stop:failed', 'rollback:skipped']);
    expect(run.reason).toMatch(/^tagave answers at http:\/\/192\.168\.1\.10:3100; cloudflared could not be removed: cloudflared is still there after removing it.*docker rm --force c0ffee000001.*cloudflared was started again/);
    const e = await env();
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(fake.lines().filter((x) => x === 'compose up -d app player')).toHaveLength(1);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect(fake.running()).toBe(true);
    expect(fake.lines().at(-1)).toBe('compose --profile tunnel up -d --no-deps tunnel');
    // M2: the tunnel profile stays on, so the reason names the way out
    expect(run.reason).toMatch(WAY_OUT_RE);
  });

  it('disable: cloudflared cannot be started again after a failed stop → failed, .env stays switched, the reason says so', async () => {
    const fake = fakeDocker({ stuck: true, upTunnelFails: true });
    const run = await turnOff(fake, { deleteToken: true });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave answers at http:\/\/192\.168\.1\.10:3100; cloudflared could not be removed: .*cloudflared could not be started again either\. .*\.\/install-tagave\.sh disable-tunnel/);
    expect(run.reason).not.toContain('port is already allocated');
    expect(run.log.some((l) => l.message.includes('port is already allocated'))).toBe(true);
    const e = await env();
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(fake.lines().filter((x) => x === 'compose up -d app player')).toHaveLength(1);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    // M2: the tunnel profile stays on, so the reason names the way out
    expect(run.reason).toMatch(WAY_OUT_RE);
  });

  it('disable: the tunnel is off → failed in preflight, nothing sent', async () => {
    await writeFile(join(dir, '.env'), ENV_ON.replace(',tunnel', ''));
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('the tunnel is already off. Nothing was changed.');
    expect(fake.lines().some((l) => l.includes(' rm ') || l.includes(' up '))).toBe(false);
  });

  it('disable: no address to go back to → failed in preflight, no fallback', async () => {
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: false, publicUrl: '' });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('the address to go back to is required, like http://192.168.1.10:3100. Nothing was changed.');
    expect(await env()).toBe(ENV_ON);
    expect(fake.lines().some((l) => l.includes(' rm ') || l.includes(' up '))).toBe(false);
  });

  it('disable: going back to the tunnel address itself is refused', async () => {
    const run = await turnOff(fakeDocker(), { deleteToken: false, publicUrl: `${ADDRESS}/` });
    expect(run.status).toBe('failed');
    expect(run.reason).toBe(`tagave already uses ${ADDRESS}. If it goes through the tunnel, use an address that works without it, like http://192.168.1.10:3100. If not, run ./install-tagave.sh disable-tunnel in the install folder. Nothing was changed.`);
    expect(await env()).toBe(ENV_ON);
  });

  it('disable: the return address again after a failed stop is refused with the way out', async () => {
    expect((await turnOff(fakeDocker({ stuck: true }), { deleteToken: false })).status).toBe('failed');
    expect(envGet(await env(), 'PUBLIC_URL')).toBe(BACK);
    const run = await turnOff(fakeDocker(), { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave already uses http:\/\/192\.168\.1\.10:3100\. .*disable-tunnel/);
  });

  // Codex r1 #2
  it.each(['https://music.example.com:443', 'HTTPS://Music.Example.com:443/'])('disable: going back to %s, the tunnel address written another way, is refused', async (publicUrl) => {
    const run = await turnOff(fakeDocker(), { deleteToken: true, publicUrl });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave already uses /);
    expect(await env()).toBe(ENV_ON);
  });

  it('disable: going back to an IPv6 address works; one that is no address is refused', async () => {
    expect((await turnOff(fakeDocker(), { deleteToken: false, publicUrl: 'http://[:::]:3100' })).status).toBe('failed');
    expect(await env()).toBe(ENV_ON);
    expect((await turnOff(fakeDocker(), { deleteToken: false, publicUrl: 'http://[fd00::10]:3100' })).status).toBe('succeeded');
    expect(envGet(await env(), 'PUBLIC_URL')).toBe('http://[fd00::10]:3100');
  });

  // Codex r1 #5
  it('disable: a check connector left by a turn-on is removed before the switch, even with no cloudflared of compose', async () => {
    for (const absent of [false, true]) {
      await writeFile(join(dir, '.env'), ENV_ON);
      const fake = fakeDocker({ check: 'left', absent });
      const run = await turnOff(fake, { deleteToken: false });
      expect(run.status).toBe('succeeded');
      const l = fake.lines();
      expect(l.filter((x) => x === 'rm --force c0ffee0000cc')).toHaveLength(1);
      expect(l.indexOf('rm --force c0ffee0000cc')).toBeLessThan(l.indexOf('compose up -d app player'));
      expect(fake.checkThere()).toBe(false);
    }
  });

  // It serves the same tunnel from another address: a sign-in through it would confirm.
  it('disable: a check connector that stays → failed in preflight naming it, nothing changed', async () => {
    const fake = fakeDocker({ check: 'stuck' });
    const run = await turnOff(fake, { deleteToken: true });
    expect(run.status).toBe('failed');
    expect(statuses(run)).toEqual(['preflight:failed', 'switch:skipped', 'confirm:skipped', 'stop:skipped', 'rollback:skipped']);
    expect(run.reason).toBe('the check connector t1-tunnel-check is still there after removing it; remove it with: docker rm --force c0ffee0000cc. Nothing was changed.');
    expect(await env()).toBe(ENV_ON);
    expect(fake.lines().some((l) => l.includes(' up '))).toBe(false);
    expect(fake.running()).toBe(true);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect(await readdir(dir)).not.toContain('.updater');
  });

  it('disable: a resumed run whose check connector stays → failed, cloudflared not stopped, the token kept', async () => {
    const fake = fakeDocker({ check: 'stuck' });
    const { op } = start(fake, { deleteToken: true });
    const run = await op.resume({ runId: 'off1', action: 'disable', env: ENV_ON, token: { existed: true, mode: 0o600, uid: 0, gid: 0 }, tunnelUser: '', running: ['app', 'tunnel'], done: ['preflight', 'switch', 'signed in'], lastStep: 'signed in', deleteToken: true });
    expect(run.status).toBe('failed');
    expect(run.reason).toContain('t1-tunnel-check');
    expect(run.reason).toMatch(WAY_OUT_RE);
    expect(fake.running()).toBe(true);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
  });

  // Codex r1 #3
  it('disable: the stop takes the profile out of the .env on disk, not of a saved copy', async () => {
    const fake = fakeDocker();
    const docker: typeof fake.docker = async (args, opts) => {
      if (args.includes('--stop')) await writeFile(join(dir, '.env'), (await env()).replace('player,tunnel', 'player,tunnel,extra'));
      return fake.docker(args, opts);
    };
    expect((await turnOff({ ...fake, docker }, { deleteToken: false })).status).toBe('succeeded');
    expect(envGet(await env(), 'COMPOSE_PROFILES')).toBe('app,files,updater,player,extra');
  });

  // Codex r1 #10
  it('disable: the stop cannot write .env → failed, cloudflared started again, the way out named, the token kept', async () => {
    const fake = fakeDocker();
    const docker: typeof fake.docker = async (args, opts) => {
      // a folder where .env.bak goes: the backup write fails
      if (args.includes('--stop')) {
        await rm(join(dir, '.env.bak'), { force: true });
        await mkdir(join(dir, '.env.bak'));
      }
      return fake.docker(args, opts);
    };
    const run = await turnOff({ ...fake, docker }, { deleteToken: true });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave answers at http:\/\/192\.168\.1\.10:3100; cloudflared was removed, but \.env could not be written: .*cloudflared was started again/);
    expect(run.reason).toMatch(WAY_OUT_RE);
    expect(fake.running()).toBe(true);
    expect(envGet(await env(), 'COMPOSE_PROFILES')).toContain('tunnel');
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
  });

  // Codex r1 #12
  it('disable: a profile list with spaces turns off', async () => {
    await writeFile(join(dir, '.env'), ENV_ON.replace('player,tunnel', 'player, tunnel'));
    expect((await turnOff(fakeDocker(), { deleteToken: false })).status).toBe('succeeded');
    expect(envGet(await env(), 'COMPOSE_PROFILES')).toBe('app,files,updater,player');
  });

  // Final review: a writer killed before its rename leaves a copy of the token (or a snapshot with .env).
  describe('copies a killed writer left', () => {
    const COPIES = ['secrets/.tunnel.tmp.7.0a1b2c3d', 'secrets/.tunnel-token.tmp.4242', '.updater/.tunnel.tmp.7.0a1b2c3d'];
    const OTHERS = ['secrets/x.tunnel.tmp.1', 'secrets/.tunnel-token.tmp', '.updater/.tunnel-token.tmp.1', '.updater/.tunnel.json.tmp.1.2', 'elsewhere'];
    const SNAP = { runId: 'off1', action: 'disable' as const, env: ENV_ON, token: { existed: true, mode: 0o600, uid: 0, gid: 0 }, tunnelUser: '', running: ['app', 'tunnel'], done: ['preflight', 'switch', 'signed in'], lastStep: 'signed in', deleteToken: true };
    const left = async (names: string[]) => (await Promise.all(names.map((n) => lstat(join(dir, n)).then(() => n, () => null)))).filter(Boolean);
    const plant = async () => {
      await mkdir(join(dir, '.updater'), { recursive: true });
      for (const n of [...COPIES, ...OTHERS]) await writeFile(join(dir, n), `${TOKEN}\n`, { mode: 0o600 });
    };
    const stuck = (name: string): Partial<TunnelBaseDeps> => ({ unlink: async (p) => { if (p === join(dir, name)) throw new Error('EPERM: operation not permitted'); await unlink(p); } });
    /** Turned off, resumed at the sign-in, and recovered once .env had lost the profile: each deletes the token. */
    const ways: Array<[string, (extra?: Partial<TunnelBaseDeps>) => Promise<TunnelRun>]> = [
      ['turned off', (extra) => turnOff(fakeDocker(), { deleteToken: true }, undefined, extra)],
      ['resumed', (extra) => start(fakeDocker(), { deleteToken: true }, undefined, extra).op.resume(SNAP)],
      ['recovered', (extra) => {
        const { op } = start(fakeDocker(), { deleteToken: true }, undefined, extra);
        return new TunnelRecovery(op['base'], op.run, { ...SNAP, done: [...SNAP.done, 'confirm', 'stopped'] }).execute();
      }],
    ];

    it.each(ways)('%s with deleteToken: they go with the token, the staged and the old one; nothing else does, no link is followed', async (_, go) => {
      await plant();
      for (const n of ['.tunnel-token.new', '.tunnel-token.bak']) await writeFile(join(dir, 'secrets', n), `${TOKEN}\n`);
      await symlink(join(dir, 'elsewhere'), join(dir, 'secrets', '.tunnel.tmp.link'));
      await mkdir(join(dir, 'secrets', '.tunnel.tmp.folder'));
      expect((await go()).status).toBe('succeeded');
      expect(await left([...COPIES, 'secrets/tunnel-token', 'secrets/.tunnel-token.new', 'secrets/.tunnel-token.bak'])).toEqual([]);
      expect(await left([...OTHERS, 'secrets/.tunnel.tmp.link', 'secrets/.tunnel.tmp.folder'])).toHaveLength(OTHERS.length + 2);
    });

    it.each(ways)('%s with deleteToken, one cannot be deleted: failed, naming it; the rest is gone', async (_, go) => {
      await plant();
      const run = await go(stuck(COPIES[0]!));
      expect(run.status).toBe('failed');
      expect(run.reason).toMatch(/secrets\/\.tunnel\.tmp\.7\.0a1b2c3d could not be deleted: delete it by hand$/);
      expect(await left([...COPIES, 'secrets/tunnel-token'])).toEqual([COPIES[0]]);
    });

    it('the token is kept: they go too; one that stays is a warning', async () => {
      await plant();
      expect((await turnOff(fakeDocker({ stuck: true }), { deleteToken: false })).status).toBe('failed');
      expect(await left(COPIES)).toEqual([]);
      // a resumed run that nobody confirms
      await plant();
      expect((await start(fakeDocker(), { deleteToken: false, confirmAfterMs: null }).op.resume({ ...SNAP, done: ['preflight', 'switch'], deleteToken: false })).status).toBe('rolled_back');
      expect(await left(COPIES)).toEqual([]);
      await plant();
      const run = await turnOff(fakeDocker(), { deleteToken: false }, undefined, stuck(COPIES[1]!));
      expect(run.status).toBe('succeeded');
      expect(run.log).toContainEqual(expect.objectContaining({ level: 'warn', message: 'could not delete secrets/.tunnel-token.tmp.4242; delete it by hand: EPERM: operation not permitted' }));
      expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    });
  });

  // Codex r1 #11
  it('disable: a snapshot kept from an unfinished roll back is refused in preflight and stays', async () => {
    const path = join(dir, '.updater', 'tunnel-snapshot.json');
    await mkdir(join(dir, '.updater'));
    await writeFile(path, '{"runId":"earlier"}');
    const run = await turnOff(fakeDocker(), { deleteToken: true });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^\.updater\/tunnel-snapshot\.json is left from a run that did not finish.*Nothing was changed\.$/);
    expect(await readFile(path, 'utf8')).toBe('{"runId":"earlier"}');
  });

  it('disable: app never healthy after the switch → rolled_back: .env back, app restarted, cloudflared untouched', async () => {
    const fake = fakeDocker();
    const run = await turnOff(fake, { deleteToken: true }, failSwitch);
    expect(run.status).toBe('rolled_back');
    expect(statuses(run)).toEqual(['preflight:done', 'switch:failed', 'confirm:skipped', 'stop:skipped', 'rollback:done']);
    expect(run.reason).toMatch(/^the app did not answer healthy after the restart: health answered 503/);
    expect(await env()).toBe(ENV_ON);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    expect(chowns).toEqual([]);
    expect(fake.running()).toBe(true);
    const l = fake.lines();
    expect(l.some((x) => x.includes('tunnel rm') || x.includes('--no-deps tunnel'))).toBe(false);
    expect(l.filter((x) => x === 'compose up -d app player')).toHaveLength(2);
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
    // by hand, as the next run's refusal says
    expect(await readFile(join(dir, '.updater', 'tunnel-snapshot.json'), 'utf8')).not.toContain(TOKEN);
    await rm(join(dir, '.updater', 'tunnel-snapshot.json'));
    await writeFile(join(dir, '.env'), ENV_ON);
    const fake2 = fakeDocker();
    const health = async () => (envGet(await env(), 'PUBLIC_URL') === BACK ? { ok: false, detail: `boom ${TOKEN}` } : { ok: true, detail: 'ok' });
    const rolled = await turnOff(fake2, { deleteToken: true }, health);
    expect(rolled.status).toBe('rolled_back');
    await writeFile(join(dir, '.env'), ENV_ON);
    const fake3 = fakeDocker();
    const done = await turnOff(fake3, { deleteToken: true });
    expect(done.status).toBe('succeeded');
    const seen = [
      ...[...fake.calls, ...fake2.calls, ...fake3.calls].map((c) => JSON.stringify(c)),
      JSON.stringify(saved),
      JSON.stringify(failed),
      JSON.stringify(rolled),
      JSON.stringify(done),
    ];
    for (const f of await filesUnder(dir)) if (f !== tokenPath()) seen.push(await readFile(f, 'utf8'));
    for (const text of seen) expect(text).not.toContain(TOKEN);
    expect(rolled.reason).toContain('boom ***');
  });

  it('disable: no cloudflared container to begin with → nothing removed or started', async () => {
    const fake = fakeDocker({ absent: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('succeeded');
    expect(fake.lines().some((l) => l.includes(' rm ') || l.startsWith('rm '))).toBe(false);
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
    expect(fake.running()).toBe(false);
  });

  it('disable: no tunnel service and no container → a failure starts none', async () => {
    const fake = fakeDocker({ absent: true, noTunnelService: true });
    const run = await turnOff(fake, { deleteToken: false }, async () => ({ ok: false, detail: 'no answer' }));
    expect(run.status).toBe('rollback_failed');
    expect(run.reason).not.toContain('could not start cloudflared');
    expect(fake.lines().some((l) => l.includes(' rm '))).toBe(false);
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
  });

  it('disable: compose rm stops cloudflared, then fails → started again, failed, .env stays switched', async () => {
    const fake = fakeDocker({ rmFails: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave answers at http:\/\/192\.168\.1\.10:3100; cloudflared could not be removed: docker compose could not stop and remove cloudflared/);
    const e = await env();
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(fake.lines().filter((x) => x === 'compose up -d app player')).toHaveLength(1);
    expect(fake.running()).toBe(true);
    // M2: the tunnel profile stays on, so the reason names the way out
    expect(run.reason).toMatch(WAY_OUT_RE);
  });

  it('disable: no tunnel service but a leftover container that cannot be removed, after the sign-in → failed, .env stays switched, names only disable-tunnel', async () => {
    const fake = fakeDocker({ absent: true, leftover: true, noTunnelService: true, dockerRmFails: true });
    const run = await turnOff(fake, { deleteToken: true });
    expect(fake.lines()).toContain('rm --force c0ffee000002');
    expect(fake.lines().some((l) => l.includes('up -d --no-deps tunnel'))).toBe(false);
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave answers at http:\/\/192\.168\.1\.10:3100; cloudflared could not be removed: docker could not remove cloudflared/);
    // one way out: the one that finishes turning the tunnel off
    expect(run.reason).not.toContain('enable-tunnel');
    const e = await env();
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(fake.lines().filter((x) => x === 'compose up -d app player')).toHaveLength(1);
    expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
    // M2: the tunnel profile stays on, so the reason names the way out
    expect(run.reason).toMatch(WAY_OUT_RE);
  });

  it('disable: docker rm of a leftover fails partway → started again with compose, failed, .env stays switched', async () => {
    const fake = fakeDocker({ leftover: true, dockerRmFails: true });
    const run = await turnOff(fake, { deleteToken: false });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^tagave answers at http:\/\/192\.168\.1\.10:3100; cloudflared could not be removed: docker could not remove cloudflared/);
    expect(fake.running()).toBe(true);
    const e = await env();
    expect(envGet(e, 'PUBLIC_URL')).toBe(BACK);
    expect(envGet(e, 'ALLOWED_ORIGINS')).toBe('http://nas.local:3100');
    expect(envGet(e, 'COMPOSE_PROFILES')).toBe('app,files,updater,player,tunnel');
    expect(envGet(e, 'TAGAVE_TUNNEL_URL')).toBe('');
    expect(fake.lines().filter((x) => x === 'compose up -d app player')).toHaveLength(1);
    // M2: the tunnel profile stays on, so the reason names the way out
    expect(run.reason).toMatch(WAY_OUT_RE);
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
