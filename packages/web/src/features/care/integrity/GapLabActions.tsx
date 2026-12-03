/**
 * The Integrity Lab's bottom action bars in Resolve gaps (Track 4 §4.1):
 *
 *   likely transcode  Add to tasks · Dismiss (Vintage / lo-fi recording)
 *   corrupt audio     Add to tasks · Check again · Not a problem
 *   duplicate         Keep A (Trash B) · Keep both as Versions · Add to tasks
 *                     (on a tie, or before both copies are measured: Keep A and Keep B side by side)
 *
 * "Upgrade via Lidarr" is not offered on a likely transcode yet: Lidarr's
 * request flow searches for a missing album and counts itself done once the
 * release group is in the library, which the suspect copy already is.
 *
 * Pure: the container (GapLab) wires the calls. One primary per bar.
 */
import { Button } from '../../../ui/primitives';
import { CHOICE_HELP } from '../GapChoices';
import styles from './GapLabActions.module.css';

type Choice = 'task' | 'not_a_problem' | 'wrong';

interface Common {
  deciding: Choice | null;
  decideError?: boolean;
  onDecide: (choice: Choice) => void;
}

function DecideError({ on }: { on: boolean | undefined }) {
  return on ? <span role="alert" className={styles.error}>Couldn’t save that. Try again.</span> : null;
}

export function TranscodeGapActions({ deciding, decideError, onDecide }: Common) {
  const busy = deciding !== null;
  return (
    <>
      <Button variant="primary" size="sm" loading={deciding === 'task'} disabled={busy} title={CHOICE_HELP.task} onClick={() => onDecide('task')}>
        Add to tasks
      </Button>
      <Button variant="quiet" size="sm" loading={deciding === 'not_a_problem'} disabled={busy} title={CHOICE_HELP.notAProblem} onClick={() => onDecide('not_a_problem')}>
        Dismiss (Vintage / lo-fi recording)
      </Button>
      <DecideError on={decideError} />
    </>
  );
}

export function CorruptGapActions({ deciding, decideError, onDecide, onRecheck, rechecking = false }: Common & {
  onRecheck?: (() => void) | undefined;
  rechecking?: boolean;
}) {
  const busy = deciding !== null;
  return (
    <>
      <Button variant="primary" size="sm" loading={deciding === 'task'} disabled={busy} title={CHOICE_HELP.task} onClick={() => onDecide('task')}>
        Add to tasks
      </Button>
      {onRecheck && (
        <Button variant="secondary" size="sm" loading={rechecking} disabled={busy} onClick={onRecheck}>Check again</Button>
      )}
      <Button variant="quiet" size="sm" loading={deciding === 'not_a_problem'} disabled={busy} title={CHOICE_HELP.notAProblem} onClick={() => onDecide('not_a_problem')}>
        Not a problem
      </Button>
      <DecideError on={decideError} />
    </>
  );
}

/** One way to resolve a duplicate by keeping one copy and removing the other. */
export interface KeepChoice {
  keep: string;
  other: string;
  onKeep: () => void;
}

export function DuplicateGapActions({ deciding, decideError, onDecide, choices, recommended, trashLabel, onKeepBoth, keepingBoth = false, removing = null }: Common & {
  /** one choice when the advisor recommends a copy; both copies on a tie or before both are measured */
  choices: readonly KeepChoice[];
  /** the single choice is the advisor's recommendation (primary) */
  recommended: boolean;
  /** the library's delete ("Trash" or "Mark"); null when this viewer cannot delete */
  trashLabel: 'Trash' | 'Mark' | null;
  /** absent with three or more copies: one comparison never settles the whole group */
  onKeepBoth?: (() => void) | undefined;
  keepingBoth?: boolean;
  /** a copy is waiting out its Undo: every action waits with it */
  removing?: string | null;
}) {
  const busy = deciding !== null || keepingBoth || removing !== null;
  const canKeep = !!trashLabel && choices.length > 0;
  return (
    <>
      {canKeep && choices.map((c) => (
        <Button key={c.keep} variant={recommended ? 'primary' : 'secondary'} size="sm" disabled={busy} onClick={c.onKeep}>
          Keep {c.keep} ({trashLabel} {c.other})
        </Button>
      ))}
      {onKeepBoth && (
        <Button variant={canKeep && recommended ? 'secondary' : canKeep ? 'quiet' : 'primary'} size="sm" loading={keepingBoth} disabled={busy} onClick={onKeepBoth}>
          Keep both as Versions
        </Button>
      )}
      <Button variant="quiet" size="sm" loading={deciding === 'task'} disabled={busy} title={CHOICE_HELP.task} onClick={() => onDecide('task')}>
        Add to tasks
      </Button>
      {removing && <span role="status" className={styles.note}>Copy {removing} is on its way out. Undo from the notice to bring it back.</span>}
      <DecideError on={decideError} />
    </>
  );
}
