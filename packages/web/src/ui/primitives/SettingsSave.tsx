/**
 * Dirty-only 32px footer bar for typed Settings groups (§4.3):
 * - At rest (not dirty, not pending, no status or reason): renders nothing,
 *   eliminating permanent greyed-out disabled Save blobs.
 * - After a save/failure (clean with status): renders quiet `<SaveStatus>`.
 * - While dirty (or saving, or blocked by a `reason`): renders a crisp
 *   right-aligned 32px bar (`Unsaved changes` · optional `Reset` · `Save`).
 */
import { Button } from './Button';
import { SaveStatus, type SaveState } from './SaveStatus';
import styles from './SettingsGroup.module.css';

export interface SettingsSaveProps {
  /** The draft differs from the saved value. */
  dirty: boolean;
  /** The save is on its way. */
  pending?: boolean;
  onSave: () => void;
  /** Optional Reset button shown beside Save while dirty. */
  onReset?: () => void;
  state?: SaveState;
  /** The API's detail when it failed. */
  detail?: string | null;
  /** Why Save waits; it stays disabled while there is one. */
  reason?: string | null;
  label?: string;
  /** 'submit' leaves the press to the form's onSubmit; 'button' (default) calls onSave. */
  type?: 'submit' | 'button';
  /** Compact inline mode (omits "Unsaved changes" label when rendered beside an input). */
  inline?: boolean;
}

export function SettingsSave({
  dirty,
  pending = false,
  onSave,
  onReset,
  state = null,
  detail = null,
  reason = null,
  label = 'Save',
  type = 'button',
  inline = false,
}: SettingsSaveProps) {
  const showActions = dirty || pending || !!reason;
  if (!showActions && !state) return null;

  if (!showActions) {
    return (
      <div className={styles.save}>
        <SaveStatus state={state} detail={detail} />
      </div>
    );
  }

  return (
    <div className={styles.save}>
      {dirty && !pending && !reason && !inline && (
        <span className={styles.unsaved}>Unsaved changes</span>
      )}
      {reason && <span className={styles.reason}>{reason}</span>}
      <SaveStatus state={state} detail={detail} />
      {dirty && !pending && onReset && (
        <Button variant="quiet" size="sm" className={styles.saveAction} onClick={onReset}>Reset</Button>
      )}
      <Button
        variant="primary"
        size="sm"
        className={styles.saveAction}
        type={type}
        loading={pending}
        disabled={!dirty || !!reason}
        onClick={type === 'submit' ? undefined : onSave}
      >
        {label}
      </Button>
    </div>
  );
}
