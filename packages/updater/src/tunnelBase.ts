/**
 * What a tunnel run does the same way whether it turns the tunnel on
 * (tunnel.ts) or off (tunnelOff.ts): the run and its steps, the log with the
 * run's tokens masked, saving, the snapshot a restart puts the install back
 * from (R6), docker and compose calls, probes from the app container, waits,
 * the app restart, and the step driver. Both operations and the recovery
 * (tunnelRecover.ts) import this file; it imports none of them.
 */
import * as nodeFs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { UpdateLogLine } from '@tagave/shared/updater';
import type { TUNNEL_DISABLE_STEPS, TUNNEL_ENABLE_STEPS, TunnelRun, TunnelStep, TunnelStepId } from '@tagave/shared/tunnel';
import { ReleaseRefused } from './release.js';
import { envGet } from './envFile.js';
import { mkdirKeepingOwner } from './safe-write.js';
import type { AppProbe, CommandResult, Runner } from './runner.js';
import { redact } from './redact.js';
import { TUNNEL_TOKEN_RE, hasProfile, normalizeTunnelAddress } from './tunnelEnv.js';

export interface TunnelConfig {
  /** How long the app may take to answer healthy after a restart (600 s). */
  healthTimeoutMs: number;
  /** How long cloudflared may take to report /ready (60 s). */
  readyTimeoutMs: number;
  /** How long the public address may take to answer (60 s). */
  reachTimeoutMs: number;
  pollMs: number;
  commandTimeoutMs: number;
}

/** What every tunnel run needs. A turn-on run needs the release too (TunnelDeps in tunnel.ts). */
export interface TunnelBaseDeps {
  installDir: string;
  docker: Runner;
  app: AppProbe;
  config: TunnelConfig;
  save: (run: TunnelRun) => Promise<void>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** chown(2); tests record it instead. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
  /** unlink(2) for the copies a killed writer left; tests make it fail. */
  unlink?: (path: string) => Promise<void>;
}

// Copies of @tagave/shared's lists (the image has no runtime packages); the types keep them equal.
const ENABLE: typeof TUNNEL_ENABLE_STEPS = ['preflight', 'token', 'connect', 'reach', 'switch', 'verify', 'rollback'];
const DISABLE: typeof TUNNEL_DISABLE_STEPS = ['preflight', 'switch', 'confirm', 'stop', 'rollback'];

/** cloudflared's own user in its image: the token file's owner on rootful Docker. */
export const CLOUDFLARED_UID = 65532;
export const TOKEN_FILE = 'secrets/tunnel-token';
export const TOKEN_BAK = 'secrets/.tunnel-token.bak';
/** A pasted token waits here until a check connector has proved it. */
export const TOKEN_NEW = 'secrets/.tunnel-token.new';
/** What a run needs to be put back after the updater restarted in the middle of it (R6). */
export const TUNNEL_SNAPSHOT_FILE = '.updater/tunnel-snapshot.json';
/** On every check connector (tunnel.ts), with the compose project as its value: this install's, and nobody else's. */
export const CHECK_LABEL = 'tagave.updater.tunnel-check';
export const checkName = (project: string) => `${project}-tunnel-check`;
/** The compose project of `env` (modules.ts reads it the same way). */
export const projectOf = (env: string) => envGet(env, 'COMPOSE_PROJECT_NAME') || 'tagave';

/**
 * Written (mode 600) before a run's first change and after each step, and
 * deleted once the run ended any way but rollback_failed. Never the token:
 * only whether its file existed, with its mode and owner.
 */
export interface TunnelSnapshot {
  runId: string;
  action: 'enable' | 'disable';
  /** .env before the run. */
  env: string;
  /** secrets/tunnel-token before the run. */
  token: { existed: boolean; mode: number | null; uid: number | null; gid: number | null };
  /** Turn on: TAGAVE_TUNNEL_USER that can read the new token file ('' or 0:0). */
  tunnelUser: string;
  /** Which of app, player and tunnel really ran before the run: a connector the owner had stopped is not started again. */
  running: string[];
  /**
   * The steps the run completed and the points it got past, in order: step
   * ids, and 'swapping' / 'token swapped' (the token swap began / is done),
   * 'replacing' (cloudflared is about to be recreated), 'signed in' (turn off: the sign-in at the return address was taken) and
   * 'stopped' (turn off wrote .env without the profile).
   */
  done: string[];
  /** The last entry of `done`. */
  lastStep: string;
  /** Turn off: delete the token once cloudflared is gone. */
  deleteToken: boolean;
}

/** The snapshot on disk, or null when there is none or it cannot be read. */
export async function readTunnelSnapshot(installDir: string): Promise<TunnelSnapshot | null> {
  try {
    const raw = JSON.parse(await nodeFs.readFile(join(installDir, TUNNEL_SNAPSHOT_FILE), 'utf8')) as TunnelSnapshot;
    return typeof raw.runId === 'string' && typeof raw.env === 'string' && Array.isArray(raw.done) ? raw : null;
  } catch {
    return null;
  }
}
const MAX_LOG_LINES = 400;
/** The script the app container runs to ask an address (its image has node, not curl). */
const PROBE_SCRIPT = 'fetch(process.env.TAGAVE_PROBE_URL,{signal:AbortSignal.timeout(5000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))';

function labels(action: 'enable' | 'disable', publicUrl: string): Partial<Record<TunnelStepId, string>> {
  return action === 'enable'
    ? {
        preflight: 'Check the address, the token and the image',
        token: 'Save the token',
        connect: 'Start cloudflared',
        reach: `Check ${publicUrl} answers`,
        switch: "Switch tagave's address and restart",
        verify: 'Check the tunnel and the app',
        rollback: 'Roll back',
      }
    : {
        preflight: 'Check the tunnel is on',
        switch: "Switch tagave's address and restart",
        confirm: `Sign in at ${publicUrl}`,
        stop: 'Stop cloudflared',
        rollback: 'Roll back',
      };
}

export function newTunnelRun(id: string, action: 'enable' | 'disable', publicUrl: string, now: Date): TunnelRun {
  const address = normalizeTunnelAddress(publicUrl);
  const names = labels(action, address);
  return {
    id,
    kind: 'tunnel',
    action,
    publicUrl: address,
    status: 'running',
    startedAt: now.toISOString(),
    finishedAt: null,
    steps: (action === 'enable' ? ENABLE : DISABLE).map((s): TunnelStep => ({ id: s, label: names[s]!, status: 'pending', startedAt: null, finishedAt: null })),
    log: [],
    reason: null,
    leftChanged: false,
    confirmBy: null,
  };
}

/** Appended to the reason of a run whose check connector could not be removed. */
export const checkLeft = (project: string) =>
  `The check connector ${checkName(project)} may still run. Remove it with docker rm -f ${checkName(project)}, or turn the tunnel off with ./install-tagave.sh disable-tunnel in the install folder.`;

/** Why a connector that was stopped before the run is not started. */
export const STAYS_STOPPED = 'cloudflared was stopped before the run and stays so';

export class StepFailed extends Error {}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function tail(text: string, lines = 6): string {
  return text.trim().split('\n').slice(-lines).join(' | ');
}

export { hasProfile };

/** The way out an ending names whenever it leaves the tunnel profile on in .env after a failed turn-off. */
export const WAY_OUT = 'To finish turning the tunnel off, in the install folder run ./install-tagave.sh disable-tunnel';

/** Appended to the reason of a roll back that keeps the new token (R4): not everything is as it was. */
export const KEPT_NEW_TOKEN = 'The new token is kept.';
/** The same when the run never began to replace cloudflared: it still runs on the old token. */
export const KEPT_NOT_USED = `${KEPT_NEW_TOKEN} To use it, run docker compose up -d --force-recreate tunnel in the install folder.`;

/** `reason`, then one more sentence (`extra` ends with its own full stop). */
export function andThen(reason: string, extra: string): string {
  return `${reason.replace(/[.\s]+$/, '')}. ${extra}`;
}

/** unlink(2); a file that is not there is fine. */
export async function unlinkIfThere(path: string, unlink: (path: string) => Promise<void> = nodeFs.unlink): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** The temp files of writePrivate, and of write_tunnel_token in install-tagave.sh: a token, or a snapshot with .env. Both write only under .updater/repair.lock. */
const TEMP_FILES = [['secrets', /^\.tunnel(-token)?\.tmp\./], ['.updater', /^\.tunnel\.tmp\./]] as const;

/** Writes `content` through a temp file in the same folder, mode 600, then renames it over `path`. */
export async function writePrivate(path: string, content: string): Promise<void> {
  const tmp = join(dirname(path), `.tunnel.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const fh = await nodeFs.open(tmp, 'wx', 0o600);
  try {
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await nodeFs.chmod(tmp, 0o600);
    await nodeFs.rename(tmp, path);
    // The rename too outlives a power cut, where the file system can do that.
    const folder = await nodeFs.open(dirname(path), 'r').catch(() => null);
    await folder?.sync().catch(() => undefined);
    await folder?.close().catch(() => undefined);
  } catch (err) {
    await nodeFs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export interface DockerOptions {
  timeoutMs?: number;
  /** Not logged; a failure is the caller's to tell. */
  quiet?: boolean;
  /** Set over the install's .env for this call (compose interpolation); never a secret. */
  env?: Record<string, string>;
}

/** The step plan of a run: each step's work, 'skipped' when it had nothing to do. */
export type TunnelPlan = Array<[TunnelStepId, () => Promise<'done' | 'skipped' | void>]>;

/**
 * What a tunnel run (on or off) does the same way: the log with the run's
 * tokens masked, steps, saving, docker and compose calls, probes from the
 * app container, waits, the app restart, and the step driver.
 */
export abstract class TunnelRunBase {
  readonly run: TunnelRun;
  protected readonly now: () => Date;
  protected readonly sleep: (ms: number) => Promise<void>;
  protected readonly chown: (path: string, uid: number, gid: number) => Promise<void>;
  protected readonly envPath: string;
  protected readonly tokenPath: string;
  /** Tokens masked in everything this run writes down. */
  private readonly secrets: string[] = [];
  /** The services this run restarted, for the roll back. */
  protected appRestarted: string[] = [];
  private saving: Promise<boolean> = Promise.resolve(true);
  /** The run's ending is in tunnel.json: until then a restart needs the snapshot and the token's backup. */
  private endSaved = false;
  /** Taken before the run's first change (takeSnapshot); null before. */
  protected snapshot: TunnelSnapshot | null = null;

  constructor(protected readonly base: TunnelBaseDeps, run: TunnelRun) {
    this.run = run;
    this.now = base.now ?? (() => new Date());
    this.sleep = base.sleep ?? realSleep;
    this.chown = base.chown ?? nodeFs.chown;
    this.envPath = join(base.installDir, '.env');
    this.tokenPath = join(base.installDir, TOKEN_FILE);
  }

  // -- bookkeeping ---------------------------------------------------------------

  /** Masks `value` from now on, when it looks like a token (a short wrong paste would garble every message). */
  protected mask(value: string | null): void {
    if (value && TUNNEL_TOKEN_RE.test(value) && !this.secrets.includes(value)) this.secrets.push(value);
  }

  /** redact(), plus this run's tokens wherever they show up literally. */
  protected scrub(text: string): string {
    let masked = text;
    for (const t of this.secrets) masked = masked.split(t).join('***');
    return redact(masked);
  }

  /** True once saved. A failure does not stop the run. */
  protected persist(): Promise<boolean> {
    const snapshot = structuredClone(this.run);
    this.saving = this.saving.then(() => this.base.save(snapshot)).then(() => true, () => false);
    return this.saving;
  }

  /** Saves the ended run, once: false while tunnel.json still says it runs (the next start saves it, settleTunnel in server.ts). */
  protected async saveEnd(): Promise<boolean> {
    if (!this.endSaved) this.endSaved = this.run.status !== 'running' && (await this.persist());
    return this.endSaved;
  }

  protected log(level: UpdateLogLine['level'], message: string): void {
    this.run.log.push({ at: this.now().toISOString(), level, message: this.scrub(message) });
    if (this.run.log.length > MAX_LOG_LINES) this.run.log.splice(0, this.run.log.length - MAX_LOG_LINES);
    void this.persist();
  }

  protected step(id: TunnelStepId): TunnelStep {
    return this.run.steps.find((s) => s.id === id)!;
  }

  protected begin(id: TunnelStepId): void {
    const s = this.step(id);
    s.status = 'running';
    s.startedAt = this.now().toISOString();
    this.log('info', s.label);
  }

  protected end(id: TunnelStepId, status: 'done' | 'failed' | 'skipped'): void {
    const s = this.step(id);
    s.status = status;
    s.finishedAt = this.now().toISOString();
    void this.persist();
  }

  /** Fails with a short reason; the output of a quiet command goes to the log, where a loud one already is. */
  protected failRun(message: string, res: CommandResult, quiet: boolean): never {
    if (quiet) this.log('warn', `exit ${res.code}: ${tail(res.stderr || res.stdout)}`);
    this.fail(`${message}. The log says why`);
  }

  protected fail(message: string): never {
    throw new StepFailed(message);
  }

  protected async docker(args: string[], opts: DockerOptions = {}): Promise<CommandResult> {
    if (!opts.quiet) this.log('info', `$ docker ${args.join(' ')}`);
    const res = await this.base.docker(args, { timeoutMs: opts.timeoutMs ?? this.base.config.commandTimeoutMs, ...(opts.env ? { env: opts.env } : {}) });
    if (res.code !== 0 && !opts.quiet) this.log('warn', `exit ${res.code}: ${tail(res.stderr || res.stdout)}`);
    return res;
  }

  /** docker compose with the tunnel profile on, so the tunnel service is known whatever .env says. */
  protected compose(args: string[], opts: DockerOptions = {}): Promise<CommandResult> {
    return this.docker(['compose', '--profile', 'tunnel', ...args], opts);
  }

  // -- the snapshot (R6) ------------------------------------------------------------

  private get snapshotPath(): string {
    return join(this.base.installDir, TUNNEL_SNAPSHOT_FILE);
  }

  /** Preflight: a snapshot kept after a roll back that did not finish holds the only .env from before it. Never written over. */
  protected async refuseLeftSnapshot(): Promise<void> {
    if (await nodeFs.stat(this.snapshotPath).then(() => true, () => false)) {
      this.fail(`${TUNNEL_SNAPSHOT_FILE} is left from a run that did not finish: it holds .env from before that run. Put .env right, then delete it`);
    }
  }

  private async writeSnapshot(): Promise<void> {
    await mkdirKeepingOwner(dirname(this.snapshotPath), 0o700);
    await writePrivate(this.snapshotPath, `${JSON.stringify(this.snapshot, null, 2)}\n`);
  }

  /** The services whose containers run (not the profiles: a player the owner stopped stays stopped). */
  protected async servicesUp(statuses = ['running', 'restarting']): Promise<string[]> {
    const ps = await this.docker(['compose', 'ps', '--services', ...statuses.flatMap((s) => ['--status', s])], { quiet: true, timeoutMs: 30_000 });
    if (ps.code !== 0) this.failRun('could not read what runs', ps, true);
    return ps.stdout.split('\n').map((s) => s.trim());
  }

  /** Before the run's first change: .env as it is, the token file's mode and owner, what runs. A failure ends the run with nothing changed. */
  protected async takeSnapshot(env: string, extra: Partial<Pick<TunnelSnapshot, 'deleteToken' | 'tunnelUser'>> = {}): Promise<void> {
    const up = await this.servicesUp();
    const st = await nodeFs.stat(this.tokenPath).catch(() => null);
    this.snapshot = {
      runId: this.run.id,
      action: this.run.action,
      env,
      token: st ? { existed: true, mode: st.mode & 0o7777, uid: st.uid, gid: st.gid } : { existed: false, mode: null, uid: null, gid: null },
      running: ['app', 'player', 'tunnel'].filter((s) => up.includes(s)),
      done: [],
      lastStep: '',
      deleteToken: false,
      tunnelUser: '',
      ...extra,
    };
    try {
      await this.writeSnapshot();
    } catch (err) {
      this.snapshot = null;
      this.fail(`could not save ${TUNNEL_SNAPSHOT_FILE}: ${(err as Error).message}`);
    }
  }

  /** `point` reached, written down before the run goes on; nothing before the snapshot. */
  protected async note(point: string): Promise<void> {
    if (!this.snapshot) return;
    const before = this.snapshot;
    this.snapshot = { ...before, done: [...before.done, point], lastStep: point };
    try {
      await this.writeSnapshot();
    } catch (err) {
      this.snapshot = before;
      throw err;
    }
  }

  /** cloudflared ran before the run. */
  protected get ran(): boolean {
    return this.snapshot?.running.includes('tunnel') ?? false;
  }

  /** Once the run is saved as ended, any way but rollback_failed (kept then, for the hand repair): its own snapshot goes, never an earlier run's. */
  protected async settleSnapshot(): Promise<void> {
    if (!this.snapshot || this.run.status === 'rollback_failed' || !(await this.saveEnd())) return;
    try {
      await nodeFs.unlink(this.snapshotPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', `could not delete ${TUNNEL_SNAPSHOT_FILE}; delete it by hand: ${(err as Error).message}`);
    }
  }

  // -- token files ------------------------------------------------------------------

  /**
   * Deletes what a writer killed before its rename left (TEMP_FILES). Only
   * under the lock: no other writer is at work. Plain files only, never what a
   * link points to. Each that stays is a warning, and is returned.
   */
  protected async dropTempFiles(): Promise<string[]> {
    const left: string[] = [];
    const stays = (name: string, err: Error) => {
      left.push(name);
      this.log('warn', `could not delete ${name}; delete it by hand: ${err.message}`);
    };
    for (const [folder, re] of TEMP_FILES) {
      const entries = await nodeFs.readdir(join(this.base.installDir, folder), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') stays(`${folder}/.tunnel*.tmp.*`, err);
        return [];
      });
      for (const e of entries) {
        if (!e.isFile() || !re.test(e.name)) continue;
        await unlinkIfThere(join(this.base.installDir, folder, e.name), this.base.unlink).catch((err: Error) => stays(`${folder}/${e.name}`, err));
      }
    }
    return left;
  }

  /** The saved token and every copy of it. Throws when one stays. */
  protected async deleteTokens(): Promise<void> {
    for (const file of [TOKEN_BAK, TOKEN_NEW, TOKEN_FILE]) await unlinkIfThere(join(this.base.installDir, file));
    this.log('info', `deleted ${TOKEN_FILE}`);
    const left = await this.dropTempFiles();
    if (left.length) this.fail(`${left.join(', ')} could not be deleted: delete it by hand`);
  }

  // -- the check connector ----------------------------------------------------------

  /** Whose container has the check connector's name: this install's, somebody else's, or null for none. Throws when Docker does not say. */
  protected async checkOwner(project: string): Promise<'ours' | 'other' | null> {
    const name = checkName(project);
    const res = await this.docker(['container', 'inspect', '--format', `{{index .Config.Labels "${CHECK_LABEL}"}}`, name], { quiet: true, timeoutMs: 30_000 });
    if (res.code === 0) return res.stdout.trim() === project ? 'ours' : 'other';
    if (/no such container/i.test(res.stderr)) return null;
    this.log('warn', `exit ${res.code}: ${tail(res.stderr || res.stdout)}`);
    throw new StepFailed(`could not check for a container named ${name}. The log says why`);
  }

  /** The check connector gone, when it is this install's: null once Docker says so, else why it may still run. Never throws. */
  protected async dropCheck(project: string): Promise<string | null> {
    const name = checkName(project);
    try {
      if ((await this.checkOwner(project)) !== 'ours') return null;
      const res = await this.docker(['rm', '-f', name], { timeoutMs: 30_000 });
      if ((await this.checkOwner(project)) !== 'ours') return null;
      throw new Error(tail(res.stderr, 3) || 'it is still there');
    } catch (err) {
      const why = (err as Error).message;
      this.log('warn', `could not remove this install's ${name}; remove it by hand: docker rm -f ${name} (${why})`);
      return why;
    }
  }

  // -- probes and waiting ----------------------------------------------------------

  /** null when `url` answers 2xx, asked from the app container (tunnel_probe in install-tagave.sh). */
  protected async probe(url: string): Promise<string | null> {
    const res = await this.docker(['compose', 'exec', '-T', '-e', `TAGAVE_PROBE_URL=${url}`, 'app', 'node', '-e', PROBE_SCRIPT], { quiet: true, timeoutMs: 30_000 });
    return res.code === 0 ? null : `${url} does not answer yet`;
  }

  protected async waitFor(check: () => Promise<string | null>, timeoutMs: number): Promise<string | null> {
    const deadline = this.now().getTime() + timeoutMs;
    let lastLogged = '';
    for (;;) {
      const last = await check();
      if (last === null) return null;
      if (last !== lastLogged) {
        this.log('info', `waiting: ${last}`);
        lastLogged = last;
      }
      if (this.now().getTime() >= deadline) return last;
      await this.sleep(this.base.config.pollMs);
    }
  }

  protected async appHealthy(): Promise<string | null> {
    const h = await this.base.app.health();
    return h.ok ? null : h.detail;
  }

  /** What a restart of the app covers: the player too, when it is on and ran before the run. */
  protected appServices(snapshot: TunnelSnapshot): string[] {
    return hasProfile(snapshot.env, 'player') && snapshot.running.includes('player') ? ['app', 'player'] : ['app'];
  }

  /** `docker compose up -d` for the app (and a running player), then the app healthy. */
  protected async restartApp(): Promise<void> {
    const services = this.appServices(this.snapshot!);
    this.appRestarted = services;
    const up = await this.docker(['compose', 'up', '-d', ...services]);
    // docker() logs the output of a command that failed
    if (up.code !== 0) throw new StepFailed(`docker compose could not restart ${services.join(', ')}. The log says why`);
    const issue = await this.waitFor(() => this.appHealthy(), this.base.config.healthTimeoutMs);
    if (issue) throw new StepFailed(`the app did not answer healthy after the restart: ${issue}`);
  }

  /** The roll back's restart: the services this run restarted, on the .env put back, then the app healthy. */
  protected async restartAppAgain(): Promise<void> {
    if (!this.appRestarted.length) return;
    const up = await this.docker(['compose', 'up', '-d', ...this.appRestarted]);
    if (up.code !== 0) throw new Error(`docker compose could not restart ${this.appRestarted.join(', ')}`);
    const issue = await this.waitFor(() => this.appHealthy(), this.base.config.healthTimeoutMs);
    if (issue) throw new Error(`the app did not answer healthy: ${issue}`);
  }

  // -- driver -----------------------------------------------------------------------

  /** Something in the install changed: a failure from here on rolls back. */
  protected abstract changed(): boolean;
  protected abstract rollback(reason: string): Promise<void>;
  /** The run's last words once every step is done. */
  protected abstract succeeded(): Promise<void>;

  /** A failure before anything changed: the reason as the run ends `failed`. */
  protected async unchanged(reason: string): Promise<string> {
    return `${reason}. Nothing was changed.`;
  }

  /** Runs `plan` in order; on a failure, rolls back or ends `failed` when nothing changed. */
  protected async drive(plan: TunnelPlan): Promise<TunnelRun> {
    let current: TunnelStepId = plan[0]![0];
    try {
      for (const [id, fn] of plan) {
        current = id;
        this.begin(id);
        this.end(id, (await fn()) ?? 'done');
        await this.note(id);
      }
      this.end('rollback', 'skipped');
      this.run.status = 'succeeded';
      await this.succeeded();
    } catch (err) {
      const reason = err instanceof StepFailed || err instanceof ReleaseRefused ? err.message : `unexpected error: ${(err as Error).message}`;
      this.end(current, 'failed');
      this.log('error', reason);
      for (const s of this.run.steps) if (s.status === 'pending' && s.id !== 'rollback') s.status = 'skipped';
      if (this.changed()) {
        await this.rollback(reason);
      } else {
        this.end('rollback', 'skipped');
        this.run.status = 'failed';
        this.run.reason = this.scrub(await this.unchanged(reason));
      }
    }
    this.run.finishedAt = this.now().toISOString();
    await this.saveEnd();
    return this.run;
  }
}
