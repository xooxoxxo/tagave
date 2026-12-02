/**
 * Background activity (Library care › Activity, §5.2):
 * Compact 1-line status strip (retiring the duplicated 24px Identification
 * card) + flat hairline activity tables with 6px dot-only status labels.
 * `?job=<id>` highlights one task.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { MAINTENANCE_LABELS, type JobView, type JobsSummary } from '@tagave/shared';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import { useIdentifyStats, useKickSweep, useJobs, useRetryJob } from './useIdentify';
import type { IdentifyStatsResponse } from './useIdentify';
import { Badge, Banner, Button, Table, Td, type BadgeTone } from '../../ui/primitives';
import { formatRelativeTime } from '../../lib/format/time';
import { useMaintenanceTasks } from './useMaintenance';
import { MaintenanceTaskStatus } from './MaintenanceTaskStatus';
import { identifyRateLine, summaryMessage } from './jobsSummary';
import styles from './JobsPage.module.css';

/** How many recent entries load at a time. */
const PAGE = 100;

const n = (v: number) => v.toLocaleString('en-US');
const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;

function statusBadge(job: JobView): { tone: BadgeTone; text: string } {
  if (job.resolvedAt) return { tone: 'neutral', text: 'Fixed later' };
  if (job.retrying) return { tone: 'info', text: 'Retrying' };
  if ((job.status === 'failed' || job.status === 'interrupted') && !job.needsAttention) return { tone: 'neutral', text: 'Tried again' };
  switch (job.status) {
    case 'running': return { tone: 'info', text: 'Running' };
    case 'waiting': return { tone: 'neutral', text: 'Waiting' };
    case 'done': return { tone: 'success', text: 'Done' };
    case 'failed': return { tone: 'danger', text: 'Failed' };
    case 'interrupted': return { tone: 'warning', text: 'Stopped' };
    case 'cancelled': return { tone: 'neutral', text: 'Cancelled' };
  }
}

function problemMessage(err: unknown): string {
  const e = err as { detail?: string; title?: string } | null;
  return e?.detail || e?.title || 'Something went wrong. Try again in a moment.';
}

export function JobsPage() {
  const { libraryId } = useCurrentLibrary();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { job?: unknown };
  const focusId = typeof search.job === 'string' && search.job ? search.job : undefined;
  const [showRoutine, setShowRoutine] = useState(false);
  const [limit, setLimit] = useState(PAGE);

  const { data: stats } = useIdentifyStats(libraryId);
  const { data: maintenance } = useMaintenanceTasks(libraryId);
  const { data: jobs, isLoading, isError, isFetching } = useJobs(libraryId, { includeRoutine: showRoutine, job: focusId, limit });
  const retry = useRetryJob(libraryId);
  const [retryNote, setRetryNote] = useState<Record<string, string>>({});

  const scrolledFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusId) {
      scrolledFocusRef.current = null;
      return;
    }
    if (!jobs || scrolledFocusRef.current === focusId) return;
    const el = document.getElementById(`job-${focusId}`);
    if (el) {
      scrolledFocusRef.current = focusId;
      el.scrollIntoView({ block: 'center' });
    }
  }, [focusId, jobs]);

  if (!libraryId || isLoading) return <p className={styles.muted}>Loading activity…</p>;
  if (isError || !jobs) return <Banner tone="danger">Couldn’t load background activity.</Banner>;

  const attention = jobs.attention;
  const recent = jobs.data;
  const more = Math.max(0, jobs.pagination.total - jobs.pagination.offset - jobs.pagination.limit);
  const focusMissing = focusId !== undefined && !attention.some((j) => j.id === focusId) && !recent.some((j) => j.id === focusId);
  const clearFocus = () => void navigate({ to: '/work', search: { tab: 'activity' } });

  const onRetry = (job: JobView) => {
    setRetryNote((m) => ({ ...m, [job.id]: '' }));
    retry.mutate(job.id, {
      onSuccess: (res) => setRetryNote((m) => ({ ...m, [job.id]: res.queued ? 'Started' : 'Already queued' })),
      onError: (err) => setRetryNote((m) => ({ ...m, [job.id]: problemMessage(err) })),
    });
  };

  return (
    <div className={styles.page}>
      <StatusStrip
        summary={jobs.summary}
        running={recent.filter((j) => j.status === 'running')}
        anyRetryable={attention.some((j) => j.retryable)}
        attentionCount={attention.length}
        stats={stats}
        libraryId={libraryId}
      />

      {focusMissing && (
        <Banner tone="warning">
          Task not found.{' '}
          <Button variant="quiet" size="sm" type="button" onClick={clearFocus}>Show everything</Button>
        </Banner>
      )}

      {!!maintenance?.tasks.length && (
        <section className={styles.section} aria-labelledby="maintenance-activity">
          <h3 id="maintenance-activity" className={styles.sectionTitle}>Maintenance tasks</h3>
          <ul className={styles.maintList}>
            {maintenance.tasks.map((task) => (
              <li key={task.id} className={styles.maintItem}>
                <strong>{MAINTENANCE_LABELS[task.kind]}</strong>
                <MaintenanceTaskStatus libraryId={libraryId} task={task} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {attention.length > 0 && (
        <section className={styles.section} aria-labelledby="jobs-attention">
          <h3 id="jobs-attention" className={styles.sectionTitle}>Needs attention</h3>
          <JobTable
            jobs={attention}
            focusId={focusId}
            action={(job) => (
              <div className={styles.actionCell}>
                {job.retryable ? (
                  <Button size="sm" variant="secondary" onClick={() => onRetry(job)}
                    loading={retry.isPending && retry.variables === job.id}>
                    Retry
                  </Button>
                ) : (
                  <span className={styles.muted}>Can’t restart</span>
                )}
                {retryNote[job.id] && <span className={styles.note} role="status">{retryNote[job.id]}</span>}
              </div>
            )}
          />
        </section>
      )}

      <section className={styles.section} aria-labelledby="jobs-recent">
        <div className={styles.sectionHead}>
          <h3 id="jobs-recent" className={styles.sectionTitle}>Recent activity</h3>
          {(showRoutine || jobs.summary.routineHidden > 0) && (
            <Button size="sm" variant="ghost" onClick={() => { setShowRoutine((v) => !v); setLimit(PAGE); }} aria-pressed={showRoutine}>
              {showRoutine ? 'Hide routine' : `Show ${plural(jobs.summary.routineHidden, 'hidden entry', 'hidden entries')}`}
            </Button>
          )}
        </div>

        {recent.length > 0 ? (
          <JobTable jobs={recent} focusId={focusId} />
        ) : (
          <p className={styles.muted}>Nothing in the last 30 days</p>
        )}
        {more > 0 && (
          <div className={styles.more}>
            <span className={styles.muted}>{plural(more, 'older entry', 'older entries')}</span>
            <Button size="sm" variant="secondary" onClick={() => setLimit((l) => l + PAGE)} loading={isFetching}>
              Show {n(Math.min(more, PAGE))} more
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}

/** Compact 1-line status strip replacing the duplicated 24px Identification card. */
function StatusStrip({ summary, running, anyRetryable, attentionCount, stats, libraryId }: {
  summary: JobsSummary;
  running: JobView[];
  anyRetryable: boolean;
  attentionCount: number;
  stats: IdentifyStatsResponse | undefined;
  libraryId: string;
}) {
  const kick = useKickSweep(libraryId);
  const m = summaryMessage({
    summary,
    runningNames: running.map((j) => j.label),
    anyRetryable,
    pendingAlbums: stats && stats.sweep?.state !== 'running' ? stats.states.pending : undefined,
    relative: formatRelativeTime,
  });

  const sweepRunning = stats?.sweep?.state === 'running';
  const done = stats?.sweep?.progress.done ?? 0;
  const sweepTotal = stats?.sweep?.progress.total || (stats?.total ?? 0);
  const pct = sweepRunning && sweepTotal > 0 ? Math.min(100, Math.round((done / sweepTotal) * 100)) : 0;
  const rateLine = stats ? identifyRateLine(stats.rate, stats.etaSeconds) : null;
  const dotTone: BadgeTone = attentionCount > 0 ? 'warning' : sweepRunning || running.length > 0 ? 'info' : 'success';

  return (
    <div className={styles.statusStrip} role="status">
      <div className={styles.statusLeft}>
        <Badge variant="dot" tone={dotTone}>{m.lead}</Badge>
        {m.text && <span className={styles.stripMeta}>{m.text}</span>}
        {stats && stats.total > 0 && (
          <span className={styles.stripMeta}>
            {sweepRunning
              ? `Identifying ${n(done)}/${n(sweepTotal)} (${pct}%)${rateLine ? ` · ${rateLine}` : ''}`
              : `${n(stats.states.matched)} identified${stats.states.needsReview > 0 ? ` · ${n(stats.states.needsReview)} need review` : ''}${stats.states.unidentified > 0 ? ` · ${n(stats.states.unidentified)} unmatched` : ''}`}
          </span>
        )}
      </div>

      <div className={styles.statusRight}>
        {stats && stats.states.needsReview > 0 && (
          <Link to="/work" search={{ tab: 'review' }} className={styles.stripLink}>Review matches</Link>
        )}
        {stats && stats.states.unidentified > 0 && (
          <Link to="/work" search={{ tab: 'identify' }} className={styles.stripLink}>Identify</Link>
        )}
        {stats && !sweepRunning && stats.states.pending > 0 && (
          <Button size="sm" variant="secondary" onClick={() => kick.mutate()} loading={kick.isPending} disabled={kick.isSuccess}>
            {kick.isSuccess ? 'Started' : 'Check now'}
          </Button>
        )}
        {kick.isError && <span className={styles.error} role="alert">{problemMessage(kick.error)}</span>}
      </div>
    </div>
  );
}

function JobTable({ jobs, focusId, action }: { jobs: JobView[]; focusId: string | undefined; action?: (job: JobView) => ReactNode }) {
  return (
    <Table className={styles.table}>
      {/* Fixed columns: status and time keep their place as rows come and go. */}
      <colgroup>
        <col />
        <col className={styles.colStatus} />
        <col className={styles.colWhen} />
        {action && <col className={styles.colAction} />}
      </colgroup>
      <tbody>
        {jobs.map((job) => {
          const badge = statusBadge(job);
          return (
            <tr key={job.id} id={`job-${job.id}`} className={[styles.row, job.id === focusId ? styles.focused : ''].filter(Boolean).join(' ')}
              aria-current={job.id === focusId ? 'true' : undefined}>
              <Td className={styles.taskCell}>
                <div className={styles.task}>
                  <span className={styles.taskName}>{job.label}</span>
                  {job.summary && <span className={styles.taskSummary}>{job.summary}</span>}
                  {job.progress && (
                    <span className={styles.miniBar} aria-hidden="true">
                      <span style={{ width: `${Math.round((job.progress.done / job.progress.total) * 100)}%` }} />
                    </span>
                  )}
                  {job.error && !job.resolvedAt && <span className={styles.errorText} title={job.error}>{job.error}</span>}
                </div>
              </Td>
              <Td className={styles.statusCell}><Badge variant="dot" tone={badge.tone}>{badge.text}</Badge></Td>
              <Td className={styles.whenCell}>
                <Link to="/work" search={{ tab: 'activity', job: job.id }} className={styles.whenLink}
                  title={`${new Date(job.at).toLocaleString()} (link to this task)`}>
                  {formatRelativeTime(job.at)}
                </Link>
              </Td>
              {action && <Td className={styles.actionTd}>{action(job)}</Td>}
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
