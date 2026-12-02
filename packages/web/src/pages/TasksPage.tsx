/**
 * Library care › Tasks (§5.2): 2-pane Master-Detail studio workbench for
 * confirmed library gaps. Strips verbose 25-word imperative prose duplication
 * into clean 2-line queue rows on the left, with full missing tracks, folder
 * path, inline note editor, and Remove in the right detail pane.
 */
import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { TASK_NOTE_MAX, clockOf, type GapTask } from '@tagave/shared';
import { useCurrentLibrary } from '../hooks';
import { useGapTasks, useRecheckGaps, useSaveTaskNote } from '../hooks/useGaps';
import { ReopenGapButton } from '../components/GapChoices';
import { Button, CoverArt, EmptyState, Input, LinkButton } from '../components/ui';
import { CareDetailPane, CareFilterBar, CareQueueRow, CareSplitPane } from '../components/care/CareSplitPane';
import { doneLabel, missingOf, missingTrackLabel, taskShortAction, type MissingTrack } from '../utils/gapTasks';
import styles from './TasksPage.module.css';

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

function trackDuration(t: MissingTrack): string {
  return typeof t.lengthMs === 'number' && Number.isFinite(t.lengthMs) ? clockOf(t.lengthMs) : '–:––';
}

function TaskNoteEditor({ task }: { task: GapTask }) {
  const [draft, setDraft] = useState(task.note ?? '');
  const save = useSaveTaskNote();
  const dirty = draft !== (task.note ?? '');

  useEffect(() => {
    setDraft(task.note ?? '');
  }, [task.id, task.note]);

  return (
    <form
      className={styles.noteForm}
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || save.isPending) return;
        save.mutate({ id: task.id, note: draft });
      }}
    >
      <label htmlFor={`task-note-${task.id}`} className={styles.sectionLabel}>Note</label>
      <div className={styles.noteRow}>
        <Input
          id={`task-note-${task.id}`}
          dense
          placeholder="Where to look, who has the CD…"
          maxLength={TASK_NOTE_MAX}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        {dirty && (
          <>
            <Button type="submit" variant="secondary" size="sm" loading={save.isPending}>Save</Button>
            <Button variant="quiet" size="sm" onClick={() => setDraft(task.note ?? '')}>Reset</Button>
          </>
        )}
      </div>
      {save.isSuccess && !dirty && <span className={styles.status} role="status">Saved</span>}
      {save.isError && <span className={styles.error} role="alert">Couldn’t save the note.</span>}
    </form>
  );
}

export function TasksPanel() {
  const { libraryId } = useCurrentLibrary();
  const { data, isLoading, isError, refetch } = useGapTasks(libraryId);
  const recheck = useRecheckGaps(libraryId);
  const [bucket, setBucket] = useState<'todo' | 'done'>('todo');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const todo = data?.todo ?? [];
  const done = data?.done ?? [];
  const items = bucket === 'todo' ? todo : done;

  if (isError) {
    return (
      <div className={styles.errorWrap}>
        <p role="alert" className={styles.error}>
          Couldn’t load tasks. <Button variant="quiet" size="sm" onClick={() => void refetch()}>Try again</Button>
        </p>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <CareSplitPane
        items={items}
        getId={(t) => t.id}
        selectedId={selectedId}
        onSelect={setSelectedId}
        listLabel="Tasks"
        mobileBackLabel="Tasks"
        toolbar={
          <div className={styles.toolbarRow}>
            <CareFilterBar
              label="Task status"
              value={bucket}
              onChange={(v) => { setBucket(v as 'todo' | 'done'); setSelectedId(null); }}
              options={[
                { value: 'todo', label: 'To do', count: todo.length },
                { value: 'done', label: 'Done', count: done.length },
              ]}
            />
            <div className={styles.toolbarActions}>
              <Button
                variant="secondary"
                size="sm"
                loading={recheck.isPending}
                onClick={() => recheck.mutate()}
                title="Run the gap check now instead of waiting for the next scan"
              >
                Check again
              </Button>
              {recheck.isSuccess && (
                <span className={styles.status} role="status">
                  {recheck.data?.queued ? 'Queued' : 'Already queued'}
                </span>
              )}
              {recheck.isError && <span className={styles.error} role="alert">Couldn’t queue.</span>}
            </div>
          </div>
        }
        emptyList={
          isLoading ? (
            <p className={styles.muted}>Loading tasks…</p>
          ) : bucket === 'todo' ? (
            <EmptyState
              title="No open tasks"
              action={<LinkButton variant="secondary" size="sm" to="/work" search={{ tab: 'attention' }}>Resolve gaps</LinkButton>}
            />
          ) : (
            <EmptyState title="No finished tasks" />
          )
        }
        emptyDetail={<p className={styles.muted}>{isLoading ? 'Loading…' : 'Select a task to inspect'}</p>}
        renderRow={(task, { selected, open }) => {
          const isDone = task.state === 'resolved';
          const primary = `${task.artist ? `${task.artist} · ` : ''}${task.title ?? 'Untitled'}`;
          const action = taskShortAction(task);
          const secondary = task.note ? `${action} · ${task.note}` : action;
          return (
            <CareQueueRow
              itemId={task.id}
              selected={selected}
              onSelect={open}
              primary={isDone ? <span className={styles.doneTitle}>{primary}</span> : primary}
              secondary={secondary}
              aside={isDone ? doneLabel(task, 'en-GB') : shortDate(task.acceptedAt)}
            />
          );
        }}
        renderDetail={(task) => {
          const isDone = task.state === 'resolved';
          const missing = task.kind === 'incomplete_album' ? missingOf(task.details) : [];
          const coverSrc = task.albumId ? `/api/v1/images/album/${task.albumId}` : null;
          const headerLink = task.albumId ? (
            <Link to="/albums/$albumId" params={{ albumId: task.albumId } as never} search={{ issues: task.id } as never} className={styles.openLink}>
              Open album ↗
            </Link>
          ) : task.artistId ? (
            <Link to="/artists/$artistId" params={{ artistId: task.artistId } as never} className={styles.openLink}>
              Open artist ↗
            </Link>
          ) : undefined;

          return (
            <CareDetailPane
              cover={<CoverArt src={coverSrc} title={task.title ?? 'Untitled'} compact />}
              title={task.title ?? 'Untitled'}
              subtitle={task.artist ?? undefined}
              meta={`${taskShortAction(task)} · ${isDone ? doneLabel(task, 'en-GB') : `Added ${shortDate(task.acceptedAt)}`}`}
              headerAction={headerLink}
              actions={
                !isDone ? (
                  <ReopenGapButton gapId={task.id} title="Take it off your task list; it goes back to Resolve gaps">
                    Remove
                  </ReopenGapButton>
                ) : undefined
              }
            >
              {task.folder && (
                <div className={styles.section}>
                  <h3 className={styles.sectionLabel}>Folder</h3>
                  <p className={styles.monoPath}>{task.folder}</p>
                </div>
              )}

              {missing.length > 0 && (
                <div className={styles.section}>
                  <div className={styles.sectionHead}>
                    <h3 className={styles.sectionLabel}>Missing tracks</h3>
                    <span className={styles.sectionMeta}>{missingTrackLabel(missing)}</span>
                  </div>
                  <ol className={styles.trackTable}>
                    {missing.map((t, idx) => (
                      <li key={`${t.disc ?? 1}-${t.position ?? idx}-${idx}`} className={styles.trackRow}>
                        <span className={styles.trackNo}>
                          {t.disc && t.disc > 1 ? `${t.disc}-${String(t.position ?? idx + 1).padStart(2, '0')}` : String(t.position ?? idx + 1).padStart(2, '0')}
                        </span>
                        <span className={styles.trackTitle}>{t.title?.trim() || 'Untitled track'}</span>
                        <span className={styles.trackDur}>{trackDuration(t)}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              {!isDone ? (
                <TaskNoteEditor key={task.id} task={task} />
              ) : task.note ? (
                <div className={styles.section}>
                  <h3 className={styles.sectionLabel}>Note</h3>
                  <p className={styles.noteRead}>{task.note}</p>
                </div>
              ) : null}
            </CareDetailPane>
          );
        }}
      />
    </div>
  );
}
