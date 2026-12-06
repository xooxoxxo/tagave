/**
 * Turning the Cloudflare Tunnel off from Settings › Remote access, and what
 * the updater tells about the tunnel (GET /v1/tunnel). Turning it on is
 * tunnel.ts; tunnelBase.ts holds what both share.
 *
 * On the tunnel the session cookie is https-only, so a browser signs in only
 * through the tunnel. Stopping cloudflared first could strand an owner who is
 * away, so the run switches the address first and stops cloudflared only once
 * the owner has signed in at the return address.
 *
 *   preflight  role all or app, the tunnel profile on, the address to go
 *              back to given (no fallback), http or https with no path, not
 *              the tunnel's own; compose reads its configuration. Nothing has
 *              changed yet.
 *   switch     .env with PUBLIC_URL the return address and the tunnel's
 *              address out of ALLOWED_ORIGINS (tunnelSwitchBackEnv); the
 *              profile and TAGAVE_TUNNEL_URL stay, so cloudflared keeps
 *              running. The app (and the player) restarted, the app healthy.
 *   confirm    confirmBy = now + 10 minutes, saved; waits for confirm() (the
 *              owner signed in at the return address) on the injected clock.
 *              No sign-in in time rolls back: "Nobody signed in at <address>
 *              within 10 minutes".
 *   stop       cloudflared stopped and removed, then no container of this
 *              install's tunnel service left (remove_tunnel_container in
 *              install-tagave.sh); then the profile out and TAGAVE_TUNNEL_URL
 *              cleared (tunnelStopEnv), and secrets/tunnel-token deleted when
 *              asked. With no container to begin with, nothing is removed or
 *              started again later; a container compose does not declare is
 *              removed but cannot be started again, and the reason says so.
 *
 * A failure in the switch, or the timeout, rolls back: .env as it was (from
 * memory), the app restarted; cloudflared was never stopped. A failure in
 * the stop, after the sign-in, keeps the switched .env (the return address
 * is proven), starts cloudflared again when this run stopped it, keeps the
 * token and ends `failed` (stopFailed). The token is
 * read only when it is to be deleted, kept in memory for the roll back, and
 * masked in everything the run writes.
 */
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import type { TunnelRun, UpdaterTunnel } from '@tagave/shared/tunnel';
import { envGet, readText, writeFileAtomic } from './envFile.js';
import { TUNNEL_BACK_ADDRESS_RE, normalizeTunnelAddress, tunnelStopEnv, tunnelSwitchBackEnv } from './tunnelEnv.js';
import { TOKEN_BAK, TOKEN_FILE, TunnelRunBase, hasProfile, tail, writePrivate, type TunnelBaseDeps } from './tunnelBase.js';

export interface TunnelOffInput {
  /** Delete secrets/tunnel-token too, once cloudflared is gone. */
  deleteToken: boolean;
}

/** The compose project when .env names none (modules.ts reads it the same way). */
const DEFAULT_PROJECT = 'tagave';

/** How long the run waits at confirm for a sign-in at the return address. */
export const CONFIRM_TIMEOUT_MS = 10 * 60_000;

export class TunnelOffOperation extends TunnelRunBase {
  private originalEnv: string | null = null;
  /** .env as the switch wrote it; the stop builds on it. */
  private switchedEnv: string | null = null;
  private tunnelService = true;
  /** The token file and its owner and mode, read only when it is to be deleted. */
  private savedToken: { text: string; uid: number; gid: number; mode: number } | null = null;
  // what this run changed, for the roll back
  /** compose was asked to stop cloudflared (it may be down even when that failed): a failure starts it again. */
  private tunnelStopped = false;
  /** A cloudflared compose no longer declares was removed: nothing here can start it again. */
  private removedUndeclared = false;
  private envWritten = false;
  private tokenDeleted = false;
  /** Set by confirm() while the run waits at confirm; the wait reads it. */
  private confirmed = false;
  /** The stop wrote .env with the profile out. */
  private stopEnvWritten = false;

  constructor(base: TunnelBaseDeps, run: TunnelRun, private readonly input: TunnelOffInput) {
    super(base, run);
    if (run.action !== 'disable') throw new Error('this run turns the tunnel on');
  }

  async execute(): Promise<TunnelRun> {
    return this.drive([
      ['preflight', () => this.preflight()],
      ['switch', () => this.switchBack()],
      ['confirm', () => this.waitForSignIn()],
      ['stop', () => this.stop()],
    ]);
  }

  /**
   * The owner signed in at the return address. True only while the run waits
   * at confirm (the stop then follows); false before, after, or once it ended.
   */
  confirm(): boolean {
    if (this.run.status !== 'running' || this.step('confirm').status !== 'running') return false;
    this.confirmed = true;
    return true;
  }

  // -- steps ---------------------------------------------------------------------------

  private async preflight(): Promise<void> {
    const env = await readText(this.envPath);
    if (env === null) this.fail(`there is no .env in ${this.base.installDir}`);
    this.originalEnv = env;
    const role = envGet(env, 'TAGAVE_ROLE') || 'all';
    if (role !== 'all' && role !== 'app') this.fail('this computer runs only the file worker; turn the tunnel off on the app computer');
    if (!hasProfile(env, 'tunnel')) this.fail('the tunnel is already off');
    const back = this.run.publicUrl;
    if (back === '') this.fail('the address to go back to is required, like http://192.168.1.10:3100');
    if (!TUNNEL_BACK_ADDRESS_RE.test(back)) this.fail('the address to go back to must be http or https with no path, like http://192.168.1.10:3100');
    if (back === normalizeTunnelAddress(envGet(env, 'PUBLIC_URL') ?? '')) {
      this.fail(`${back} is the tunnel's address: pick the one tagave answers at without it, like http://192.168.1.10:3100`);
    }

    const svc = await this.compose(['config', '--services'], { quiet: true, timeoutMs: 60_000 });
    if (svc.code !== 0) this.fail(`docker compose cannot read the configuration: ${tail(svc.stderr)}`);
    this.tunnelService = svc.stdout.split('\n').map((s) => s.trim()).includes('tunnel');

    if (this.input.deleteToken) {
      const st = await nodeFs.stat(this.tokenPath).catch(() => null);
      if (st) {
        // Kept in memory only, so a roll back can write it back; masked from here on.
        const text = await nodeFs.readFile(this.tokenPath, 'utf8');
        this.mask(text.trim());
        this.savedToken = { text, uid: st.uid, gid: st.gid, mode: st.mode & 0o7777 };
      }
    }
  }

  /** Ids of this install's cloudflared containers, by compose's labels (tunnel_containers in install-tagave.sh). */
  private async tunnelContainers(): Promise<string[]> {
    const project = envGet(this.originalEnv!, 'COMPOSE_PROJECT_NAME') || DEFAULT_PROJECT;
    const res = await this.docker(
      ['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.service=tunnel'],
      { quiet: true, timeoutMs: 30_000 },
    );
    if (res.code !== 0) this.fail(`could not check that cloudflared is gone: ${tail(res.stderr, 3)}`);
    return res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  private async switchBack(): Promise<void> {
    const next = tunnelSwitchBackEnv(this.originalEnv!, this.run.publicUrl);
    this.switchedEnv = next;
    this.envWritten = true;
    await writeFileAtomic(this.envPath, next);
    this.log('info', `PUBLIC_URL=${envGet(next, 'PUBLIC_URL')}, ALLOWED_ORIGINS=${envGet(next, 'ALLOWED_ORIGINS')} in .env (old file kept as .env.bak); cloudflared keeps running`);
    await this.restartApp(next);
    this.log('info', `tagave answers healthy at ${this.run.publicUrl}`);
  }

  private async waitForSignIn(): Promise<void> {
    const deadline = this.now().getTime() + CONFIRM_TIMEOUT_MS;
    this.run.confirmBy = new Date(deadline).toISOString();
    this.log('info', `waiting for a sign-in at ${this.run.publicUrl} until ${this.run.confirmBy}`);
    await this.persist();
    try {
      while (!this.confirmed) {
        if (this.now().getTime() >= deadline) this.fail(`Nobody signed in at ${this.run.publicUrl} within 10 minutes`);
        await this.sleep(this.base.config.pollMs);
      }
    } finally {
      this.run.confirmBy = null;
    }
    this.log('info', `signed in at ${this.run.publicUrl}`);
  }

  private async stop(): Promise<void> {
    await this.removeCloudflared();
    const next = tunnelStopEnv(this.switchedEnv!);
    this.stopEnvWritten = true;
    await writeFileAtomic(this.envPath, next);
    this.log('info', `COMPOSE_PROFILES=${envGet(next, 'COMPOSE_PROFILES')}, TAGAVE_TUNNEL_URL cleared in .env`);
    if (!this.input.deleteToken) {
      if (await nodeFs.stat(this.tokenPath).catch(() => null)) {
        this.log('info', `the token stays in ${TOKEN_FILE}, so turning the tunnel on again can reuse it`);
      }
      return;
    }
    // The backup first: deleting the token is the last thing the run does, so no failure follows it.
    await nodeFs.unlink(join(this.base.installDir, TOKEN_BAK)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (this.savedToken) {
      this.tokenDeleted = true;
      await nodeFs.unlink(this.tokenPath);
      this.log('info', `deleted ${TOKEN_FILE}`);
    }
  }

  private async removeCloudflared(): Promise<void> {
    let ids = await this.tunnelContainers();
    if (!ids.length) {
      this.log('info', 'no cloudflared container to remove');
      return;
    }
    // Marked before each attempt: a failed one may already have stopped cloudflared.
    if (this.tunnelService) {
      this.tunnelStopped = true;
      const rm = await this.compose(['rm', '--stop', '--force', 'tunnel']);
      if (rm.code !== 0) this.fail(`docker compose could not stop and remove cloudflared: ${tail(rm.stderr, 3)}`);
      ids = await this.tunnelContainers();
    } else {
      this.removedUndeclared = true;
    }
    if (ids.length) {
      // one the compose files no longer declare (or compose left behind)
      const rm = await this.docker(['rm', '--force', ...ids]);
      if (rm.code !== 0) this.fail(`docker could not remove cloudflared: ${tail(rm.stderr, 3)}`);
      ids = await this.tunnelContainers();
    }
    if (ids.length) this.fail(`cloudflared is still there after removing it; remove it with: docker rm --force ${ids.join(' ')}`);
    this.log('info', 'cloudflared is stopped and removed');
  }

  // -- endings -------------------------------------------------------------------------

  protected changed(): boolean {
    return this.envWritten || this.tokenDeleted;
  }

  /** Why cloudflared stays down after a failure, when this install's compose files do not declare it. */
  private get cannotRestart(): string {
    return "cloudflared was removed, and this release's compose files cannot start it again. Update tagave, then in the install folder run ./install-tagave.sh enable-tunnel";
  }

  /**
   * A stop failure after the owner signed in at the return address: that
   * address is proven, so .env stays as the switch wrote it (going back to the
   * tunnel's https address could leave no way to sign in). cloudflared is
   * started again when this run stopped it, so the profile-on .env still holds;
   * the token is kept. The run ends `failed`.
   */
  private async stopFailed(cause: string): Promise<void> {
    const at = `tagave answers at ${this.run.publicUrl}`;
    let reason: string;
    if (this.stopEnvWritten) {
      reason = `${at} and cloudflared is removed, but ${cause}`;
    } else if (this.removedUndeclared) {
      reason = `${at}; cloudflared could not be removed: ${cause}. ${this.cannotRestart}`;
    } else if (this.tunnelStopped) {
      const up = await this.compose(['up', '-d', '--no-deps', 'tunnel']);
      reason = up.code === 0
        ? `${at}; cloudflared could not be removed: ${cause}. cloudflared was started again; .env still has the tunnel profile`
        : `${at}; cloudflared could not be removed: ${cause}. cloudflared could not be started again either (${tail(up.stderr, 3)}). In the install folder, run ./install-tagave.sh disable-tunnel`;
    } else {
      reason = `${at}; cloudflared could not be removed: ${cause}`;
    }
    this.end('rollback', 'skipped');
    this.run.status = 'failed';
    this.run.reason = this.scrub(reason);
    this.log('warn', `kept ${this.run.publicUrl}: the sign-in there worked`);
  }

  protected async rollback(reason: string): Promise<void> {
    if (this.confirmed) return this.stopFailed(reason);
    this.begin('rollback');
    try {
      if (this.envWritten) {
        // From memory, not .env.bak: a failed backup write can leave an older .env.bak there.
        await writeFileAtomic(this.envPath, this.originalEnv!, false);
        this.log('info', 'put back .env as it was');
      }
      if (this.tokenDeleted) {
        const t = this.savedToken!;
        await writePrivate(this.tokenPath, t.text);
        await nodeFs.chmod(this.tokenPath, t.mode);
        await this.chown(this.tokenPath, t.uid, t.gid);
        this.log('info', `put back ${TOKEN_FILE}`);
      }
      if (this.tunnelStopped) {
        const up = await this.compose(['up', '-d', '--no-deps', 'tunnel']);
        if (up.code !== 0) throw new Error(`docker compose could not start cloudflared (${tail(up.stderr, 3)})`);
      }
      await this.restartAppAgain();
      this.end('rollback', 'done');
      this.run.status = 'rolled_back';
      if (this.removedUndeclared) {
        this.run.reason = this.scrub(`${reason}. .env and the token are back, but ${this.cannotRestart}`);
        this.log('warn', `rolled back, but ${this.cannotRestart}`);
      } else {
        this.run.reason = this.scrub(reason);
        this.log('warn', 'rolled back: the tunnel is on as before');
      }
    } catch (err) {
      const message = (err as Error).message;
      this.end('rollback', 'failed');
      this.run.status = 'rollback_failed';
      this.run.reason = this.scrub(`${reason}. The roll back did not finish: ${message}. In the install folder, run ./install-tagave.sh disable-tunnel`);
      this.log('error', `roll back failed: ${message}`);
    }
  }

  protected async succeeded(): Promise<void> {
    this.log('info', `the tunnel is off: tagave answers at ${this.run.publicUrl}`);
  }
}

/**
 * The tunnel as .env and the token file show it, with `run` (the last or
 * running tunnel run). The token file is only stat()ed: its content is never read.
 */
export async function tunnelState(installDir: string, run: TunnelRun | null): Promise<UpdaterTunnel> {
  const env = (await readText(join(installDir, '.env'))) ?? '';
  const token = await nodeFs.stat(join(installDir, TOKEN_FILE)).catch(() => null);
  return {
    on: hasProfile(env, 'tunnel'),
    publicUrl: envGet(env, 'PUBLIC_URL') || null,
    preTunnelUrl: envGet(env, 'TAGAVE_PRE_TUNNEL_URL') || null,
    tokenSavedAt: token?.isFile() ? token.mtime.toISOString() : null,
    playerBind: envGet(env, 'TAGAVE_PLAYER_BIND') || null,
    playerOn: hasProfile(env, 'player'),
    run,
  };
}
