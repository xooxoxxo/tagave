/**
 * The Integrity Lab's bottom action bars in Resolve gaps (Track 4 §4.1):
 *
 *   likely transcode  Upgrade via Lidarr · Dismiss (Vintage / lo-fi recording) · Add to tasks
 *   corrupt audio     Check again · Add to tasks · Not a problem
 *   duplicate         Keep A (Trash B) · Keep both as Versions · Add to tasks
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

export function TranscodeGapActions({ deciding, decideError, onDecide, onUpgrade, upgrading = false }: Common & {
  /** shown only with Lidarr on and a release group to ask for */
  onUpgrade?: (() => void) | undefined;
  upgrading?: boolean;
}) {
  const busy = deciding !== null;
  return (
    <>
      {onUpgrade && (
        <Button variant="primary" size="sm" loading={upgrading} disabled={busy} onClick={onUpgrade}>Upgrade via Lidarr</Button>
      )}
      <Button variant="quiet" size="sm" loading={deciding === 'not_a_problem'} disabled={busy} title={CHOICE_HELP.notAProblem} onClick={() => onDecide('not_a_problem')}>
        Dismiss (Vintage / lo-fi recording)
      </Button>
      <Button variant={onUpgrade ? 'secondary' : 'primary'} size="sm" loading={deciding === 'task'} disabled={busy} title={CHOICE_HELP.task} onClick={() => onDecide('task')}>
        Add to tasks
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

export function DuplicateGapActions({ deciding, decideError, onDecide, keep, other, trashLabel, onKeep, onKeepBoth, keepingBoth = false }: Common & {
  keep: string;
  other: string;
  /** the library's delete ("Trash" or "Mark"); null when this viewer cannot delete */
  trashLabel: 'Trash' | 'Mark' | null;
  onKeep?: (() => void) | undefined;
  onKeepBoth?: (() => void) | undefined;
  keepingBoth?: boolean;
}) {
  const busy = deciding !== null || keepingBoth;
  return (
    <>
      {onKeep && trashLabel && (
        <Button variant="primary" size="sm" disabled={busy} onClick={onKeep}>
          Keep {keep} ({trashLabel} {other})
        </Button>
      )}
      {onKeepBoth && (
        <Button variant={onKeep && trashLabel ? 'secondary' : 'primary'} size="sm" loading={keepingBoth} disabled={busy} onClick={onKeepBoth}>
          Keep both as Versions
        </Button>
      )}
      <Button variant="quiet" size="sm" loading={deciding === 'task'} disabled={busy} title={CHOICE_HELP.task} onClick={() => onDecide('task')}>
        Add to tasks
      </Button>
      <DecideError on={decideError} />
    </>
  );
}
