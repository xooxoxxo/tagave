import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartState, RepairRun, UpdateRun } from '@tagave/shared/updater';
import { assertAllowed } from './argv-guard.testkit.js';
import { musicVerdict, type MusicProber, type ServerAnswer } from './music-probe.js';
import { INSPECT_FORMAT } from './progress.js';
import { REPAIR_STATE_FILE, newRepairRun } from './repair.js';
import { RepairLock } from './repair-lock.js';
import type { CommandResult, Runner } from './runner.js';
import { SignatureVerifier, signRequest, SIGNATURE_HEADER, TIME_HEADER } from './token.js';
import { UpdaterService, STATE_DIR, type RepairHealer, type UpdaterOptions } from './server.js';
import type { TunnelRun } from '@tagave/shared/tunnel';
import { newTunnelRun } from './tunnelBase.js';
import type { RemountResult } from './music-heal.js';
import { DEFAULT_CONFIG, newRun } from './update.js';
import { signed, testKey, testManifest } from './release.testkit.js';

const KEY = testKey();
const release = (version: string) => {
  const { text, signature } = signed(KEY, testManifest(version));
  return JSON.stringify({ version, manifest: text, signature });
};

const SECRET = 'a'.repeat(44);
const SERVICES = ['postgres', 'app', 'worker-files'];
const cid = (svc: string) => Buffer.from(svc).toString('hex').padEnd(12, '0');
// player is listed only where a test adds it (the layout move after a hand-over)
const serviceOf = (id: string) => [...SERVICES, 'player'].find((s) => cid(s) === id)!;

/**
 * A small install: each part's container status, a share that answers or
 * not, and calls that can be made to hang. Every argv passes the allowlist.
 */
class Fake {
  calls: string[][] = [];
  status = new Map<string, string>(SERVICES.map((s) => [s, 'running']));
  share: ServerAnswer = 'answers';
  /** `compose ps` for these never answers. */
  hangPs = new Set<string>();
  /** `docker version` waits for this when set. */
  versionGate: Promise<void> | null = null;
  /** `compose up` and `compose stop` wait for this when set. */
  moveGate: Promise<void> | null = null;
  /** `compose config --services` lists these (updater too); null: it fails. */
  configList: string[] | null = SERVICES;
  /** `compose config --services` waits for this when set. */
  configGate: Promise<void> | null = null;
  /** The hand-over `ps` waits for this when set. */
  handoverGate: Promise<void> | null = null;
  /** The hand-over `ps` lists this. */
  handoverPs = '';
  /** What the fstab helper prints; null: it fails. */
  fstab: string | null = '';
  /** The fstab helper waits for this when set. */
  fstabGate: Promise<void> | null = null;
  reports: Array<{ status: string; cause: string | null }> = [];

  /** The service-list reads of the service itself (its 5 s limit; an update's or a repair's own reads have longer ones). */
  listReads = 0;

  docker: Runner = async (args, opts) => {
    assertAllowed(args);
    this.calls.push(args);
    if (args.join(' ') === 'compose config --services' && opts?.timeoutMs === 5_000) this.listReads++;
    return { code: 0, stdout: '', stderr: '', ...(await this.answer(args)) };
  };

  private async answer(a: string[]): Promise<Partial<CommandResult>> {
    const j = a.join(' ');
    if (a[0] === 'version') {
      await this.versionGate;
      return { stdout: '28.0.0\n' };
    }
    if (j === 'compose config --services') {
      // the list as it is when the read starts
      const list = this.configList;
      await this.configGate;
      return list ? { stdout: `${list.join('\n')}\nupdater\n` } : { code: 1, stderr: 'no' };
    }
    if (a[0] === 'compose' && a[1] === 'ps') {
      const svc = a.at(-1)!;
      if (this.hangPs.has(svc)) return new Promise(() => {});
      return { stdout: `${cid(svc)}\n` };
    }
    if (a[0] === 'inspect') {
      const st = this.status.get(serviceOf(a.at(-1)!))!;
      if (a[2] === INSPECT_FORMAT) return { stdout: `${JSON.stringify({ Status: st, Restarting: false, OOMKilled: false, ExitCode: 0, Error: '', Health: null })}|0\n` };
      return { stdout: a[2] === '{{.State.Status}}' ? `${st}\n` : `${st}|\n` };
    }
    if (a[0] === 'logs') return {};
    if (a[0] === 'compose' && (a[1] === 'up' || a[1] === 'stop')) await this.moveGate;
    if (a[0] === 'compose' && a[1] === 'up') {
      this.status.set(a.at(-1)!, 'running');
      return {};
    }
    if (a[0] === 'compose' && a[1] === 'stop') {
      this.status.set(a.at(-1)!, 'exited');
      return {};
    }
    if (a[0] === 'run' && a.slice(a.indexOf('--') + 1).join(' ') === 'cat /etc/fstab') {
      const fstab = this.fstab;
      await this.fstabGate;
      return fstab === null ? { code: 1, stderr: 'no' } : { stdout: fstab };
    }
    if (j === 'ps -q --filter label=tagave.updater.handover') {
      await this.handoverGate;
      return { stdout: this.handoverPs };
    }
    return { code: 1, stderr: 'no' };
  }

  music: MusicProber = {
    read: async ({ parts, appUnmounted }) => {
      const mount = { kind: 'network' as const, fstype: 'nfs4', server: '192.0.2.10', export: '/music', hard: true, mountPoint: '/mnt/music' };
      return { dir: '/mnt/music', mount, answer: this.share, verdict: musicVerdict(mount, this.share, parts, appUnmounted), server: '192.0.2.10' };
    },
  };

  versions(): number {
    return this.calls.filter((c) => c[0] === 'version').length;
  }

  configReads(): number {
    return this.calls.filter((c) => c.join(' ') === 'compose config --services').length;
  }
}

/** A music healer the test drives: whether an attempt runs, when it settles, and what a remount does. */
class FakeHealer implements RepairHealer {
  busy = false;
  settledCalls = 0;
  remounts = 0;
  /** settled() waits for this; null: it resolves at once. */
  gate: Promise<void> | null = null;
  /** Runs on each settled() call, before it waits. */
  onSettled: (() => void) | null = null;
  remountGate: Promise<void> | null = null;
  attempting(): boolean {
    return this.busy;
  }
  settled(): Promise<void> {
    this.settledCalls++;
    this.onSettled?.();
    return this.gate ?? Promise.resolve();
  }
  async remount(): Promise<RemountResult> {
    this.remounts++;
    this.busy = true;
    await this.remountGate;
    this.busy = false;
    return 'mounted';
  }
}

const HEALING = 'The music share is being connected again. Try again in a minute.';

describe('request signatures', () => {
  const req = (h: Record<string, string>, body = '') => ({ method: 'POST', path: '/v1/update', body, time: h[TIME_HEADER], signature: h[SIGNATURE_HEADER] });

  it('accepts a signed request once', () => {
    const v = new SignatureVerifier(SECRET);
    const h = signRequest(SECRET, 'POST', '/v1/update', '{"version":"0.8.0"}');
    expect(v.verify(req(h, '{"version":"0.8.0"}'))).toEqual({ ok: true });
    expect(v.verify(req(h, '{"version":"0.8.0"}'))).toEqual({ ok: false, reason: 'replayed signature' });
  });

  it('refuses another secret, a changed body or path, an old signature and no signature', () => {
    const v = new SignatureVerifier(SECRET);
    expect(v.verify(req(signRequest('b'.repeat(44), 'POST', '/v1/update', '{}'), '{}')).ok).toBe(false);
    expect(v.verify(req(signRequest(SECRET, 'POST', '/v1/update', '{"version":"0.8.0"}'), '{"version":"9.9.9"}')).ok).toBe(false);
    const h = signRequest(SECRET, 'POST', '/v1/other', '');
    expect(v.verify({ ...req(h), path: '/v1/update' }).ok).toBe(false);
    const old = signRequest(SECRET, 'POST', '/v1/update', '', Date.now() - 120_000);
    expect(v.verify(req(old))).toEqual({ ok: false, reason: 'signature expired' });
    expect(v.verify({ method: 'GET', path: '/', body: '', time: undefined, signature: undefined })).toEqual({ ok: false, reason: 'unsigned request' });
    expect(v.verify({ method: 'GET', path: '/', body: '', time: '1.zz', signature: 'x' })).toEqual({ ok: false, reason: 'malformed signature' });
  });
});

describe('updater HTTP API', () => {
  let dir: string;
  let server: Server;
  let base: string;
  let service: UpdaterService;
  let fake: Fake;
  let services: UpdaterService[];

  const make = (over: Partial<UpdaterOptions> = {}) => {
    const s = new UpdaterService({
      installDir: dir,
      appSecret: SECRET,
      keys: [KEY.trusted],
      version: '0.7.0',
      // parts that run, but nothing else Docker is asked does: an update fails at preflight
      docker: fake.docker,
      app: { health: async () => ({ ok: true, detail: 'ok' }), versions: async () => ({ app: '0.7.0', workers: [] }) },
      config: { ...DEFAULT_CONFIG, selfUpdate: false, pollMs: 5 },
      music: fake.music,
      musicUnmounted: async () => false,
      report: async (end) => { fake.reports.push(end); },
      repairConfig: { healthTimeoutMs: 2000, pollMs: 5, waitFirstMs: 3_600_000 },
      ...over,
    });
    services.push(s);
    return s;
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tagave-updater-srv-'));
    await writeFile(join(dir, '.env'), 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nCOMPOSE_PROJECT_NAME=tagave\nMUSIC_DIR=/mnt/music\n');
    fake = new Fake();
    services = [];
    service = make();
    server = service.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const s of services) {
      await s.idle();
      s.stop();
      // a watcher's last saves land before the folder goes
      await s['repairWatch'];
      await s.repairSaved();
    }
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const call = (method: string, path: string, body = '', secret = SECRET) =>
    fetch(`${base}${path}`, { method, headers: signRequest(secret, method, path, body), ...(body ? { body } : {}) });

  it('refuses unsigned and wrongly signed calls', async () => {
    expect((await fetch(`${base}/v1/status`)).status).toBe(401);
    expect((await call('GET', '/v1/status', '', 'c'.repeat(44))).status).toBe(401);
  });

  it('reports its status, the configured version and the services an update restarts', async () => {
    const res = await call('GET', '/v1/status');
    expect(res.status).toBe(200);
    const running = (service: string): PartState => ({ service, state: 'running', health: null });
    expect(await res.json()).toEqual({
      version: '0.7.0', configuredVersion: '0.7.0', role: 'all', services: SERVICES, run: null, selfReplace: null,
      parts: SERVICES.map(running), repair: null, musicBoot: null,
    });
  });

  describe('music share at boot', () => {
    const IMAGE = `sha256:${'c'.repeat(64)}`;
    const HARD = '192.0.2.10:/export/music  /mnt/music  nfs4  hard,_netdev  0 0\n';
    const helperRuns = () => fake.calls.filter((c) => c[0] === 'run');
    let clock: number;
    const boot = (over: Partial<UpdaterOptions> = {}) => make({ layoutImage: async () => IMAGE, now: () => new Date(clock), ...over });
    beforeEach(() => { clock = Date.parse('2026-11-28T10:00:00Z'); });

    it('the status carries the codes for the music share line, read through the helper', async () => {
      fake.fstab = HARD;
      const s = boot();
      expect((await s.status()).musicBoot).toEqual({ layout: 'direct', codes: ['nofail_missing'] });
      expect(helperRuns()).toHaveLength(1);
      expect(helperRuns()[0]!.slice(helperRuns()[0]!.indexOf('--') + 1)).toEqual(['cat', '/etc/fstab']);
    });

    it('the parent layout comes from .env', async () => {
      await writeFile(join(dir, '.env'), 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nMUSIC_DIR=/mnt/music\nTAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
      fake.fstab = '192.0.2.10:/export/music /mnt/music nfs4 hard,nofail,x-systemd.automount 0 0\n';
      expect((await boot().status()).musicBoot).toEqual({ layout: 'parent', codes: ['automount_on'] });
    });

    it('keeps the reading 10 minutes', async () => {
      fake.fstab = HARD;
      const s = boot();
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      fake.fstab = '192.0.2.10:/export/music /mnt/music nfs4 hard,nofail 0 0\n';
      clock += 9 * 60_000;
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      expect(helperRuns()).toHaveLength(1);
      clock += 60_000;
      // stale: the last reading at once, read again meanwhile
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      expect(helperRuns()).toHaveLength(2);
      await s['bootRead'];
      expect((await s.status()).musicBoot?.codes).toEqual([]);
      expect(helperRuns()).toHaveLength(2);
    });

    it('a stale reading is returned at once, never waited for', async () => {
      fake.fstab = HARD;
      const s = boot({ statusDeadlineMs: 5_000 });
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      let open!: () => void;
      fake.fstabGate = new Promise((r) => { open = r; });
      fake.fstab = '192.0.2.10:/export/music /mnt/music nfs4 hard,nofail 0 0\n';
      clock += 11 * 60_000;
      const t = Date.now();
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      expect(Date.now() - t).toBeLessThan(1_000);
      open();
      await s['bootRead'];
      expect((await s.status()).musicBoot?.codes).toEqual([]);
    });

    it('null when the helper fails', async () => {
      fake.fstab = null;
      expect((await boot().status()).musicBoot).toBeNull();
    });

    it('a failed read is kept 1 minute, not 10', async () => {
      fake.fstab = null;
      const s = boot();
      expect((await s.status()).musicBoot).toBeNull();
      expect(helperRuns()).toHaveLength(1);
      fake.fstab = HARD;
      clock += 59_000;
      expect((await s.status()).musicBoot).toBeNull();
      expect(helperRuns()).toHaveLength(1);
      clock += 1_000;
      // stale failure: still null at once, read again meanwhile
      expect((await s.status()).musicBoot).toBeNull();
      expect(helperRuns()).toHaveLength(2);
      await s['bootRead'];
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
    });

    it('null without an image for the helper', async () => {
      fake.fstab = HARD;
      expect((await boot({ layoutImage: async () => null }).status()).musicBoot).toBeNull();
      expect(helperRuns()).toEqual([]);
    });

    it('null without a music folder, and no helper runs', async () => {
      await writeFile(join(dir, '.env'), 'TAGAVE_ROLE=app\nTAGAVE_VERSION=0.7.0\n');
      fake.fstab = HARD;
      expect((await boot().status()).musicBoot).toBeNull();
      expect(helperRuns()).toEqual([]);
    });

    it('never names MUSIC_DIR in an argv', async () => {
      await writeFile(join(dir, '.env'), "TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nMUSIC_DIR='/srv/robin music'\n");
      fake.fstab = '192.0.2.10:/export/music /srv/robin\\040music nfs4 soft 0 0\n';
      expect((await boot().status()).musicBoot).toEqual({ layout: 'direct', codes: ['nofail_missing', 'soft_mount'] });
      for (const c of fake.calls) expect(c.join(' ')).not.toMatch(/robin/);
    });

    it('a slow helper never holds the status past its budget: null first, then the reading', async () => {
      fake.fstab = HARD;
      let open!: () => void;
      fake.fstabGate = new Promise((r) => { open = r; });
      const s = boot({ statusDeadlineMs: 150 });
      const t = Date.now();
      expect((await s.status()).musicBoot).toBeNull();
      expect(Date.now() - t).toBeLessThan(150 + 300);
      // a second call while it reads shares the read
      await s.status();
      expect(helperRuns()).toHaveLength(1);
      open();
      await s['bootRead'];
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
    });

    it('while a stale reading is read again, the status keeps the last value', async () => {
      fake.fstab = HARD;
      const s = boot({ statusDeadlineMs: 150 });
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      fake.fstabGate = new Promise<void>(() => {});
      clock += 11 * 60_000;
      expect((await s.status()).musicBoot?.codes).toEqual(['nofail_missing']);
      expect(helperRuns()).toHaveLength(2);
    });
  });

  it('starts a run, keeps its state on disk, and refuses a bad version', async () => {
    expect((await call('POST', '/v1/update', '{"version":"latest"}')).status).toBe(400);
    const unsigned = await call('POST', '/v1/update', '{"version":"0.8.0"}');
    expect(unsigned.status).toBe(422);
    expect(await unsigned.json()).toMatchObject({ check: 'unsigned' });
    const res = await call('POST', '/v1/update', release('0.8.0'));
    expect(res.status).toBe(202);
    await service.idle();
    const state = JSON.parse(await readFile(join(dir, STATE_DIR, 'state.json'), 'utf8')) as UpdateRun;
    expect(state.status).toBe('failed');
    expect(state.target).toBe('0.8.0');
    const status = (await (await call('GET', '/v1/status')).json()) as { run: UpdateRun };
    expect(status.run.id).toBe(state.id);
  });

  it('marks a run that was cut off as interrupted when it starts again', async () => {
    const run = newRun('r1', '0.7.0', '0.8.0', new Date());
    run.steps[4]!.status = 'running';
    run.backup = '/backups/x.pgdump';
    await mkdir(join(dir, STATE_DIR), { recursive: true });
    await writeFile(join(dir, STATE_DIR, 'state.json'), JSON.stringify(run));
    await service.load();
    const status = (await (await call('GET', '/v1/status')).json()) as { run: UpdateRun };
    expect(status.run.status).toBe('interrupted');
    expect(status.run.reason).toMatch(/Restart the app, then the workers.*\/backups\/x\.pgdump/);
  });

  it('points an interrupted run without a backup yet at the first one taken after it started', async () => {
    const run = newRun('r2', '0.7.0', '0.8.0', new Date('2026-10-16T10:00:00Z'));
    run.steps[4]!.status = 'running';
    run.progress = { step: 'restart', message: 'waiting for the app: database recovering', at: run.startedAt };
    await mkdir(join(dir, STATE_DIR), { recursive: true });
    await writeFile(join(dir, STATE_DIR, 'state.json'), JSON.stringify(run));
    await service.load();
    const status = (await (await call('GET', '/v1/status')).json()) as { run: UpdateRun };
    expect(status.run.reason).toContain('the first one under Before update in Settings › Backups taken after 2026-10-16T10:00:00.000Z');
    expect(status.run.progress).toBeNull();
  });

  describe('repair', () => {
    const writeRun = async (file: string, value: unknown) => {
      await mkdir(join(dir, STATE_DIR), { recursive: true });
      // a rename, as the updater writes it: a watcher never reads half of it
      await writeFile(join(dir, `${file}.tmp`), JSON.stringify(value));
      await rename(join(dir, `${file}.tmp`), join(dir, file));
    };
    const statusOf = async () => (await (await call('GET', '/v1/status')).json()) as { repair: RepairRun | null; parts: PartState[] };
    /** The file worker stuck on a silent share: the repair ends waiting. */
    const toWaiting = async () => {
      fake.status.set('worker-files', 'removing');
      fake.share = 'silent';
      const res = await call('POST', '/v1/repair');
      expect(res.status).toBe(202);
      await service.idle();
      const { repair } = await statusOf();
      expect(repair?.status).toBe('waiting');
      return repair!;
    };

    it('signed /v1/repair starts one, unsigned is 401', async () => {
      expect((await fetch(`${base}/v1/repair`, { method: 'POST' })).status).toBe(401);
      expect(fake.versions()).toBe(0);
      // the app's call: an empty body signed over '', no content-type
      const res = await call('POST', '/v1/repair');
      expect(res.status).toBe(202);
      const { run } = (await res.json()) as { run: RepairRun };
      expect(run).toMatchObject({ kind: 'repair', trigger: 'owner', status: 'running' });
      await service.idle();
      const { repair } = await statusOf();
      expect(repair).toMatchObject({ id: run.id, status: 'repaired', headline: 'All 3 parts running. Nothing to repair.' });
      expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ id: run.id, status: 'repaired' });
      expect(fake.reports).toEqual([{ status: 'repaired', cause: null }]);
    });

    it('a running repair that is stopped (Ctrl-C on cli.js repair) is saved failed, and stays failed', async () => {
      let open!: () => void;
      fake.versionGate = new Promise((r) => { open = r; });
      const started = await service.startRepair('installer');
      expect(started.ok).toBe(true);
      await service.interruptRepair();
      const onDisk = async () => JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8')) as RepairRun;
      expect(await onDisk()).toMatchObject({ status: 'failed', reason: 'The repair stopped. Press Repair again.', headline: 'The repair stopped. Press Repair again.' });
      expect(fake.reports).toEqual([{ status: 'failed', cause: null }]);
      // the run carries on until the process exits: what it saves after that does not undo the end
      open();
      await service.idle();
      await service.repairSaved();
      expect(await onDisk()).toMatchObject({ status: 'failed', reason: 'The repair stopped. Press Repair again.' });
      // ... nor adds a second audit entry
      expect(fake.reports).toEqual([{ status: 'failed', cause: null }]);
      fake.versionGate = null;
    });

    describe('a stopped repair still leaves its audit entry (cli.js exits right after)', () => {
      /** The app takes a report after `ms`, like the real signed POST. */
      const slowReport = (ms: number) => {
        const landed: Array<{ status: string; cause: string | null }> = [];
        const report = (end: { status: string; cause: string | null }) => new Promise<void>((resolve) => setTimeout(() => { landed.push(end); resolve(); }, ms));
        return { landed, report };
      };

      it('interruptRepair resolves only once the app took the failed end', async () => {
        const app = slowReport(80);
        const s = make({ report: app.report });
        let open!: () => void;
        fake.versionGate = new Promise((r) => { open = r; });
        expect((await s.startRepair('installer')).ok).toBe(true);
        await s.interruptRepair();
        expect(app.landed).toEqual([{ status: 'failed', cause: null }]);
        open();
        await s.idle();
        expect(app.landed).toEqual([{ status: 'failed', cause: null }]);
        fake.versionGate = null;
      });

      it('a run that ended just before the stop: its own report lands first', async () => {
        let take: (() => void) | undefined;
        const landed: Array<{ status: string; cause: string | null }> = [];
        const s = make({ report: (end) => new Promise<void>((resolve) => { take = () => { landed.push(end); resolve(); }; }) });
        expect((await s.startRepair('installer')).ok).toBe(true);
        for (let i = 0; i < 400 && take === undefined; i++) await new Promise((r) => setTimeout(r, 5));
        expect(take).toBeDefined();
        // ended repaired, its report in flight: the stop waits for it and changes nothing
        let done = false;
        const stopping = s.interruptRepair().then(() => { done = true; });
        await new Promise((r) => setTimeout(r, 30));
        expect(done).toBe(false);
        take!();
        await stopping;
        expect(landed).toEqual([{ status: 'repaired', cause: null }]);
        await s.idle();
      });

      it('an app that never answers holds the stop for reportWaitMs at most', async () => {
        const s = make({ report: () => new Promise<void>(() => {}), reportWaitMs: 50 });
        let open!: () => void;
        fake.versionGate = new Promise((r) => { open = r; });
        expect((await s.startRepair('installer')).ok).toBe(true);
        const t0 = Date.now();
        await s.interruptRepair();
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ status: 'failed' });
        open();
        fake.versionGate = null;
      });
    });

    it('stopping without a running repair changes nothing', async () => {
      const waiting = await toWaiting();
      await service.interruptRepair();
      expect((await statusOf()).repair).toMatchObject({ id: waiting.id, status: 'waiting' });
    });

    it('409 while an update, a module run, a repair or a self-replace runs', async () => {
      // a repair: the first one waits on Docker
      let open!: () => void;
      fake.versionGate = new Promise((r) => { open = r; });
      expect((await call('POST', '/v1/repair')).status).toBe(202);
      expect(service.moving()).toBe(true);
      expect(service.updating()).toBe(false);
      const again = await call('POST', '/v1/repair');
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: 'a repair is running' });
      // ...and an update or a module run waits for it too
      expect((await call('POST', '/v1/update', release('0.8.0'))).status).toBe(409);
      open();
      await service.idle();
      fake.versionGate = null;

      // an update
      service['active'] = new Promise(() => {});
      expect((await call('POST', '/v1/repair')).status).toBe(409);
      service['active'] = null;

      // a module run (the installer's one-off writes the same file)
      await writeRun(join(STATE_DIR, 'module-run.json'), { status: 'running', startedAt: new Date().toISOString(), moduleName: 'Player', action: 'enable' });
      expect(await (await call('POST', '/v1/repair')).json()).toEqual({ error: 'Player is being turned on' });
      await rm(join(dir, STATE_DIR, 'module-run.json'));
      service['moduleRun'] = null;

      // a repair the installer's one-off runs, under 1 h old
      await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-1', 'installer', new Date()));
      expect((await call('POST', '/v1/repair')).status).toBe(409);
      await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-2', 'installer', new Date(Date.now() - 2 * 3600_000)));
      expect((await call('POST', '/v1/repair')).status).toBe(202);
      await service.idle();

      // a self-replace
      await service['selfReplace'].begin('0.8.0', 'r1');
      const res = await call('POST', '/v1/repair');
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ selfReplace: { expectedVersion: '0.8.0' } });
    });

    describe('across processes (.updater/repair.lock)', () => {
      /** A service whose Docker calls are counted, without its own 5 s service-list reads (not the repair's). */
      const counted = (over: Partial<UpdaterOptions> = {}) => {
        const sent: string[][] = [];
        const s = make({ docker: async (args, opts) => {
          if (!(args.join(' ') === 'compose config --services' && opts?.timeoutMs === 5_000)) sent.push(args);
          return fake.docker(args, opts);
        }, ...over });
        return { s, sent };
      };
      it('of two processes that start a repair at the same moment, one runs and the other is told one is running', async () => {
        const installer = make();
        const [a, b] = await Promise.all([service.startRepair('owner'), installer.startRepair('installer')]);
        expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
        const refused = a.ok ? b : a;
        expect(refused).toEqual({ ok: false, status: 409, error: 'a repair is running' });
        await service.idle();
        await installer.idle();
        const won = a.ok ? a.run : b.ok ? b.run : null;
        expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ id: won!.id, status: 'repaired' });
        // one repair, one audit entry, nothing written as failed
        expect(fake.reports).toEqual([{ status: 'repaired', cause: null }]);
        // the lock went with it: the next start runs
        expect((await installer.startRepair('installer')).ok).toBe(true);
        await installer.idle();
      });

      it("a self-heal attempt in the service holds it: the installer's repair is refused with the self-heal's words, and nothing moves", async () => {
        const heal = await service.lockParts('heal');
        expect(typeof heal).toBe('function');
        const installer = make();
        expect(await installer.startRepair('installer')).toEqual({ ok: false, status: 409, error: HEALING });
        expect(fake.calls.filter((c) => c[0] === 'version')).toEqual([]);
        await (heal as () => Promise<void>)();
        expect((await installer.startRepair('installer')).ok).toBe(true);
        await installer.idle();
      });

      it("the installer's running repair holds it: the service's self-heal and Repair both wait", async () => {
        let open!: () => void;
        fake.versionGate = new Promise((r) => { open = r; });
        const installer = make();
        expect((await installer.startRepair('installer')).ok).toBe(true);
        expect(await service.lockParts('heal')).toBe('repair');
        expect(await service.startRepair('owner')).toEqual({ ok: false, status: 409, error: 'a repair is running' });
        open();
        await installer.idle();
        fake.versionGate = null;
        const heal = await service.lockParts('heal');
        expect(typeof heal).toBe('function');
        await (heal as () => Promise<void>)();
      });

      it('a stopped repair keeps the lock until the app took its end', async () => {
        let take!: () => void;
        const { s, sent } = counted({ report: () => new Promise<void>((r) => { take = r; }) });
        let open!: () => void;
        fake.versionGate = new Promise((r) => { open = r; });
        expect((await s.startRepair('installer')).ok).toBe(true);
        const stopping = s.interruptRepair();
        for (let i = 0; i < 400 && take === undefined; i++) await new Promise((r) => setTimeout(r, 5));
        // the end is saved, its report in flight: the lock is still held, so nothing else starts yet
        expect(await readdir(join(dir, STATE_DIR))).toContain('repair.lock');
        expect(await service.startRepair('owner')).toEqual({ ok: false, status: 409, error: 'a repair is running' });
        take();
        await stopping;
        expect(await readdir(join(dir, STATE_DIR))).not.toContain('repair.lock');
        const calls = sent.length;
        open();
        await s.idle();
        // the stopped run sends nothing more to Docker
        expect(sent.slice(calls)).toEqual([]);
        fake.versionGate = null;
      });

      it("a stop during a waiting run's resume lets the resume's lock go, and nothing moves after it", async () => {
        const { s, sent } = counted({ repairConfig: { healthTimeoutMs: 2000, pollMs: 5, waitFirstMs: 20 } });
        fake.status.set('worker-files', 'removing');
        fake.share = 'silent';
        expect((await s.startRepair('installer')).ok).toBe(true);
        await s.idle();
        expect((await s.status()).repair?.status).toBe('waiting');
        let open!: () => void;
        fake.moveGate = new Promise((r) => { open = r; });
        const moves = () => fake.calls.filter((c) => c[0] === 'compose' && (c[1] === 'up' || c[1] === 'stop')).length;
        fake.share = 'answers';
        for (let i = 0; i < 400 && moves() === 0; i++) await new Promise((r) => setTimeout(r, 5));
        expect(moves()).toBe(1);
        expect(await readdir(join(dir, STATE_DIR))).toContain('repair.lock');
        await s.interruptRepair();
        expect(await readdir(join(dir, STATE_DIR))).not.toContain('repair.lock');
        const calls = sent.length;
        open();
        await new Promise((r) => setTimeout(r, 50));
        expect(sent.slice(calls)).toEqual([]);
        expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ status: 'failed' });
        fake.moveGate = null;
        s.stop();
      });

      it('a stopped repair lets the lock go before the process exits', async () => {
        let open!: () => void;
        fake.versionGate = new Promise((r) => { open = r; });
        const installer = make();
        expect((await installer.startRepair('installer')).ok).toBe(true);
        await installer.interruptRepair();
        expect(await readdir(join(dir, STATE_DIR))).not.toContain('repair.lock');
        open();
        await installer.idle();
        fake.versionGate = null;
      });
    });

    describe('while the music self-heal attempts', () => {
      const moved = () => fake.calls.filter((c) => c[0] === 'version' || (c[0] === 'compose' && (c[1] === 'stop' || c[1] === 'up')));

      it('a repair, an update and a module start are refused, and nothing runs; once it ends the repair starts', async () => {
        const healer = new FakeHealer();
        healer.busy = true;
        service.attachHealer(healer);
        const repair = await call('POST', '/v1/repair');
        expect(repair.status).toBe(409);
        expect(await repair.json()).toEqual({ error: HEALING });
        const update = await call('POST', '/v1/update', release('0.8.0'));
        expect(update.status).toBe(409);
        expect(await update.json()).toEqual({ error: HEALING });
        expect(await service.startModule('player', 'enable', false)).toEqual({ ok: false, status: 409, error: HEALING });
        expect(service['claimed']).toBeNull();
        expect(moved()).toEqual([]);
        expect((await statusOf()).repair).toBeNull();

        healer.busy = false;
        expect((await call('POST', '/v1/repair')).status).toBe(202);
        await service.idle();
        expect((await statusOf()).repair).toMatchObject({ trigger: 'owner', status: 'repaired' });
      });

      it("a repair's own remount goes through, and blocks other starts as a repair", async () => {
        const absent: MusicProber = {
          read: async ({ parts, appUnmounted }) => {
            const mount = { kind: 'absent' as const, fstype: null, server: null, export: null, hard: false, mountPoint: null };
            return { dir: '/mnt/music', mount, answer: null, verdict: musicVerdict(mount, null, parts, appUnmounted), server: null };
          },
        };
        const s = make({ music: absent, musicUnmounted: async () => true });
        const healer = new FakeHealer();
        let open!: () => void;
        healer.remountGate = new Promise((r) => { open = r; });
        s.attachHealer(healer);
        expect((await s.startRepair('owner')).ok).toBe(true);
        await vi.waitFor(() => expect(healer.remounts).toBe(1));
        expect(healer.attempting()).toBe(true);
        expect(await s.startRepair('owner')).toEqual({ ok: false, status: 409, error: 'a repair is running' });
        open();
        await s.idle();
        expect(healer.remounts).toBe(1);
        expect((await s.status()).repair?.steps.find((st) => st.id === 'music')?.status).toBe('done');
      });

      it("a held update's hand-over waits for the attempt to settle, then starts its repair", async () => {
        const healer = new FakeHealer();
        healer.busy = true;
        let settle!: () => void;
        healer.gate = new Promise((r) => { settle = r; });
        service.attachHealer(healer);
        const held: UpdateRun = { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } };
        let done = false;
        const after = service['afterUpdate'](held).then(() => { done = true; });
        await new Promise((r) => setTimeout(r, 20));
        expect(done).toBe(false);
        expect(healer.settledCalls).toBe(1);
        expect(service['repairRun']).toBeNull();
        healer.busy = false;
        settle();
        await after;
        await service.idle();
        expect((await statusOf()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
      });

      it('a hand-over refused by a new attempt waits once more and tries once more, then warns', async () => {
        const logs: string[] = [];
        const s = make({ log: (_level, m) => { logs.push(m); } });
        const healer = new FakeHealer();
        healer.busy = true;
        // the attempt ends at the second wait
        healer.onSettled = () => { if (healer.settledCalls === 2) healer.busy = false; };
        s.attachHealer(healer);
        const held: UpdateRun = { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } };
        await s['afterUpdate'](held);
        await s.idle();
        expect(healer.settledCalls).toBe(2);
        expect((await s.status()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
        expect(logs).toEqual([]);

        // an attempt that never ends: two tries, then the usual warning
        const s2 = make({ log: (_level, m) => { logs.push(m); } });
        const stuck = new FakeHealer();
        stuck.busy = true;
        s2.attachHealer(stuck);
        await s2['afterUpdate']({ ...held, id: 'u2' });
        expect(stuck.settledCalls).toBe(2);
        expect(logs).toEqual([`the held update could not hand its parts to a repair: ${HEALING}`]);
      });

      it('a settle that never comes stops blocking after its limit, not before', async () => {
        const healer = new FakeHealer();
        healer.gate = new Promise(() => {});
        service.attachHealer(healer);
        service['healWaitMs'] = 150;
        const held: UpdateRun = { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } };
        const began = Date.now();
        let done = false;
        const after = service['afterUpdate'](held).then(() => { done = true; });
        await new Promise((r) => setTimeout(r, 50));
        // still waiting inside its limit: no repair yet
        expect(done).toBe(false);
        expect(service['repairRun']).toBeNull();
        await after;
        expect(Date.now() - began).toBeGreaterThanOrEqual(140);
        await service.idle();
        expect((await statusOf()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
      });

      it('a waiting repair does not resume while an attempt runs, and does once it stops', async () => {
        const s = make({ repairConfig: { healthTimeoutMs: 2000, pollMs: 5, waitFirstMs: 5, waitMaxMs: 5 } });
        const healer = new FakeHealer();
        s.attachHealer(healer);
        fake.status.set('worker-files', 'removing');
        fake.share = 'silent';
        const started = await s.startRepair('owner');
        if (!started.ok) throw new Error(started.error);
        await s.idle();
        expect((await s.status()).repair?.status).toBe('waiting');
        healer.busy = true;
        fake.share = 'answers';
        const ups = () => fake.calls.filter((c) => c[0] === 'compose' && c[1] === 'up').length;
        const before = ups();
        await new Promise((r) => setTimeout(r, 80));
        expect(ups()).toBe(before);
        expect(fake.status.get('worker-files')).toBe('removing');
        expect(s['repairRun']?.status).toBe('waiting');
        healer.busy = false;
        await vi.waitFor(() => expect(fake.status.get('worker-files')).toBe('running'));
        await vi.waitFor(() => expect(s['repairRun']?.status).toBe('repaired'));
      });

      it('after a restart, the repair of a held update waits for the attempt to settle', async () => {
        fake.status.set('worker-files', 'exited');
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } });
        const s = make();
        const healer = new FakeHealer();
        healer.busy = true;
        let settle!: () => void;
        healer.gate = new Promise((r) => { settle = r; });
        s.attachHealer(healer);
        await s.load();
        await vi.waitFor(() => expect(healer.settledCalls).toBe(1));
        expect(s['repairRun']).toBeNull();
        expect(fake.status.get('worker-files')).toBe('exited');
        healer.busy = false;
        settle();
        await s.idle();
        expect((await s.status()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
        expect(fake.status.get('worker-files')).toBe('running');
      });
    });

    it('one run at a time: two Repair presses, or an update and a repair, started together', async () => {
      const both = await Promise.all([call('POST', '/v1/repair'), call('POST', '/v1/repair')]);
      expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
      await service.idle();
      const mixed = await Promise.all([call('POST', '/v1/update', release('0.8.0')), call('POST', '/v1/repair')]);
      expect(mixed.map((r) => r.status).sort()).toEqual([202, 409]);
      await service.idle();
      // the update and the held hand-over inside this process claim the same slot
      const [a, b] = await Promise.all([service.startRepair('update'), service.startRepair('owner')]);
      expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    });

    it('a repair that cannot be saved does not linger', async () => {
      const logs: string[] = [];
      const s = make({ log: (_level, m) => { logs.push(m); } });
      // the write fails (a seam, not file modes: root ignores those)
      const write = s['writeRepair'].bind(s);
      s['writeRepair'] = async () => { throw new Error('ENOSPC: no space left on device'); };
      const res = await s.startRepair('owner');
      expect(res).toMatchObject({ ok: false, status: 500, error: 'the repair could not be saved: ENOSPC: no space left on device' });
      expect(s.moving()).toBe(false);
      expect(fake.versions()).toBe(0);
      // the held hand-over does not throw either
      const held: UpdateRun = { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } };
      await expect(s['afterUpdate'](held)).resolves.toBeUndefined();
      expect(logs[0]).toMatch(/^the held update could not hand its parts to a repair: the repair could not be saved/);
      s['writeRepair'] = write;
      expect((await s.startRepair('owner')).ok).toBe(true);
    });

    it('a status call during the first save never replaces the new repair, and its later saves land', async () => {
      await writeRun(REPAIR_STATE_FILE, { ...newRepairRun('old', 'owner', new Date()), status: 'repaired' });
      expect((await statusOf()).repair?.id).toBe('old');
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      const write = service['writeRepair'].bind(service);
      let first = true;
      let entered!: () => void;
      const writing = new Promise<void>((r) => { entered = r; });
      service['writeRepair'] = async (run: RepairRun) => {
        if (first) { first = false; entered(); await gate; }
        return write(run);
      };
      const started = service.startRepair('owner');
      // the old file is read while the new run's first write waits (after the claim and its lock)
      await writing;
      const during = await statusOf();
      expect(during.repair?.id).not.toBe('old');
      open();
      const res = await started;
      expect(res.ok).toBe(true);
      const id = res.ok ? res.run.id : '';
      await service.idle();
      expect((await statusOf()).repair).toMatchObject({ id, status: 'repaired' });
      expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ id, status: 'repaired' });
    });

    it('an installer repair marked running for over an hour has stopped', async () => {
      await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-old', 'installer', new Date(Date.now() - 2 * 3600_000)));
      const { repair } = await statusOf();
      expect(repair).toMatchObject({ id: 'installer-old', status: 'failed', reason: 'The repair stopped. Press Repair again.' });
      expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ status: 'failed' });
      expect(fake.reports).toEqual([{ status: 'failed', cause: null }]);
      // two reads at once fail it once
      await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-old2', 'installer', new Date(Date.now() - 2 * 3600_000)));
      await Promise.all([statusOf(), statusOf()]);
      expect(fake.reports).toEqual([{ status: 'failed', cause: null }, { status: 'failed', cause: null }]);
      // under an hour it still runs
      await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-new', 'installer', new Date()));
      expect((await statusOf()).repair).toMatchObject({ id: 'installer-new', status: 'running' });
    });

    it("a status call never takes back this process's finished repair from an older file", async () => {
      const res = await service.startRepair('owner');
      expect(res.ok).toBe(true);
      await service.idle();
      const own = (await statusOf()).repair!;
      expect(own.status).toBe('repaired');
      // the file still holds the run's earlier "running" save (a status read in the gap of the last write)
      await writeRun(REPAIR_STATE_FILE, { ...own, status: 'running', finishedAt: null, startedAt: new Date(Date.now() - 2 * 3600_000).toISOString() });
      expect((await statusOf()).repair).toMatchObject({ id: own.id, status: 'repaired' });
      expect(fake.reports).toEqual([{ status: 'repaired', cause: null }]);
    });

    it('only an installer repair is failed as stale', async () => {
      await writeRun(REPAIR_STATE_FILE, newRepairRun('owner-old', 'owner', new Date(Date.now() - 2 * 3600_000)));
      expect((await statusOf()).repair).toMatchObject({ id: 'owner-old', status: 'running' });
      expect(fake.reports).toEqual([]);
    });

    it('a reading begun before the parts changed is not kept', async () => {
      const s = make({ partsDeadlineMs: 20 });
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      const docker = fake.docker;
      const gated: typeof docker = async (args, opts) => { if (args[1] === 'ps') await gate; return docker(args, opts); };
      s['opts'].docker = gated;
      expect((await s.status()).parts?.every((p) => p.state === 'stuck')).toBe(true);
      const inFlight = s['partsRefresh']!.done;
      s['partsChanged']();
      open();
      await inFlight;
      expect(s['partsCache']).toBeNull();
    });

    it("moving() counts a repair the installer's one-off runs (the known repair.json, under 1 h old)", async () => {
      await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-1', 'installer', new Date()));
      await service['refreshRepair']();
      expect(service.moving()).toBe(true);
      // an older one has stopped: it holds nothing
      service['repairRun'] = newRepairRun('installer-2', 'installer', new Date(Date.now() - 2 * 3600_000));
      expect(service.moving()).toBe(false);
      // one that ended holds nothing either
      service['repairRun'] = { ...newRepairRun('installer-3', 'installer', new Date()), status: 'repaired' };
      expect(service.moving()).toBe(false);
    });

    it('a waiting repair does not block an update', async () => {
      await toWaiting();
      expect(service.moving()).toBe(false);
      expect((await call('POST', '/v1/update', release('0.8.0'))).status).toBe(202);
    });

    it('Repair while waiting restarts at check', async () => {
      const first = await toWaiting();
      expect(fake.versions()).toBe(1);
      fake.share = 'answers';
      fake.status.set('worker-files', 'exited');
      const res = await call('POST', '/v1/repair');
      expect(res.status).toBe(202);
      const { run } = (await res.json()) as { run: RepairRun };
      expect(run.id).not.toBe(first.id);
      await service.idle();
      expect(fake.versions()).toBe(2);
      const { repair } = await statusOf();
      expect(repair).toMatchObject({ id: run.id, status: 'repaired' });
      expect(fake.status.get('worker-files')).toBe('running');
      // the old run's watcher writes nothing more
      expect(JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8'))).toMatchObject({ id: run.id });
    });

    describe("another process's repair (the installer's one-off)", () => {
      const quick = { healthTimeoutMs: 2000, pollMs: 5, waitFirstMs: 5, waitMaxMs: 5 };
      /** The watcher's first save comes after the test's own write, also on a busy computer. */
      const late = { ...quick, waitFirstMs: 300 };
      const until = async (done: () => boolean | Promise<boolean>) => {
        for (let i = 0; i < 400 && !(await done()); i++) await new Promise((r) => setTimeout(r, 5));
        expect(await done()).toBe(true);
      };
      const onDisk = async () => JSON.parse(await readFile(join(dir, REPAIR_STATE_FILE), 'utf8')) as RepairRun;
      /** cli.js repair: its run ends waiting on a silent share, and the one-off exits. */
      const installerWaiting = async () => {
        const cli = make({ repairConfig: { ...quick, waitFirstMs: 3_600_000 } });
        fake.status.set('worker-files', 'removing');
        fake.share = 'silent';
        const started = await cli.startRepair('installer');
        if (!started.ok) throw new Error(started.error);
        await cli.idle();
        expect(started.run.status).toBe('waiting');
        cli.stop();
        return started.run;
      };

      it('a waiting installer repair is adopted, and its watcher finishes it when the share answers', async () => {
        const run = await installerWaiting();
        const s = make({ repairConfig: quick });
        // the long-running service follows the file (its timer never fires here)
        s.followRepairFile(3_600_000);
        expect((await s.status()).repair).toMatchObject({ id: run.id, trigger: 'installer', status: 'waiting' });
        expect(s['repair']?.run.id).toBe(run.id);
        fake.share = 'answers';
        await until(async () => (await onDisk()).status === 'repaired');
        expect(await onDisk()).toMatchObject({ id: run.id, trigger: 'installer' });
        expect(fake.status.get('worker-files')).toBe('running');
        // the app's audit entry says how it ended
        await until(() => fake.reports.at(-1)?.status === 'repaired');
      });

      it('a waiting watcher here yields when repair.json names another run', async () => {
        const s = make({ repairConfig: late });
        fake.status.set('worker-files', 'removing');
        fake.share = 'silent';
        const own = await s.startRepair('owner');
        if (!own.ok) throw new Error(own.error);
        await s.idle();
        expect(own.run.status).toBe('waiting');
        const watcher = s['repair']!;
        // the installer's one-off starts its own repair over the file
        await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-1', 'installer', new Date()));
        expect((await s.status()).repair).toMatchObject({ id: 'installer-1', status: 'running' });
        expect(watcher['cancelled']).toBe(true);
        // the old watcher writes nothing more (its first save was due by now), and the one-off's run counts as running elsewhere
        await new Promise((r) => setTimeout(r, 350));
        expect((await onDisk()).id).toBe('installer-1');
        expect(await s.startRepair('owner')).toMatchObject({ ok: false, error: 'a repair is running' });
      });

      it('a process that does not follow the file (cli.js) never adopts a waiting run', async () => {
        const run = await installerWaiting();
        const s = make({ repairConfig: quick });
        expect((await s.status()).repair).toMatchObject({ id: run.id, status: 'waiting' });
        expect(s['repair']).toBeNull();
      });

      it('a waiting watcher whose file another process replaced writes nothing more and stops, with no status call', async () => {
        const s = make({ repairConfig: late });
        fake.status.set('worker-files', 'removing');
        fake.share = 'silent';
        const own = await s.startRepair('installer');
        if (!own.ok) throw new Error(own.error);
        await s.idle();
        expect(own.run.status).toBe('waiting');
        const watcher = s['repair']!;
        // the service starts a repair (Repair pressed in Settings) while this one waits
        await writeRun(REPAIR_STATE_FILE, newRepairRun('owner-1', 'owner', new Date()));
        await until(() => watcher['cancelled'] === true);
        await s.repairSaved();
        await new Promise((r) => setTimeout(r, 50));
        expect((await onDisk()).id).toBe('owner-1');
        expect(s['repair']).toBeNull();
        expect(s['repairWatch']).toBeNull();
      });

      it('a waiting save whose read is still out never wins over a repair started meanwhile', async () => {
        const s = make({ repairConfig: quick });
        fake.status.set('worker-files', 'removing');
        fake.share = 'silent';
        const first = await s.startRepair('owner');
        if (!first.ok) throw new Error(first.error);
        await s.idle();
        expect(first.run.status).toBe('waiting');
        // the next waiting save reads the file (it still names the first run) and is held before it goes on
        let open!: () => void;
        const gate = new Promise<void>((r) => { open = r; });
        let reading!: () => void;
        const read = new Promise<void>((r) => { reading = r; });
        const replacedOnDisk = s['replacedOnDisk'].bind(s);
        let held = false;
        s['replacedOnDisk'] = async (run: RepairRun) => {
          const answer = await replacedOnDisk(run);
          if (!held) {
            held = true;
            reading();
            await gate;
          }
          return answer;
        };
        await read;
        // Repair is pressed while that read is out; the share answers again
        fake.share = 'answers';
        fake.status.set('worker-files', 'exited');
        const second = await s.startRepair('owner');
        if (!second.ok) throw new Error(second.error);
        open();
        await s.idle();
        await s.repairSaved();
        expect((await s.status()).repair).toMatchObject({ id: second.run.id, status: 'repaired' });
        expect(await onDisk()).toMatchObject({ id: second.run.id, status: 'repaired' });
      });

      it('the service reads repair.json on its own timer, and stop() ends the timer', async () => {
        const s = make({ repairConfig: quick });
        s.followRepairFile(10);
        const run = await installerWaiting();
        await until(() => s['repair']?.run.id === run.id);
        fake.share = 'answers';
        await until(async () => (await onDisk()).status === 'repaired');
        s.stop();
        expect(s['repairTimer']).toBeNull();
      });
    });

    it('status answers in time with a hanging part (parts shows it stuck)', async () => {
      const slow = make({ partsDeadlineMs: 200 });
      fake.hangPs.add('worker-files');
      const t = Date.now();
      const status = await slow.status();
      expect(Date.now() - t).toBeLessThan(2000);
      expect(status.parts).toEqual([
        { service: 'postgres', state: 'running', health: null },
        { service: 'app', state: 'running', health: null },
        { service: 'worker-files', state: 'stuck', health: null },
      ]);
    });

    describe('answers within its budget', () => {
      const never = new Promise<void>(() => {});

      it('when the service list never comes: no services and no parts', async () => {
        const s = make({ statusDeadlineMs: 150 });
        fake.configGate = never;
        const t = Date.now();
        const status = await s.status();
        expect(Date.now() - t).toBeLessThan(150 + 300);
        expect(status).toMatchObject({ services: [], parts: [] });
        // a second call reuses the read in flight
        await s.status();
        expect(fake.configReads()).toBe(1);
      });

      it('once the late list comes, the next status shows its parts', async () => {
        const s = make({ statusDeadlineMs: 50 });
        let open!: () => void;
        fake.configGate = new Promise((r) => { open = r; });
        expect((await s.status()).parts).toEqual([]);
        open();
        await s['servicesRead'];
        expect((await s.status()).parts?.map((p) => p.service)).toEqual(SERVICES);
      });

      it('when every part hangs: the parts get the time left, not a fresh 6 s', async () => {
        // the list takes 350 ms of 1500, leaving far more than LATE_LIST_MS: a fresh budget for the parts would end near 1850 ms
        const s = make({ statusDeadlineMs: 1500, partsDeadlineMs: 10_000 });
        fake.configGate = new Promise((r) => setTimeout(r, 350));
        for (const svc of SERVICES) fake.hangPs.add(svc);
        const t = Date.now();
        const status = await s.status();
        expect(Date.now() - t).toBeLessThan(1500 + 300);
        expect(status.services).toEqual(SERVICES);
        expect(status.parts?.map((p) => p.state)).toEqual(['stuck', 'stuck', 'stuck']);
      });

      it('a list that comes with under 500 ms left counts as late: no parts this call', async () => {
        const s = make({ statusDeadlineMs: 600 });
        fake.configGate = new Promise((r) => setTimeout(r, 300));
        for (const svc of SERVICES) fake.hangPs.add(svc);
        const t = Date.now();
        const status = await s.status();
        expect(Date.now() - t).toBeLessThan(600 + 300);
        expect(status).toMatchObject({ services: [], parts: [] });
        // the cache has it for the next call
        expect(s['servicesList']).toEqual(SERVICES);
      });

      it("when the app never takes a stale repair's report", async () => {
        await writeRun(REPAIR_STATE_FILE, newRepairRun('installer-old', 'installer', new Date(Date.now() - 2 * 3600_000)));
        let asked = 0;
        const s = make({ statusDeadlineMs: 200, report: () => { asked++; return new Promise<void>(() => {}); } });
        const t = Date.now();
        const status = await s.status();
        expect(Date.now() - t).toBeLessThan(200 + 300);
        expect(status.repair).toMatchObject({ id: 'installer-old', status: 'failed' });
        expect(asked).toBe(1);
      });

      it('when the hand-over check hangs: the marker known so far', async () => {
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('r1', '0.6.0', '0.7.0', new Date()), status: 'succeeded', selfReplace: { expectedVersion: '0.8.0', fromVersion: '0.7.0', runId: 'r1', since: new Date().toISOString() } });
        fake.handoverPs = 'ho1\n';
        const s = make({ statusDeadlineMs: 200 });
        await s.load();
        await s.idle();
        fake.handoverGate = never;
        const t = Date.now();
        const status = await s.status();
        expect(Date.now() - t).toBeLessThan(200 + 300);
        expect(status.selfReplace).toMatchObject({ expectedVersion: '0.8.0', fromVersion: '0.7.0', ageMs: expect.any(Number) });
        expect(status.services).toEqual(SERVICES);
      });
    });

    describe('the service list', () => {
      /** Until no list read is in flight or queued. */
      const listRead = async (s: UpdaterService) => {
        while (s['servicesRead'] || s['servicesNext']) {
          await s['servicesNext'];
          await s['servicesRead'];
        }
      };
      const loaded = async () => {
        const s = make();
        await s.load();
        await s.idle();
        await s['servicesRead'];
        expect(s['servicesList']).toEqual(SERVICES);
        return s;
      };

      it('is read once at load, and status reads it no more', async () => {
        const s = await loaded();
        expect(fake.configReads()).toBe(1);
        expect(fake.listReads).toBe(1);
        expect((await s.status()).services).toEqual(SERVICES);
        await s.status();
        expect(fake.configReads()).toBe(1);
      });

      it('is read again once an update ends', async () => {
        const s = await loaded();
        fake.configList = ['postgres', 'app'];
        expect((await s.start('0.8.0', signed(KEY, testManifest('0.8.0')).text, signed(KEY, testManifest('0.8.0')).signature)).ok).toBe(true);
        await s.idle();
        await listRead(s);
        expect((await s.status()).services).toEqual(['postgres', 'app']);
        expect(fake.listReads).toBe(2);
      });

      it('is read again once a repair ends', async () => {
        const s = await loaded();
        fake.configList = ['postgres', 'app'];
        expect((await s.startRepair('owner')).ok).toBe(true);
        await s.idle();
        await listRead(s);
        expect((await s.status()).services).toEqual(['postgres', 'app']);
        expect(fake.listReads).toBe(2);
      });

      it('a failed read keeps the last good list', async () => {
        const s = await loaded();
        fake.configList = null;
        expect((await s.startRepair('owner')).ok).toBe(true);
        await s.idle();
        await listRead(s);
        expect((await s.status()).services).toEqual(SERVICES);
        expect(fake.listReads).toBe(2);
      });

      it('a run that ends during a read gets one more read after it', async () => {
        const s = await loaded();
        let open!: () => void;
        fake.configGate = new Promise((r) => { open = r; });
        void s['readServices']();
        // the run changed the list after that read began
        fake.configList = ['postgres', 'app'];
        s['runEnded']();
        s['runEnded']();
        fake.configGate = null;
        open();
        await listRead(s);
        expect(s['servicesList']).toEqual(['postgres', 'app']);
        expect(fake.listReads).toBe(3);
      });
    });

    it('keeps the parts 10 s', async () => {
      await statusOf();
      const reads = fake.calls.filter((c) => c[1] === 'ps').length;
      await statusOf();
      expect(fake.calls.filter((c) => c[1] === 'ps').length).toBe(reads);
    });

    it("an update's end never clears a later update's claim", async () => {
      let entered!: () => void;
      const inAfter = new Promise<void>((r) => { entered = r; });
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      service['afterUpdate'] = async () => { entered(); await gate; };
      expect((await call('POST', '/v1/update', release('0.8.0'))).status).toBe(202);
      const first = service['active']!;
      await inAfter;
      // a later update won the slot while the first one's afterUpdate awaits
      const later = new Promise<never>(() => {});
      service['active'] = later;
      open();
      await first.catch(() => undefined);
      expect(service['active']).toBe(later);
      service['active'] = null;
    });

    it('a held update hands its parts to a repair', async () => {
      fake.status.set('worker-files', 'removing');
      fake.share = 'silent';
      const held: UpdateRun = { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } };
      await service['afterUpdate'](held);
      await service.idle();
      const { repair } = await statusOf();
      expect(repair).toMatchObject({ trigger: 'update', status: 'waiting' });
      // an update that did not end held starts none
      const versions = fake.versions();
      await service['afterUpdate']({ ...held, status: 'succeeded', held: null });
      await service.idle();
      expect(fake.versions()).toBe(versions);
      expect((await statusOf()).repair?.id).toBe(repair?.id);
    });

    describe('after a restart', () => {
      const restart = async () => {
        const s = make();
        await s.load();
        await s.idle();
        return s;
      };

      it('a running repair fails and says to press Repair again', async () => {
        const cut = newRepairRun('rr1', 'owner', new Date());
        cut.steps[0]!.status = 'running';
        await writeRun(REPAIR_STATE_FILE, cut);
        const s = await restart();
        const repair = (await s.status()).repair!;
        expect(repair).toMatchObject({ id: 'rr1', status: 'failed', reason: 'The updater restarted during the repair. Press Repair again.' });
        expect(repair.steps[0]!.status).toBe('failed');
        expect(fake.versions()).toBe(0);
        // the app's audit log gets its end row
        expect(fake.reports).toEqual([{ status: 'failed', cause: null }]);
      });

      it('after a restart, a held update with a part down starts a repair', async () => {
        fake.status.set('worker-files', 'exited');
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } });
        const s = await restart();
        expect((await s.status()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
        expect(fake.status.get('worker-files')).toBe('running');
      });

      describe('when the service list is slow after a reboot', () => {
        const held = (): UpdateRun => ({ ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } });
        /** The limit of each service list read, in order. */
        let limits: Array<number | undefined> = [];
        /** This many service list reads time out. */
        let failReads = 0;
        beforeEach(() => {
          limits = [];
          failReads = 0;
          const inner = fake.docker;
          fake.docker = async (args, opts) => {
            if (args.join(' ') === 'compose config --services') {
              limits.push(opts?.timeoutMs);
              if (failReads > 0) {
                failReads--;
                return { code: 124, stdout: '', stderr: 'timed out' };
              }
            }
            return inner(args, opts);
          };
        });

        it('reads it again with a 30 s limit, a few seconds apart, and still repairs', async () => {
          fake.status.set('worker-files', 'exited');
          await writeRun(join(STATE_DIR, 'state.json'), held());
          // load's own 5 s read and the first 30 s read time out
          failReads = 2;
          const s = make({ servicesRetryMs: 5 });
          await s.load();
          await s.idle();
          expect(limits.slice(0, 3)).toEqual([5_000, 30_000, 30_000]);
          expect((await s.status()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
          expect(fake.status.get('worker-files')).toBe('running');
        });

        it('warns when three reads bring no list', async () => {
          fake.status.set('worker-files', 'exited');
          await writeRun(join(STATE_DIR, 'state.json'), held());
          failReads = 4;
          const warned: string[] = [];
          const s = make({ servicesRetryMs: 5, log: (level, message) => { if (level === 'warn') warned.push(message); } });
          await s.load();
          await s.idle();
          expect(limits).toEqual([5_000, 30_000, 30_000, 30_000]);
          expect(warned).toEqual(['the update ended with stuck parts, but the list of parts could not be read, so no repair started']);
          expect(fake.versions()).toBe(0);
        });
      });

      it('after a restart, a rollback_failed run with stuck parts starts a repair', async () => {
        fake.status.set('app', 'exited');
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'rollback_failed', stuck: ['app'] });
        const s = await restart();
        expect((await s.status()).repair).toMatchObject({ trigger: 'update', status: 'repaired' });
        expect(fake.status.get('app')).toBe('running');
      });

      describe('once per interrupted update', () => {
        const heldAt = (finishedAt: Date): UpdateRun => ({ ...newRun('u1', '0.7.0', '0.8.0', new Date(finishedAt.getTime() - 60_000)), status: 'held', finishedAt: finishedAt.toISOString(), held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } });
        const repairedAt = (startedAt: Date): RepairRun => ({ ...newRepairRun('rr1', 'update', startedAt), status: 'repaired', finishedAt: new Date(startedAt.getTime() + 60_000).toISOString() });

        it('a held update repaired since gets no second repair, even with a part down', async () => {
          const ended = new Date(Date.now() - 3_600_000);
          await writeRun(join(STATE_DIR, 'state.json'), heldAt(ended));
          await writeRun(REPAIR_STATE_FILE, repairedAt(new Date(ended.getTime() + 1000)));
          fake.status.set('worker-files', 'exited');
          const s = await restart();
          expect((await s.status()).repair?.id).toBe('rr1');
          expect(fake.versions()).toBe(0);
          expect(fake.status.get('worker-files')).toBe('exited');
        });

        it('a held update with only an older repair gets one, once', async () => {
          const ended = new Date(Date.now() - 3_600_000);
          await writeRun(join(STATE_DIR, 'state.json'), heldAt(ended));
          await writeRun(REPAIR_STATE_FILE, repairedAt(new Date(ended.getTime() - 600_000)));
          fake.status.set('worker-files', 'exited');
          const s = await restart();
          const repair = (await s.status()).repair!;
          expect(repair).toMatchObject({ trigger: 'update', status: 'repaired' });
          expect(repair.id).not.toBe('rr1');
          expect(fake.versions()).toBe(1);
          s.stop();
          // the next start finds that repair, so it runs none
          fake.status.set('worker-files', 'exited');
          await restart();
          expect(fake.versions()).toBe(1);
        });

        it('a part that is only starting (a health check at boot) is not down', async () => {
          await writeRun(join(STATE_DIR, 'state.json'), heldAt(new Date(Date.now() - 60_000)));
          fake.status.set('app', 'restarting');
          const s = await restart();
          expect((await s.status()).repair).toBeNull();
          expect(fake.versions()).toBe(0);
        });
      });

      it('a rollback_failed run without stuck parts starts none', async () => {
        fake.status.set('app', 'exited');
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'rollback_failed' });
        const s = await restart();
        expect((await s.status()).repair).toBeNull();
        expect(fake.versions()).toBe(0);
        expect(fake.status.get('app')).toBe('exited');
      });

      it('no repair when every part runs', async () => {
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } });
        const s = await restart();
        expect((await s.status()).repair).toBeNull();
        expect(fake.versions()).toBe(0);
      });

      it('a waiting repair is resumed, not started twice', async () => {
        const waiting = await toWaiting();
        service.stop();
        await writeRun(join(STATE_DIR, 'state.json'), { ...newRun('u1', '0.7.0', '0.8.0', new Date()), status: 'held', held: { cause: 'music_unreachable', parts: ['worker-files'], server: '192.0.2.10' } });
        const s = await restart();
        expect(fake.versions()).toBe(1);
        expect((await s.status()).repair).toMatchObject({ id: waiting.id, status: 'waiting' });
        // its watcher runs again
        expect(s['repair']?.run.id).toBe(waiting.id);
      });
    });
  });

  describe('while it restarts itself on a new version', () => {
    const writeState = async (state: unknown) => {
      await mkdir(join(dir, STATE_DIR), { recursive: true });
      await writeFile(join(dir, STATE_DIR, 'state.json'), JSON.stringify(state));
    };
    const readState = async () => JSON.parse(await readFile(join(dir, STATE_DIR, 'state.json'), 'utf8')) as Record<string, unknown>;
    const finished = () => ({ ...newRun('r1', '0.6.0', '0.7.0', new Date()), status: 'succeeded' });

    it('answers 409 with the version it waits for, and shows the marker in its status', async () => {
      await writeState(finished());
      await service.load();
      await service['selfReplace'].begin('0.8.0', 'r1');
      expect((await readState())['selfReplace']).toMatchObject({ expectedVersion: '0.8.0', fromVersion: '0.7.0', runId: 'r1' });
      const res = await call('POST', '/v1/update', release('0.8.0'));
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; selfReplace: { expectedVersion: string } };
      expect(body.error).toBe('the updater is restarting itself on version 0.8.0; try again in a minute');
      expect(body.selfReplace.expectedVersion).toBe('0.8.0');
      const status = (await (await call('GET', '/v1/status')).json()) as { selfReplace: { expectedVersion: string } | null };
      expect(status.selfReplace?.expectedVersion).toBe('0.8.0');
      expect((status.selfReplace as { ageMs?: number } | null)?.ageMs).toEqual(expect.any(Number));
    });

    it('the old updater restarted before the hand-over ran keeps refusing while the labelled one-off runs', async () => {
      const { fresh, logs } = await startWith('0.6.0', new Date(), new Date(), 'ho1\n');
      expect(logs[0]).toMatch(/^warn: restarted on 0\.6\.0 while the hand-over to 0\.7\.0 still runs/);
      expect((await readState())['selfReplace']).toMatchObject({ expectedVersion: '0.7.0' });
      expect((await fresh.start('0.7.0', signed(KEY, testManifest('0.7.0')).text, signed(KEY, testManifest('0.7.0')).signature)).ok).toBe(false);
    });

    const startWith = async (version: string, since: Date, now = new Date(), handoverPs = '') => {
      await writeState({ ...finished(), selfReplace: { expectedVersion: '0.7.0', fromVersion: '0.6.0', runId: 'r1', since: since.toISOString() } });
      const logs: string[] = [];
      const fresh = new UpdaterService({
        installDir: dir,
        appSecret: SECRET,
      keys: [KEY.trusted],
        version,
        docker: async (args) => (args.join(' ') === 'ps -q --filter label=tagave.updater.handover' ? { code: 0, stdout: handoverPs, stderr: '' } : { code: 1, stdout: '', stderr: 'no' }),
        app: { health: async () => ({ ok: false, detail: 'down' }), versions: async () => null },
        config: { ...DEFAULT_CONFIG, selfUpdate: false },
        now: () => now,
        log: (level, m) => { logs.push(`${level}: ${m}`); },
      });
      await fresh.load();
      return { fresh, logs };
    };

    it('the replacement on the expected version clears the marker and keeps the run', async () => {
      const { fresh, logs } = await startWith('0.7.0', new Date());
      expect(logs).toEqual(['info: the updater restarted on 0.7.0 as planned']);
      const state = await readState();
      expect(state['selfReplace']).toBeUndefined();
      expect(state['id']).toBe('r1');
      expect((await fresh.status()).selfReplace).toBeNull();
    });

    it('an updater on another version clears the marker with a warning', async () => {
      const { logs } = await startWith('0.6.5', new Date());
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^warn: the updater was to restart on 0\.7\.0 but runs 0\.6\.5/);
      expect((await readState())['selfReplace']).toBeUndefined();
    });

    it('a marker older than ten minutes is cleared with a warning', async () => {
      const now = new Date();
      const { logs } = await startWith('0.6.0', new Date(now.getTime() - 11 * 60_000), now);
      expect(logs[0]).toMatch(/^warn: found a restart onto 0\.7\.0 .* that never finished/);
      expect((await readState())['selfReplace']).toBeUndefined();
    });
  });

  describe('the music share layout move after a hand-over', () => {
    const IMAGE = `sha256:${'c'.repeat(64)}`;
    const WRITABLE = 'COMPOSE_PROJECT_NAME=tagave\nTAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nMUSIC_DIR=/mnt/music\nTAGAVE_MUSIC_MODE=rw\n';
    const STAYS = 'the music share stays on the direct layout: ';
    let helpers: string[][];
    let consoleLines: string[];

    /** The fake plus a host where /mnt/music is an NFS mount in a shared /mnt that holds nothing else. */
    const host: Runner = async (args, opts) => {
      assertAllowed(args);
      const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });
      if (args[0] === 'info') {
        helpers.push(args);
        return ok('linux\nUbuntu 24.04.1 LTS\n/var/lib/docker\nname=seccomp,profile=builtin \n');
      }
      if (args[0] === 'run' && args.includes('nsenter')) {
        helpers.push(args);
        const command = args.slice(args.indexOf('--') + 1).join(' ');
        if (command === 'cat /proc/self/mountinfo') return ok('22 1 8:1 / / rw shared:1 - ext4 /dev/sda1 rw\n60 22 0:60 / /mnt/music rw shared:60 - nfs4 192.0.2.10:/export/music rw,hard\n');
        if (command === 'cat /etc/fstab') return ok('');
        if (command.startsWith('findmnt')) return ok('shared\n');
        if (command.startsWith('sh -c')) return ok('music\n');
      }
      return fake.docker(args, opts);
    };

    const statePath = () => join(dir, STATE_DIR, 'state.json');
    const envText = () => readFile(join(dir, '.env'), 'utf8');
    const runLog = async () => ((JSON.parse(await readFile(statePath(), 'utf8')) as UpdateRun).log).map((l) => l.message);
    /** state.json as the updater that handed over left it: a finished run to 0.7.0, and its marker unless `marker` is null. */
    const handedOver = async (marker: Record<string, unknown> | null = { expectedVersion: '0.7.0', fromVersion: '0.6.0', runId: 'r1', since: new Date().toISOString() }) => {
      await mkdir(join(dir, STATE_DIR), { recursive: true });
      const run = { ...newRun('r1', '0.6.0', '0.7.0', new Date()), status: 'succeeded', finishedAt: new Date().toISOString() };
      await writeFile(statePath(), JSON.stringify(marker ? { ...run, selfReplace: marker } : run));
    };
    /** A fresh updater process on 0.7.0: it loads, listens (not needed here) and runs the move in the background. */
    const startUp = async (over: Partial<UpdaterOptions> = {}) => {
      const s = make({ docker: host, layoutImage: async () => IMAGE, log: (l, m) => { consoleLines.push(`${l}: ${m}`); }, handoverLayoutRetry: { tries: 3, gapMs: 5 }, ...over });
      await s.load();
      await s.idle();
      await s.layoutAfterHandover();
      return s;
    };
    const ups = () => fake.calls.filter((c) => c[0] === 'compose' && c[1] === 'up');

    beforeEach(async () => {
      helpers = [];
      consoleLines = [];
      fake.configList = [...SERVICES, 'player'];
      fake.status.set('player', 'running');
      await writeFile(join(dir, '.env'), WRITABLE, { mode: 0o600 });
    });

    it('moves once after the hand-over: one atomic .env write with .env.bak, only the music parts started, the lines in the run log', async () => {
      await handedOver();
      await startUp();
      const env = await envText();
      expect(env).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
      expect(await readFile(join(dir, '.env.bak'), 'utf8')).toBe(WRITABLE);
      // the music parts, and nothing else (postgres and app are listed too)
      expect(ups().map((c) => c.join(' ')).sort()).toEqual(['compose up -d --no-deps player', 'compose up -d --no-deps worker-files']);
      expect(helpers.filter((c) => c[0] === 'run').every((c) => c.includes(IMAGE))).toBe(true);
      const log = await runLog();
      expect(log.some((m) => m.startsWith('the music share moves to the parent layout'))).toBe(true);
      expect(log.some((m) => m.startsWith(".env has the parent layout's settings"))).toBe(true);
      expect(await readFile(join(dir, STATE_DIR, 'layout-after-handover.json'), 'utf8')).toContain('"done": true');
    });

    it('a second start of the same version does not run it again', async () => {
      await handedOver();
      await startUp();
      await writeFile(join(dir, '.env'), WRITABLE, { mode: 0o600 });
      helpers = [];
      fake.calls = [];
      await startUp();
      expect(helpers).toEqual([]);
      expect(await envText()).toBe(WRITABLE);
    });

    it('a crash between clearing the marker and the move: the next start still runs it', async () => {
      await handedOver();
      const first = make({ docker: host, layoutImage: async () => IMAGE });
      await first.load();
      await first.idle();
      // no layoutAfterHandover: the process died here
      expect(JSON.parse(await readFile(statePath(), 'utf8'))['selfReplace']).toBeUndefined();
      await startUp();
      expect(await envText()).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
    });

    it('no hand-over, no run', async () => {
      await handedOver(null);
      await startUp();
      expect(helpers).toEqual([]);
      expect(await envText()).toBe(WRITABLE);
      expect(consoleLines).toEqual([]);
    });

    it('a marker for another version (a failed hand-over) does not run it', async () => {
      await handedOver({ expectedVersion: '0.8.0', fromVersion: '0.6.0', runId: 'r1', since: new Date().toISOString() });
      await startUp();
      expect(helpers).toEqual([]);
      expect(await envText()).toBe(WRITABLE);
    });

    it('a refusal writes nothing and logs one line', async () => {
      const readOnly = WRITABLE.replace('TAGAVE_MUSIC_MODE=rw\n', '');
      await writeFile(join(dir, '.env'), readOnly, { mode: 0o600 });
      await handedOver();
      await startUp();
      expect(await envText()).toBe(readOnly);
      await expect(readFile(join(dir, '.env.bak'), 'utf8')).rejects.toThrow();
      expect(ups()).toEqual([]);
      const log = await runLog();
      expect(log.filter((m) => m.startsWith(STAYS))).toHaveLength(1);
    });

    it('TAGAVE_MUSIC_LAYOUT=direct is respected', async () => {
      await writeFile(join(dir, '.env'), `${WRITABLE}TAGAVE_MUSIC_LAYOUT=direct\n`, { mode: 0o600 });
      await handedOver();
      await startUp();
      expect(helpers).toEqual([]);
      expect(await envText()).toBe(`${WRITABLE}TAGAVE_MUSIC_LAYOUT=direct\n`);
    });

    it('an app computer does nothing and logs nothing', async () => {
      const app = 'COMPOSE_PROJECT_NAME=tagave\nTAGAVE_ROLE=app\nTAGAVE_VERSION=0.7.0\n';
      await writeFile(join(dir, '.env'), app, { mode: 0o600 });
      await handedOver();
      const before = await runLog();
      await startUp();
      expect(await envText()).toBe(app);
      expect(await runLog()).toEqual(before);
      // only the hand-over's own line
      expect(consoleLines).toEqual(['info: the updater restarted on 0.7.0 as planned']);
      expect(await readFile(join(dir, STATE_DIR, 'layout-after-handover.json'), 'utf8')).toContain('"done": true');
    });

    it('while the repair lock is held it waits, and moves once the lock is free', async () => {
      await handedOver();
      const held = await new RepairLock({ installDir: dir }).acquire('repair');
      expect(held.ok).toBe(true);
      const s = make({ docker: host, layoutImage: async () => IMAGE, handoverLayoutRetry: { tries: 20, gapMs: 20 } });
      await s.load();
      const moving = s.layoutAfterHandover();
      await new Promise((r) => setTimeout(r, 30));
      expect(await envText()).toBe(WRITABLE);
      if (held.ok) await held.release();
      await moving;
      expect(await envText()).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
    });

    it('while the repair lock stays held it gives up after its tries with one line, and writes nothing', async () => {
      await handedOver();
      const held = await new RepairLock({ installDir: dir }).acquire('repair');
      await startUp();
      expect(await envText()).toBe(WRITABLE);
      expect(helpers).toEqual([]);
      const log = await runLog();
      expect(log.filter((m) => m.includes('the music share layout was not checked after the update'))).toHaveLength(1);
      if (held.ok) await held.release();
    });

    it('a throw is only logged', async () => {
      await handedOver();
      fake.configList = null;
      await expect(startUp()).resolves.toBeDefined();
      expect(await envText()).toBe(WRITABLE);
      const log = await runLog();
      expect(log.some((m) => m.startsWith('the music share layout was not changed: docker compose rejects'))).toBe(true);
    });

    it('a hand-over from 0.38.0 runs it; one from 0.39.0 or later does not (its update already tried)', async () => {
      const from = (fromVersion: string) => ({ expectedVersion: '0.7.0', fromVersion, runId: 'r1', since: new Date().toISOString() });
      await handedOver(from('0.39.0'));
      await startUp();
      expect(helpers).toEqual([]);
      expect(await envText()).toBe(WRITABLE);
      await handedOver(from('0.40.1'));
      await startUp();
      expect(helpers).toEqual([]);
      await handedOver(from('0.38.0'));
      await startUp();
      expect(await envText()).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
    });

    it('an unknown fromVersion still runs it', async () => {
      await handedOver({ expectedVersion: '0.7.0', runId: 'r1', since: new Date().toISOString() });
      await startUp();
      expect(await envText()).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
    });

    it('while it runs, a Repair or an update is refused with what it does', async () => {
      await handedOver();
      const s = make({ docker: host, layoutImage: async () => IMAGE, log: () => {}, handoverLayoutRetry: { tries: 1, gapMs: 5 } });
      await s.load();
      await s.idle();
      let open!: () => void;
      fake.configGate = new Promise((r) => { open = r; });
      const reads = fake.configReads();
      const moving = s.layoutAfterHandover();
      // the move waits on compose taking the new .env
      await vi.waitFor(() => expect(fake.configReads()).toBeGreaterThan(reads));
      const refused = await s.startRepair('owner');
      expect(refused).toEqual({ ok: false, status: 409, error: 'tagave is checking the music share layout after the update; try again in a minute' });
      fake.configGate = null;
      open();
      await moving;
      expect(await envText()).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
    });

    it('an update claimed in this process between tries: refused each time, one console line, nothing in the new run', async () => {
      await handedOver();
      const s = make({ docker: host, layoutImage: async () => IMAGE, log: (l, m) => { consoleLines.push(`${l}: ${m}`); }, handoverLayoutRetry: { tries: 2, gapMs: 5 } });
      await s.load();
      await s.idle();
      const next = { ...newRun('r2', '0.7.0', '0.8.0', new Date()), status: 'running' as const };
      s['run'] = next;
      s['claimed'] = 'update';
      try {
        await s.layoutAfterHandover();
      } finally {
        s['claimed'] = null;
      }
      expect(helpers).toEqual([]);
      expect(await envText()).toBe(WRITABLE);
      expect(consoleLines.filter((l) => l.includes('the music share layout was not checked after the update'))).toHaveLength(1);
      expect(next.log.some((l) => l.message.includes('music share'))).toBe(false);
    });

    it('a done note that cannot be written is logged as that, not as a failed move', async () => {
      // a folder where the note goes: it can be neither read nor replaced
      await mkdir(join(dir, STATE_DIR, 'layout-after-handover.json', 'x'), { recursive: true });
      await handedOver();
      await startUp();
      expect(await envText()).toContain('TAGAVE_MUSIC_BIND_SOURCE=/mnt\n');
      const log = await runLog();
      expect(log.some((m) => m.startsWith('could not note the layout move as done: '))).toBe(true);
      expect(log.some((m) => m.startsWith('the music share layout was not changed'))).toBe(false);
    });
  });

  describe('tunnel', () => {
    // No upper case: redact()'s general rules miss it, so only the run's own mask (and the routes) keep it out.
    const TOKEN = 'abcd1234efgh5678ijkl9012mnop3456/qrst+uvwx=';
    const NEW_TOKEN = 'zyxw9876vuts5432rqpo1098nmlk7654/jihg+fedc=';
    const ENV_OFF = 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nCOMPOSE_PROJECT_NAME=tagave\nCOMPOSE_PROFILES=app,player\nPUBLIC_URL=http://192.168.1.10:3100\nAPP_SECRET=s\n';
    const ENV_ON = 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nCOMPOSE_PROJECT_NAME=tagave\nCOMPOSE_PROFILES=app,player,tunnel\nPUBLIC_URL=https://music.example.com\nTAGAVE_PRE_TUNNEL_URL=http://192.168.1.10:3100\nTAGAVE_TUNNEL_URL=http://tunnel:2000\nAPP_SECRET=s\n';
    const TUNNEL_FILE = join(STATE_DIR, 'tunnel.json');
    const SNAPSHOT = join(STATE_DIR, 'tunnel-snapshot.json');
    const tokenPath = () => join(dir, 'secrets', 'tunnel-token');
    const exists = (p: string) => readFile(p).then(() => true, () => false);

    /** Docker for a tunnel run: compose's tunnel calls wait for `gate` and then fail (the run ends in preflight); the rest goes to the fake. */
    let gate: Promise<void> | null;
    let tunnelCalls: string[][];
    /** The check label of the container named tagave-tunnel-check; null: there is none. */
    let checkLabel: string | null;
    const docker: Runner = async (args, opts) => {
      const j = args.join(' ');
      if (j.startsWith('compose --profile tunnel config')) {
        tunnelCalls.push(args);
        await gate;
        if (j === 'compose --profile tunnel config --services') return { code: 0, stdout: 'app\nplayer\ntunnel\n', stderr: '' };
        return { code: 1, stdout: '', stderr: 'no' };
      }
      if (args.join(' ') === 'rm -f tagave-tunnel-check') checkLabel = null;
      if (args[0] === 'container' && args[1] === 'inspect') return checkLabel === null ? { code: 1, stdout: '', stderr: 'Error: No such container: x' } : { code: 0, stdout: `${checkLabel}\n`, stderr: '' };
      if ((args[0] === 'rm' && args[1] === '-f') || j.startsWith('compose --profile tunnel ') || (args[0] === 'ps' && args[1] === '-a')) {
        assertAllowed(args);
        tunnelCalls.push(args);
        return { code: 0, stdout: '', stderr: '' };
      }
      return fake.docker(args, opts);
    };
    let chowns: Array<[string, number, number]>;
    const tmake = (over: Partial<UpdaterOptions> = {}) =>
      make({ docker, tunnel: { lockWaitMs: 50, chown: async (p, uid, gid) => { chowns.push([p, uid, gid]); } }, ...over });

    const signedRelease = async () => {
      const { text, signature } = signed(KEY, testManifest('0.7.0'));
      await writeFile(join(dir, 'release-manifest.json'), text);
      await writeFile(join(dir, 'release-manifest.json.sig'), signature);
    };
    const json = (v: unknown) => JSON.stringify(v);
    const tunnelRun = (over: Partial<TunnelRun> = {}): TunnelRun => ({ ...newTunnelRun('t1', 'enable', 'https://music.example.com', new Date()), ...over });
    const writeState = async (file: string, value: unknown) => {
      await mkdir(join(dir, STATE_DIR), { recursive: true });
      await writeFile(join(dir, file), JSON.stringify(value));
    };
    const readRun = async () => JSON.parse(await readFile(join(dir, TUNNEL_FILE), 'utf8')) as TunnelRun;
    const lockHeld = async () => (await readdir(join(dir, STATE_DIR)).catch(() => [] as string[])).includes('repair.lock');

    beforeEach(async () => {
      gate = null;
      tunnelCalls = [];
      checkLabel = null;
      chowns = [];
      await writeFile(join(dir, '.env'), ENV_OFF);
      service = tmake();
      await new Promise((r) => server.close(r));
      server = service.listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    it('the routes need the signature', async () => {
      expect((await fetch(`${base}/v1/tunnel`)).status).toBe(401);
      expect((await fetch(`${base}/v1/tunnel/enable`, { method: 'POST', body: json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true }) })).status).toBe(401);
      expect((await fetch(`${base}/v1/tunnel/disable`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${base}/v1/tunnel/confirm`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect(tunnelCalls).toEqual([]);
    });

    it('GET /v1/tunnel: the tunnel as .env and the token file show it, never the token', async () => {
      await mkdir(join(dir, 'secrets'), { recursive: true });
      await writeFile(tokenPath(), `${TOKEN}\n`, { mode: 0o600 });
      await writeFile(join(dir, '.env'), ENV_ON);
      const res = await call('GET', '/v1/tunnel');
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(TOKEN);
      expect(JSON.parse(text)).toMatchObject({ on: true, publicUrl: 'https://music.example.com', preTunnelUrl: 'http://192.168.1.10:3100', tokenSavedAt: expect.any(String), playerOn: true, run: null });
    });

    it('enable → 202 with the run at once; GET shows it; it holds the slot and .updater/repair.lock until it ends', async () => {
      await signedRelease();
      let open!: () => void;
      gate = new Promise((r) => { open = r; });
      const res = await call('POST', '/v1/tunnel/enable', json({ publicUrl: ' HTTPS://Music.Example.com/ ', token: `sudo cloudflared service install ${TOKEN}\r\n`, playerLocalOnly: true }));
      expect(res.status).toBe(202);
      const text = await res.text();
      expect(text).not.toContain(TOKEN);
      const { run } = JSON.parse(text) as { run: TunnelRun };
      expect(run).toMatchObject({ kind: 'tunnel', action: 'enable', publicUrl: 'https://music.example.com', status: 'running' });
      await vi.waitFor(() => expect(tunnelCalls.length).toBeGreaterThan(0));
      expect(await lockHeld()).toBe(true);
      expect(service.updating()).toBe(true);
      expect(service.moving()).toBe(true);
      const view = (await (await call('GET', '/v1/tunnel')).json()) as { run: TunnelRun };
      expect(view.run).toMatchObject({ id: run.id, status: 'running' });

      // the other runs are refused while it runs, and nothing is written for them
      const again = await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true }));
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: 'the tunnel is being turned on' });
      expect(await (await call('POST', '/v1/repair')).json()).toEqual({ error: 'the tunnel is being turned on' });
      expect((await call('POST', '/v1/update', release('0.8.0'))).status).toBe(409);
      expect((await service.startModule('player', 'enable', false)).ok).toBe(false);
      expect(await (await call('POST', '/v1/tunnel/disable', json({ publicUrl: 'http://192.168.1.10:3100', deleteToken: false }))).json()).toEqual({ error: 'the tunnel is being turned on' });
      expect(await readdir(join(dir, STATE_DIR))).not.toContain('repair.json');
      // an installer's repair (another process) sees the lock
      expect(await new RepairLock({ installDir: dir }).acquire('repair')).toEqual({ ok: false, holder: 'tunnel' });

      open();
      await service.idle();
      const done = await readRun();
      expect(done).toMatchObject({ id: run.id, status: 'failed' });
      expect(await lockHeld()).toBe(false);
      expect(service.updating()).toBe(false);
      // the run ended before it changed anything: no snapshot left
      expect(await exists(join(dir, SNAPSHOT))).toBe(false);
      const files = [await readFile(join(dir, TUNNEL_FILE), 'utf8'), JSON.stringify(await (await call('GET', '/v1/tunnel')).json())];
      for (const f of files) expect(f).not.toContain(TOKEN);
    });

    it('409 while a module run holds the slot, and a module run is refused while a tunnel run holds it', async () => {
      await signedRelease();
      service['moduleActive'] = new Promise(() => {});
      service['moduleRun'] = { moduleName: 'Player', action: 'enable', status: 'running', startedAt: new Date().toISOString() } as never;
      const res = await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true }));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Player is being turned on' });
      expect(await exists(join(dir, TUNNEL_FILE))).toBe(false);
      expect(tunnelCalls).toEqual([]);
      service['moduleActive'] = null;
      service['moduleRun'] = null;

      let open!: () => void;
      gate = new Promise((r) => { open = r; });
      expect((await call('POST', '/v1/tunnel/disable', json({ publicUrl: 'http://192.168.1.10:3100', deleteToken: false }))).status).toBe(202);
      expect(await service.startModule('player', 'enable', false)).toEqual({ ok: false, status: 409, error: 'the tunnel is being turned off' });
      open();
      await service.idle();
    });

    // Codex r1 #3: install-tagave.sh enable-module is another UpdaterService in another process
    it('a module run of another process and a tunnel run refuse each other through the lock, naming what runs', async () => {
      await signedRelease();
      const cli = tmake();
      let open!: () => void;
      gate = new Promise((r) => { open = r; });
      expect((await call('POST', '/v1/tunnel/disable', json({ publicUrl: 'http://192.168.1.10:3100', deleteToken: false }))).status).toBe(202);
      expect(await cli.startModule('player', 'enable', false)).toEqual({ ok: false, status: 409, error: 'the tunnel is being changed' });
      expect(await cli.startRepair('installer')).toEqual({ ok: false, status: 409, error: 'the tunnel is being changed' });
      expect(await exists(join(dir, STATE_DIR, 'module-run.json'))).toBe(false);
      open();
      await service.idle();
      expect(await lockHeld()).toBe(false);
      const held = await new RepairLock({ installDir: dir }).acquire('module');
      const res = await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true }));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'a module is being turned on or off' });
      if (held.ok) await held.release();
    });

    it('a module run holds the lock from its start to its last write, and a refused one lets go', async () => {
      expect(await service.startModule('player', 'enable', false)).toMatchObject({ ok: false, status: 422 });
      expect(await lockHeld()).toBe(false);
      await signedRelease();
      const heldAtSave: boolean[] = [];
      const save = service['saveModuleRun'].bind(service);
      service['saveModuleRun'] = async (r) => { heldAtSave.push(await lockHeld()); await save(r); };
      const started = await service.startModule('player', 'enable', false);
      expect(started.ok).toBe(true);
      await service.idle();
      expect(heldAtSave.length).toBeGreaterThan(1);
      expect(heldAtSave.every(Boolean)).toBe(true);
      expect(await lockHeld()).toBe(false);
    });

    // Codex r2: the recovery writes the whole old .env back, however late the updater starts
    const PENDING = 'a tunnel change was cut off and is not put back yet. Start the updater in the install folder (docker compose up -d updater), or run ./install-tagave.sh disable-tunnel there';
    it('a cut-off tunnel run with its snapshot refuses a module run, an update and a repair, whatever its age', async () => {
      await signedRelease();
      for (const age of [0, 61, 60 * 24 * 30]) {
        await writeState(TUNNEL_FILE, tunnelRun({ startedAt: new Date(Date.now() - age * 60_000).toISOString() }));
        await writeState(SNAPSHOT, { runId: 't1', action: 'enable', env: ENV_OFF, done: [] });
        const s = tmake();
        expect(await s.startModule('player', 'enable', false)).toEqual({ ok: false, status: 409, error: PENDING });
        expect(await s.start('0.8.0')).toEqual({ ok: false, status: 409, error: PENDING });
        expect(await s.startRepair('installer')).toEqual({ ok: false, status: 409, error: PENDING });
        expect(await lockHeld()).toBe(false);
      }
      // without a snapshot nothing had changed: nothing to wait for
      await rm(join(dir, SNAPSHOT));
      const later = tmake();
      expect((await later.startModule('player', 'enable', false)).ok).toBe(true);
      await later.idle();
    });

    it("an update is refused while the installer's tunnel command holds the lock", async () => {
      const held = await new RepairLock({ installDir: dir }).acquire('tunnel');
      expect(await service.start('0.8.0')).toEqual({ ok: false, status: 409, error: 'the tunnel is being changed' });
      if (held.ok) await held.release();
      expect(await service.start('0.8.0')).toMatchObject({ status: 422 });
    });

    it("while install-tagave.sh update holds the lock, an update, a tunnel run, a module run and a repair are refused, naming an update", async () => {
      await mkdir(join(dir, STATE_DIR), { recursive: true });
      // as the installer writes it
      await writeFile(join(dir, STATE_DIR, 'repair.lock'), `{"token":"install-1-2","holder":"update","at":"${new Date().toISOString().slice(0, 19)}Z"}`);
      const refused = { ok: false, status: 409, error: 'an update is already running' };
      expect(await service.start('0.8.0')).toEqual(refused);
      expect(await service.startTunnelOn('https://music.example.com', TOKEN, true)).toEqual(refused);
      expect(await service.startModule('player', 'enable', false)).toEqual(refused);
      expect(await service.startRepair('owner')).toEqual(refused);
      expect(tunnelCalls).toEqual([]);
    });

    it('an end that could not be saved: the next start saves it and tidies up; refused while it still cannot', async () => {
      await signedRelease();
      const ended = tunnelRun({ status: 'rolled_back', finishedAt: new Date().toISOString() });
      await writeState(TUNNEL_FILE, tunnelRun());
      await writeState(SNAPSHOT, { runId: 't1', action: 'enable', env: ENV_OFF, done: [] });
      service['tunnelRun'] = ended;
      const save = service['saveTunnelRun'].bind(service);
      service['saveTunnelRun'] = async () => { throw new Error('ENOSPC'); };
      expect(await service.startModule('player', 'enable', false)).toMatchObject({ ok: false, status: 503, error: expect.stringContaining('.updater/tunnel.json') });
      expect(await exists(join(dir, SNAPSHOT))).toBe(true);
      service['saveTunnelRun'] = save;
      expect((await service.startModule('player', 'enable', false)).ok).toBe(true);
      await service.idle();
      expect(await readRun()).toMatchObject({ status: 'rolled_back' });
      expect(await exists(join(dir, SNAPSHOT))).toBe(false);
    });

    it('refused while a repair runs, while a self-heal attempt runs, and during a self-replace', async () => {
      await signedRelease();
      const body = json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true });
      // the installer's repair (another process) holds the lock
      const held = await new RepairLock({ installDir: dir }).acquire('repair');
      const r1 = await call('POST', '/v1/tunnel/enable', body);
      expect(r1.status).toBe(409);
      expect(await r1.json()).toEqual({ error: 'a repair is running' });
      if (held.ok) await held.release();
      // a repair in this process
      let open!: () => void;
      fake.versionGate = new Promise((r) => { open = r; });
      expect((await call('POST', '/v1/repair')).status).toBe(202);
      expect(await (await call('POST', '/v1/tunnel/enable', body)).json()).toEqual({ error: 'a repair is running' });
      open();
      await service.idle();
      fake.versionGate = null;
      // a self-heal attempt: its lock, or the attempt itself in this process
      const heal = await service.lockParts('heal');
      expect(await (await call('POST', '/v1/tunnel/enable', body)).json()).toEqual({ error: HEALING });
      await (heal as () => Promise<void>)();
      const healer = new FakeHealer();
      healer.busy = true;
      service.attachHealer(healer);
      expect(await (await call('POST', '/v1/tunnel/enable', body)).json()).toEqual({ error: HEALING });
      healer.busy = false;
      // a self-replace
      await service['selfReplace'].begin('0.8.0', 'r1');
      const r4 = await call('POST', '/v1/tunnel/enable', body);
      expect(r4.status).toBe(409);
      expect(await r4.json()).toMatchObject({ selfReplace: { expectedVersion: '0.8.0' } });
      expect(tunnelCalls).toEqual([]);
      expect(await exists(join(dir, TUNNEL_FILE))).toBe(false);
      expect(await lockHeld()).toBe(false);
    });

    it('400 with the field for a bad address or token; the body never echoes the token', async () => {
      await signedRelease();
      const bad = 'sudo cloudflared service install short!';
      const r1 = await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://music.example.com', token: `${bad} ${TOKEN}x!`, playerLocalOnly: true }));
      expect(r1.status).toBe(400);
      const t1 = await r1.text();
      expect(JSON.parse(t1)).toMatchObject({ field: 'token' });
      expect(t1).not.toContain(TOKEN);
      expect(t1).not.toContain('short');
      const r2 = await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://x.com/tagave', token: TOKEN, playerLocalOnly: true }));
      expect(r2.status).toBe(400);
      const t2 = await r2.text();
      expect(JSON.parse(t2)).toMatchObject({ field: 'publicUrl' });
      expect(t2).not.toContain(TOKEN);
      expect((await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: 'no' }))).status).toBe(400);
      const r3 = await call('POST', '/v1/tunnel/disable', json({ publicUrl: 'ftp://nas', deleteToken: false }));
      expect(r3.status).toBe(400);
      expect(await r3.json()).toMatchObject({ field: 'publicUrl' });
      expect((await call('POST', '/v1/tunnel/disable', json({ publicUrl: 'http://192.168.1.10:3100' }))).status).toBe(400);
      expect(tunnelCalls).toEqual([]);
      expect(await exists(join(dir, TUNNEL_FILE))).toBe(false);
    });

    it('422 when no signed release is kept here', async () => {
      const res = await call('POST', '/v1/tunnel/enable', json({ publicUrl: 'https://music.example.com', token: TOKEN, playerLocalOnly: true }));
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ check: 'manifest' });
      expect(await exists(join(dir, TUNNEL_FILE))).toBe(false);
      expect(await lockHeld()).toBe(false);
    });

    it('confirm: 409 when no run waits at confirm', async () => {
      const res = await call('POST', '/v1/tunnel/confirm', json({ runId: 'nope' }));
      expect(res.status).toBe(409);
      expect((await call('POST', '/v1/tunnel/confirm', '{}')).status).toBe(400);
    });

    it('a running tunnel.json without a snapshot reads failed after a start', async () => {
      // started a moment ago: any running run without a snapshot was cut off, however young
      await writeState(TUNNEL_FILE, tunnelRun({ startedAt: new Date().toISOString() }));
      const s = tmake();
      await s.load();
      await s.idle();
      const run = await readRun();
      expect(run).toMatchObject({ status: 'failed', reason: 'The updater restarted during the run. Press Turn on again.' });
      expect(run.finishedAt).not.toBeNull();
      expect((await s.startRepair('owner')).ok).toBe(true);
    });

    it('a run that began while a start awaited the lock is seen before the claim is taken', async () => {
      let open!: () => void;
      let gated = new Promise<void>((r) => { open = r; });
      const lock = { acquire: async () => { await gated; return { ok: true as const, release: async () => undefined }; } } as unknown as RepairLock;
      const s = tmake({ lock });
      const pending = new Promise<TunnelRun>(() => {});
      for (const [field, error] of [['tunnelActive', 'the tunnel is being turned on'], ['active', 'an update is already running']] as const) {
        const starting = s.startRepair('owner');
        await new Promise((r) => setTimeout(r, 10));
        (s as unknown as Record<string, unknown>)[field] = pending;
        open();
        expect(await starting).toEqual({ ok: false, status: 409, error });
        (s as unknown as Record<string, unknown>)[field] = null;
        gated = new Promise<void>((r) => { open = r; });
      }
      expect(s['claimed']).toBeNull();
    });

    /** A lock file that cannot be written `times` times, then can. */
    const failingLock = (times: number) => {
      let left = times;
      let held = 0;
      const lock = { acquire: async () => (left-- > 0 ? { ok: false as const, holder: null } : (held++, { ok: true as const, release: async () => undefined })) } as unknown as RepairLock;
      return { lock, held: () => held };
    };

    it('the lock file cannot be written: a tunnel run and a module run are refused before any change, then start; a repair starts anyway', async () => {
      const { lock } = failingLock(2);
      const s = tmake({ lock });
      const before = await readFile(join(dir, '.env'), 'utf8');
      const refused = { ok: false, status: 503, error: 'could not write .updater/repair.lock, so nothing was started: check the disk space and the rights of the .updater folder, then try again' };
      expect(await s.startTunnelOn('https://music.example.com', TOKEN, true)).toEqual(refused);
      expect(await s.startModule('player', 'enable', false)).toMatchObject(refused);
      expect(s['claimed']).toBeNull();
      expect(await readFile(join(dir, '.env'), 'utf8')).toBe(before);
      expect(tunnelCalls).toEqual([]);
      expect(await exists(join(dir, TUNNEL_FILE))).toBe(false);
      await signedRelease();
      expect((await s.startTunnelOn('https://music.example.com', TOKEN, true)).ok).toBe(true);
      await s.idle();
      expect((await tmake({ lock: failingLock(99).lock }).startRepair('owner')).ok).toBe(true);
    });

    describe('after a restart, from the snapshot', () => {
      const snapshot = (over: Record<string, unknown> = {}) => ({
        runId: 't1', action: 'enable', env: ENV_OFF, token: { existed: false, mode: null, uid: null, gid: null },
        tunnelUser: '', running: ['app', 'player'], done: ['preflight'], lastStep: 'preflight', deleteToken: false, ...over,
      });
      const atStep = (run: TunnelRun, id: string) => {
        let past = true;
        for (const s of run.steps) {
          if (s.id === id) { s.status = 'running'; past = false; } else if (past && s.id !== 'rollback') s.status = 'done';
        }
        return run;
      };
      const loadWith = async (run: TunnelRun, snap: unknown, env: string, over: Partial<UpdaterOptions> = {}) => {
        await writeFile(join(dir, '.env'), env);
        await writeState(TUNNEL_FILE, run);
        await writeState(SNAPSHOT, snap);
        const s = tmake(over);
        await s.load();
        return s;
      };

      it('a first enable cut off after the swap: .env and no token as before, cloudflared and the check connector removed, the app recreated; rolled_back', async () => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(tokenPath(), `${TOKEN}\n`, { mode: 0o600 });
        checkLabel = 'tagave';
        let open!: () => void;
        fake.moveGate = new Promise((r) => { open = r; });
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ done: ['preflight', 'token', 'swapping', 'token swapped'], lastStep: 'token swapped' }), ENV_ON);
        // before it accepts any run
        await vi.waitFor(() => expect(fake.calls.some((c) => c.join(' ') === 'compose up -d app player')).toBe(true));
        expect(await s.startRepair('owner')).toEqual({ ok: false, status: 409, error: 'the tunnel is being turned on' });
        expect(await lockHeld()).toBe(true);
        open();
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(ENV_OFF);
        expect(await exists(tokenPath())).toBe(false);
        expect(tunnelCalls.map((c) => c.join(' '))).toEqual(['rm -f tagave-tunnel-check', 'compose --profile tunnel rm --stop --force tunnel']);
        const run = await readRun();
        expect(run).toMatchObject({ status: 'rolled_back', reason: 'The updater restarted during the run' });
        expect(run.steps.find((x) => x.id === 'connect')!.status).toBe('failed');
        expect(run.steps.find((x) => x.id === 'rollback')!.status).toBe('done');
        expect(await exists(join(dir, SNAPSHOT))).toBe(false);
        expect(await lockHeld()).toBe(false);
        expect((await s.startRepair('owner')).ok).toBe(true);
      });

      // Final review: Cloudflare may refuse the old token by now, but the connector already on it still serves.
      const ps = (...up: string[]): Partial<UpdaterOptions> => ({
        docker: (args, opts) => (args.join(' ') === 'compose ps --services --status running' ? Promise.resolve({ code: 0, stdout: `${up.join('\n')}\n`, stderr: '' }) : docker(args, opts)),
      });
      it.each([
        ['while the check connector ran', false, ['preflight', 'token'], 'The updater restarted during the run'],
        ['between the token swap and the replacement', true, ['preflight', 'token', 'swapping', 'token swapped'], 'The updater restarted during the run. The new token is kept. To use it, run docker compose up -d --force-recreate tunnel in the install folder.'],
      ])('cut off %s: a running cloudflared is left alone; one that does not run is started, not recreated', async (_, swapped, done, reason) => {
        for (const runs of [true, false]) {
          if (swapped) await swappedFiles();
          else await withToken();
          // the check connector's file: a pasted token, or a copy of the saved one (Change address)
          if (!swapped) await writeFile(join(dir, 'secrets', '.tunnel-token.new'), `${runs ? NEW_TOKEN : TOKEN}\n`);
          tunnelCalls = [];
          checkLabel = swapped ? null : 'tagave';
          const s = await loadWith(atStep(tunnelRun(), 'connect'), onSnap({ done, lastStep: done.at(-1) }), ENV_ON, ps('app', 'player', ...(runs ? ['tunnel'] : [])));
          await s.idle();
          expect(tunnelCalls.map((c) => c.join(' '))).toEqual([...(swapped ? [] : ['rm -f tagave-tunnel-check']), ...(runs ? [] : ['compose --profile tunnel up -d --no-deps tunnel'])]);
          expect(await readFile(tokenPath(), 'utf8')).toBe(`${swapped ? NEW_TOKEN : TOKEN}\n`);
          expect(await readdir(join(dir, 'secrets'))).toEqual(['tunnel-token']);
          expect(await readRun()).toMatchObject({ status: 'rolled_back', leftChanged: swapped, reason: runs ? reason : reason.replace(' To use it, run docker compose up -d --force-recreate tunnel in the install folder.', '') });
        }
      });

      it('a token swapped while the tunnel was on is kept; cloudflared recreated on it; .bak deleted', async () => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(tokenPath(), `${NEW_TOKEN}\n`, { mode: 0o600 });
        await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${TOKEN}\n`, { mode: 0o600 });
        const before = ENV_ON;
        const switched = ENV_ON.replace('https://music.example.com', 'https://new.example.com');
        const s = await loadWith(
          atStep(tunnelRun({ publicUrl: 'https://new.example.com' }), 'switch'),
          snapshot({ env: before, token: { existed: true, mode: 0o600, uid: 65532, gid: 65532 }, running: ['app', 'player', 'tunnel'], done: ['preflight', 'token', 'swapping', 'token swapped', 'replacing', 'connect', 'reach'], lastStep: 'reach' }),
          switched,
        );
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(before);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${NEW_TOKEN}\n`);
        expect(await exists(join(dir, 'secrets', '.tunnel-token.bak'))).toBe(false);
        expect(tunnelCalls.map((c) => c.join(' '))).toContain('compose --profile tunnel up -d --no-deps --force-recreate tunnel');
        // M3: the ending says the new token stayed
        expect(await readRun()).toMatchObject({ status: 'rolled_back', reason: 'The updater restarted during the run. The new token is kept.' });
      });

      const swapDone = ['preflight', 'token', 'swapping', 'token swapped', 'replacing', 'connect'];
      const onSnap = (over: Record<string, unknown>) => snapshot({ env: ENV_ON, token: { existed: true, mode: 0o640, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }, running: ['app', 'player', 'tunnel'], done: swapDone, lastStep: 'connect', ...over });
      const swappedFiles = async (bak = true) => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(tokenPath(), `${NEW_TOKEN}\n`, { mode: 0o600 });
        if (bak) await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${TOKEN}\n`, { mode: 0o640 });
      };

      // Codex r2
      it('a cloudflared that was stopped before the run is not started, its old token is put back', async () => {
        await swappedFiles();
        const s = await loadWith(atStep(tunnelRun(), 'reach'), onSnap({ running: ['app', 'player'] }), ENV_ON);
        await s.idle();
        expect(tunnelCalls.map((c) => c.join(' '))).toEqual(['compose --profile tunnel rm --stop --force tunnel']);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        expect(await readRun()).toMatchObject({ status: 'rolled_back', leftChanged: false });
      });

      it('a turn-off cut off in the stop does not start a cloudflared that was stopped before', async () => {
        const s = await loadWith(offRun('stop'), { ...offSnap(['preflight', 'switch', 'signed in', 'confirm']), running: ['app', 'player'] }, SWITCHED);
        await s.idle();
        expect(tunnelCalls).toEqual([]);
        expect((await readRun()).reason).toMatch(/cloudflared was stopped before the run and stays so.*disable-tunnel$/);
      });

      it('a turn-on whose last step was done but whose end was not saved reads succeeded: nothing is rolled back', async () => {
        await swappedFiles();
        const s = await loadWith(atStep(tunnelRun(), 'verify'), onSnap({ done: [...swapDone, 'reach', 'switch', 'verify'], lastStep: 'verify', env: ENV_OFF }), ENV_ON);
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(ENV_ON);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${NEW_TOKEN}\n`);
        expect(tunnelCalls).toEqual([]);
        const run = await readRun();
        expect(run).toMatchObject({ status: 'succeeded', reason: null });
        expect(run.steps.find((x) => x.id === 'verify')!.status).toBe('done');
        expect(await exists(join(dir, 'secrets', '.tunnel-token.bak'))).toBe(false);
        expect(await exists(join(dir, SNAPSHOT))).toBe(false);
      });

      it('a check connector that stays after the recovery: leftChanged, naming it', async () => {
        checkLabel = 'tagave';
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ done: ['preflight', 'token'] }), ENV_ON, {
          docker: (args, opts) => (args.join(' ') === 'rm -f tagave-tunnel-check' ? Promise.resolve({ code: 1, stdout: '', stderr: 'cannot remove' }) : docker(args, opts)),
        });
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(ENV_OFF);
        const run = await readRun();
        expect(run).toMatchObject({ status: 'rolled_back', leftChanged: true });
        expect(run.reason).toMatch(/^The updater restarted during the run\. The check connector tagave-tunnel-check may still run\..*disable-tunnel/);
      });

      it('a sign-in saved before the restart is used after it, past the deadline too', async () => {
        await withToken();
        const run = offRun('confirm');
        run.confirmBy = new Date(Date.now() - 60_000).toISOString();
        const s = await loadWith(run, offSnap(['preflight', 'switch', 'signed in']), SWITCHED);
        await s.idle();
        expect(await readRun()).toMatchObject({ status: 'succeeded', confirmBy: null });
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(STOPPED);
      });

      it('disable-tunnel finished while the recovery waited for the lock: nothing of the old .env comes back', async () => {
        for (const [run, snap] of [[atStep(tunnelRun(), 'connect'), snapshot({ done: ['preflight', 'token'] })], [Object.assign(offRun('confirm'), { confirmBy: new Date(Date.now() + 60_000).toISOString() }), offSnap(['preflight', 'switch'])]] as const) {
          const held = await new RepairLock({ installDir: dir }).acquire('tunnel');
          const s = await loadWith(run, snap, ENV_ON, { tunnel: { lockWaitMs: 20, lockRetryMs: 5 } });
          await writeFile(join(dir, '.env'), STOPPED);
          await rm(join(dir, SNAPSHOT));
          if (held.ok) await held.release();
          await s.idle();
          expect(await readFile(join(dir, '.env'), 'utf8')).toBe(STOPPED);
          expect(tunnelCalls).toEqual([]);
          expect(await readRun()).toMatchObject({ status: 'failed', confirmBy: null });
        }
      });

      it('a player that was stopped before the run is not started', async () => {
        const s = await loadWith(atStep(tunnelRun(), 'switch'), snapshot({ running: ['app'] }), ENV_ON);
        await s.idle();
        expect(fake.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('compose up'))).toEqual(['compose up -d app']);
        expect(await readRun()).toMatchObject({ status: 'rolled_back' });
      });

      // Codex r1 #4
      it('a kept new token: TAGAVE_TUNNEL_USER follows its owner', async () => {
        await swappedFiles();
        const before = `${ENV_ON}TAGAVE_TUNNEL_USER=1000:1000\n`;
        const s = await loadWith(atStep(tunnelRun(), 'reach'), onSnap({ env: before }), before);
        await s.idle();
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${NEW_TOKEN}\n`);
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(`${ENV_ON}TAGAVE_TUNNEL_USER=\n`);
        expect(await readRun()).toMatchObject({ status: 'rolled_back', leftChanged: true });
      });

      // Codex r1 #6
      it('the lock file cannot be written: the recovery waits, touching nothing, until it can', async () => {
        const { lock, held } = failingLock(3);
        const heldAt: number[] = [];
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ done: ['preflight', 'token'] }), ENV_ON, {
          lock, tunnel: { lockWaitMs: 50, lockRetryMs: 5 }, docker: (args, opts) => { if (args[0] === 'container' || args.includes('up') || args.includes('rm')) heldAt.push(held()); return docker(args, opts); },
        });
        await s.idle();
        expect(heldAt.length).toBeGreaterThan(0);
        expect(heldAt.every((n) => n === 1)).toBe(true);
        expect(await readRun()).toMatchObject({ status: 'rolled_back' });
      });

      it("a container with the check connector's name that is not this install's is left alone", async () => {
        checkLabel = '';
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ done: ['preflight', 'token'] }), ENV_ON);
        await s.idle();
        expect(tunnelCalls.some((c) => c[0] === 'rm')).toBe(false);
        expect(await readRun()).toMatchObject({ status: 'rolled_back' });
      });

      it('a run saved as ended, cut off before its clean-up: its .bak and snapshot go; an unfinished roll back keeps both', async () => {
        for (const [status, kept] of [['succeeded', false], ['rollback_failed', true]] as const) {
          await swappedFiles();
          const s = await loadWith(tunnelRun({ status, finishedAt: new Date().toISOString() }), onSnap({}), ENV_ON);
          await s.idle();
          expect(await exists(join(dir, 'secrets', '.tunnel-token.bak')), status).toBe(kept);
          expect(await exists(join(dir, SNAPSHOT)), status).toBe(kept);
          expect(await readFile(tokenPath(), 'utf8')).toBe(`${NEW_TOKEN}\n`);
        }
      });

      it('cut off before the swap: the .new file goes, the old token stays with its owner', async () => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(tokenPath(), `${TOKEN}\n`, { mode: 0o600 });
        await writeFile(join(dir, 'secrets', '.tunnel-token.new'), `${NEW_TOKEN}\n`, { mode: 0o600 });
        const uid = process.getuid?.() ?? 0;
        const gid = process.getgid?.() ?? 0;
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ env: ENV_ON, token: { existed: true, mode: 0o600, uid, gid }, running: ['app', 'player', 'tunnel'], done: ['preflight', 'token'], lastStep: 'token' }), ENV_ON);
        await s.idle();
        expect(await exists(join(dir, 'secrets', '.tunnel-token.new'))).toBe(false);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        expect(chowns).toEqual([]);
        expect(await readRun()).toMatchObject({ status: 'rolled_back' });
      });

      it('a swap cut off between its two renames: the old token is put back from .bak', async () => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${TOKEN}\n`, { mode: 0o600 });
        await writeFile(join(dir, 'secrets', '.tunnel-token.new'), `${NEW_TOKEN}\n`, { mode: 0o600 });
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ env: ENV_ON, token: { existed: true, mode: 0o600, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }, running: ['app', 'player', 'tunnel'], done: ['preflight', 'token', 'swapping'], lastStep: 'swapping' }), ENV_ON);
        await s.idle();
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        expect(await exists(join(dir, 'secrets', '.tunnel-token.new'))).toBe(false);
        expect(await exists(join(dir, 'secrets', '.tunnel-token.bak'))).toBe(false);
      });

      it('a turn-off waiting at confirm with time left resumes the wait: confirm answers 200 and the run stops cloudflared', async () => {
        const switched = 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nCOMPOSE_PROJECT_NAME=tagave\nCOMPOSE_PROFILES=app,player,tunnel\nPUBLIC_URL=http://192.168.1.10:3100\nTAGAVE_TUNNEL_URL=http://tunnel:2000\nAPP_SECRET=s\n';
        const run = atStep(newTunnelRun('t1', 'disable', 'http://192.168.1.10:3100', new Date()), 'confirm');
        run.confirmBy = new Date(Date.now() + 5 * 60_000).toISOString();
        const s = await loadWith(run, snapshot({ action: 'disable', env: ENV_ON, running: ['app', 'player', 'tunnel'], done: ['preflight', 'switch'], lastStep: 'switch' }), switched);
        server.close();
        server = s.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        await vi.waitFor(() => expect(s['tunnelOp']).not.toBeNull());
        expect(await s.startRepair('owner')).toEqual({ ok: false, status: 409, error: 'the tunnel is being turned off' });
        expect((await call('POST', '/v1/tunnel/confirm', json({ runId: 'other' }))).status).toBe(409);
        const res = await call('POST', '/v1/tunnel/confirm', json({ runId: 't1' }));
        expect(res.status).toBe(200);
        expect(((await res.json()) as { run: TunnelRun }).run.id).toBe('t1');
        await s.idle();
        expect(await readRun()).toMatchObject({ status: 'succeeded', confirmBy: null });
        expect(await readFile(join(dir, '.env'), 'utf8')).not.toContain('tunnel');
        expect(await exists(join(dir, SNAPSHOT))).toBe(false);
        expect(await lockHeld()).toBe(false);
      });

      it('a turn-off whose deadline passed while the updater was down rolls back: .env as before, the app recreated', async () => {
        const switched = ENV_ON.replace('PUBLIC_URL=https://music.example.com', 'PUBLIC_URL=http://192.168.1.10:3100');
        const run = atStep(newTunnelRun('t1', 'disable', 'http://192.168.1.10:3100', new Date()), 'confirm');
        run.confirmBy = new Date(Date.now() - 60_000).toISOString();
        const s = await loadWith(run, snapshot({ action: 'disable', env: ENV_ON, running: ['app', 'player', 'tunnel'], done: ['preflight', 'switch'], lastStep: 'switch' }), switched);
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(ENV_ON);
        expect(fake.calls.map((c) => c.join(' '))).toContain('compose up -d app player');
        expect(await readRun()).toMatchObject({ status: 'rolled_back', reason: 'The updater restarted during the run' });
      });

      const SWITCHED = 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nCOMPOSE_PROJECT_NAME=tagave\nCOMPOSE_PROFILES=app,player,tunnel\nPUBLIC_URL=http://192.168.1.10:3100\nTAGAVE_TUNNEL_URL=http://tunnel:2000\nAPP_SECRET=s\n';
      const STOPPED = 'TAGAVE_ROLE=all\nTAGAVE_VERSION=0.7.0\nCOMPOSE_PROJECT_NAME=tagave\nCOMPOSE_PROFILES=app,player\nPUBLIC_URL=http://192.168.1.10:3100\nTAGAVE_TUNNEL_URL=\nAPP_SECRET=s\n';
      const offRun = (step: string) => atStep(newTunnelRun('t1', 'disable', 'http://192.168.1.10:3100', new Date()), step);
      const offSnap = (done: string[], deleteToken = false) => snapshot({ action: 'disable', env: ENV_ON, running: ['app', 'player', 'tunnel'], done, lastStep: done.at(-1), deleteToken });
      const withToken = async () => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(tokenPath(), `${TOKEN}\n`, { mode: 0o600 });
      };

      it('a turn-off cut off in the stop after the sign-in keeps the return address: cloudflared started again, .env kept, failed', async () => {
        await withToken();
        const s = await loadWith(offRun('stop'), offSnap(['preflight', 'switch', 'confirm']), SWITCHED);
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(SWITCHED);
        expect(tunnelCalls.map((c) => c.join(' '))).toEqual(['compose --profile tunnel up -d --no-deps tunnel']);
        expect(fake.calls.some((c) => c[0] === 'compose' && c[1] === 'up')).toBe(false);
        const run = await readRun();
        expect(run.status).toBe('failed');
        expect(run.reason).toBe('The updater restarted during the run. tagave answers at http://192.168.1.10:3100; cloudflared was started again, and .env still has the tunnel profile. To finish turning the tunnel off, in the install folder run ./install-tagave.sh disable-tunnel');
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        expect(await exists(join(dir, SNAPSHOT))).toBe(false);
      });

      it('cloudflared cannot even be asked to start again: the reason still names the way out', async () => {
        await withToken();
        const s = await loadWith(offRun('stop'), offSnap(['preflight', 'switch', 'confirm']), SWITCHED, {
          docker: async (args, opts) => {
            if (args.join(' ') === 'compose --profile tunnel up -d --no-deps tunnel') throw new Error('spawn docker ENOENT');
            return docker(args, opts);
          },
        });
        await s.idle();
        const run = await readRun();
        expect(run.status).toBe('failed');
        expect(run.reason).toMatch(/spawn docker ENOENT.*To finish turning the tunnel off, in the install folder run \.\/install-tagave\.sh disable-tunnel$/);
      });

      // T9: an .env that cannot be read says nothing about the stop: the token is never deleted on a guess
      it('a turn-off cut off in the stop with no readable .env: not taken for stopped, the token kept, failed with the way out', async () => {
        await withToken();
        await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${TOKEN}\n`, { mode: 0o600 });
        await writeState(TUNNEL_FILE, offRun('stop'));
        await writeState(SNAPSHOT, offSnap(['preflight', 'switch', 'confirm'], true));
        // a folder where .env should be: unreadable (EISDIR)
        await rm(join(dir, '.env'), { force: true });
        await mkdir(join(dir, '.env'));
        const s = tmake();
        await s.load();
        await s.idle();
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        const run = await readRun();
        expect(run.status).toBe('failed');
        expect(run.steps.find((x) => x.id === 'stop')!.status).toBe('failed');
        expect(run.reason).toMatch(/^The updater restarted during the run\. tagave answers at http:\/\/192\.168\.1\.10:3100;.*To finish turning the tunnel off, in the install folder run \.\/install-tagave\.sh disable-tunnel$/);
      });

      it("a turn-off with 'stopped' noted only had the token delete left: done when asked, succeeded", async () => {
        await withToken();
        await writeFile(join(dir, 'secrets', '.tunnel-token.bak'), `${TOKEN}\n`, { mode: 0o600 });
        const s = await loadWith(offRun('stop'), offSnap(['preflight', 'switch', 'confirm', 'stopped'], true), STOPPED);
        await s.idle();
        expect(await exists(tokenPath())).toBe(false);
        expect(await exists(join(dir, 'secrets', '.tunnel-token.bak'))).toBe(false);
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(STOPPED);
        expect(tunnelCalls).toEqual([]);
        const run = await readRun();
        expect(run).toMatchObject({ status: 'succeeded', reason: null });
        expect(run.steps.find((x) => x.id === 'stop')!.status).toBe('done');
      });

      it("a restart between the stop's .env write and its note reads .env: no cloudflared started, succeeded, the token kept when not asked", async () => {
        await withToken();
        const s = await loadWith(offRun('stop'), offSnap(['preflight', 'switch', 'confirm']), STOPPED);
        await s.idle();
        expect(tunnelCalls).toEqual([]);
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(STOPPED);
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        expect(await readRun()).toMatchObject({ status: 'succeeded', reason: null });
      });

      it('a first enable over a saved token, its own roll back already put the old token back (.bak gone): rolled_back, not rollback_failed', async () => {
        await withToken();
        const uid = process.getuid?.() ?? 0;
        const gid = process.getgid?.() ?? 0;
        const s = await loadWith(atStep(tunnelRun(), 'rollback'), snapshot({ token: { existed: true, mode: 0o600, uid, gid }, done: ['preflight', 'token', 'swapping', 'token swapped', 'connect', 'reach'], lastStep: 'reach' }), ENV_OFF);
        await s.idle();
        expect(await readFile(tokenPath(), 'utf8')).toBe(`${TOKEN}\n`);
        expect(await readRun()).toMatchObject({ status: 'rolled_back', reason: 'The updater restarted during the run' });
      });

      it('waits for a live holder of .updater/repair.lock (one warning), and touches nothing until it lets go', async () => {
        const held = await new RepairLock({ installDir: dir }).acquire('repair');
        expect(held.ok).toBe(true);
        const warnings: string[] = [];
        const s = await loadWith(atStep(tunnelRun(), 'connect'), snapshot({ done: ['preflight', 'token'] }), ENV_ON, {
          tunnel: { lockWaitMs: 20, lockRetryMs: 10, chown: async () => undefined },
          log: (level, m) => { if (level === 'warn') warnings.push(m); },
        });
        await vi.waitFor(() => expect(warnings.some((w) => w.includes('repair.lock is held'))).toBe(true));
        // well past the warning: still waiting, nothing touched
        await new Promise((r) => setTimeout(r, 100));
        expect(warnings.filter((w) => w.includes('repair.lock is held'))).toHaveLength(1);
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(ENV_ON);
        expect(tunnelCalls).toEqual([]);
        expect((await readRun()).status).toBe('running');
        expect(await s.startRepair('owner')).toEqual({ ok: false, status: 409, error: 'the tunnel is being turned on' });
        if (held.ok) await held.release();
        await s.idle();
        expect(await readFile(join(dir, '.env'), 'utf8')).toBe(ENV_OFF);
        expect(await readRun()).toMatchObject({ status: 'rolled_back' });
      });

      it('the snapshot and the saved run never hold the token', async () => {
        await mkdir(join(dir, 'secrets'), { recursive: true });
        await writeFile(tokenPath(), `${TOKEN}\n`, { mode: 0o600 });
        const s = await loadWith(atStep(tunnelRun(), 'reach'), snapshot({ env: ENV_ON, token: { existed: true, mode: 0o600, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }, running: ['app', 'tunnel'], done: ['preflight', 'token', 'replacing', 'connect'], lastStep: 'connect' }), ENV_ON);
        await s.idle();
        for (const f of await readdir(join(dir, STATE_DIR))) {
          expect(await readFile(join(dir, STATE_DIR, f), 'utf8').catch(() => '')).not.toContain(TOKEN);
        }
      });
    });
  });
});
