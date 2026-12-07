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
 *              the one tagave already uses (compared as origins); compose
 *              reads its configuration. A check connector a turn-on left
 *              (CHECK_LABEL) removed: a sign-in through it would pass for one
 *              without the tunnel. Nothing else has changed yet.
 *   switch     .env with PUBLIC_URL the return address and the tunnel's
 *              address out of ALLOWED_ORIGINS (tunnelSwitchBackEnv); the
 *              profile stays, so cloudflared keeps running. TAGAVE_TUNNEL_URL
 *              is cleared here: only the app reads it, at this restart. The app
 *              (and a running player) restarted, the app healthy.
 *   confirm    confirmBy = now + 10 minutes, saved; waits for confirm() (the
 *              owner signed in at the return address) on the injected clock.
 *              No sign-in in time rolls back: "Nobody signed in at <address>
 *              within 10 minutes".
 *   stop       check connectors looked for again (a resumed run), then
 *              cloudflared stopped and removed, and none of either left
 *              (remove_tunnel_container in install-tagave.sh); then the
 *              profile out of the .env on disk (tunnelStopEnv), and
 *              secrets/tunnel-token deleted when asked. With no container to begin with, nothing is removed or
 *              started again later; a container compose does not declare is
 *              removed and not started again.
 *
 * A failure in the switch, or the timeout, rolls back: .env as it was (from
 * memory), the app restarted; cloudflared was never stopped. A failure in
 * the stop, after the sign-in, keeps the switched .env (the return address
 * is proven), starts cloudflared again when this run stopped it, keeps the
 * token and ends `failed` (stopFailed). The token is read only to mask it
 * in everything the run writes; it is never kept for a roll back: deleting
 * it is the run's very last act, so nothing after it can need it back.
 *
 * Right before the switch the run writes .updater/tunnel-snapshot.json
 * (tunnelBase.ts), and each step done after it ('stopped' once .env lost
 * the profile). An updater that restarts while the run waits at confirm,
 * with time left or the sign-in saved, resumes it (resume()); otherwise tunnelRecover.ts
 * puts the install back from the snapshot.
 */
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import type { TunnelRun, UpdaterTunnel } from '@tagave/shared/tunnel';
import { envGet, readText, writeFileAtomic } from './envFile.js';
import { TUNNEL_BACK_ADDRESS_RE, originOf, tunnelOffEnv, tunnelStopEnv, tunnelSwitchBackEnv } from './tunnelEnv.js';
import { CHECK_LABEL, TOKEN_BAK, TOKEN_FILE, STAYS_STOPPED, TunnelRunBase, WAY_OUT, checkName, hasProfile, projectOf, tail, type TunnelBaseDeps, type TunnelSnapshot } from './tunnelBase.js';

export interface TunnelOffInput {
  /** Delete secrets/tunnel-token too, once cloudflared is gone. */
  deleteToken: boolean;
}

/** How long the run waits at confirm for a sign-in at the return address. */
export const CONFIRM_TIMEOUT_MS = 10 * 60_000;

export class TunnelOffOperation extends TunnelRunBase {
  private originalEnv: string | null = null;
  private tunnelService = true;
  // what this run changed, for the roll back
  /** compose was asked to stop cloudflared (it may be down even when that failed): a failure starts it again. */
  private tunnelStopped = false;
  /** No cloudflared of this install is left (the stop checked). */
  private cloudflaredGone = false;
  private envWritten = false;
  /** Set by confirm() once the sign-in is in the snapshot; the wait reads it. */
  private confirmed = false;
  /** The sign-in is being written to the snapshot. */
  private confirming: Promise<void> | null = null;
  /** The stop wrote .env with the profile out (set once the write succeeded). */
  private stopEnvWritten = false;

  constructor(base: TunnelBaseDeps, run: TunnelRun, private readonly input: TunnelOffInput) {
    super(base, run);
    if (run.action !== 'disable') throw new Error('this run turns the tunnel on');
  }

  async execute(): Promise<TunnelRun> {
    const run = await this.drive([
      ['preflight', () => this.preflight()],
      ['switch', () => this.switchBack()],
      ['confirm', () => this.waitForSignIn()],
      ['stop', () => this.stop()],
    ]);
    await this.settleSnapshot();
    await this.persist();
    return run;
  }

  /**
   * Picks the run up again at confirm after the updater restarted (R6): the
   * sign-in already in the snapshot (the stop follows at once), or the run's
   * saved confirmBy still ahead; .env as the switch wrote it, and the
   * snapshot holding .env from before. confirm() works again from here; the
   * stop, the timeout and their endings are the same as in execute().
   */
  async resume(snapshot: TunnelSnapshot): Promise<TunnelRun> {
    this.snapshot = snapshot;
    this.originalEnv = snapshot.env;
    this.envWritten = true;
    this.confirmed = snapshot.done.includes('signed in');
    await this.maskSavedToken();
    // What the switch restarted, for a roll back.
    this.appRestarted = this.appServices(snapshot);
    const svc = await this.compose(['config', '--services'], { quiet: true, timeoutMs: 60_000 });
    if (svc.code === 0) this.tunnelService = svc.stdout.split('\n').map((s) => s.trim()).includes('tunnel');
    const deadline = Date.parse(this.run.confirmBy ?? '');
    this.log('warn', 'the updater restarted while this run waited for a sign-in: waiting again');
    const run = await this.drive([
      ['confirm', () => this.waitForSignIn(Number.isFinite(deadline) ? deadline : this.now().getTime())],
      ['stop', () => this.stop()],
    ]);
    await this.settleSnapshot();
    await this.persist();
    return run;
  }

  /**
   * The owner signed in at the return address. True only while the run waits
   * at confirm, its deadline included, and once the sign-in is in the snapshot,
   * so a restart goes on to the stop; false before, after, or once it ended.
   * Throws when the sign-in cannot be saved: the caller may try again.
   */
  async confirm(): Promise<boolean> {
    if (this.run.status !== 'running' || this.step('confirm').status !== 'running') return false;
    if (this.confirmed) return true;
    if (!this.confirming) {
      if (!(this.now().getTime() <= Date.parse(this.run.confirmBy ?? ''))) return false;
      this.confirming = this.note('signed in')
        .then(() => { this.confirmed = true; })
        .finally(() => { this.confirming = null; });
    }
    await this.confirming;
    return true;
  }

  // -- steps ---------------------------------------------------------------------------

  private async preflight(): Promise<void> {
    const env = await readText(this.envPath);
    if (env === null) this.fail(`there is no .env in ${this.base.installDir}`);
    this.originalEnv = env;
    await this.refuseLeftSnapshot();
    const role = envGet(env, 'TAGAVE_ROLE') || 'all';
    if (role !== 'all' && role !== 'app') this.fail('this computer runs only the file worker; turn the tunnel off on the app computer');
    if (!hasProfile(env, 'tunnel')) this.fail('the tunnel is already off');
    const back = this.run.publicUrl;
    if (back === '') this.fail('the address to go back to is required, like http://192.168.1.10:3100');
    const origin = originOf(back);
    if (!TUNNEL_BACK_ADDRESS_RE.test(back) || origin === null) this.fail('the address to go back to must be http or https with no path, like http://192.168.1.10:3100');
    // As a browser compares them: https://host:443 is https://host, and would confirm its own shutdown.
    if (origin === originOf(envGet(env, 'PUBLIC_URL') ?? '')) {
      // The tunnel's address, or the return address of a run whose stop failed.
      this.fail(`tagave already uses ${back}. If it goes through the tunnel, use an address that works without it, like http://192.168.1.10:3100. If not, run ./install-tagave.sh disable-tunnel in the install folder`);
    }
    // A value .env cannot take back must not surface after the sign-in.
    try {
      tunnelOffEnv(env, back);
    } catch (err) {
      this.fail((err as Error).message);
    }

    const svc = await this.compose(['config', '--services'], { quiet: true, timeoutMs: 60_000 });
    if (svc.code !== 0) this.fail(`docker compose cannot read the configuration: ${tail(svc.stderr)}`);
    this.tunnelService = svc.stdout.split('\n').map((s) => s.trim()).includes('tunnel');

    await this.maskSavedToken();
    await this.removeCheckConnectors();
    // Last, right before the first change: what a restart in the middle puts back.
    await this.takeSnapshot(env, { deleteToken: this.input.deleteToken });
  }

  /** The saved token, masked in every line from here on (an error could quote it); not kept. */
  private async maskSavedToken(): Promise<void> {
    this.mask((await nodeFs.readFile(this.tokenPath, 'utf8').catch(() => '')).trim());
  }

  /** Ids of this install's cloudflared containers, by compose's labels (tunnel_containers in install-tagave.sh). */
  private tunnelContainers(): Promise<string[]> {
    return this.containers(`com.docker.compose.project=${projectOf(this.originalEnv!)}`, 'com.docker.compose.service=tunnel');
  }

  /** Ids of the containers with every one of `labels`. */
  private async containers(...labels: string[]): Promise<string[]> {
    const res = await this.docker(['ps', '-a', '-q', ...labels.flatMap((l) => ['--filter', `label=${l}`])], { quiet: true, timeoutMs: 30_000 });
    if (res.code !== 0) this.fail(`could not list the cloudflared containers: ${tail(res.stderr, 3)}`);
    return res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  private async switchBack(): Promise<void> {
    const next = tunnelSwitchBackEnv(this.originalEnv!, this.run.publicUrl);
    this.envWritten = true;
    await writeFileAtomic(this.envPath, next);
    this.log('info', `PUBLIC_URL=${envGet(next, 'PUBLIC_URL')}, ALLOWED_ORIGINS=${envGet(next, 'ALLOWED_ORIGINS')} in .env (old file kept as .env.bak); cloudflared keeps running`);
    await this.restartApp();
    this.log('info', `tagave answers healthy at ${this.run.publicUrl}`);
  }

  /** `deadline`: a resumed run's saved one; a new wait has 10 minutes. */
  private async waitForSignIn(deadline = this.now().getTime() + CONFIRM_TIMEOUT_MS): Promise<void> {
    this.run.confirmBy = new Date(deadline).toISOString();
    this.log('info', `waiting for a sign-in at ${this.run.publicUrl} until ${this.run.confirmBy}`);
    await this.persist();
    try {
      while (!this.confirmed) {
        if (this.now().getTime() >= deadline) {
          // One taken in time and still being saved counts.
          await this.confirming?.catch(() => undefined);
          if (this.confirmed) break;
          this.fail(`Nobody signed in at ${this.run.publicUrl} within 10 minutes`);
        }
        await this.sleep(this.base.config.pollMs);
      }
    } finally {
      this.run.confirmBy = null;
    }
    this.log('info', `signed in at ${this.run.publicUrl}`);
  }

  private async stop(): Promise<void> {
    await this.removeCloudflared();
    this.cloudflaredGone = true;
    // .env as it is now: anything else written since the switch stays.
    const env = await readText(this.envPath);
    if (env === null) this.fail(`there is no .env in ${this.base.installDir}`);
    const next = tunnelStopEnv(env);
    await writeFileAtomic(this.envPath, next);
    this.stopEnvWritten = true;
    this.log('info', `COMPOSE_PROFILES=${envGet(next, 'COMPOSE_PROFILES')}, TAGAVE_TUNNEL_URL cleared in .env`);
    // From here a restart finishes the run: cloudflared is gone and .env says so.
    await this.note('stopped');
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
    if (await nodeFs.stat(this.tokenPath).catch(() => null)) {
      await nodeFs.unlink(this.tokenPath);
      this.log('info', `deleted ${TOKEN_FILE}`);
    }
  }

  /** Check connectors a turn-on could not remove: they serve the public address too. Before the switch, and again before cloudflared, so a failure stops nothing. */
  private async removeCheckConnectors(): Promise<void> {
    const project = projectOf(this.originalEnv!);
    const label = `${CHECK_LABEL}=${project}`;
    let ids = await this.containers(label);
    if (!ids.length) return;
    const rm = await this.docker(['rm', '--force', ...ids]);
    if (rm.code !== 0) this.fail(`docker could not remove the check connector ${checkName(project)} (${tail(rm.stderr, 3)}); remove it with: docker rm --force ${ids.join(' ')}`);
    ids = await this.containers(label);
    if (ids.length) this.fail(`the check connector ${checkName(project)} is still there after removing it; remove it with: docker rm --force ${ids.join(' ')}`);
    this.log('info', 'removed a check connector an earlier run left');
  }

  private async removeCloudflared(): Promise<void> {
    await this.removeCheckConnectors();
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
    return this.envWritten;
  }

  /**
   * A stop failure after the owner signed in at the return address: that
   * address is proven, so .env stays as the switch wrote it (going back to the
   * tunnel's https address could leave no way to sign in). cloudflared is
   * started again when it ran before and this run stopped it, so the profile-on .env still holds;
   * the token is kept. The run ends `failed`. Every ending that leaves the
   * tunnel profile on in .env names the way out (WAY_OUT).
   */
  private async stopFailed(cause: string): Promise<void> {
    const at = `tagave answers at ${this.run.publicUrl}`;
    const what = this.cloudflaredGone ? `cloudflared was removed, but .env could not be written: ${cause}` : `cloudflared could not be removed: ${cause}`;
    let reason: string;
    if (this.stopEnvWritten) {
      reason = `${at} and cloudflared is removed, but ${cause}`;
    } else if (this.tunnelStopped && !this.ran) {
      reason = `${at}; ${what}. ${STAYS_STOPPED}; .env still has the tunnel profile. ${WAY_OUT}`;
    } else if (this.tunnelStopped) {
      const up = await this.compose(['up', '-d', '--no-deps', 'tunnel']);
      reason = up.code === 0
        ? `${at}; ${what}. cloudflared was started again; .env still has the tunnel profile. ${WAY_OUT}`
        : `${at}; ${what}. cloudflared could not be started again either (${tail(up.stderr, 3)}). ${WAY_OUT}`;
    } else {
      reason = `${at}; ${what}. ${WAY_OUT}`;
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
      // cloudflared was never stopped: that comes only after the sign-in (stopFailed).
      await this.restartAppAgain();
      this.end('rollback', 'done');
      this.run.status = 'rolled_back';
      this.run.reason = this.scrub(reason);
      this.log('warn', `rolled back: the tunnel is ${this.ran ? 'on' : 'stopped'} as before`);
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
