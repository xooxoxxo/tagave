/**
 * Turning the Cloudflare Tunnel on from Settings › Remote access, as a run
 * like a module's (modules.ts), with the same end state as
 * `install-tagave.sh enable-tunnel` (tunnelEnv.ts writes .env the same way).
 *
 * Turn on (also: replace the token, change the address):
 *
 *   preflight  role all or app, the address https with no path, a token
 *              given or saved, Docker rootful or rootless, compose's tunnel
 *              service running the image the release pins (compose config,
 *              read with the pin this run writes), cloudflared pulled by
 *              digest and the digest checked. Nothing in the install has
 *              changed yet.
 *   token      a pasted token written to secrets/.tunnel-token.new, mode 600
 *              in a 700 folder, handed to cloudflared's user (65532) when
 *              Docker is rootful; secrets/tunnel-token not touched yet
 *   connect    a pasted token proved first: a second connector,
 *              <project>-tunnel-check, runs on the .new file next to the
 *              one already serving, and its /ready is asked from the app
 *              container. If it never connects, it and the .new file go and
 *              the run ends `failed`: nothing changed. Otherwise it goes,
 *              the old token file becomes .tunnel-token.bak and the .new one
 *              secrets/tunnel-token. While cloudflared runs, a saved token is
 *              proved the same way, on a copy in the .new file and with no
 *              swap. Then .env kept as .env.bak, only what
 *              cloudflared needs written (the profile, TAGAVE_TUNNEL_URL and
 *              _USER), cloudflared recreated and its /ready asked
 *   reach      <address>/api/v1/tunnel/proof asked from the app container
 *              with a fresh nonce; only this install's HMAC of it passes
 *              (another tagave, a Cloudflare Access page or a redirect fail)
 *   switch     the rest of enable-tunnel's .env (PUBLIC_URL and the others);
 *              the app (and the player) restarted when those changed
 *   verify     /ready and the public address's proof once more
 *
 * The tunnel is up and reachable before the app's address changes: until
 * the switch the owner's session and address are untouched. A failure in
 * preflight, or before the new token replaced the old one, ends the run as
 * `failed`; a failure later rolls back: .env as it was, the app restarted
 * when the switch did. A replaced token is not put back when cloudflared ran
 * before: Cloudflare may already refuse the old one, so the new token and the
 * cloudflared running on it stay, with the TAGAVE_TUNNEL_USER that can read
 * it. For the same reason a cloudflared the run never began to replace is not
 * recreated: it still serves on the old one. So while cloudflared runs, preflight asks it which tunnel it serves and
 * refuses a token, pasted or saved, of another one, or any token when it does
 * not say and is not between two restarts (refuseOtherTunnel). When cloudflared did not run before (off, or
 * stopped by the owner), it is removed and the token file is as it was (none,
 * or the saved one).
 *
 * The check connector carries CHECK_LABEL with the compose project. Only a
 * container with that label is ever removed by its name; another one there
 * ends the run. It and the .new file are removed whichever way the run ends.
 * One that stays ends the run `rolled_back` with leftChanged, before the
 * token is swapped. .tunnel-token.bak goes once the run is saved as ended,
 * so a recovery always finds it.
 *
 * Right before its first change the run writes .updater/tunnel-snapshot.json
 * (tunnelBase.ts): .env, the token file's mode and owner, what runs, and
 * each step done ('swapping' and 'token swapped' around the swap, 'replacing'
 * right before cloudflared is recreated). An
 * updater that restarts in the middle puts the install back from it
 * (tunnelRecover.ts). It goes when the run ends, unless rollback_failed.
 *
 * Turn off is tunnelOff.ts. tunnelBase.ts holds what both share.
 *
 * The token goes nowhere but its file: not in argv, a log line, the saved
 * run, .env or an error. Every line of this run's log has it masked.
 */
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TunnelRun } from '@tagave/shared/tunnel';
import { envGet, envSet, readText, writeFileAtomic } from './envFile.js';
import { ReleaseRefused, digestFor, pinnedRef, type VerifiedRelease } from './release.js';
import { pullVerified } from './modules.js';
import type { CommandResult } from './runner.js';
import { mkdirKeepingOwner } from './safe-write.js';
import { CHECK_LABEL, CLOUDFLARED_UID, TOKEN_BAK, TOKEN_FILE, TOKEN_NEW, TunnelRunBase, KEPT_NOT_USED, KEPT_NEW_TOKEN, andThen, checkLeft, checkName, hasProfile, projectOf, tail, writePrivate, type TunnelBaseDeps } from './tunnelBase.js';
import { TUNNEL_ADDRESS_RE, TUNNEL_ID_RE, TUNNEL_TOKEN_RE, TUNNEL_URL, isOtherTunnel, tunnelConnectEnv, tunnelIdOf, tunnelOnEnv, tunnelTokenFrom, withTunnelUser } from './tunnelEnv.js';

export interface TunnelDeps extends TunnelBaseDeps {
  /** The signed manifest of the release this install runs, verified: it pins cloudflared. */
  release: VerifiedRelease;
  platform: string;
  /** rename(2) for the token swap; tests make it fail. */
  rename?: (from: string, to: string) => Promise<void>;
}

export interface TunnelInput {
  /** As pasted (the bare token or the dashboard's install command); null keeps the saved one. */
  token: string | null;
  /** The player's port on this computer only (TAGAVE_PLAYER_BIND=127.0.0.1); null keeps TAGAVE_PLAYER_BIND as it is. */
  playerLocalOnly: boolean | null;
}

/**
 * The script the app container runs to prove an address reaches this
 * install. It reads TAGAVE_PROBE_URL (the address), TAGAVE_PROBE_NONCE and
 * the container's own APP_SECRET, asks <address>/api/v1/tunnel/proof?n=<nonce>
 * without following redirects, and compares the answer with its own
 * HMAC-SHA256(APP_SECRET, "tagave-tunnel-proof\n" + nonce). It prints
 * nothing. Exit 0: the proof matches; 3: a redirect, a 401 or a 403
 * (Cloudflare Access); 4: a 200 without this install's proof (another
 * server); 1: anything else.
 */
export function proofProbeScript(): string {
  return [
    "const c=require('node:crypto');",
    'const u=process.env.TAGAVE_PROBE_URL,n=process.env.TAGAVE_PROBE_NONCE||"",s=process.env.APP_SECRET;',
    'if(!u||!s||!/^[0-9a-f]{32}$/.test(n))process.exit(1);',
    "const w=c.createHmac('sha256',s).update('tagave-tunnel-proof\\n'+n).digest('hex');",
    "fetch(u+'/api/v1/tunnel/proof?n='+n,{redirect:'manual',signal:AbortSignal.timeout(5000)}).then(async(r)=>{",
    "if(r.type==='opaqueredirect'||(r.status>=300&&r.status<400)||r.status===401||r.status===403)process.exit(3);",
    'if(r.status!==200)process.exit(1);',
    'let p;try{p=(await r.json()).proof}catch{}',
    // compared as bytes: a proof of the right length in characters but not in bytes is another server's
    "const a=typeof p==='string'?Buffer.from(p):null,b=Buffer.from(w);",
    'process.exit(a&&a.length===b.length&&c.timingSafeEqual(a,b)?0:4)',
    '},()=>process.exit(1))',
  ].join('');
}

/**
 * The script the app container runs to ask the running cloudflared which
 * tunnel it serves (/diag/tunnel on its metrics server). It prints the tunnel
 * id, not a secret, and nothing else of the answer.
 */
export const TUNNEL_ID_SCRIPT =
  "fetch(process.env.TAGAVE_PROBE_URL,{signal:AbortSignal.timeout(5000)}).then(async(r)=>{const t=(await r.json()).tunnelID;if(!r.ok||!/^[0-9a-f-]{36}$/i.test(t))process.exit(1);process.stdout.write(t)}).catch(()=>process.exit(1))";

/** How long a running cloudflared may take to say its tunnel: one that restarts answers a moment later. */
const TUNNEL_ID_WAIT_MS = 10_000;

/** What cloudflared logs when Cloudflare answers and refuses the token: a deleted tunnel, or a rotated or wrong token. */
const TOKEN_REFUSED = /Unauthorized|Failed to get tunnel|Invalid tunnel secret/;

/** The reason for a proof probe's exit code; `otherwise` when the address did not answer at all. */
export function proofFailure(url: string, code: number, otherwise: string): string {
  if (code === 3) return `${url} answers with a redirect or a 401/403 (Cloudflare Access?). Let /api/v1/tunnel/proof through Access, or turn the tunnel on with install-tagave.sh`;
  if (code === 4) return `${url} reaches another server, not this tagave`;
  return otherwise;
}

export { TOKEN_NEW } from './tunnelBase.js';

/** The settings the app (and player) read that the switch may change: a restart only when one did. */
const APP_KEYS = ['PUBLIC_URL', 'ALLOWED_ORIGINS', 'ALLOW_INSECURE_HTTP', 'TAGAVE_PLAYER_BIND', 'TAGAVE_TUNNEL_URL'] as const;

/** Turning the tunnel on (also: replacing the token, changing the address). */
export class TunnelOperation extends TunnelRunBase {
  /** The token, extracted from what was pasted; null keeps the saved file. */
  private readonly token: string | null;
  /** What secrets/tunnel-token holds; empty when it cannot be read. */
  private savedToken = '';
  private originalEnv: string | null = null;
  private rootless = false;
  private wasOn = false;
  /** The token file before this run: its owner and mode, or null when there was none. */
  private oldToken: { uid: number; gid: number; mode: number } | null = null;
  /** The compose project: the check connector's name. */
  private project = 'tagave';
  /** The Docker network the app and the tunnel share, as compose resolves its name. */
  private network = '';
  private readonly newPath: string;
  // what this run changed, for the roll back
  private changedAny = false;
  private newWritten = false;
  /** A check connector may run: cleared only once Docker says it is gone. */
  private checkStarted = false;
  /** The pasted token replaced secrets/tunnel-token. */
  private swapped = false;
  private tokenChowned = false;
  private envWritten = false;
  private tunnelStarted = false;
  /** The main connector reported /ready in this run. */
  private tunnelReady = false;
  /** A failed swap could not put the old token file back: it is only in .tunnel-token.bak. */
  private tokenStranded = false;
  private readonly rename: (from: string, to: string) => Promise<void>;

  constructor(private readonly deps: TunnelDeps, run: TunnelRun, private readonly input: TunnelInput) {
    super(deps, run);
    if (run.action !== 'enable') throw new Error('this run turns the tunnel off (TunnelOffOperation in tunnelOff.ts)');
    this.token = input.token !== null ? tunnelTokenFrom(input.token) : null;
    this.mask(this.token);
    this.newPath = join(deps.installDir, TOKEN_NEW);
    this.rename = deps.rename ?? nodeFs.rename;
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
    // Left by a run whose roll back did not finish: it may hold the only copy of a token.
    if (await nodeFs.stat(join(this.deps.installDir, TOKEN_BAK)).then(() => true, () => false)) {
      this.fail(`${TOKEN_BAK} is left from a run that did not finish: put it back as ${TOKEN_FILE}, or delete it`);
    }
    await this.refuseLeftSnapshot();
    this.project = projectOf(env);
    this.wasOn = hasProfile(env, 'tunnel');
    const role = envGet(env, 'TAGAVE_ROLE') || 'all';
    if (role !== 'all' && role !== 'app') this.fail('this computer runs only the file worker; turn the tunnel on on the app computer');
    if (!TUNNEL_ADDRESS_RE.test(this.run.publicUrl)) this.fail('the address must be https with no path, like https://music.example.com');

    await this.checkPinned();

    const info = await this.docker(['info', '--format', '{{range .SecurityOptions}}{{.}} {{end}}'], { quiet: true, timeoutMs: 30_000 });
    this.rootless = info.code === 0 && ` ${info.stdout} `.includes('name=rootless');
    this.log('info', this.rootless ? 'Docker runs rootless: cloudflared runs as 0:0, which is the Docker user' : "Docker runs as root: the token file goes to cloudflared's user (65532)");

    // A value .env cannot take back must not surface at the switch.
    try {
      this.switchedEnv();
    } catch (err) {
      this.fail((err as Error).message);
    }

    const saved = await nodeFs.stat(this.tokenPath).catch(() => null);
    this.oldToken = saved ? { uid: saved.uid, gid: saved.gid, mode: saved.mode & 0o7777 } : null;
    this.savedToken = saved ? (await nodeFs.readFile(this.tokenPath, 'utf8').catch(() => '')).trim() : '';
    this.mask(this.savedToken);
    if (this.token === null) {
      if (!saved || saved.size === 0) this.fail('No token saved: paste the token');
      const me = typeof process.getuid === 'function' ? process.getuid() : 0;
      if (this.rootless && saved.uid !== me) this.fail(`Docker runs rootless, and ${TOKEN_FILE} belongs to another user, so cloudflared could not read it: paste the token again`);
    } else if (!TUNNEL_TOKEN_RE.test(this.token)) {
      this.fail('that does not look like a tunnel token. Copy it again from the Cloudflare dashboard');
    }
    await this.refuseOtherTunnel((await this.servicesUp()).includes('tunnel'));

    try {
      await pullVerified(this.deps.docker, this.deps.release.manifest, 'tunnel', this.deps.platform, (l, m) => this.log(l, m), this.deps.config.commandTimeoutMs);
    } catch (err) {
      // a release that does not pin or hold the image says so in a short sentence; Docker's own words go to the log
      if (err instanceof ReleaseRefused) throw err;
      this.log('warn', (err as Error).message);
      this.fail('docker could not download cloudflared. The log says why');
    }
    // Last, right before the first change: what a restart in the middle puts back.
    await this.takeSnapshot(env, { tunnelUser: this.tunnelUser() });
    // The pull can take minutes: what runs now counts.
    await this.refuseOtherTunnel(this.ran);
  }

  /**
   * cloudflared is recreated on this run's token, the saved one too: another
   * tunnel's would take the connector that serves now off its tunnel. While
   * it runs, only it can say which tunnel that is: the saved file may have
   * changed since it started (enable-tunnel --no-start). One that keeps
   * restarting (Cloudflare refuses its token) serves nothing and reads the
   * saved file at its next start, so that file is compared, as for a stopped one.
   */
  private async refuseOtherTunnel(running: boolean): Promise<void> {
    const other = 'This token is for another tunnel. Turn the tunnel off first, then turn it on with this token';
    const wanted = tunnelIdOf(this.token ?? this.savedToken);
    const serves = running && wanted ? await this.runningTunnel() : null;
    if (!running || (!serves && !(await this.servicesUp(['running'])).includes('tunnel'))) {
      if (this.token !== null && this.wasOn && isOtherTunnel(this.savedToken, this.token)) this.fail(other);
      return;
    }
    if (!serves) this.fail(`tagave can't tell which tunnel is running. Turn the tunnel off first, then turn it on ${this.token === null ? 'again' : 'with this token'}`);
    if (serves !== wanted) this.fail(this.token === null ? 'The saved token is for another tunnel than the one running. Replace it with a token of the running tunnel, or turn the tunnel off first, then turn it on again' : other);
  }

  /** The id of the tunnel the running cloudflared serves, asked from the app container; null when it does not say. */
  private async runningTunnel(): Promise<string | null> {
    let id = '';
    const issue = await this.waitFor(async () => {
      const res = await this.docker(['compose', 'exec', '-T', '-e', `TAGAVE_PROBE_URL=${TUNNEL_URL}/diag/tunnel`, 'app', 'node', '-e', TUNNEL_ID_SCRIPT], { quiet: true, timeoutMs: 30_000 });
      id = res.stdout.trim().toLowerCase();
      return res.code === 0 && TUNNEL_ID_RE.test(id) ? null : 'cloudflared does not say which tunnel it serves yet';
    }, TUNNEL_ID_WAIT_MS);
    return issue ? null : id;
  }

  /**
   * Which image compose would run for the tunnel, read with the pin this run
   * writes set over .env: the one the release pins, or a refusal naming the
   * one it found (a compose.override.yml, an old compose file). The same
   * check as ModuleOperation.checkPinned, before anything is written.
   */
  private async checkPinned(): Promise<void> {
    const { manifest } = this.deps.release;
    const img = manifest.images['tunnel'];
    if (!img) this.fail(`the ${manifest.version} release does not pin cloudflared; update tagave first`);
    const want = digestFor(manifest, 'tunnel', this.deps.platform);
    const pin = img.env;
    const res = await this.compose(['config', '--format', 'json'], { quiet: true, timeoutMs: 60_000, ...(pin ? { env: { [pin]: want } } : {}) });
    if (res.code !== 0) this.failRun('docker compose cannot read the configuration', res, true);
    type Service = { image?: string; networks?: Record<string, unknown> | null };
    type Config = { services?: Record<string, Service>; networks?: Record<string, { name?: string } | null> } | null;
    let config: Config;
    try {
      config = JSON.parse(res.stdout) as Config;
    } catch {
      this.fail('docker compose did not print the configuration');
    }
    const tunnel = config?.services?.['tunnel'];
    if (!tunnel) this.fail('the compose files here have no tunnel service (they come from an older release); update tagave first');
    const image = tunnel.image ?? '';
    if (!image.endsWith(`@${want}`)) {
      this.fail(`cloudflared would run ${image || 'no image'}, not the image the release pins (${pinnedRef(manifest, 'tunnel', this.deps.platform)}): check for a compose.override.yml or an old compose file`);
    }
    const ofApp = Object.keys(config?.services?.['app']?.networks ?? {});
    const shared = Object.keys(tunnel.networks ?? {}).filter((n) => ofApp.includes(n));
    const key = shared.includes('default') ? 'default' : shared[0] ?? 'default';
    this.network = config?.networks?.[key]?.name || `${this.project}_${key}`;
  }

  /** 'skipped' when the saved token is kept as it is. */
  private async saveToken(): Promise<'done' | 'skipped'> {
    if (this.token === null) {
      // While cloudflared runs, not before the token is proved (connect): until then the file stays as it is.
      return this.ran ? 'skipped' : this.keepToken();
    }
    const folder = dirname(this.tokenPath);
    await mkdirKeepingOwner(folder, 0o700);
    await nodeFs.chmod(folder, 0o700);
    // Not over secrets/tunnel-token yet: the connector serving now keeps it until the new one is proved.
    await this.writeNew(this.token);
    this.log('info', `the new token written to ${TOKEN_NEW} (mode 600${this.rootless ? '' : ", cloudflared's user"}), to be checked first`);
    return 'done';
  }

  /** The saved token stays, but on rootful Docker it must be cloudflared's (enable-tunnel as root chowns it too). */
  private async keepToken(): Promise<'done' | 'skipped'> {
    this.changedAny = true;
    if (this.rootless || (this.oldToken!.uid === CLOUDFLARED_UID && this.oldToken!.gid === CLOUDFLARED_UID)) {
      this.log('info', `${TOKEN_FILE} is kept`);
      return 'skipped';
    }
    this.tokenChowned = true;
    await this.chown(this.tokenPath, CLOUDFLARED_UID, CLOUDFLARED_UID);
    this.log('info', `${TOKEN_FILE} is kept, handed to cloudflared's user (65532)`);
    return 'done';
  }

  /** The .new file the check connector reads, owned as cloudflared needs it. */
  private async writeNew(token: string): Promise<void> {
    this.newWritten = true;
    await writePrivate(this.newPath, `${token}\n`);
    if (!this.rootless) await this.chown(this.newPath, CLOUDFLARED_UID, CLOUDFLARED_UID);
  }

  /** A connector that did not connect: one short reason, and the end of cloudflared's log in the run's log. */
  private failConnect(logs: CommandResult, token: string, stopped: boolean, fix: string | null): never {
    const text = `${logs.stdout}\n${logs.stderr}`.trim();
    // Docker's own error when the log could not be read says nothing about the token
    const read = logs.code === 0;
    if (!read) this.log('warn', `could not read cloudflared's log: ${this.scrub(tail(text))}`);
    else for (const line of this.scrub(text).split('\n').slice(-20)) if (line.trim()) this.log('warn', `cloudflared: ${line.trim()}`);
    if (read && TOKEN_REFUSED.test(text)) this.fail(`Cloudflare did not accept ${token}. ${fix ?? 'Copy it again from Cloudflare'}`);
    const why = stopped ? 'cloudflared stopped. The log says why' : 'a wrong token, or outbound connections blocked';
    this.fail(`${token} did not connect to Cloudflare: ${why}${fix ? `. ${fix}` : ''}`);
  }

  /**
   * A second connector on the .new file, next to the one serving now: the
   * pinned image, the tunnel's user, the file mounted read-only. Not --rm,
   * so a connector that stopped still has its log. Fails when its /ready
   * never answers or it stops; connect removes it either way.
   */
  private async proveNewToken(): Promise<void> {
    const which = this.token === null ? 'saved' : 'new';
    const name = checkName(this.project);
    const there = await this.checkOwner(this.project);
    if (there === 'other') this.fail(`a container named ${name} is already here and is not this install's: rename or remove it, then try again`);
    // One left by a run that never finished would hold the name.
    this.checkStarted = there === 'ours';
    const left = await this.removeCheck();
    if (left) this.fail(`could not remove the check connector an earlier run left (${left})`);
    this.checkStarted = true;
    const user = this.rootless ? '0:0' : `${CLOUDFLARED_UID}:${CLOUDFLARED_UID}`;
    const image = pinnedRef(this.deps.release.manifest, 'tunnel', this.deps.platform);
    const res = await this.docker([
      'run', '-d', '--name', name, '--label', `${CHECK_LABEL}=${this.project}`, '--network', this.network, '--user', user,
      '-v', `${this.newPath}:/run/secrets/tunnel-token:ro`, image,
      'tunnel', '--no-autoupdate', '--metrics', '0.0.0.0:2000', 'run', '--token-file', '/run/secrets/tunnel-token',
    ]);
    // No 'token:' before the error: redact() would read the error as the token's value.
    if (res.code !== 0) this.failRun(`docker could not start a connector on the ${which} token`, res, false);
    let stopped = false;
    const issue = await this.waitFor(async () => {
      const notReady = await this.probe(`http://${name}:2000/ready`);
      if (notReady === null) return null;
      // A connector that exited (cloudflared gives up on a refused token) will not come up: no need to wait it out.
      const st = await this.docker(['inspect', '--format', '{{.State.Status}}', name], { quiet: true, timeoutMs: 30_000 });
      stopped = st.code === 0 && ['exited', 'dead'].includes(st.stdout.trim());
      return stopped ? null : notReady;
    }, this.deps.config.readyTimeoutMs);
    if (issue || stopped) {
      const logs = await this.docker(['logs', '--tail', '20', name], { quiet: true, timeoutMs: 30_000 });
      this.failConnect(logs, `the ${which} token`, stopped, this.token === null ? 'Copy a new token from Cloudflare' : null);
    }
    this.log('info', `the ${which} token connects to Cloudflare`);
  }

  /** null once no check connector of this run is left, else why one may be. */
  private async removeCheck(): Promise<string | null> {
    if (!this.checkStarted) return null;
    const left = await this.dropCheck(this.project);
    this.checkStarted = left !== null;
    return left;
  }

  private async dropNewToken(): Promise<void> {
    if (!this.newWritten || this.swapped) return;
    this.newWritten = false;
    try {
      await nodeFs.unlink(this.newPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', `could not delete ${TOKEN_NEW}; delete it by hand: ${(err as Error).message}`);
    }
  }

  /** The proved token over secrets/tunnel-token, the old file kept as .tunnel-token.bak until the run ends. */
  private async swapToken(): Promise<void> {
    const bak = join(this.deps.installDir, TOKEN_BAK);
    // A restart between the renames tells from the .new file whether the swap went through.
    await this.note('swapping');
    if (this.oldToken) await this.rename(this.tokenPath, bak);
    try {
      await this.rename(this.newPath, this.tokenPath);
    } catch (err) {
      if (this.oldToken) {
        try {
          await this.rename(bak, this.tokenPath);
        } catch (back) {
          this.tokenStranded = true;
          this.log('warn', `could not put the old token back: it is in ${TOKEN_BAK} (${(back as Error).message})`);
        }
      }
      throw err;
    }
    this.swapped = true;
    this.changedAny = true;
    this.log('info', `${TOKEN_FILE} is the new token now`);
    // From here a restart keeps the new token, as the roll back does (R4).
    await this.note('token swapped');
  }

  private async connect(): Promise<void> {
    // A saved token nobody proved would take a serving cloudflared down: Cloudflare may refuse it since it was refreshed.
    if (this.token !== null || this.ran) {
      try {
        if (this.token === null) await this.writeNew(this.savedToken);
        await this.proveNewToken();
        const left = await this.removeCheck();
        if (left) this.fail(`could not remove the check connector (${left})`);
      } catch (err) {
        await this.removeCheck();
        await this.dropNewToken();
        throw err;
      }
      if (this.token !== null) {
        await this.swapToken();
      } else {
        await this.dropNewToken();
        await this.keepToken();
      }
    }
    this.changedAny = true;
    // The only .env write that keeps a backup: .env.bak is .env as it was before this run.
    this.envWritten = true;
    await writeFileAtomic(this.envPath, this.pinned(tunnelConnectEnv(this.originalEnv!, this.tunnelUser())));
    this.log('info', `COMPOSE_PROFILES, TAGAVE_TUNNEL_URL and TAGAVE_TUNNEL_USER in .env (old file kept as .env.bak)`);
    // Until this is on disk a roll back and a recovery leave the running cloudflared alone.
    await this.note('replacing');
    this.tunnelStarted = true;
    const up = await this.compose(['up', '-d', '--no-deps', '--force-recreate', 'tunnel']);
    if (up.code !== 0) this.failRun('docker compose could not start cloudflared', up, false);
    const issue = await this.waitFor(() => this.probe(`${TUNNEL_URL}/ready`), this.deps.config.readyTimeoutMs);
    if (issue) {
      const logs = await this.compose(['logs', '--no-color', '--tail', '20', 'tunnel'], { quiet: true, timeoutMs: 30_000 });
      this.failConnect(logs, `the ${this.token === null ? 'saved' : 'new'} token`, false, this.token === null ? 'Copy a new token from Cloudflare' : null);
    }
    this.tunnelReady = true;
    this.log('info', 'cloudflared is connected to Cloudflare');
  }

  private async reach(): Promise<void> {
    const url = this.run.publicUrl;
    let code = 1;
    await this.waitFor(async () => {
      code = await this.proveReach(url);
      // A redirect or 401/403 is Cloudflare Access: waiting does not change it. Another server may be old DNS.
      return code === 0 || code === 3 ? null : `${url} does not answer with this install's proof yet`;
    }, this.deps.config.reachTimeoutMs);
    if (code !== 0) this.fail(proofFailure(url, code, `${url} does not answer through the tunnel. Check its route: hostname ${url.replace(/^https:\/\//, '')}, Service URL http://app:3000`));
    this.log('info', `${url} answers through the tunnel`);
  }

  /** .env as the switch writes it: from the .env before this run, so it reads exactly as enable-tunnel's (tunnelEnv.ts). */
  private switchedEnv(): string {
    return this.pinned(tunnelOnEnv(this.originalEnv!, { publicUrl: this.run.publicUrl, tunnelUser: this.tunnelUser(), playerLocalOnly: this.input.playerLocalOnly }));
  }

  private async switchAddress(): Promise<void> {
    const before = this.originalEnv!;
    const next = this.switchedEnv();
    await writeFileAtomic(this.envPath, next, false);
    this.log('info', `PUBLIC_URL=${envGet(next, 'PUBLIC_URL')}, ALLOWED_ORIGINS=${envGet(next, 'ALLOWED_ORIGINS')}, TAGAVE_PLAYER_BIND=${envGet(next, 'TAGAVE_PLAYER_BIND')}, ALLOW_INSECURE_HTTP=false in .env`);
    // Unset and empty read the same to compose (${KEY:-}): writing an empty key is no change.
    if (APP_KEYS.every((k) => (envGet(before, k) ?? '') === (envGet(next, k) ?? ''))) {
      this.log('info', "tagave's address and settings are unchanged: no restart");
      return;
    }
    await this.restartApp();
    this.log('info', `tagave answers healthy at ${this.run.publicUrl}`);
  }

  /** The proof probe's exit code for `url`, asked from the app container with a fresh nonce (not a secret). */
  private async proveReach(url: string): Promise<number> {
    const nonce = randomBytes(16).toString('hex');
    const res = await this.docker(
      ['compose', 'exec', '-T', '-e', `TAGAVE_PROBE_URL=${url}`, '-e', `TAGAVE_PROBE_NONCE=${nonce}`, 'app', 'node', '-e', proofProbeScript()],
      { quiet: true, timeoutMs: 30_000 },
    );
    return res.code;
  }

  private async verify(): Promise<void> {
    if (await this.probe(`${TUNNEL_URL}/ready`)) this.fail('cloudflared lost its connection to Cloudflare');
    const url = this.run.publicUrl;
    const code = await this.proveReach(url);
    if (code !== 0) this.fail(proofFailure(url, code, `${url} stopped answering through the tunnel`));
    this.log('info', `the tunnel is connected and tagave answers at ${url}`);
  }

  // -- roll back ---------------------------------------------------------------------

  /** The new token stays after a roll back: it replaced the same tunnel's (preflight), which Cloudflare may refuse already (R4). */
  private get keepsNew(): boolean {
    return this.swapped && this.ran;
  }

  private async restoreToken(): Promise<void> {
    const old = this.oldToken;
    if (this.swapped) {
      if (this.keepsNew) {
        this.log('info', `the new token stays in ${TOKEN_FILE} (Cloudflare may refuse the old one already)`);
      } else if (old) {
        // The same file as before the run: its owner and mode came along.
        await nodeFs.rename(join(this.deps.installDir, TOKEN_BAK), this.tokenPath);
        this.log('info', `put back ${TOKEN_FILE} from ${TOKEN_BAK}`);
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

  /** A failure before the swap: nothing changed, unless a failed swap left the old token only in .bak. */
  protected override async unchanged(reason: string): Promise<string> {
    if (!this.tokenStranded) return super.unchanged(reason);
    return `${reason}. ${TOKEN_FILE} is missing: the old token is in ${TOKEN_BAK}. Rename it back to ${TOKEN_FILE}`;
  }

  /** A check connector that may still run counts: the roll back tells it. */
  protected changed(): boolean {
    return this.changedAny || this.checkStarted;
  }

  protected async rollback(reason: string): Promise<void> {
    this.begin('rollback');
    try {
      const keptNew = this.keepsNew;
      // A kept new token belongs to this run's cloudflared user: the setting stays with it.
      const back = keptNew ? withTunnelUser(this.originalEnv!, this.tunnelUser()) : this.originalEnv!;
      if (this.envWritten || back !== this.originalEnv) {
        // From memory, not .env.bak: a failed backup write can leave an older .env.bak there.
        await writeFileAtomic(this.envPath, back, false);
        this.log('info', back === this.originalEnv ? 'put back .env as it was' : 'put back .env as it was, but for TAGAVE_TUNNEL_USER: it goes with the new token');
      }
      await this.restoreToken();
      // One this run never began to replace is left alone. Kept on the new token: recreated only when it never reported /ready on it.
      const recreate = this.ran && !(keptNew && this.tunnelReady);
      // One the owner had stopped is not started again.
      if (this.tunnelStarted && (recreate || !this.ran)) {
        const res = recreate
          ? await this.compose(['up', '-d', '--no-deps', '--force-recreate', 'tunnel'])
          : await this.compose(['rm', '--stop', '--force', 'tunnel']);
        if (res.code !== 0) throw new Error(`docker compose could not ${recreate ? `recreate cloudflared on the ${keptNew ? 'new' : 'old'} token` : 'remove cloudflared'}`);
      }
      await this.restartAppAgain();
      // Never together with a kept new token: the swap comes only once the check connector is gone.
      const left = (await this.removeCheck()) !== null;
      this.end('rollback', left ? 'failed' : 'done');
      this.run.status = 'rolled_back';
      // Not everything is as it was: the ending says so (the page shows it).
      this.run.leftChanged = keptNew || left;
      this.run.reason = this.scrub(left ? andThen(reason, checkLeft(this.project)) : keptNew ? andThen(reason, this.tunnelStarted ? KEPT_NEW_TOKEN : KEPT_NOT_USED) : reason);
      this.log('warn', keptNew ? `rolled back: tagave's address is as before; the tunnel stays on, ${this.tunnelStarted ? 'with the new token' : 'cloudflared was not restarted'}` :`rolled back: the tunnel is ${this.ran ? 'on' : this.wasOn ? 'stopped' : 'off'} as before`);
    } catch (err) {
      const message = (err as Error).message;
      this.end('rollback', 'failed');
      this.run.status = 'rollback_failed';
      this.run.reason = this.scrub(`${reason}. The roll back did not finish: ${message}. In the install folder, run ./install-tagave.sh disable-tunnel`);
      this.log('error', `roll back failed: ${message}`);
    }
  }

  // -- driver -----------------------------------------------------------------------

  protected async succeeded(): Promise<void> {
    this.log('info', `the tunnel is on: tagave answers at ${this.run.publicUrl}`);
  }

  async execute(): Promise<TunnelRun> {
    try {
      await this.dropTempFiles();
      return await this.runSteps();
    } finally {
      // Whichever way the run ended: no .new file, no old token left behind (connect and the roll back see to the check connector).
      // Each on its own: one that throws neither skips the rest nor turns the run into a rejection.
      await this.settle(() => this.dropNewToken());
      // Only now that the run is saved as ended: until then a recovery may need the old token.
      // Kept after a roll back that did not finish: the owner may need it to put things back by hand.
      if (this.swapped && this.run.status !== 'rollback_failed' && (await this.saveEnd())) await this.settle(() => this.dropTokenBackup());
      // Last: until here a restart puts things back from it.
      await this.settle(() => this.settleSnapshot());
      await this.persist();
    }
  }

  private async settle(cleanup: () => Promise<void>): Promise<void> {
    try {
      await cleanup();
    } catch (err) {
      this.log('warn', `clean up: ${(err as Error).message}`);
    }
  }

  private runSteps(): Promise<TunnelRun> {
    return this.drive([
      ['preflight', () => this.preflight()],
      ['token', () => this.saveToken()],
      ['connect', () => this.connect()],
      ['reach', () => this.reach()],
      ['switch', () => this.switchAddress()],
      ['verify', () => this.verify()],
    ]);
  }
}
