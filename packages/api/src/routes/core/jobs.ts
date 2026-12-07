import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { eq, and, desc, gte, notInArray, sql } from 'drizzle-orm';
import { PARKED_MAINTENANCE_QUEUE, libraries, jobRuns, scanRoots } from '@tagave/db';
import { SCAN_OFFLINE_SKIP, type JobView, type JobsListResponse, type JobsSummary } from '@tagave/shared';
import { JOB_EVENTS_CHANNEL, LEGACY_JOB_EVENTS_CHANNEL } from '@tagave/shared/job';
import { getDb, getSql } from '../../db.js';
import { getBoss } from '../../boss.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { EVENTS_PING_MS, sessionWatch } from '../../lib/streamSession.js';
import { HIDDEN_JOB_TYPES, deriveJobViews, parkedJobView, retryRequest, summarizeJobs, type JobRow, type ParkedRow } from '../../lib/jobView.js';

/** How far back the activity page looks, and at most how many rows it reads. */
const WINDOW_DAYS = 30;
const WINDOW_ROWS = 1000;

type Db = ReturnType<typeof getDb>;

const rowColumns = {
  id: jobRuns.id,
  type: jobRuns.type,
  subjectType: jobRuns.subjectType,
  subjectId: jobRuns.subjectId,
  state: jobRuns.state,
  progress: jobRuns.progress,
  startedAt: jobRuns.startedAt,
  finishedAt: jobRuns.finishedAt,
  error: jobRuns.error,
  createdAt: jobRuns.createdAt,
  subjectName: scanRoots.displayName,
};

/**
 * A scan the worker opened and cancelled because its music folder is offline
 * (SCAN_OFFLINE_SKIP). A queued scan parks, and its parked row (Waiting,
 * "Music folder offline") is the one entry for that Scan press. A scan.dir run
 * in-process after a move parks nothing: the folder's return scans the whole
 * root. Either way the run is not work of its own, so every reader leaves it
 * out, and it never counts as a later attempt at an older run either.
 */
const cutOffByOffline = (r: JobRow) =>
  (r.type === 'scan.root' || r.type === 'scan.dir') && r.state === 'cancelled' && r.error === SCAN_OFFLINE_SKIP;

/**
 * The library's recent job_runs rows, newest first, without worker
 * heartbeats or scans cut off by an offline music folder. Routine rows stay
 * in: they tell older failures that a later run went fine. `jobId` is added
 * when it falls outside the window.
 */
export async function loadJobRows(db: Db, libraryId: string, jobId?: string): Promise<JobRow[]> {
  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  const rows: JobRow[] = await db
    .select(rowColumns)
    .from(jobRuns)
    .leftJoin(scanRoots, and(eq(jobRuns.subjectType, 'scan_root'), eq(scanRoots.id, jobRuns.subjectId)))
    .where(and(
      eq(jobRuns.libraryId, libraryId),
      notInArray(jobRuns.type, [...HIDDEN_JOB_TYPES]),
      gte(jobRuns.createdAt, since),
    ))
    .orderBy(desc(jobRuns.createdAt))
    .limit(WINDOW_ROWS);
  if (jobId && UUID.test(jobId) && !rows.some((r) => r.id === jobId)) {
    const extra = await db
      .select(rowColumns)
      .from(jobRuns)
      .leftJoin(scanRoots, and(eq(jobRuns.subjectType, 'scan_root'), eq(scanRoots.id, jobRuns.subjectId)))
      .where(and(eq(jobRuns.id, jobId), eq(jobRuns.libraryId, libraryId), notInArray(jobRuns.type, [...HIDDEN_JOB_TYPES])));
    // older than everything in the window, so it goes last (the rows are newest first)
    rows.push(...extra);
  }
  return rows.filter((r) => !cutOffByOffline(r));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownLibrary(db: Db, userId: string, libraryId: string): Promise<void> {
  const lib = await db
    .select({ id: libraries.id })
    .from(libraries)
    .where(eq(libraries.id, libraryId));
  if (lib.length === 0) throw new ApiError(404, 'Not Found', 'Library not found');
}

/** At most this many parked jobs are listed (a parked scan can hold many file reads). */
const PARKED_ROWS = 500;

/**
 * Work held for the library's offline music folders (parked_jobs, 0097), one
 * view per row, newest first: Waiting, "Music folder offline". A parked
 * maintenance task (queue 'maintenance') is left out: the page's Maintenance
 * section already shows that task waiting, and one piece of work is one item.
 */
export async function loadParkedViews(sql: ReturnType<typeof getSql>, libraryId: string): Promise<JobView[]> {
  const rows = await sql<ParkedRow[]>`
    select p.id::text as id, p.queue, r.display_name as "rootName", p.parked_at as "parkedAt"
      from parked_jobs p
      join scan_roots r on r.id = p.scan_root_id
     where r.library_id = ${libraryId} and p.queue <> ${PARKED_MAINTENANCE_QUEUE}
     order by p.parked_at desc
     limit ${PARKED_ROWS}`;
  return rows.map(parkedJobView);
}

/** Every visible view for the library, derived with the context of later runs, and the parked work. */
async function loadViews(db: Db, libraryId: string, jobId?: string): Promise<JobView[]> {
  const rows = await loadJobRows(db, libraryId, jobId);
  const parked = await loadParkedViews(getSql(), libraryId);
  return [...parked, ...deriveJobViews(rows, libraryId).filter((v): v is JobView => v !== null)];
}

interface JobSseSubscriber {
  readonly userId: string;
  readonly libraryId: string;
  write: (frame: string) => boolean;
  cleanup: () => void;
  close: () => void;
}

function positiveIntEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export const MAX_JOB_SSE_PER_USER = positiveIntEnv('TAGAVE_JOB_SSE_MAX_PER_USER', 8);
export const MAX_JOB_SSE_TOTAL = positiveIntEnv('TAGAVE_JOB_SSE_MAX_TOTAL', 100);

const subscribers = new Map<string, Set<JobSseSubscriber>>();
const userSubscribers = new Map<string, Set<JobSseSubscriber>>();
const allSubscribers = new Set<JobSseSubscriber>();
let listening: Promise<void> | undefined;

/** Active SSE subscriber counts (for monitoring and tests). */
export function jobStreamStats(): { total: number; libraries: number; users: number } {
  return { total: allSubscribers.size, libraries: subscribers.size, users: userSubscribers.size };
}

/** Close all open job SSE streams (used on graceful shutdown and test teardown). */
export function closeAllJobStreams(): void {
  for (const sub of [...allSubscribers]) {
    sub.close();
  }
}

/** One LISTEN connection per process (postgres.js keeps it dedicated). */
function ensureListener(fastify: FastifyInstance): Promise<void> {
  if (listening) return listening;
  const onEvent = (payload: string) => {
    let event: { type?: string; libraryId?: string } = {};
    try { event = JSON.parse(payload); } catch { return; }
    if (!event.libraryId) return;
    const subs = subscribers.get(event.libraryId);
    if (!subs) return;
    const frame = `event: ${event.type ?? 'message'}\ndata: ${payload}\n\n`;
    for (const sub of [...subs]) {
      sub.write(frame);
    }
  };
  const client = getSql();
  listening = Promise.all([JOB_EVENTS_CHANNEL, LEGACY_JOB_EVENTS_CHANNEL].map((channel) => client.listen(channel, onEvent)))
    .then(() => undefined, (err: Error) => {
      listening = undefined;
      fastify.log.error({ err }, `LISTEN ${JOB_EVENTS_CHANNEL} failed`);
    });
  return listening;
}

/**
 * What waits in pg-boss right now. Jobs delayed to a later start (retries
 * backing off, scheduled singletons) are not "waiting to start" yet. The
 * queue is shared by the whole install, not per library; a tagave install
 * has one owner. Zero when pg-boss has not created its schema yet.
 */
export async function queueCounts(db: ReturnType<typeof getDb>): Promise<JobsSummary['queue']> {
  try {
    const rows = await db.execute(sql`
      select count(*) filter (where state in ('created', 'retry') and start_after <= now())::int as waiting,
             count(*) filter (where state = 'active')::int as active
        from pgboss.job`) as unknown as Array<{ waiting: number; active: number }>;
    return { waiting: Number(rows[0]?.waiting ?? 0), active: Number(rows[0]?.active ?? 0) };
  } catch {
    return { waiting: 0, active: 0 };
  }
}

export interface JobRoutesOptions {
  maxStreamsPerUser?: number;
  maxStreamsTotal?: number;
  heartbeatMs?: number;
}

export async function createJobRoutes(fastify: FastifyInstance, opts: JobRoutesOptions = {}) {
  const maxPerUser = opts.maxStreamsPerUser ?? MAX_JOB_SSE_PER_USER;
  const maxTotal = opts.maxStreamsTotal ?? MAX_JOB_SSE_TOTAL;
  const heartbeatMs = opts.heartbeatMs ?? EVENTS_PING_MS;
  // Background activity (Library care › Background activity): plain-words views
  // of the last 30 days, heartbeats never, routine checks only on request.
  //   ?include=routine  also list scheduled checks that finished normally
  //   ?job=<id>         make sure this job is in the list (deep link)
  fastify.get('/libraries/:libraryId/jobs', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new ApiError(401, 'Unauthorized', 'Authentication required');
    }

    const { libraryId } = request.params as { libraryId: string };
    const query = request.query as Record<string, string | undefined>;
    const limit = Math.min(Math.max(parseInt(query['limit'] ?? '50', 10) || 50, 1), 500);
    const offset = Math.max(parseInt(query['offset'] ?? '0', 10) || 0, 0);
    const includeRoutine = query['include'] === 'routine';
    const focus = query['job'];

    const db = getDb();
    await ownLibrary(db, request.user.id, libraryId);

    const views = await loadViews(db, libraryId, focus);
    const shown = includeRoutine ? views : views.filter((v) => !v.routine || v.id === focus);
    // what is happening now first, then newest activity (a long run that just
    // finished outranks a short one started after it)
    const live = (v: JobView) => (v.status === 'running' || v.status === 'waiting' ? 0 : 1);
    const ordered = [...shown].sort((a, b) => live(a) - live(b) || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const attention = ordered.filter((v) => v.needsAttention);
    const rest = ordered.filter((v) => !v.needsAttention);
    const page = rest.slice(offset, offset + limit);
    const focused = focus ? rest.find((v) => v.id === focus) : undefined;
    if (focused && !page.includes(focused)) page.push(focused);
    const body: JobsListResponse = {
      attention,
      data: page,
      summary: summarizeJobs(views, views.length - shown.length, await queueCounts(db)),
      pagination: { limit, offset, total: rest.length },
    };
    reply.status(200).send(body);
  });

  // One job, in the same shape as the list.
  fastify.get(
    '/libraries/:libraryId/jobs/:jobId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, jobId } = request.params as { libraryId: string; jobId: string };
      const db = getDb();
      await ownLibrary(db, request.user.id, libraryId);

      const view = (await loadViews(db, libraryId, jobId)).find((v) => v.id === jobId);
      if (!view) throw new ApiError(404, 'Not Found', 'Job not found');
      reply.status(200).send(view);
    }
  );

  // Start a failed or interrupted job's work again. Only work that can be
  // rebuilt from the row (a folder scan, a library-wide check) is offered.
  fastify.post(
    '/libraries/:libraryId/jobs/:jobId/retry',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, jobId } = request.params as { libraryId: string; jobId: string };
      const db = getDb();
      await ownLibrary(db, request.user.id, libraryId);

      const rows = await loadJobRows(db, libraryId, jobId);
      const row = rows.find((r) => r.id === jobId);
      const view = deriveJobViews(rows, libraryId).find((v) => v?.id === jobId) ?? null;
      if (!row || !view) throw new ApiError(404, 'Not Found', 'Job not found');

      if (view.status !== 'failed' && view.status !== 'interrupted') {
        throw new ApiError(409, 'Conflict', 'This task did not fail, so there is nothing to retry.');
      }
      if (view.resolvedAt) {
        throw new ApiError(409, 'Conflict', 'A later run already finished this work.');
      }
      if (view.retrying) {
        throw new ApiError(409, 'Conflict', 'This work is already running again.');
      }
      if (!view.needsAttention) {
        throw new ApiError(409, 'Conflict', 'This work was tried again later; retry the newer attempt instead.');
      }
      const req = retryRequest(row, libraryId);
      if (!req) {
        throw new ApiError(400, 'Bad Request', 'This kind of task cannot be restarted from here.');
      }

      if (row.type === 'scan.root') {
        const [root] = await db
          .select({ validationStatus: scanRoots.validationStatus })
          .from(scanRoots)
          .where(and(eq(scanRoots.id, row.subjectId!), eq(scanRoots.libraryId, libraryId)));
        if (!root) throw new ApiError(409, 'Conflict', 'This music folder has been removed.');
        if (root.validationStatus !== 'ok') {
          throw new ApiError(409, 'Conflict', 'tagave cannot read this music folder right now. Check it under Settings › Music folders.');
        }
      }

      const boss = await getBoss();
      await boss.createQueue(req.queue);
      // a rules run records who started it again
      const data = req.queue === 'queue.autoaccept' ? { ...req.data, requestedByUserId: request.user.id } : req.data;
      const pgbossId = await boss.send(req.queue, data, { singletonKey: req.singletonKey });

      // Show the retry as waiting until the worker writes its own row.
      let newJobId: string | null = null;
      if (pgbossId) {
        const [inserted] = await db.insert(jobRuns).values({
          libraryId,
          type: row.type,
          subjectType: row.subjectType,
          subjectId: row.subjectId,
          state: 'created',
          progress: { done: 0, total: 0 },
          pgbossId,
        }).returning({ id: jobRuns.id });
        newJobId = inserted?.id ?? null;
      }

      reply.status(202).send({ queued: pgbossId !== null, jobId: newJobId });
    }
  );

  // Stream job events via SSE (spec §11.4): one LISTEN on `tagave_jobs` (and,
  // until 0.10, its pre-0.9 name `liner_jobs`) per process, fanned out to the clients of the library named in each event.
  // Workers publish job.progress/completed/failed (reportProgress) and
  // queue.changed (identification decisions); a heartbeat keeps proxies open.
  fastify.get(
    '/libraries/:libraryId/jobs/stream',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const userId = request.user.id;
      const { libraryId } = request.params as { libraryId: string };

      // Attach close listeners BEFORE any await so early disconnects never leak timers/subscribers (B-24).
      let closed = false;
      let cleanup = () => {};
      const ended = new Promise<void>((resolve) => {
        const onClose = () => {
          if (closed) return;
          closed = true;
          cleanup();
          resolve();
        };
        request.raw.once('close', onClose);
        reply.raw.once('close', onClose);
      });

      const db = getDb();

      // Verify library ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (closed || request.raw.destroyed || reply.raw.destroyed) {
        reply.hijack();
        return;
      }

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      const checkCaps = () => {
        if ((userSubscribers.get(userId)?.size ?? 0) >= maxPerUser || allSubscribers.size >= maxTotal) {
          reply.header('retry-after', '5');
          throw new ApiError(429, 'Too Many Requests', 'Too many open job event streams');
        }
      };
      checkCaps();

      await ensureListener(fastify);

      if (closed || request.raw.destroyed || reply.raw.destroyed) {
        reply.hijack();
        return;
      }

      checkCaps();

      reply.hijack();
      try {
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
      } catch {
        closed = true;
        return;
      }

      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let cleaned = false;

      const sub: JobSseSubscriber = {
        userId,
        libraryId,
        cleanup: () => {
          if (cleaned) return;
          cleaned = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
          const libSet = subscribers.get(libraryId);
          if (libSet) {
            libSet.delete(sub);
            if (libSet.size === 0) subscribers.delete(libraryId);
          }
          const userSet = userSubscribers.get(userId);
          if (userSet) {
            userSet.delete(sub);
            if (userSet.size === 0) userSubscribers.delete(userId);
          }
          allSubscribers.delete(sub);
        },
        close: () => {
          sub.cleanup();
          try { reply.raw.end(); } catch { /* already gone */ }
        },
        write: (frame: string): boolean => {
          if (cleaned || closed || reply.raw.destroyed || reply.raw.writableEnded) {
            sub.cleanup();
            return false;
          }
          try {
            reply.raw.write(frame);
            return true;
          } catch {
            sub.close();
            return false;
          }
        },
      };

      cleanup = sub.cleanup;

      const libSubs = subscribers.get(libraryId) ?? new Set<JobSseSubscriber>();
      libSubs.add(sub);
      subscribers.set(libraryId, libSubs);

      const uSubs = userSubscribers.get(userId) ?? new Set<JobSseSubscriber>();
      uSubs.add(sub);
      userSubscribers.set(userId, uSubs);

      allSubscribers.add(sub);

      const checkSession = sessionWatch(request, sub.close);
      heartbeat = setInterval(() => {
        if (sub.write(': ping\n\n')) checkSession();
      }, heartbeatMs);
      heartbeat.unref?.();

      sub.write('data: {"type":"connected"}\n\n');

      if (closed || request.raw.destroyed || reply.raw.destroyed) {
        sub.cleanup();
        return;
      }

      await ended;
    }
  );

  // Cancel a job
  fastify.post(
    '/libraries/:libraryId/jobs/:jobId/cancel',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, jobId } = request.params as { libraryId: string; jobId: string };

      const db = getDb();

      // Verify library ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      // Get job
      const jobs = await db
        .select()
        .from(jobRuns)
        .where(
          and(eq(jobRuns.id, jobId), eq(jobRuns.libraryId, libraryId))
        );

      if (jobs.length === 0) {
        throw new ApiError(404, 'Not Found', 'Job not found');
      }

      const job = jobs[0];
      if (!job) {
        // Invariant: this should never happen since we checked jobs.length > 0 above
        throw new ApiError(404, 'Not Found', 'Job not found');
      }

      if (job.state === 'completed' || job.state === 'failed' || job.state === 'cancelled') {
        throw new ApiError(
          400,
          'Bad Request',
          'Cannot cancel a job that has already finished'
        );
      }

      // Update job state to cancelled
      await db.update(jobRuns).set({ state: 'cancelled' }).where(eq(jobRuns.id, jobId));

      reply.status(200).send({
        id: jobId,
        state: 'cancelled',
      });
    }
  );

  // Pause a job
  fastify.post(
    '/libraries/:libraryId/jobs/:jobId/pause',
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!request.user) {
        throw new ApiError(401, 'Unauthorized', 'Authentication required');
      }

      const { libraryId, jobId } = request.params as { libraryId: string; jobId: string };

      const db = getDb();

      // Verify library ownership
      const lib = await db
        .select()
        .from(libraries)
        .where(
          eq(libraries.id, libraryId)
        );

      if (lib.length === 0) {
        throw new ApiError(404, 'Not Found', 'Library not found');
      }

      // Get job
      const jobs = await db
        .select()
        .from(jobRuns)
        .where(
          and(eq(jobRuns.id, jobId), eq(jobRuns.libraryId, libraryId))
        );

      if (jobs.length === 0) {
        throw new ApiError(404, 'Not Found', 'Job not found');
      }

      // Update job state to paused
      await db.update(jobRuns).set({ state: 'paused' }).where(eq(jobRuns.id, jobId));

      reply.status(200).send({
        id: jobId,
        state: 'paused',
      });
    }
  );
}
