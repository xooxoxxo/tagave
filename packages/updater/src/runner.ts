/**
 * The two things the updater talks to: the Docker CLI (with the compose
 * plugin) through the mounted socket, and the app over the internal network.
 * Both are interfaces so the state machine runs against fakes in the tests.
 */
import { spawn } from 'node:child_process';
import type { RepairCause, RepairStatus } from '@tagave/shared/updater';
import { signRequest } from './token.js';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** Extra environment for this call (overrides the install's .env in compose interpolation). */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Told each piece of stdout and stderr as it arrives (download progress). */
  onOutput?: (chunk: string) => void;
}

/** Runs `docker <args>` in the install directory. */
export type Runner = (args: string[], opts?: RunOptions) => Promise<CommandResult>;

const MAX_OUTPUT = 256 * 1024;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_CLOSE_GRACE_MS = 2_000;

export interface DockerRunnerOptions {
  /** Executable to spawn (defaults to `docker`; overridden in tests). */
  binary?: string;
  /** Time after SIGTERM before escalating to SIGKILL (default 5 s). */
  killGraceMs?: number;
  /** Time after SIGKILL before destroying hung stdio handles and resolving (default 2 s). */
  closeGraceMs?: number;
}

export function dockerRunner(cwd: string, runnerOpts: DockerRunnerOptions = {}): Runner {
  const binary = runnerOpts.binary ?? 'docker';
  const killGraceMs = runnerOpts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const closeGraceMs = runnerOpts.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  return (args, opts = {}) =>
    new Promise((resolve) => {
      const child = spawn(binary, args, {
        cwd,
        env: { ...process.env, ...(opts.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let closeTimer: ReturnType<typeof setTimeout> | null = null;
      const seen = (d: Buffer) => { try { opts.onOutput?.(d.toString()); } catch { /* progress only */ } };
      child.stdout.on('data', (d: Buffer) => { seen(d); if (stdout.length < MAX_OUTPUT) stdout += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { seen(d); if (stderr.length < MAX_OUTPUT) stderr += d.toString(); });
      const clearTimers = () => {
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (closeTimer) clearTimeout(closeTimer);
      };
      const finish = (result: CommandResult) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve(result);
      };
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            stderr += `\ntimed out after ${Math.round(opts.timeoutMs! / 1000)} s`;
            try { child.kill('SIGTERM'); } catch { /* already exited */ }
            killTimer = setTimeout(() => {
              try { child.kill('SIGKILL'); } catch { /* already exited */ }
              closeTimer = setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
                finish({ code: 124, stdout, stderr });
              }, closeGraceMs);
              closeTimer.unref();
            }, killGraceMs);
            killTimer.unref();
          }, opts.timeoutMs)
        : null;
      child.on('error', (err) => {
        finish({ code: 127, stdout, stderr: `${stderr}${err.message}` });
      });
      child.on('close', (code) => {
        finish({ code: timedOut ? 124 : (code ?? 1), stdout, stderr });
      });
    });
}

export interface HealthAnswer {
  ok: boolean;
  /** Why not, in a few words. */
  detail: string;
}

export interface VersionsAnswer {
  app: string | null;
  workers: Array<{ workerId: string; version: string | null; lastSeenAt: string }>;
}

export interface AppProbe {
  /** GET /api/v1/health answered 200 with status ok. */
  health(): Promise<HealthAnswer>;
  /** The app's version and the workers' heartbeats; null when the app does not answer. */
  versions(): Promise<VersionsAnswer | null>;
}

const PROBE_TIMEOUT_MS = 5000;

export function httpAppProbe(baseUrl: string, appSecret: string): AppProbe {
  const base = baseUrl.replace(/\/$/, '');
  return {
    async health() {
      try {
        const res = await fetch(`${base}/api/v1/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        const body = (await res.json().catch(() => ({}))) as { status?: string; database?: string; migrations?: string };
        if (res.ok && body.status === 'ok') return { ok: true, detail: 'ok' };
        return { ok: false, detail: `health answered ${res.status} (database ${body.database ?? '?'}, migrations ${body.migrations ?? '?'})` };
      } catch (err) {
        const e = err as Error;
        return { ok: false, detail: e.name === 'TimeoutError' ? 'the app does not answer within 5 s' : 'the app does not answer' };
      }
    },
    async versions() {
      const path = '/api/v1/internal/updater/versions';
      try {
        const res = await fetch(`${base}${path}`, {
          headers: signRequest(appSecret, 'GET', path),
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (res.status === 404) {
          // An app from before the updater: only its own version is known.
          const v = await fetch(`${base}/api/v1/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
          const body = (await v.json()) as { version?: string };
          return { app: body.version ?? null, workers: [] };
        }
        if (!res.ok) return null;
        return (await res.json()) as VersionsAnswer;
      } catch {
        return null;
      }
    },
  };
}

/** How a repair settled, for the app's audit entry (main.ts and cli.js repair); signed like httpMusicApp's report, and it never throws. */
export function httpRepairReport(baseUrl: string, appSecret: string): (end: { status: RepairStatus; cause: RepairCause | null }) => Promise<void> {
  const path = '/api/v1/internal/updater/repair';
  const url = `${baseUrl.replace(/\/$/, '')}${path}`;
  return async ({ status, cause }) => {
    const text = JSON.stringify({ status, cause });
    try {
      await fetch(url, { method: 'POST', headers: { ...signRequest(appSecret, 'POST', path, text), 'content-type': 'application/json' }, body: text, signal: AbortSignal.timeout(5000) });
    } catch {
      /* the run on disk still says how it ended */
    }
  };
}
