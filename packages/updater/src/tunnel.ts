/**
 * Turning the Cloudflare Tunnel on from Settings › Remote access, as a run
 * like a module's (modules.ts), with the same end state as
 * `install-tagave.sh enable-tunnel` (tunnelEnv.ts writes .env the same way).
 *
 * Turn on (also: replace the token, change the address):
 *
 *   preflight  role all or app, compose knows the tunnel service, a token is
 *              given or saved, the address is https with no path, Docker
 *              rootful or rootless, cloudflared pulled by digest and the
 *              digest checked. Nothing in the install has changed yet.
 *   token      the old secrets/tunnel-token kept as .tunnel-token.bak, the
 *              new one written mode 600 in a 700 folder, handed to
 *              cloudflared's user (65532) when Docker is rootful
 *   connect    .env kept as .env.bak, then only what cloudflared needs (the
 *              profile, TAGAVE_TUNNEL_URL and _USER); cloudflared recreated
 *              and its /ready asked from the app container
 *   reach      <address>/api/v1/health asked from the app container
 *   switch     the rest of enable-tunnel's .env (PUBLIC_URL and the others);
 *              the app (and the player) restarted when those changed
 *   verify     /ready and the public address once more
 *
 * The tunnel is up and reachable before the app's address changes: until
 * the switch the owner's session and address are untouched. A failure in
 * preflight ends the run as `failed`; a failure later rolls back: .env and
 * the token file as they were, cloudflared removed (it was off) or
 * recreated on the old token, the app restarted when the switch did.
 *
 * The token goes nowhere but its file: not in argv, a log line, the saved
 * run, .env or an error. Every line of this run's log has it masked.
 */
import * as nodeFs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { UpdateLogLine } from '@tagave/shared/updater';
import type { TUNNEL_DISABLE_STEPS, TUNNEL_ENABLE_STEPS, TunnelRun, TunnelStep, TunnelStepId } from '@tagave/shared/tunnel';
import { envGet, envSet, readText, writeFileAtomic } from './envFile.js';
import { ReleaseRefused, digestFor, type VerifiedRelease } from './release.js';
import { pullVerified } from './modules.js';
import type { AppProbe, CommandResult, Runner } from './runner.js';
import { mkdirKeepingOwner } from './safe-write.js';
import { redact } from './redact.js';
import { TUNNEL_ADDRESS_RE, TUNNEL_TOKEN_RE, TUNNEL_URL, normalizeTunnelAddress, tunnelConnectEnv, tunnelOnEnv, tunnelTokenFrom } from './tunnelEnv.js';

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

export interface TunnelDeps {
  installDir: string;
  docker: Runner;
  app: AppProbe;
  /** The signed manifest of the release this install runs, verified: it pins cloudflared. */
  release: VerifiedRelease;
  platform: string;
  config: TunnelConfig;
  save: (run: TunnelRun) => Promise<void>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** chown(2); tests record it instead. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
}

export interface TunnelInput {
  /** As pasted (the bare token or the dashboard's install command); null keeps the saved one. */
  token: string | null;
  /** The player's port on this computer only (TAGAVE_PLAYER_BIND=127.0.0.1). */
  playerLocalOnly: boolean;
}

// Copies of @tagave/shared's lists (the image has no runtime packages); the types keep them equal.
const ENABLE: typeof TUNNEL_ENABLE_STEPS = ['preflight', 'token', 'connect', 'reach', 'switch', 'verify', 'rollback'];
const DISABLE: typeof TUNNEL_DISABLE_STEPS = ['preflight', 'stop', 'config', 'verify', 'rollback'];

/** cloudflared's own user in its image: the token file's owner on rootful Docker. */
const CLOUDFLARED_UID = 65532;
const TOKEN_FILE = 'secrets/tunnel-token';
const TOKEN_BAK = 'secrets/.tunnel-token.bak';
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
        preflight: 'Check the install',
        stop: 'Stop cloudflared',
        config: "Switch tagave's address and restart",
        verify: 'Check the app',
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
  };
}

class StepFailed extends Error {}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function tail(text: string, lines = 6): string {
  return text.trim().split('\n').slice(-lines).join(' | ');
}

function hasProfile(env: string, profile: string): boolean {
  return (envGet(env, 'COMPOSE_PROFILES') ?? '').split(',').map((p) => p.trim()).includes(profile);
}

/** The settings the app (and player) read that the switch may change: a restart only when one did. */
const APP_KEYS = ['PUBLIC_URL', 'ALLOWED_ORIGINS', 'ALLOW_INSECURE_HTTP', 'TAGAVE_PLAYER_BIND', 'TAGAVE_TUNNEL_URL'] as const;

/** Writes `content` through a temp file in the same folder, mode 600, then renames it over `path`. */
async function writePrivate(path: string, content: string): Promise<void> {
  const tmp = join(dirname(path), `.tunnel-token.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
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
  } catch (err) {
    await nodeFs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export class TunnelOperation {
  readonly run: TunnelRun;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly chown: (path: string, uid: number, gid: number) => Promise<void>;
  private readonly envPath: string;
  private readonly tokenPath: string;
  /** The token, extracted from what was pasted; null keeps the saved file. */
  private readonly token: string | null;
  /** Tokens masked in everything this run writes down: the new one and the saved one. */
  private readonly secrets: string[] = [];
  private originalEnv: string | null = null;
  private rootless = false;
  private wasOn = false;
  /** The token file before this run: its owner and mode, or null when there was none. */
  private oldToken: { uid: number; gid: number; mode: number } | null = null;
  // what this run changed, for the roll back
  private changed = false;
  private tokenWritten = false;
  private tokenChowned = false;
  private envWritten = false;
  private tunnelStarted = false;
  private appRestarted: string[] = [];
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly deps: TunnelDeps, run: TunnelRun, private readonly input: TunnelInput) {
    this.run = run;
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? realSleep;
    this.chown = deps.chown ?? nodeFs.chown;
    this.envPath = join(deps.installDir, '.env');
    this.tokenPath = join(deps.installDir, TOKEN_FILE);
    this.token = input.token === null ? null : tunnelTokenFrom(input.token);
    this.mask(this.token);
  }

  // -- bookkeeping ---------------------------------------------------------------

  /** Masks `value` from now on, when it looks like a token (a short wrong paste would garble every message). */
  private mask(value: string | null): void {
    if (value && TUNNEL_TOKEN_RE.test(value) && !this.secrets.includes(value)) this.secrets.push(value);
  }

  /** redact(), plus this run's tokens wherever they show up literally. */
  private scrub(text: string): string {
    let masked = text;
    for (const t of this.secrets) masked = masked.split(t).join('***');
    return redact(masked);
  }

  private persist(): Promise<void> {
    const snapshot = structuredClone(this.run);
    this.saving = this.saving.then(() => this.deps.save(snapshot)).catch(() => undefined);
    return this.saving;
  }

  private log(level: UpdateLogLine['level'], message: string): void {
    this.run.log.push({ at: this.now().toISOString(), level, message: this.scrub(message) });
    if (this.run.log.length > MAX_LOG_LINES) this.run.log.splice(0, this.run.log.length - MAX_LOG_LINES);
    void this.persist();
  }

  private step(id: TunnelStepId): TunnelStep {
    return this.run.steps.find((s) => s.id === id)!;
  }

  private begin(id: TunnelStepId): void {
    const s = this.step(id);
    s.status = 'running';
    s.startedAt = this.now().toISOString();
    this.log('info', s.label);
  }

  private end(id: TunnelStepId, status: 'done' | 'failed' | 'skipped'): void {
    const s = this.step(id);
    s.status = status;
    s.finishedAt = this.now().toISOString();
    void this.persist();
  }

  private fail(message: string): never {
    throw new StepFailed(message);
  }

  private async docker(args: string[], opts: { timeoutMs?: number; quiet?: boolean } = {}): Promise<CommandResult> {
    if (!opts.quiet) this.log('info', `$ docker ${args.join(' ')}`);
    const res = await this.deps.docker(args, { timeoutMs: opts.timeoutMs ?? this.deps.config.commandTimeoutMs });
    if (res.code !== 0 && !opts.quiet) this.log('warn', `exit ${res.code}: ${tail(res.stderr || res.stdout)}`);
    return res;
  }

  /** docker compose with the tunnel profile on, so the tunnel service is known whatever .env says. */
  private compose(args: string[], opts: { timeoutMs?: number; quiet?: boolean } = {}): Promise<CommandResult> {
    return this.docker(['compose', '--profile', 'tunnel', ...args], opts);
  }

  // -- probes and waiting ----------------------------------------------------------

  /** null when `url` answers 2xx, asked from the app container (tunnel_probe in install-tagave.sh). */
  private async probe(url: string): Promise<string | null> {
    const res = await this.docker(['compose', 'exec', '-T', '-e', `TAGAVE_PROBE_URL=${url}`, 'app', 'node', '-e', PROBE_SCRIPT], { quiet: true, timeoutMs: 30_000 });
    return res.code === 0 ? null : `${url} does not answer yet`;
  }

  private async waitFor(check: () => Promise<string | null>, timeoutMs: number): Promise<string | null> {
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
      await this.sleep(this.deps.config.pollMs);
    }
  }

  private async appHealthy(): Promise<string | null> {
    const h = await this.deps.app.health();
    return h.ok ? null : h.detail;
  }

  /** `docker compose up -d` for the app (and the player when it is on), then the app healthy. */
  private async restartApp(env: string): Promise<void> {
    const services = hasProfile(env, 'player') ? ['app', 'player'] : ['app'];
    this.appRestarted = services;
    const up = await this.docker(['compose', 'up', '-d', ...services]);
    if (up.code !== 0) throw new StepFailed(`docker compose could not restart ${services.join(', ')}: ${tail(up.stderr, 3)}`);
    const issue = await this.waitFor(() => this.appHealthy(), this.deps.config.healthTimeoutMs);
    if (issue) throw new StepFailed(`the app did not answer healthy after the restart: ${issue}`);
  }

  private tunnelUser(): string {
    return this.rootless ? '0:0' : '';
  }

  /** Pins cloudflared to the digest just pulled and checked, when compose reads a pin for it. */
  private pinned(env: string): string {
    const img = this.deps.release.manifest.images['tunnel'];
    return img?.env ? envSet(env, img.env, digestFor(this.deps.release.manifest, 'tunnel', this.deps.platform)) : env;
  }

  // -- turn on -----------------------------------------------------------------------

  private async preflight(): Promise<void> {
    const env = await readText(this.envPath);
    if (env === null) this.fail(`there is no .env in ${this.deps.installDir}`);
    this.originalEnv = env;
    this.wasOn = hasProfile(env, 'tunnel');
    const role = envGet(env, 'TAGAVE_ROLE') || 'all';
    if (role !== 'all' && role !== 'app') this.fail('this computer runs only the file worker; turn the tunnel on on the app computer');
    if (!TUNNEL_ADDRESS_RE.test(this.run.publicUrl)) this.fail('the address must be https with no path, like https://music.example.com');

    const svc = await this.compose(['config', '--services'], { quiet: true, timeoutMs: 60_000 });
    if (svc.code !== 0) this.fail(`docker compose cannot read the configuration: ${tail(svc.stderr)}`);
    if (!svc.stdout.split('\n').map((s) => s.trim()).includes('tunnel')) {
      this.fail('the compose files here have no tunnel service (they come from an older release); update tagave first');
    }

    const info = await this.docker(['info', '--format', '{{range .SecurityOptions}}{{.}} {{end}}'], { quiet: true, timeoutMs: 30_000 });
    this.rootless = info.code === 0 && ` ${info.stdout} `.includes('name=rootless');
    this.log('info', this.rootless ? 'Docker runs rootless: cloudflared runs as 0:0, which is the Docker user' : "Docker runs as root: the token file goes to cloudflared's user (65532)");

    const saved = await nodeFs.stat(this.tokenPath).catch(() => null);
    this.oldToken = saved ? { uid: saved.uid, gid: saved.gid, mode: saved.mode & 0o7777 } : null;
    if (saved) this.mask((await nodeFs.readFile(this.tokenPath, 'utf8').catch(() => '')).trim());
    if (this.token === null) {
      if (!saved || saved.size === 0) this.fail('No token saved: paste the token');
      const me = typeof process.getuid === 'function' ? process.getuid() : 0;
      if (this.rootless && saved.uid !== me) this.fail(`Docker runs rootless, and ${TOKEN_FILE} belongs to another user, so cloudflared could not read it: paste the token again`);
    } else if (!TUNNEL_TOKEN_RE.test(this.token)) {
      this.fail('that does not look like a tunnel token. Copy it again from the Cloudflare dashboard');
    }

    await pullVerified(this.deps.docker, this.deps.release.manifest, 'tunnel', this.deps.platform, (l, m) => this.log(l, m), this.deps.config.commandTimeoutMs);
  }

  /** 'skipped' when the saved token is kept as it is. */
  private async saveToken(): Promise<'done' | 'skipped'> {
    this.changed = true;
    if (this.token === null) {
      // Kept, but on rootful Docker it must be cloudflared's (enable-tunnel as root chowns it too).
      if (this.rootless || (this.oldToken!.uid === CLOUDFLARED_UID && this.oldToken!.gid === CLOUDFLARED_UID)) {
        this.log('info', `${TOKEN_FILE} is kept`);
        return 'skipped';
      }
      this.tokenChowned = true;
      await this.chown(this.tokenPath, CLOUDFLARED_UID, CLOUDFLARED_UID);
      this.log('info', `${TOKEN_FILE} is kept, handed to cloudflared's user (65532)`);
      return 'done';
    }
    const folder = dirname(this.tokenPath);
    await mkdirKeepingOwner(folder, 0o700);
    await nodeFs.chmod(folder, 0o700);
    if (this.oldToken) {
      await writePrivate(join(this.deps.installDir, TOKEN_BAK), await nodeFs.readFile(this.tokenPath, 'utf8'));
      this.log('info', `the old token kept as ${TOKEN_BAK}`);
    }
    this.tokenWritten = true;
    await writePrivate(this.tokenPath, `${this.token}\n`);
    if (!this.rootless) await this.chown(this.tokenPath, CLOUDFLARED_UID, CLOUDFLARED_UID);
    this.log('info', `${TOKEN_FILE} written (mode 600${this.rootless ? '' : ", cloudflared's user"})`);
    return 'done';
  }

  private async connect(): Promise<void> {
    this.changed = true;
    // The only .env write that keeps a backup: .env.bak is .env as it was before this run.
    this.envWritten = true;
    await writeFileAtomic(this.envPath, this.pinned(tunnelConnectEnv(this.originalEnv!, this.tunnelUser())));
    this.log('info', `COMPOSE_PROFILES, TAGAVE_TUNNEL_URL and TAGAVE_TUNNEL_USER in .env (old file kept as .env.bak)`);
    this.tunnelStarted = true;
    const up = await this.compose(['up', '-d', '--no-deps', '--force-recreate', 'tunnel']);
    if (up.code !== 0) this.fail(`docker compose could not start cloudflared: ${tail(up.stderr, 3)}`);
    const issue = await this.waitFor(() => this.probe(`${TUNNEL_URL}/ready`), this.deps.config.readyTimeoutMs);
    if (issue) {
      const logs = await this.compose(['logs', '--no-color', '--tail', '20', 'tunnel'], { quiet: true, timeoutMs: 30_000 });
      const text = this.scrub(tail(`${logs.stdout}\n${logs.stderr}`, 20));
      this.fail(`cloudflared did not connect to Cloudflare: a wrong token, or outbound connections blocked${text ? `. Its log: ${text}` : ''}`);
    }
    this.log('info', 'cloudflared is connected to Cloudflare');
  }

  private async reach(): Promise<void> {
    const url = this.run.publicUrl;
    const issue = await this.waitFor(() => this.probe(`${url}/api/v1/health`), this.deps.config.reachTimeoutMs);
    if (issue) this.fail(`${url} does not answer through the tunnel. Check its route: hostname ${url.replace(/^https:\/\//, '')}, Service URL http://app:3000`);
    this.log('info', `${url} answers through the tunnel`);
  }

  private async switchAddress(): Promise<void> {
    const before = this.originalEnv!;
    // From the .env before this run, so it reads exactly as enable-tunnel's (tunnelEnv.ts).
    const next = this.pinned(tunnelOnEnv(before, { publicUrl: this.run.publicUrl, tunnelUser: this.tunnelUser(), playerLocalOnly: this.input.playerLocalOnly }));
    await writeFileAtomic(this.envPath, next, false);
    this.log('info', `PUBLIC_URL=${envGet(next, 'PUBLIC_URL')}, ALLOWED_ORIGINS=${envGet(next, 'ALLOWED_ORIGINS')}, TAGAVE_PLAYER_BIND=${envGet(next, 'TAGAVE_PLAYER_BIND')}, ALLOW_INSECURE_HTTP=false in .env`);
    if (APP_KEYS.every((k) => envGet(before, k) === envGet(next, k))) {
      this.log('info', "tagave's address and settings are unchanged: no restart");
      return;
    }
    await this.restartApp(next);
    this.log('info', `tagave answers healthy at ${this.run.publicUrl}`);
  }

  private async verify(): Promise<void> {
    if (await this.probe(`${TUNNEL_URL}/ready`)) this.fail('cloudflared lost its connection to Cloudflare');
    const url = this.run.publicUrl;
    if (await this.probe(`${url}/api/v1/health`)) this.fail(`${url} stopped answering through the tunnel`);
    this.log('info', `the tunnel is connected and tagave answers at ${url}`);
  }

  // -- roll back ---------------------------------------------------------------------

  private async restoreToken(): Promise<void> {
    const old = this.oldToken;
    if (this.tokenWritten) {
      if (old) {
        const text = await nodeFs.readFile(join(this.deps.installDir, TOKEN_BAK), 'utf8');
        await writePrivate(this.tokenPath, text);
        await nodeFs.chmod(this.tokenPath, old.mode);
        await this.chown(this.tokenPath, old.uid, old.gid);
        this.log('info', `put back ${TOKEN_FILE} from ${TOKEN_BAK}`);
        await this.dropTokenBackup();
      } else {
        await nodeFs.unlink(this.tokenPath).catch(() => undefined);
        this.log('info', `removed the new ${TOKEN_FILE}`);
      }
    } else if (this.tokenChowned && old) {
      await this.chown(this.tokenPath, old.uid, old.gid);
    }
  }

  /** The old token lives on only in secrets/tunnel-token: its backup goes once the run is settled. */
  private async dropTokenBackup(): Promise<void> {
    try {
      await nodeFs.unlink(join(this.deps.installDir, TOKEN_BAK));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', `could not delete ${TOKEN_BAK}; delete it by hand: ${(err as Error).message}`);
    }
  }

  private async rollback(reason: string): Promise<void> {
    this.begin('rollback');
    try {
      if (this.envWritten) {
        // From memory, not .env.bak: a failed backup write can leave an older .env.bak there.
        await writeFileAtomic(this.envPath, this.originalEnv!, false);
        this.log('info', 'put back .env as it was');
      }
      await this.restoreToken();
      if (this.tunnelStarted) {
        const res = this.wasOn
          ? await this.compose(['up', '-d', '--no-deps', '--force-recreate', 'tunnel'])
          : await this.compose(['rm', '--stop', '--force', 'tunnel']);
        if (res.code !== 0) throw new Error(`docker compose could not ${this.wasOn ? 'recreate cloudflared on the old token' : 'remove cloudflared'} (${tail(res.stderr, 3)})`);
      }
      if (this.appRestarted.length) {
        const up = await this.docker(['compose', 'up', '-d', ...this.appRestarted]);
        if (up.code !== 0) throw new Error(`docker compose could not restart ${this.appRestarted.join(', ')}: ${tail(up.stderr, 3)}`);
        const issue = await this.waitFor(() => this.appHealthy(), this.deps.config.healthTimeoutMs);
        if (issue) throw new Error(`the app did not answer healthy: ${issue}`);
      }
      this.end('rollback', 'done');
      this.run.status = 'rolled_back';
      this.run.reason = this.scrub(reason);
      this.log('warn', `rolled back: the tunnel is ${this.wasOn ? 'on' : 'off'} as before`);
    } catch (err) {
      const message = (err as Error).message;
      this.end('rollback', 'failed');
      this.run.status = 'rollback_failed';
      this.run.reason = this.scrub(`${reason}. The roll back did not finish: ${message}. In the install folder, run ./install-tagave.sh disable-tunnel`);
      this.log('error', `roll back failed: ${message}`);
    }
  }

  // -- driver -----------------------------------------------------------------------

  async execute(): Promise<TunnelRun> {
    if (this.run.action !== 'enable') throw new Error('turning the tunnel off is not part of this run');
    const plan: Array<[TunnelStepId, () => Promise<'done' | 'skipped' | void>]> = [
      ['preflight', () => this.preflight()],
      ['token', () => this.saveToken()],
      ['connect', () => this.connect()],
      ['reach', () => this.reach()],
      ['switch', () => this.switchAddress()],
      ['verify', () => this.verify()],
    ];
    let current: TunnelStepId = 'preflight';
    try {
      for (const [id, fn] of plan) {
        current = id;
        this.begin(id);
        this.end(id, (await fn()) ?? 'done');
      }
      this.end('rollback', 'skipped');
      await this.dropTokenBackup();
      this.run.status = 'succeeded';
      this.log('info', `the tunnel is on: tagave answers at ${this.run.publicUrl}`);
    } catch (err) {
      const reason = err instanceof StepFailed || err instanceof ReleaseRefused ? err.message : `unexpected error: ${(err as Error).message}`;
      this.end(current, 'failed');
      this.log('error', reason);
      for (const s of this.run.steps) if (s.status === 'pending' && s.id !== 'rollback') s.status = 'skipped';
      if (this.changed) {
        await this.rollback(reason);
      } else {
        this.end('rollback', 'skipped');
        this.run.status = 'failed';
        this.run.reason = this.scrub(`${reason}. Nothing was changed.`);
      }
    }
    this.run.finishedAt = this.now().toISOString();
    await this.persist();
    return this.run;
  }
}
