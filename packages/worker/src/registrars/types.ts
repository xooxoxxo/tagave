import type { Job, ScheduleOptions, SendOptions, WorkOptions } from 'pg-boss';
import type { WorkerContext } from '../lib/context.js';
import type { FolderWatch } from '../lib/folderWatch/watch.js';
import { batchOutput, parkable, settleBatch } from '../lib/parking.js';

export interface ParkSpec<T> {
  rootOf: (data: T) => string | null | Promise<string | null>;
  singletonKey: (data: T) => string | null;
}

export interface ScheduleSpec {
  cron: string;
  data?: object;
  options?: ScheduleOptions;
}

export interface BootSendSpec {
  data?: object;
  options?: SendOptions;
}

/**
 * Declarative pg-boss queue registration: names the queue, which gated queue
 * it rides with, its work options/concurrency, optional offline parking,
 * schedules, and boot sends.
 */
export interface QueueRegistration<T extends object = any> {
  queue: string;
  /** Gated queue in TAGAVE_QUEUES this handler rides with (defaults to `queue`). */
  gate?: string;
  options?: WorkOptions;
  /** Number of independent `boss.work()` pollers (defaults to 1). */
  concurrency?: number;
  /**
   * When set, every job runs through `parkable()` so an offline music folder
   * parks the job instead of failing it.
   */
  park?: ParkSpec<T>;
  /**
   * When true (with `park`), run jobs in the batch concurrently via
   * `settleBatch()` instead of sequentially.
   */
  settle?: boolean;
  /** Per-job handler (used when `park` is set, or for standard sequential queues). */
  run?: (job: Job<T>) => Promise<unknown>;
  /** Return single result when batch has 1 item (default: false unless `park` uses `batchOutput`). */
  returnOutput?: boolean;
  /** Custom raw batch handler (overrides `run` / `park`). */
  work?: (jobs: Job<T>[]) => Promise<unknown>;
  schedules?: ScheduleSpec[];
  bootSends?: BootSendSpec[];
  /** Runs once after `boss.work()` is registered for this queue. */
  onStart?: () => Promise<void> | void;
}

export interface RegistrarDeps {
  ctx: WorkerContext;
  setFolderWatch: (watch: FolderWatch) => void;
}

/**
 * Register every queue whose gate matches `wants(gate)`, preserving exact
 * `parkable`, `settleBatch`, `batchOutput`, schedule, and boot-send behavior.
 */
export async function applyQueueRegistrations(
  ctx: WorkerContext,
  registrations: readonly QueueRegistration[],
  wants: (gate: string) => boolean,
): Promise<void> {
  const { boss } = ctx;
  for (const reg of registrations) {
    const gate = reg.gate ?? reg.queue;
    if (!wants(gate)) continue;

    const opts: WorkOptions = reg.options ?? { batchSize: 1 };
    const concurrency = reg.concurrency ?? 1;

    const handler = reg.work
      ? reg.work
      : reg.park
        ? async (jobs: Job<any>[]) => {
            const park = reg.park!;
            const run = reg.run!;
            const runParked = (job: Job<any>) =>
              parkable(ctx, reg.queue, park.rootOf, park.singletonKey, (j) => run(j as Job<any>))(job);
            if (reg.settle) return settleBatch(ctx, reg.queue, jobs, runParked);
            const results = [];
            for (const job of jobs) results.push(await runParked(job));
            return reg.returnOutput === false ? undefined : batchOutput(results);
          }
        : async (jobs: Job<any>[]) => {
            const run = reg.run!;
            if (!reg.returnOutput) {
              for (const job of jobs) await run(job);
              return;
            }
            const results = [];
            for (const job of jobs) results.push(await run(job));
            return results.length === 1 ? results[0] : results;
          };

    for (let i = 0; i < concurrency; i++) {
      await boss.work(reg.queue, opts, handler);
    }

    for (const s of reg.schedules ?? []) {
      await boss.schedule(reg.queue, s.cron, s.data ?? {}, s.options ?? {});
    }
    for (const b of reg.bootSends ?? []) {
      await boss.send(reg.queue, b.data ?? {}, b.options ?? {});
    }
    if (reg.onStart) await reg.onStart();
  }
}
