/**
 * Music folder self-heal. 2026-11 a host rebooted and the NFS share behind
 * MUSIC_DIR (in the host's /etc/fstab) timed out at boot: the containers
 * ran on an empty bind for hours. The scan guard (LIB-5) refused to mark
 * anything missing, and now the updater mounts it again.
 *
 * Every minute it asks the app (signed) whether the music looks unmounted:
 * the latest scan of a root was stopped by the LIB-5 guard, the same answer
 * the owner's notice reads (db › musicFolder.ts). If so, at most once per
 * 10 minutes, longer after failures in a row, it runs a short-lived helper
 * from its own image (busybox nsenter; nothing is pulled) with
 * --privileged --pid=host that enters the host's namespaces and:
 *
 *   1. systemd-escape -p --suffix=mount <MUSIC_DIR>  the mount unit (no systemd: stop)
 *   2. systemctl show --property=SourcePath --value <unit>   it must come from /etc/fstab (else stop)
 *   3. systemctl start <unit>
 *   4. mountpoint -q <MUSIC_DIR>, and something in it
 *   5. in the direct layout, restarts only this install's containers that
 *      bind MUSIC_DIR (worker-files, app, player), found by the compose
 *      project label; in the parent layout (TAGAVE_MUSIC_BIND_SOURCE in .env,
 *      the folder above MUSIC_DIR bound with rslave) it restarts nothing,
 *      because the mount propagates into the running parts
 *
 * Before any of that it reads the host mount table (music-probe.ts, which
 * never touches MUSIC_DIR). A network share whose server does not answer,
 * or whose answer is not known, ends the attempt as `server_silent`: on a dead hard NFS mount
 * `mountpoint` and `find` would hang in the kernel. A network share already
 * mounted on MUSIC_DIR that answers skips steps 1 to 4 (and so, in the parent
 * layout, does nothing but report `mounted`). A silent share does
 * not count as a failure (the wait does not grow) and is reported once, when the
 * reason changes, so days of silence add one audit entry.
 *
 * Every argv is fixed; MUSIC_DIR comes only from the install's .env (what
 * compose binds), never from the database or a request. It never unmounts,
 * edits fstab, or touches another path or container. Each attempt is
 * reported to the app (an audit entry; a fixed reason code, never host
 * text). TAGAVE_MUSIC_SELF_HEAL=0 in .env turns it off.
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { posix } from 'node:path';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { envGet } from './envFile.js';
import type { MusicProber } from './music-probe.js';
import type { Runner } from './runner.js';
import { signRequest } from './token.js';

/**
 * Why an attempt ended. The same list as MUSIC_HEAL_REASONS in
 * packages/db/src/musicFolder.ts (the updater does not depend on
 * @tagave/db): change both together.
 */
export const HEAL_REASONS = ['mounted', 'no_systemd', 'not_in_fstab', 'mount_failed', 'still_empty', 'restart_failed', 'docker_failed', 'server_silent'] as const;
export type HealReason = (typeof HEAL_REASONS)[number];
/** How a remount ended: an attempt's reason, or `off` / `busy` when none ran (neither is recorded nor reported). */
export type RemountResult = HealReason | 'off' | 'busy';
export type HealReport = { phase: 'start' } | { phase: 'done'; ok: boolean; reason: HealReason };

/** The services of tagave's own that may bind the music; any other container is never touched. */
export const MUSIC_SERVICES = ['worker-files', 'app', 'player'] as const;
export const HELPER_NAME = 'tagave-music-heal';
export const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';
export const COMPOSE_SERVICE_LABEL = 'com.docker.compose.service';

export interface HealConfig {
  /** how often the app is asked */
  checkMs: number;
  /** the least time between two attempts */
  minGapMs: number;
  /** the most, after failures in a row */
  maxGapMs: number;
}

export const DEFAULT_HEAL_CONFIG: HealConfig = { checkMs: 60_000, minGapMs: 10 * 60_000, maxGapMs: 6 * 60 * 60_000 };

/** A key of the install's .env, only as a plain absolute path other than `/`. */
function cleanPathOf(envText: string, key: string): string | null {
  const raw = envGet(envText, key);
  if (!raw || !raw.startsWith('/') || raw === '/' || /[\0-\x1f\x7f]/.test(raw)) return null;
  const normal = posix.normalize(raw).replace(/\/+$/, '');
  return normal === raw.replace(/\/+$/, '') && normal !== '' && normal !== '/' ? normal : null;
}

/** MUSIC_DIR from the install's .env, only as a plain absolute path (what compose binds). */
export function musicDirOf(envText: string): string | null {
  return cleanPathOf(envText, 'MUSIC_DIR');
}

/**
 * TAGAVE_MUSIC_BIND_SOURCE from the install's .env, the same way: the folder
 * above MUSIC_DIR that compose binds in the parent layout. Null in the direct
 * layout.
 */
export function musicBindSourceOf(envText: string): string | null {
  return cleanPathOf(envText, 'TAGAVE_MUSIC_BIND_SOURCE');
}

/** On unless TAGAVE_MUSIC_SELF_HEAL is 0, false, off or no. */
export function selfHealOn(envText: string): boolean {
  const v = envGet(envText, 'TAGAVE_MUSIC_SELF_HEAL')?.trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/** Wait after an attempt: the minimum, doubled for each failure in a row, capped. */
export function gapAfter(failures: number, cfg: Pick<HealConfig, 'minGapMs' | 'maxGapMs'>): number {
  return Math.min(cfg.minGapMs * 2 ** Math.max(0, failures - 1), cfg.maxGapMs);
}

export type HealDecision = { go: true } | { go: false; why: 'off' | 'no_music_dir' | 'not_unmounted' | 'unknown' | 'busy' | 'waiting' };

export function healDecision(input: {
  on: boolean;
  musicDir: string | null;
  /** from the app; null when it did not answer */
  unmounted: boolean | null;
  /** an update or a module run is moving containers */
  busy: boolean;
  now: number;
  last: { at: number; failures: number } | null;
  cfg: Pick<HealConfig, 'minGapMs' | 'maxGapMs'>;
}): HealDecision {
  if (!input.on) return { go: false, why: 'off' };
  if (!input.musicDir) return { go: false, why: 'no_music_dir' };
  if (input.unmounted === null) return { go: false, why: 'unknown' };
  if (!input.unmounted) return { go: false, why: 'not_unmounted' };
  if (input.busy) return { go: false, why: 'busy' };
  if (input.last && input.now - input.last.at < gapAfter(input.last.failures, input.cfg)) return { go: false, why: 'waiting' };
  return { go: true };
}

/** `docker run` of the helper: its own image, nsenter into PID 1's namespaces, one fixed command. */
export function helperArgs(
  image: string,
  command: readonly string[],
  name = `${HELPER_NAME}-${randomBytes(4).toString('hex')}`,
): string[] {
  return ['run', '--rm', '--privileged', '--pid=host', '--name', name, '--entrypoint', 'nsenter', image, '-t', '1', '-m', '-u', '-n', '-i', '--', ...command];
}

/** The commands the helper runs on the host, each a fixed argv around MUSIC_DIR or its unit. */
export const hostCommand = {
  escape: (dir: string) => ['systemd-escape', '-p', '--suffix=mount', dir],
  source: (unit: string) => ['systemctl', 'show', '--property=SourcePath', '--value', unit],
  start: (unit: string) => ['systemctl', 'start', unit],
  mounted: (dir: string) => ['mountpoint', '-q', dir],
  firstEntry: (dir: string) => ['find', dir, '-mindepth', '1', '-maxdepth', '1', '-print', '-quit'],
};

const UNIT_RE = /^[A-Za-z0-9:_.\\-]+\.mount$/;

/** What the app is asked and told. */
export interface MusicApp {
  unmounted(): Promise<boolean | null>;
  report(r: HealReport): Promise<void>;
}

export function httpMusicApp(baseUrl: string, appSecret: string): MusicApp {
  const base = baseUrl.replace(/\/$/, '');
  return {
    async unmounted() {
      const path = '/api/v1/internal/updater/music';
      try {
        const res = await fetch(`${base}${path}`, { headers: signRequest(appSecret, 'GET', path), signal: AbortSignal.timeout(5000) });
        if (!res.ok) return null;
        const body = (await res.json()) as { unmounted?: unknown };
        return typeof body.unmounted === 'boolean' ? body.unmounted : null;
      } catch {
        return null;
      }
    },
    async report(r) {
      const path = '/api/v1/internal/updater/music-heal';
      const text = JSON.stringify(r);
      try {
        await fetch(`${base}${path}`, { method: 'POST', headers: { ...signRequest(appSecret, 'POST', path, text), 'content-type': 'application/json' }, body: text, signal: AbortSignal.timeout(5000) });
      } catch {
        /* the next attempt reports again */
      }
    },
  };
}

export interface HealerDeps {
  installDir: string;
  docker: Runner;
  app: MusicApp;
  busy: () => boolean;
  /**
   * An update or a module run moves containers (never a repair: a repair
   * calls remount). While true, remount answers `busy`. Absent means never.
   */
  updating?: () => boolean;
  now?: () => number;
  /** this container's id (its hostname by default) */
  self?: string;
  config?: Partial<HealConfig>;
  log?: (msg: Record<string, unknown>) => void;
  /** reads the music mount and whether its server answers; null or absent skips the check */
  music?: MusicProber | null;
  /**
   * The cross-process lock (repair-lock.ts) a tick's attempt holds: its
   * release, or null while another process repairs or heals (the tick then
   * skips, and nothing is recorded). Absent: no lock. A remount never takes
   * it: the repair that asks for it holds it already.
   */
  lockParts?: () => Promise<(() => Promise<void>) | null>;
}

export class MusicHealer {
  private last: { at: number; failures: number; reason: HealReason } | null = null;
  /** the tail of the queue: every attempt, a tick's or a remount's, runs after the one before */
  private lock: Promise<void> = Promise.resolve();
  /** an attempt runs or waits for its turn */
  private locked = false;
  /** an attempt runs: from a go (a tick's decision, or a remount past its checks) until it is recorded */
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly cfg: HealConfig;
  private readonly now: () => number;

  constructor(private readonly deps: HealerDeps) {
    this.cfg = { ...DEFAULT_HEAL_CONFIG, ...deps.config };
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.cfg.checkMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** True only while an attempt runs (a tick that reads and decides no never sets it): no repair or update may start then. */
  attempting(): boolean {
    return this.running;
  }

  /** Resolves when no attempt runs or waits for the lock (the lock's tail now). */
  settled(): Promise<void> {
    return this.lock;
  }

  /** One check; an attempt when the decision says so. Returns how the attempt ended, or null. Skips while the lock is held. */
  async tick(): Promise<HealReason | null> {
    if (this.locked) return null;
    return this.withLock(async () => {
      const env = await this.readEnv();
      const musicDir = musicDirOf(env);
      const on = selfHealOn(env);
      const unmounted = on && musicDir ? await this.deps.app.unmounted() : false;
      const decide = () => healDecision({ on, musicDir, unmounted, busy: this.deps.busy(), now: this.now(), last: this.last, cfg: this.cfg });
      if (!decide().go) return null;
      // Another process (the installer's repair) may move the same parts: one at a time.
      const release = this.deps.lockParts ? await this.deps.lockParts() : async () => undefined;
      if (!release) return null;
      try {
        // Decided again after that await, and no await from busy() to
        // `running`: a start's claim (set after its last await, server.ts) and
        // this go are each one step, so exactly one wins.
        if (!decide().go) return null;
        const project = envGet(env, 'COMPOSE_PROJECT_NAME') || 'tagave';
        return await this.attemptRecorded(musicDir!, project, musicBindSourceOf(env));
      } finally {
        await release().catch(() => undefined);
      }
    });
  }

  /**
   * One attempt for `dir`, under the lock: waits for a running tick or
   * remount, then runs. `off` when TAGAVE_MUSIC_SELF_HEAL is off and `busy`
   * while an update or module run moves containers: nothing runs, nothing
   * is recorded or reported.
   */
  async remount(dir: string, project: string): Promise<RemountResult> {
    return this.withLock(async (): Promise<RemountResult> => {
      const env = await this.readEnv();
      if (!selfHealOn(env)) return 'off';
      if (this.deps.updating?.()) return 'busy';
      return this.attemptRecorded(dir, project, musicBindSourceOf(env));
    });
  }

  /** One attempt and its record, with `running` set throughout; the caller sets nothing in between. */
  private async attemptRecorded(dir: string, project: string, bindSource: string | null): Promise<HealReason> {
    this.running = true;
    try {
      return await this.record(await this.attempt(dir, project, bindSource));
    } finally {
      this.running = false;
    }
  }

  /** The install's .env; empty when it cannot be read. */
  private readEnv(): Promise<string> {
    return readFile(join(this.deps.installDir, '.env'), 'utf8').catch(() => '');
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.lock;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    this.lock = mine;
    this.locked = true;
    await before;
    try {
      return await fn();
    } finally {
      if (this.lock === mine) this.locked = false;
      release();
    }
  }

  /**
   * Keeps how an attempt ended and tells the app. `server_silent` is not a
   * failure (the next try is not pushed back) and is told only when the
   * reason before was another one.
   */
  private async record(reason: HealReason): Promise<HealReason> {
    const ok = reason === 'mounted';
    const before = this.last;
    const failures = reason === 'server_silent' ? (before?.failures ?? 0) : ok ? 0 : (before?.failures ?? 0) + 1;
    this.last = { at: this.now(), failures, reason };
    if (reason === 'server_silent' && before?.reason === 'server_silent') return reason;
    await this.deps.app.report({ phase: 'done', ok, reason });
    this.deps.log?.({ msg: 'music folder self-heal', ok, reason });
    return reason;
  }

  private async host(image: string, command: readonly string[]) {
    return this.deps.docker(helperArgs(image, command), { timeoutMs: 120_000 });
  }

  /** `bindSource`: TAGAVE_MUSIC_BIND_SOURCE (the parent layout), or null (the direct layout). */
  private async attempt(dir: string, project: string, bindSource: string | null): Promise<HealReason> {
    const d = this.deps.docker;
    const reading = this.deps.music ? await this.deps.music.read({ parts: [], appUnmounted: true }).catch(() => null) : null;
    const network = reading?.mount.kind === 'network';
    // Nothing below may touch MUSIC_DIR unless its server answers: a hard mount would hang.
    if (network && reading.answer !== 'answers') return 'server_silent';
    if (network && reading.mount.mountPoint === dir) {
      await this.deps.app.report({ phase: 'start' });
      return this.restart(project, dir, bindSource);
    }

    const image = await selfImage(d, this.deps.self ?? hostname());
    if (!image) return 'docker_failed';

    const escaped = await this.host(image, hostCommand.escape(dir));
    const unit = escaped.stdout.trim();
    if (escaped.code !== 0 || !UNIT_RE.test(unit)) return 'no_systemd';
    const source = await this.host(image, hostCommand.source(unit));
    if (source.code !== 0) return 'no_systemd';
    if (source.stdout.trim() !== '/etc/fstab') return 'not_in_fstab';

    await this.deps.app.report({ phase: 'start' });
    if ((await this.host(image, hostCommand.start(unit))).code !== 0) return 'mount_failed';
    if ((await this.host(image, hostCommand.mounted(dir))).code !== 0) return 'mount_failed';
    const first = await this.host(image, hostCommand.firstEntry(dir));
    if (first.code !== 0 || first.stdout.trim() === '') return 'still_empty';

    return this.restart(project, dir, bindSource);
  }

  /**
   * Restarts this install's music containers, so they pick the mount up. In
   * the parent layout nothing restarts: the parts bind the folder above
   * MUSIC_DIR with rslave, so the new mount propagates into them as they run.
   */
  private async restart(project: string, dir: string, bindSource: string | null): Promise<HealReason> {
    if (bindSource) return 'mounted';
    const d = this.deps.docker;
    const targets = await musicContainers(d, project, dir);
    if (targets === null) return 'restart_failed';
    if (targets.length > 0 && (await d(['restart', ...targets], { timeoutMs: 180_000 })).code !== 0) return 'restart_failed';
    return 'mounted';
  }
}

/** The image id this container runs (`sha256:` and 64 hex), what every helper runs from; null when Docker did not say. */
export async function selfImage(docker: Runner, self: string): Promise<string | null> {
  const me = await docker(['inspect', '--format', '{{.Image}}', self], { timeoutMs: 30_000 });
  const image = me.stdout.trim();
  return me.code === 0 && /^sha256:[0-9a-f]{64}$/.test(image) ? image : null;
}

/**
 * This install's containers (the compose project label) of the music
 * services that bind MUSIC_DIR, or `bindSource` (TAGAVE_MUSIC_BIND_SOURCE,
 * the folder above it in the parent layout) when given: what a restart picks
 * the mount up in. Null when Docker did not answer. No caller passes
 * `bindSource` today: the parent layout returns before any restart.
 */
export async function musicContainers(docker: Runner, project: string, dir: string, bindSource?: string | null): Promise<string[] | null> {
  const parent = bindSource?.replace(/\/+$/, '');
  const wanted = parent ? [dir, parent] : [dir];
  const ps = await docker(['ps', '-q', '--no-trunc', '--filter', `label=${COMPOSE_PROJECT_LABEL}=${project}`], { timeoutMs: 30_000 });
  if (ps.code !== 0) return null;
  const ids = ps.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) return [];
  const format = `{{.Id}}\t{{index .Config.Labels "${COMPOSE_SERVICE_LABEL}"}}\t{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}\x1f{{end}}{{end}}`;
  const inspect = await docker(['inspect', '--format', format, ...ids], { timeoutMs: 30_000 });
  if (inspect.code !== 0) return null;
  const out: string[] = [];
  for (const line of inspect.stdout.split('\n')) {
    const [id, service, mounts] = line.split('\t');
    if (!id || !service || !(MUSIC_SERVICES as readonly string[]).includes(service)) continue;
    const sources = (mounts ?? '').split('\x1f').map((s) => s.replace(/\/+$/, ''));
    if (sources.some((s) => wanted.includes(s))) out.push(id);
  }
  return out;
}
