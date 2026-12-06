/**
 * Settings › Account & security: how the account is protected, merged onto
 * spacious cardless editorial groups:
 * - Sign-in protection: passkeys & security keys, authenticator app, and
 *   backup codes in one unified group with live factor health in its meta.
 * - Trusted devices: remembered browsers (Forget), then the signed-in
 *   terminals (Sign out), or quiet `None` meta when there are neither.
 * - Password: current/new/confirm inputs with non-shifting inline errors and
 *   a crisp `Sign out other devices` checkbox tied to `Change password`.
 */
import { useState, type FormEvent } from 'react';
import { Badge, Banner, Button, Input, SaveStatus, SettingsGroup, SettingsRow, SettingsSave, TextField, confirmDialog, useSaveFlash } from '../../ui/primitives';
import { AuthenticatorSetup } from './AuthenticatorSetup';
import { BackupCodesPanel } from './BackupCodesPanel';
import { useMe } from '../../lib/auth/useAuth';
import { useForgetDevice, useRefreshSecurity, useSecurity, useSignOutTerminal, useTerminals } from './useSecurity';
import { DevicesAndTerminalsSection } from './TerminalsSection';
import { authClient } from '../../lib/auth/authClient';
import { signInErrorMessage } from '../onboarding/loginErrors';
import { accountHealth, deviceLabel, type SecurityStatus } from './securityModel';
import { PasskeyRows } from './SecurityPasskeys';
import styles from './SettingsSecurityPage.module.css';

export function SettingsSecurityPage() {
  const { data, isLoading, error } = useSecurity();
  const me = useMe();
  if (isLoading) return <p className={styles.muted}>Loading…</p>;
  if (error || !data) return <Banner tone="danger">Could not load your security settings.</Banner>;
  return <SecurityView data={data} email={me.data?.email ?? ''} />;
}

/** The groups for a loaded status (tests and stories render it with fixtures). */
export function SecurityView({ data, email }: { data: SecurityStatus; email: string }) {
  return (
    <div className={styles.page}>
      <SignInProtectionSection data={data} email={email} />
      <TrustedDevicesSection data={data} />
      <PasswordSection />
    </div>
  );
}

type ProtectionFlow =
  | 'idle'
  | 'enrol'
  | 'disable'
  | 'regen-password'
  | { kind: 'codes'; codes: string[] };

/** Unified Sign-in protection group: health dot in meta, passkeys, authenticator app, backup codes. */
function SignInProtectionSection({ data, email }: { data: SecurityStatus; email: string }) {
  const refresh = useRefreshSecurity();
  const health = accountHealth(data);
  const on = data.twoFactor.enabled;
  const left = data.twoFactor.backupCodesLeft;

  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [flow, setFlow] = useState<ProtectionFlow>('idle');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const openFlow = (next: ProtectionFlow) => {
    setPassword('');
    setError(null);
    setFlow(next);
  };

  const disable = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { error: err } = await authClient().twoFactor.disable({ password });
    setPending(false);
    if (err) {
      setError(err.code === 'INVALID_PASSWORD' ? 'That is not your password.' : signInErrorMessage(err));
      return;
    }
    setPassword('');
    setFlow('idle');
    await refresh();
  };

  const regenerate = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { data: res, error: err } = await authClient().twoFactor.generateBackupCodes({ password });
    setPending(false);
    if (err || !res) {
      setError(err?.code === 'INVALID_PASSWORD' ? 'That is not your password.' : signInErrorMessage(err));
      return;
    }
    setPassword('');
    setFlow({ kind: 'codes', codes: res.backupCodes });
  };

  const flowNode = flow === 'enrol' ? (
    <div className={styles.flowBox}>
      <AuthenticatorSetup
        compact
        email={email}
        onCancel={() => openFlow('idle')}
        onDone={async () => {
          openFlow('idle');
          await refresh();
        }}
      />
    </div>
  ) : flow === 'disable' ? (
    <form className={`${styles.form} ${styles.flowBox}`} onSubmit={(e) => void disable(e)}>
      <TextField
        dense
        className={styles.field}
        label="Your password"
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete="current-password"
        autoFocus
      />
      {error && <Banner tone="danger">{error}</Banner>}
      <div className={styles.actions}>
        <Button size="sm" type="submit" variant="quiet-danger" loading={pending} disabled={!password}>Turn off</Button>
        <Button size="sm" type="button" variant="quiet" onClick={() => openFlow('idle')}>Cancel</Button>
      </div>
    </form>
  ) : flow === 'regen-password' ? (
    <form className={`${styles.form} ${styles.flowBox}`} onSubmit={(e) => void regenerate(e)}>
      <TextField
        dense
        className={styles.field}
        label="Your password"
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete="current-password"
        autoFocus
      />
      {error && <Banner tone="danger">{error}</Banner>}
      <div className={styles.actions}>
        <Button size="sm" type="submit" loading={pending} disabled={!password}>Make new codes</Button>
        <Button size="sm" type="button" variant="quiet" onClick={() => openFlow('idle')}>Cancel</Button>
      </div>
    </form>
  ) : typeof flow === 'object' ? (
    <div className={styles.flowBox}>
      <BackupCodesPanel
        codes={flow.codes}
        email={email}
        onDone={async () => {
          openFlow('idle');
          await refresh();
        }}
      />
    </div>
  ) : null;

  const count = left === null ? 'Unknown' : `${left} of 10 left`;

  return (
    <SettingsGroup
      title="Sign-in protection"
      meta={<Badge dot tone={health.tone}>{health.text}</Badge>}
      status={passkeyError ? <SaveStatus state="failed" detail={passkeyError} /> : null}
      after={flowNode}
    >
      <PasskeyRows data={data} onError={setPasskeyError} />
      <SettingsRow
        as="div"
        label="Authenticator app"
        help={on ? 'Turning it off also forgets trusted devices and backup codes.' : undefined}
        value={<span className={styles.value}>{on ? 'On' : 'Not set'}</span>}
      >
        {flow === 'idle' && (on
          ? <Button size="sm" variant="quiet-danger" onClick={() => openFlow('disable')}>Turn off</Button>
          : <Button size="sm" onClick={() => openFlow('enrol')}>Set up</Button>)}
      </SettingsRow>
      {on && (
        <SettingsRow
          as="div"
          label="Backup codes"
          value={left !== null && left <= 3 ? <Badge dot tone="warning">{count}</Badge> : <span className={styles.value}>{count}</span>}
        >
          {flow === 'idle' && <Button size="sm" variant="secondary" onClick={() => openFlow('regen-password')}>Make new codes</Button>}
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

/** A failed Sign out, as the group's status line: a fixed label. A 404 is gone already: no line (the list refreshes). */
export function terminalErrorLine(err: unknown): string | null {
  const status = err && typeof err === 'object' ? (err as { status?: unknown }).status : undefined;
  return status === 404 ? null : 'Could not sign out that terminal.';
}

/**
 * The group's one status line: a failed Forget, then a failed Sign out, then
 * terminals that did not load. A Sign out with no line (a 404) falls through.
 */
export function trustedDevicesErrorLine(s: {
  forgetError: unknown;
  signOutError: unknown;
  terminalsError: unknown;
  terminalsLoaded: boolean;
}): string | null {
  if (s.forgetError) return 'Could not forget that device.';
  const signOutLine = s.signOutError ? terminalErrorLine(s.signOutError) : null;
  if (signOutLine) return signOutLine;
  return s.terminalsError && !s.terminalsLoaded ? 'Could not load terminals.' : null;
}

/** Sign out asks first, the way Forget does. */
export async function askSignOutTerminal(id: string, current: boolean, signOut: (id: string) => void): Promise<void> {
  const ok = await confirmDialog({
    title: current ? 'Sign out this terminal?' : 'Sign out that terminal?',
    message: 'Its next use asks for tagave login.',
    confirmLabel: 'Sign out',
    tone: 'danger',
  });
  if (ok) signOut(id);
}

/** Trusted devices: the remembered browsers, then the signed-in terminals. */
export function TrustedDevicesSection({ data }: { data: SecurityStatus }) {
  const forget = useForgetDevice();
  const terminals = useTerminals();
  const signOut = useSignOutTerminal();
  const onForget = async (id: string, current: boolean) => {
    const ok = await confirmDialog({
      title: current ? 'Forget this device?' : 'Forget that device?',
      message: 'Its next sign-in asks for the authenticator code again.',
      confirmLabel: 'Forget',
      tone: 'danger',
    });
    if (ok) forget.mutate(id);
  };
  const devices = data.trustedDevices.map((d) => ({
    id: d.id,
    label: deviceLabel(d.userAgent),
    lastUsedAt: d.lastUsedAt,
    expiresAt: d.expiresAt,
    ipAddress: d.ipAddress,
    current: d.current,
  }));
  const error = trustedDevicesErrorLine({
    forgetError: forget.error,
    signOutError: signOut.error,
    terminalsError: terminals.error,
    terminalsLoaded: terminals.data !== undefined,
  });
  return (
    <DevicesAndTerminalsSection
      devices={devices}
      terminals={terminals.data ?? []}
      pending={forget.isPending || signOut.isPending}
      error={error}
      onForget={(id, current) => void onForget(id, current)}
      onSignOut={(id, current) => void askSignOutTerminal(id, current, (x) => signOut.mutate(x))}
    />
  );
}

/**
 * Current, new, new again, and Sign out other devices; one action, Change
 * password. Sign out other devices is a checkbox option submitted with the
 * password change (never a fake instant-save segmented control). Inline
 * validation errors stack cleanly beneath each field without shifting inputs.
 */
function PasswordSection() {
  const refresh = useRefreshSecurity();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [signOutOthers, setSignOutOthers] = useState(true);
  const [pending, setPending] = useState(false);
  const flash = useSaveFlash();

  const tooShort = next.length > 0 && next.length < 12;
  const mismatch = repeat.length > 0 && repeat !== next;
  const ready = !!current && next.length >= 12 && next === repeat;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || pending) return;
    setPending(true);
    flash.clear();
    const { error } = await authClient().changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: signOutOthers });
    setPending(false);
    if (error) {
      flash.failed(error.code === 'INVALID_PASSWORD' ? 'Your current password is not right.' : signInErrorMessage(error));
      return;
    }
    setCurrent('');
    setNext('');
    setRepeat('');
    flash.saved();
    await refresh();
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <SettingsGroup
        title="Password"
        after={<SettingsSave type="submit" label="Change password" dirty={ready} pending={pending} onSave={() => undefined} state={flash.state} detail={flash.detail} />}
      >
        <SettingsRow label="Current password">
          <Input dense className={styles.field} type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
        </SettingsRow>
        <SettingsRow label="New password" help="At least 12 characters">
          <span className={styles.fieldStack}>
            <Input dense className={styles.field} type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" aria-invalid={tooShort || undefined} />
            {tooShort && <span className={styles.fieldError} role="alert">Too short</span>}
          </span>
        </SettingsRow>
        <SettingsRow label="New password again">
          <span className={styles.fieldStack}>
            <Input dense className={styles.field} type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} autoComplete="new-password" aria-invalid={mismatch || undefined} />
            {mismatch && <span className={styles.fieldError} role="alert">Not the same</span>}
          </span>
        </SettingsRow>
        <SettingsRow label="Sign out other devices">
          <input
            type="checkbox"
            className={styles.check}
            checked={signOutOthers}
            onChange={(e) => setSignOutOthers(e.target.checked)}
          />
        </SettingsRow>
      </SettingsGroup>
    </form>
  );
}
