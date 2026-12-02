/**
 * A secret's row with progressive disclosure (§4.3):
 * - At rest: renders `Set · ••••a1b2` (or `Not set`) + flat 32px `Replace`/`Set`
 *   button + quiet-red (`var(--danger)`) `Forget` when set.
 * - On click (`Set` / `Replace`): reveals the 240px (`--field-md`) password
 *   input + `Save` + `Cancel` cleanly inline.
 * Never part of a group's Save; the field empties and collapses once saved.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Input, SaveStatus, SettingsRow, type SaveState } from '../../ui/primitives';
import styles from './SecretRow.module.css';

export interface SecretRowProps {
  label: string;
  /** Behind a `?` beside the label (where to get one). */
  help?: ReactNode;
  /** One is stored. */
  set: boolean;
  /** The last characters of the stored one, when the server tells them. */
  hint?: string | null | undefined;
  placeholder?: string | undefined;
  /** Shorter values are not sent (the API's minimum). */
  minLength?: number | undefined;
  pending?: boolean | undefined;
  state?: SaveState | undefined;
  detail?: string | null | undefined;
  onSet: (value: string) => void;
  onForget: () => void;
  /** Stories & tests: start with the inline password field revealed. */
  defaultEditing?: boolean | undefined;
}

/** `Set · ••••a1b2`, `Set`, or `Not set`. */
export function secretValue(set: boolean, hint?: string | null): string {
  if (!set) return 'Not set';
  return hint ? `Set · ••••${hint}` : 'Set';
}

export function SecretRow({
  label,
  help,
  set,
  hint = null,
  placeholder,
  minLength = 1,
  pending = false,
  state = null,
  detail = null,
  onSet,
  onForget,
  defaultEditing = false,
}: SecretRowProps) {
  const [editing, setEditing] = useState(defaultEditing);
  const [value, setValue] = useState('');

  // Empty and collapse once the new secret saves
  const was = useRef(state);
  useEffect(() => {
    if (state === 'saved' && was.current !== 'saved') {
      setValue('');
      setEditing(false);
    }
    was.current = state;
  }, [state]);

  const ready = value.trim().length >= minLength && !pending;
  const send = () => { if (ready) onSet(value.trim()); };
  const cancel = () => {
    setValue('');
    setEditing(false);
  };

  if (editing) {
    return (
      <SettingsRow as="div" label={label} help={help}>
        <span className={styles.control}>
          <Input
            dense
            className={styles.field}
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            aria-label={label}
            placeholder={placeholder}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); send(); }
              if (e.key === 'Escape') { e.preventDefault(); cancel(); }
            }}
          />
          <Button size="sm" variant="primary" className={styles.action} loading={pending} disabled={!ready} onClick={send}>Save</Button>
          <Button size="sm" variant="quiet" className={styles.action} disabled={pending} onClick={cancel}>Cancel</Button>
          <SaveStatus state={state} detail={detail} />
        </span>
      </SettingsRow>
    );
  }

  return (
    <SettingsRow
      as="div"
      label={label}
      help={help}
      value={<span className={set ? styles.value : styles.valueOff}>{secretValue(set, hint)}</span>}
    >
      <span className={styles.control}>
        <SaveStatus state={state} detail={detail} />
        <Button size="sm" variant="secondary" className={styles.action} disabled={pending} onClick={() => setEditing(true)}>
          {set ? 'Replace' : 'Set'}
        </Button>
        {set && (
          <Button size="sm" variant="quiet-danger" className={styles.action} disabled={pending} onClick={onForget}>
            Forget
          </Button>
        )}
      </span>
    </SettingsRow>
  );
}
