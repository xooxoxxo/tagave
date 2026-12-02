/**
 * Settings › Account & security › Sign-in protection (passkeys and security
 * keys): renders each key as a hairline row plus compact `Add passkey` and
 * `Add security key` actions. `PasskeyRows` embeds inside Sign-in protection;
 * `PasskeysSection` stays exported as a standalone group wrapper.
 */
import { useState } from 'react';
import { Banner, Button, Input, SaveStatus, SettingsGroup, SettingsRow, confirmDialog } from '../../ui/primitives';
import { useRefreshSecurity } from './useSecurity';
import { addPasskey, deletePasskey, renamePasskey, type PasskeyKind } from '../../lib/auth/passkeys';
import { signInErrorMessage } from '../onboarding/loginErrors';
import { accountHealth, passkeyKind, passkeyLabel, passkeyProblem, type PasskeyView, type SecurityStatus } from './securityModel';
import { shortDate } from '../../lib/format/time';
import styles from './SettingsSecurityPage.module.css';

export function AddPasskeyButtons({ onAdded, disabled, size = 'sm', align = 'start' }: { onAdded: () => void | Promise<void>; disabled?: boolean; size?: 'sm' | 'md'; align?: 'start' | 'end' }) {
  const [pending, setPending] = useState<PasskeyKind | null>(null);
  const [error, setError] = useState<string | null>(null);

  const add = async (kind: PasskeyKind) => {
    setPending(kind);
    setError(null);
    const res = await addPasskey(kind);
    setPending(null);
    if (!res.ok) {
      setError(signInErrorMessage(res.error));
      return;
    }
    await onAdded();
  };

  return (
    <div className={styles.section}>
      <div className={align === 'end' ? styles.addActions : styles.actions}>
        <Button size={size} onClick={() => void add('passkey')} loading={pending === 'passkey'} disabled={disabled || pending !== null}>
          Add passkey
        </Button>
        <Button size={size} variant="secondary" onClick={() => void add('security-key')} loading={pending === 'security-key'} disabled={disabled || pending !== null}>
          Add security key
        </Button>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
    </div>
  );
}

/** Passkey & security-key rows + compact Add actions, embedded inside Sign-in protection. */
export function PasskeyRows({ data, onError }: { data: SecurityStatus; onError?: (error: string | null) => void }) {
  const refresh = useRefreshSecurity();
  const problem = passkeyProblem(data.config, typeof window === 'undefined' ? data.config.publicUrl : window.location.origin);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const reportError = (msg: string | null) => {
    setLocalError(msg);
    onError?.(msg);
  };

  const remove = async (p: PasskeyView) => {
    const lastFactor = accountHealth(data).factors === 1;
    const ok = await confirmDialog({
      title: `Remove ${passkeyLabel(p)}?`,
      message: lastFactor
        ? 'Your password alone will sign you in.'
        : 'It can no longer sign you in.',
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (!ok) return;
    reportError(null);
    const res = await deletePasskey(p.id);
    if (!res.ok) reportError(signInErrorMessage(res.error));
    await refresh();
  };

  const saveName = async (id: string) => {
    if (!name.trim()) return;
    reportError(null);
    const res = await renamePasskey(id, name.trim());
    if (!res.ok) {
      reportError(signInErrorMessage(res.error));
      return;
    }
    setRenaming(null);
    await refresh();
  };

  return (
    <>
      {data.passkeys.length === 0 && (
        <SettingsRow as="div" label="Passkeys and security keys" value={<span className={styles.value}>None</span>} />
      )}
      {data.passkeys.map((p) => renaming === p.id ? (
        // a row, not a form (a form between rows would break their dividers): Enter saves
        <SettingsRow key={p.id} as="div" label="Name">
          <span className={styles.actions}>
            <Input
              dense className={styles.field} aria-label="Name" value={name} autoFocus maxLength={60}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveName(p.id); } }}
            />
            <Button size="sm" disabled={!name.trim()} onClick={() => void saveName(p.id)}>Save</Button>
            <Button size="sm" variant="quiet" onClick={() => setRenaming(null)}>Cancel</Button>
          </span>
        </SettingsRow>
      ) : (
        <SettingsRow
          key={p.id}
          as="div"
          label={passkeyLabel(p)}
          value={<span className={styles.value}>{passkeyKind(p)}{p.createdAt ? ` · ${shortDate(p.createdAt, { time: false })}` : ''}</span>}
        >
          <span className={styles.actions}>
            <Button variant="quiet" size="sm" onClick={() => { setRenaming(p.id); setName(passkeyLabel(p)); }}>Rename</Button>
            <Button variant="quiet-danger" size="sm" onClick={() => void remove(p)}>Remove</Button>
          </span>
        </SettingsRow>
      ))}
      <div className={styles.addRow}>
        {!onError && localError && <SaveStatus state="failed" detail={localError} />}
        {problem && <Banner tone="warning">{problem}</Banner>}
        <AddPasskeyButtons onAdded={refresh} disabled={Boolean(problem)} size="sm" align="end" />
      </div>
    </>
  );
}

export function PasskeysSection({ data }: { data: SecurityStatus }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <SettingsGroup
      title="Passkeys and security keys"
      status={error ? <SaveStatus state="failed" detail={error} /> : null}
    >
      <PasskeyRows data={data} onError={setError} />
    </SettingsGroup>
  );
}
