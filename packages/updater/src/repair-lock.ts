/**
 * One repair, music self-heal, module run or tunnel run at a time on an
 * install, across processes.
 * The updater service (Repair button, a held update's repair, the self-heal
 * timer, module and tunnel runs) and the installer's one-off (cli.js repair,
 * cli.js module) move the same parts and write the same .env;
 * each process already keeps its own runs apart (the service's claim, the
 * healer's queue), and this file keeps the processes apart.
 *
 * install-tagave.sh holds it too, as a tunnel run for enable-tunnel and
 * disable-tunnel, and as 'update' for update (tunnel_lock there: the same body
 * and staleness rules). An updater from before a holder's name existed takes
 * it for a repair's and judges it by its file time, which each beat renews.
 *
 * .updater/repair.lock is created exclusively (O_EXCL) by whoever starts and
 * removed when it ends. The holder writes the time into it again every
 * beatMs. A lock whose time is older than staleMs was left by a process that
 * died without letting go (SIGKILL, a host restart) and is taken over: a hard
 * link to it is read, and the path removed only when it still holds the file
 * that looked stale, so the path is never empty while another taker looks.
 *
 * A caller that finds the lock held is told who holds it (LockHolder) and
 * does nothing: that is "already running", never a failure.
 */
import { randomUUID } from 'node:crypto';
import { link, open, readFile, stat, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mkdirKeepingOwner } from './safe-write.js';

export const REPAIR_LOCK_FILE = '.updater/repair.lock';

/** Who holds the lock: a repair (any trigger), a self-heal attempt, a module run, a tunnel run or install-tagave.sh update. */
export type LockHolder = 'repair' | 'heal' | 'module' | 'tunnel' | 'update';
const HOLDERS: readonly unknown[] = ['repair', 'heal', 'module', 'tunnel', 'update'] satisfies LockHolder[];

/** Ends a hold: removes the lock when it is still this one. Safe to call twice. */
export type Release = () => Promise<void>;

/** Not taken: `holder` has it; null when the lock cannot be written here at all. */
export type LockAttempt = { ok: true; release: Release } | { ok: false; holder: LockHolder | null };

interface LockBody {
  token: string;
  holder: LockHolder;
  /** When the holder last wrote it (ISO). */
  at: string;
}

export interface RepairLockOptions {
  installDir: string;
  now?: () => number;
  /** A lock not written for this long is left over and taken over (default 90 s). */
  staleMs?: number;
  /** How often a holder writes its time (default 20 s). */
  beatMs?: number;
  /** Gives the open lock file its owner (tests). */
  chown?: (file: FileHandle, uid: number, gid: number) => Promise<void>;
}

const isCode = (err: unknown, code: string) => (err as NodeJS.ErrnoException)?.code === code;

export class RepairLock {
  private readonly path: string;
  private readonly now: () => number;
  private readonly staleMs: number;
  private readonly beatMs: number;

  constructor(private readonly opts: RepairLockOptions) {
    this.path = join(opts.installDir, REPAIR_LOCK_FILE);
    this.now = opts.now ?? Date.now;
    this.staleMs = opts.staleMs ?? 90_000;
    this.beatMs = opts.beatMs ?? 20_000;
  }

  /** Takes the lock for `holder`, or says who has it. Never throws: a lock that cannot be written is not taken. */
  async acquire(holder: LockHolder): Promise<LockAttempt> {
    try {
      await mkdirKeepingOwner(join(this.opts.installDir, '.updater'), 0o700);
      // Twice: once more after a lock that was released, or was stale, in between.
      for (let attempt = 0; attempt < 2; attempt++) {
        const body: LockBody = { token: randomUUID(), holder, at: new Date(this.now()).toISOString() };
        try {
          await this.create(JSON.stringify(body));
          return { ok: true, release: this.hold(body) };
        } catch (err) {
          if (!isCode(err, 'EEXIST')) return { ok: false, holder: null };
        }
        const seen = await this.read(this.path);
        if (seen === 'missing') continue;
        // A body that cannot be read (half written) counts as a repair's.
        if (!(await this.stale(seen))) return { ok: false, holder: seen?.holder ?? 'repair' };
        if (!(await this.takeOver(seen))) return { ok: false, holder: seen?.holder ?? 'repair' };
      }
      // Taken over twice in a row by others: someone has it.
      return { ok: false, holder: 'repair' };
    } catch {
      /* the folder cannot be written: not taken */
    }
    return { ok: false, holder: null };
  }

  /**
   * The new lock file, owned like its folder so install-tagave.sh can read it
   * without sudo. Through the open file, never by path: the folder's owner
   * could swap the path for a link. Not allowed: the lock is taken all the same.
   */
  private async create(body: string): Promise<void> {
    const fh = await open(this.path, 'wx', 0o600);
    try {
      await fh.writeFile(body);
      const chown = this.opts.chown ?? ((f: FileHandle, uid: number, gid: number) => f.chown(uid, gid));
      await stat(dirname(this.path)).then((folder) => chown(fh, folder.uid, folder.gid)).catch(() => undefined);
    } finally {
      await fh.close();
    }
  }

  /** Who holds the lock now, without taking it; null when nobody does (or it is stale). */
  async heldBy(): Promise<LockHolder | null> {
    const seen = await this.read(this.path);
    return seen === 'missing' || (await this.stale(seen)) ? null : seen?.holder ?? 'repair';
  }

  /** The lock's body; null when it cannot be read as one (half written, or not ours); 'missing' when there is none. */
  private async read(path: string): Promise<LockBody | null | 'missing'> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      return isCode(err, 'ENOENT') ? 'missing' : null;
    }
    try {
      const b = JSON.parse(text) as Partial<LockBody>;
      return typeof b.token === 'string' && HOLDERS.includes(b.holder) && typeof b.at === 'string' ? (b as LockBody) : null;
    } catch {
      return null;
    }
  }

  /** Not written for staleMs: by its time, or (a body that cannot be read) by the file's own. */
  private async stale(seen: LockBody | null): Promise<boolean> {
    let at = seen ? Date.parse(seen.at) : NaN;
    if (Number.isNaN(at)) at = await stat(this.path).then((s) => s.mtimeMs, () => this.now());
    return this.now() - at >= this.staleMs;
  }

  /**
   * Removes the stale lock without ever leaving the path empty while it is
   * looked at: a second name for the file at the path (a hard link), read;
   * the path is removed only when that file is still the one that looked
   * stale and is still the one at the path. A taker that comes second finds
   * the first one's fresh lock there and leaves it alone. True when the way
   * is clear to try again.
   */
  private async takeOver(seen: LockBody | null): Promise<boolean> {
    const aside = `${this.path}.${randomUUID()}.stale`;
    try {
      await link(this.path, aside);
    } catch {
      return true; // gone already: try again
    }
    try {
      const moved = await this.read(aside);
      if (moved === 'missing' || (moved?.token ?? null) !== (seen?.token ?? null)) return false;
      // Still the same file at the path (no taker replaced it in between)?
      const [atPath, ours] = await Promise.all([stat(this.path).catch(() => null), stat(aside)]);
      if (!atPath) return true;
      if (atPath.ino !== ours.ino || atPath.dev !== ours.dev) return false;
      await unlink(this.path).catch(() => undefined);
      return true;
    } finally {
      await unlink(aside).catch(() => undefined);
    }
  }

  /** Writes the time again every beatMs while it is still this lock; the release removes it. */
  private hold(body: LockBody): Release {
    let held = true;
    const beat = async () => {
      if (!held) return;
      const now = await this.read(this.path);
      if (now === 'missing' || now?.token !== body.token) {
        // Taken over (this process stalled past staleMs): it is no longer ours to write.
        held = false;
        clearInterval(timer);
        return;
      }
      // r+ never makes a new lock: a lock released or taken over in between stays so.
      // Truncate explicitly so trailing bytes from a longer prior body never corrupt JSON.
      const payload = Buffer.from(JSON.stringify({ ...body, at: new Date(this.now()).toISOString() }), 'utf8');
      let fh;
      try {
        fh = await open(this.path, 'r+');
        await fh.write(payload, 0, payload.byteLength, 0);
        await fh.truncate(payload.byteLength);
      } catch {
        /* lock released or taken over in between */
      } finally {
        await fh?.close().catch(() => undefined);
      }
    };
    const timer = setInterval(() => void beat().catch(() => undefined), this.beatMs);
    timer.unref();
    return async () => {
      if (!held) return;
      held = false;
      clearInterval(timer);
      const now = await this.read(this.path);
      if (now !== 'missing' && now?.token === body.token) await unlink(this.path).catch(() => undefined);
    };
  }
}
