/**
 * A tunnel run the updater found still `running` when it started (R6): the
 * process died in the middle of it. The run's snapshot
 * (.updater/tunnel-snapshot.json, tunnelBase.ts) says what the install was
 * before and how far the run got; .env.bak is never used (the stop step of
 * turn off writes over it).
 *
 * Turn on, or turn off before the sign-in at the return address: rolled
 * back.
 *   - the check connector <project>-tunnel-check removed, when it carries
 *     this install's label;
 *   - the token: a pasted token not yet swapped in goes (.tunnel-token.new),
 *     and the old file is as it was (put back from .tunnel-token.bak when a
 *     swap stopped between its renames; its owner and mode as the snapshot
 *     says). A token swapped in while cloudflared ran stays (R4: Cloudflare
 *     may refuse the old one), with the TAGAVE_TUNNEL_USER that can read
 *     it; when it did not run before, the old file is put back, or the new
 *     one removed when there was none;
 *   - .env as the snapshot holds it;
 *   - cloudflared (turn on): one that ran before is recreated when the run
 *     had begun to replace it ('replacing'). Before that it still serves on
 *     the old token, which Cloudflare may refuse for a new start: left alone
 *     while it runs, started when it does not (the host restarted). One that
 *     did not run before is removed, whatever the profile says. Turn off
 *     never stopped it before the sign-in;
 *   - the app (and a player that ran before) brought up on that .env, and the app healthy.
 *   The run ends `rolled_back`, "The updater restarted during the run", with
 *   leftChanged when the check connector could not be removed.
 *
 * Turn on with its last step done (only the ending was not saved): nothing
 * is rolled back, the run ends `succeeded`.
 *
 * Turn off after the sign-in: the return address is proven, so it stays.
 *   - .env still had the profile (the stop had not written it), or .env
 *     cannot be read (nothing is inferred from it, and the token is never
 *     deleted on a guess): cloudflared is started again when it ran before,
 *     as a failed stop does (tunnelOff.ts stopFailed), and the run ends
 *     `failed`, naming disable-tunnel;
 *   - .env had lost the profile ('stopped'): only deleting the token was
 *     left; it is done when asked, and the run ends `succeeded`.
 *
 * The snapshot, and .tunnel-token.bak, go once the ending is saved, after
 * anything but a roll back that did not finish. A turn off waiting at
 * confirm with time left, or with the sign-in saved, is not recovered here:
 * TunnelOffOperation.resume() goes on with it.
 */
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import type { TunnelRun } from '@tagave/shared/tunnel';
import { readText, writeFileAtomic } from './envFile.js';
import { withTunnelUser } from './tunnelEnv.js';
import {
  TOKEN_BAK, TOKEN_FILE, TOKEN_NEW, TUNNEL_SNAPSHOT_FILE, TunnelRunBase, KEPT_NOT_USED, KEPT_NEW_TOKEN, STAYS_STOPPED, WAY_OUT, checkLeft, hasProfile, projectOf, readTunnelSnapshot, tail, type TunnelBaseDeps,
  type TunnelSnapshot,
} from './tunnelBase.js';

export const RESTARTED_DURING_TUNNEL = 'The updater restarted during the run';

const exists = (path: string) => nodeFs.stat(path).then(() => true, () => false);

async function unlinkIfThere(path: string): Promise<void> {
  try {
    await nodeFs.unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * A run saved as ended whose updater died before its clean-up: what the run
 * would have deleted last, its .tunnel-token.bak and its snapshot. Nothing
 * after a roll back that did not finish, and never a .bak that holds the only
 * token. Never throws.
 */
export async function tidyEndedRun(installDir: string, run: TunnelRun): Promise<void> {
  if (run.status === 'running' || run.status === 'rollback_failed') return;
  if ((await readTunnelSnapshot(installDir))?.runId !== run.id) return;
  if (run.action === 'enable' && (await exists(join(installDir, TOKEN_FILE)))) await unlinkIfThere(join(installDir, TOKEN_BAK)).catch(() => undefined);
  await unlinkIfThere(join(installDir, TUNNEL_SNAPSHOT_FILE)).catch(() => undefined);
}

export class TunnelRecovery extends TunnelRunBase {
  private readonly bakPath: string;
  private readonly newPath: string;

  constructor(base: TunnelBaseDeps, run: TunnelRun, private readonly snap: TunnelSnapshot) {
    super(base, run);
    this.snapshot = snap;
    this.bakPath = join(base.installDir, TOKEN_BAK);
    this.newPath = join(base.installDir, TOKEN_NEW);
  }

  async execute(): Promise<TunnelRun> {
    const cut = this.run.steps.find((s) => s.status === 'running');
    this.log('error', `the updater restarted in the middle of this run${cut ? ` (at "${cut.label}")` : ''}`);
    // The stop writes .env without the profile only once cloudflared is gone: read from disk too,
    // as a restart may come between that write and its note.
    // Missing or unreadable: says nothing about the stop (T9).
    const onDisk = await readText(this.envPath).catch(() => null);
    if (onDisk === null) this.log('warn', '.env cannot be read: the stop is not taken as done');
    const stopped = this.run.action === 'disable'
      && (this.snap.done.includes('stopped') || (this.snap.done.includes('confirm') && onDisk !== null && !hasProfile(onDisk, 'tunnel')));
    const on = this.run.action === 'enable' && this.snap.done.includes('verify');
    if (cut) this.end(cut.id, stopped || on ? 'done' : 'failed');
    for (const s of this.run.steps) if (s.status === 'pending' && s.id !== 'rollback') s.status = 'skipped';
    try {
      if (on) {
        this.end('rollback', 'skipped');
        this.run.status = 'succeeded';
        this.log('info', `the tunnel is on: tagave answers at ${this.run.publicUrl}`);
      } else if (stopped) await this.finishStop();
      else if (this.run.action === 'disable' && this.snap.done.includes('confirm')) await this.keepReturnAddress();
      else await this.rollBack();
    } catch (err) {
      // finishStop and keepReturnAddress only: rollBack ends the run itself.
      this.end('rollback', 'skipped');
      this.run.status = 'failed';
      this.run.reason = this.scrub(`${RESTARTED_DURING_TUNNEL}. ${(err as Error).message}`);
    }
    this.run.confirmBy = null;
    this.run.finishedAt = this.now().toISOString();
    // Saved as ended first: until then a second recovery may need .bak and the snapshot.
    const saved = await this.saveEnd();
    if (saved && this.run.status !== 'rollback_failed' && this.run.action === 'enable') {
      await unlinkIfThere(this.bakPath).catch((err: Error) => this.log('warn', `could not delete ${TOKEN_BAK}; delete it by hand: ${err.message}`));
    }
    await this.settleSnapshot();
    await this.persist();
    return this.run;
  }

  // -- turn off after the sign-in --------------------------------------------------

  private async finishStop(): Promise<void> {
    if (this.snap.deleteToken) {
      await unlinkIfThere(this.bakPath);
      await unlinkIfThere(this.tokenPath);
      this.log('info', 'deleted the token');
    }
    this.end('rollback', 'skipped');
    this.run.status = 'succeeded';
    this.log('info', `the tunnel is off: tagave answers at ${this.run.publicUrl}`);
  }

  private async keepReturnAddress(): Promise<void> {
    const at = `${RESTARTED_DURING_TUNNEL}. tagave answers at ${this.run.publicUrl}`;
    // A Docker that cannot even be asked reads like one that refused: the reason names the way out.
    const up = this.ran ? await this.compose(['up', '-d', '--no-deps', 'tunnel']).catch((err: Error) => ({ code: -1, stdout: '', stderr: err.message })) : null;
    this.end('rollback', 'skipped');
    this.run.status = 'failed';
    this.run.reason = this.scrub(up === null
      ? `${at}; ${STAYS_STOPPED}, and .env still has the tunnel profile. ${WAY_OUT}`
      : up.code === 0
      ?`${at}; cloudflared was started again, and .env still has the tunnel profile. ${WAY_OUT}`
      : `${at}; cloudflared could not be started again (${tail(up.stderr, 3)}). ${WAY_OUT}`);
    this.log('warn', `kept ${this.run.publicUrl}: the sign-in there worked`);
  }

  // -- roll back -------------------------------------------------------------------

  /** The token as the snapshot says, keeping one that was swapped in while cloudflared ran (R4): true when it kept the new one. */
  private async restoreToken(): Promise<boolean> {
    const noted = this.snap.done.includes('token swapped')
      // cut off between the swap's renames: done once the .new file is gone and the token is there
      || (this.snap.done.includes('swapping') && !(await exists(this.newPath)) && (await exists(this.tokenPath)));
    // .bak stays until the run is saved as ended: without it the old token is back in its place already.
    const swapped = noted && (!this.snap.token.existed || (await exists(this.bakPath)));
    if (!swapped) {
      await unlinkIfThere(this.newPath);
      if (!this.snap.token.existed) return false;
      if (!(await exists(this.tokenPath)) && (await exists(this.bakPath))) {
        await nodeFs.rename(this.bakPath, this.tokenPath);
        this.log('info', `put back ${TOKEN_FILE} from ${TOKEN_BAK}`);
      }
      await this.restoreOwner();
    } else if (this.ran) {
      this.log('info', `the new token stays in ${TOKEN_FILE} (Cloudflare may refuse the old one already)`);
      return true;
    } else if (this.snap.token.existed) {
      await nodeFs.rename(this.bakPath, this.tokenPath);
      this.log('info', `put back ${TOKEN_FILE} from ${TOKEN_BAK}`);
      await this.restoreOwner();
    } else {
      await unlinkIfThere(this.tokenPath);
      this.log('info', `removed the new ${TOKEN_FILE}`);
    }
    return false;
  }

  /** The kept token's owner and mode as before (the run may have handed it to cloudflared's user). */
  private async restoreOwner(): Promise<void> {
    const { uid, gid, mode } = this.snap.token;
    const st = await nodeFs.stat(this.tokenPath).catch(() => null);
    if (!st) return;
    if (uid !== null && gid !== null && (st.uid !== uid || st.gid !== gid)) await this.chown(this.tokenPath, uid, gid);
    if (mode !== null && (st.mode & 0o7777) !== mode) await nodeFs.chmod(this.tokenPath, mode);
  }

  private async rollBack(): Promise<void> {
    this.begin('rollback');
    const enable = this.run.action === 'enable';
    const project = projectOf(this.snap.env);
    let keptNew = false;
    let left = false;
    /** cloudflared still runs as it did before the run. */
    let untouched = false;
    try {
      if (enable) {
        left = (await this.dropCheck(project)) !== null;
        keptNew = await this.restoreToken();
      }
      const back = keptNew ? withTunnelUser(this.snap.env, this.snap.tunnelUser) : this.snap.env;
      await writeFileAtomic(this.envPath, back, false);
      this.log('info', back === this.snap.env ? 'put back .env as it was' : 'put back .env as it was, but for TAGAVE_TUNNEL_USER: it goes with the new token');
      const replacing = this.snap.done.includes('replacing');
      // One that keeps restarting does not serve: it may not be able to read a new token.
      untouched = enable && this.ran && !replacing && (await this.servicesUp(['running'])).includes('tunnel');
      if (enable && !untouched) {
        const res = this.ran
          ? await this.compose(['up', '-d', '--no-deps', ...(replacing ? ['--force-recreate'] : []), 'tunnel'])
          : await this.compose(['rm', '--stop', '--force', 'tunnel']);
        if (res.code !== 0) throw new Error(`docker compose could not ${!this.ran ? 'remove' : replacing ? 'recreate' : 'start'} cloudflared (${tail(res.stderr, 3)})`);
      }
      this.appRestarted = this.appServices(this.snap);
      await this.restartAppAgain();
      this.end('rollback', left ? 'failed' : 'done');
      this.run.status = 'rolled_back';
      this.run.leftChanged = keptNew || left;
      const extra = [...(keptNew ? [untouched ? KEPT_NOT_USED : KEPT_NEW_TOKEN] : []), ...(left ? [checkLeft(project)] : [])];
      this.run.reason = extra.length ? `${RESTARTED_DURING_TUNNEL}. ${extra.join(' ')}` : RESTARTED_DURING_TUNNEL;
      this.log('warn', `rolled back: the tunnel is ${this.ran ? 'on' : hasProfile(this.snap.env, 'tunnel') ? 'stopped' : 'off'} as before`);
    } catch (err) {
      const message = (err as Error).message;
      this.end('rollback', 'failed');
      this.run.status = 'rollback_failed';
      this.run.reason = this.scrub(`${RESTARTED_DURING_TUNNEL}. The roll back did not finish: ${message}. In the install folder, run ./install-tagave.sh disable-tunnel`);
      this.log('error', `roll back failed: ${message}`);
    }
  }

  // -- unused: the recovery drives itself ---------------------------------------------

  protected changed(): boolean {
    return true;
  }

  protected async rollback(): Promise<void> {
    await this.rollBack();
  }

  protected async succeeded(): Promise<void> {}
}
