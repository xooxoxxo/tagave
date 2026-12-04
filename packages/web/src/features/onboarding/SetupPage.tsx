/**
 * First-run setup (PLT-4), steps 1–2 of 4: check that the install can work,
 * then create the owner account. Steps 3–4 (music folder, first identified
 * album) continue on /onboarding, which needs the session this creates.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useSetup } from '../../lib/auth/useAuth';
import { useHealthChecks, useSetupCodeRequired, useSetupRequired } from './useSystem';
import { Banner, Button, TextField } from '../../ui/primitives';
import { SetupSteps } from './SetupSteps';
import { SystemCheckList } from './SystemCheckList';
import {
  accountBody,
  clearFieldError,
  infrastructureChecks,
  nextCodeAsked,
  setupBlocked,
  setupCodeProblem,
  validateAccount,
  type AccountErrors,
  type AccountForm,
} from './setupWizard';
import styles from './SetupPage.module.css';

type Screen = 'System check' | 'Owner account';

export function SetupPage() {
  const navigate = useNavigate();
  const setupRequired = useSetupRequired();
  const setupCodeRequired = useSetupCodeRequired();
  const [screen, setScreen] = useState<Screen>('System check');

  // Only a definite "already set up" leaves the wizard. An error is unknown:
  // the system check below shows what is wrong.
  useEffect(() => {
    if (setupRequired.data === false) navigate({ to: '/login' });
  }, [setupRequired.data, navigate]);

  return (
    <div className={styles.container}>
      <div className={styles.card}>
        <h1 className={styles.title}>Set up tagave</h1>
        <SetupSteps current={screen} />
        {screen === 'System check' ? (
          <SystemCheckScreen onContinue={() => setScreen('Owner account')} />
        ) : (
          <AccountScreen
            setupCodeRequired={setupCodeRequired.data === true}
            onBack={() => setScreen('System check')}
            onDone={() => navigate({ to: '/onboarding' })}
          />
        )}
      </div>
    </div>
  );
}

function SystemCheckScreen({ onContinue }: { onContinue: () => void }) {
  const health = useHealthChecks();
  const checks = infrastructureChecks(health.data ?? []);
  const blocked = setupBlocked(checks);
  const problems = checks.filter((c) => c.status !== 'pass');

  return (
    <section aria-label="System check" className={styles.section}>

      {health.isLoading && <p className={styles.muted} role="status">Checking the database and workers…</p>}

      {health.isError && (
        <Banner tone="danger">
          Checks could not run. Check that Postgres is running and DATABASE_URL is right.
        </Banner>
      )}

      {health.data && (
        <>
          {problems.length === 0 ? null : blocked ? (
            <Banner tone="danger">Fix the failed checks first.</Banner>
          ) : (
            <Banner tone="warning">
              Scanning waits until these checks pass.
            </Banner>
          )}
          <SystemCheckList checks={checks} />
        </>
      )}

      <div className={styles.actions}>
        <Button variant="secondary" onClick={() => void health.refetch()} loading={health.isFetching}>
          {health.isFetching ? 'Checking…' : 'Recheck'}
        </Button>
        <Button onClick={onContinue} disabled={!health.data || blocked}>
          Continue
        </Button>
      </div>
    </section>
  );
}

export function AccountScreen({
  onBack,
  onDone,
  setupCodeRequired = false,
}: {
  onBack: () => void;
  onDone: () => void;
  setupCodeRequired?: boolean;
}) {
  const setupMutation = useSetup();
  const [form, setForm] = useState<AccountForm>({ email: '', password: '', displayName: '', contactString: '' });
  const [errors, setErrors] = useState<AccountErrors>({});
  const [showPassword, setShowPassword] = useState(false);

  const serverError = setupMutation.error as { status?: number; title?: string; detail?: string } | null;

  const change = (field: keyof AccountForm) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => clearFieldError(prev, field));
    // the server's code rejection belongs to the code that was sent
    if (field === 'setupCode' && setupCodeProblem(serverError)) setupMutation.reset();
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // a visible code field must be filled (an empty one would use up a try);
    // a hidden one is neither checked nor sent
    const found = validateAccount(form, { setupCodeShown: showCodeField });
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setupMutation.mutate(accountBody(form, showCodeField), { onSuccess: onDone });
  };

  const codeError = errors.setupCode ?? setupCodeProblem(serverError);
  // also shown when the server asks although the status query has not said so
  // latched: resetting the mutation on the first keystroke must not hide the field
  const [codeAsked, setCodeAsked] = useState(false);
  const askedNow = nextCodeAsked(codeAsked, serverError);
  if (askedNow !== codeAsked) setCodeAsked(askedNow);
  const showCodeField = setupCodeRequired || askedNow;

  return (
    <section aria-labelledby="account-heading" className={styles.section}>
      <h2 id="account-heading" className={styles.heading}>Create the owner account</h2>


      <form onSubmit={submit} className={styles.form} noValidate>
        <TextField
          label="Email"
          type="email"
          autoComplete="email"
          required
          value={form.email}
          onChange={change('email')}
          error={errors.email}
          placeholder="you@example.com"
          disabled={setupMutation.isPending}
        />
        <TextField
          label="Your name"
          autoComplete="name"
          required
          value={form.displayName}
          onChange={change('displayName')}
          error={errors.displayName}
          disabled={setupMutation.isPending}
        />
        <div className={styles.passwordField}>
          <TextField
            label="Password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            required
            value={form.password}
            onChange={change('password')}
            error={errors.password}
            placeholder="12+ characters"
            disabled={setupMutation.isPending}
          />
          <Button variant="quiet" size="sm" type="button" className={styles.togglePassword} onClick={() => setShowPassword((v) => !v)}>
            {showPassword ? 'Hide' : 'Show'}
          </Button>
        </div>
        {showCodeField && (
          <TextField
            label="Setup code"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            required
            value={form.setupCode ?? ''}
            onChange={change('setupCode')}
            error={codeError}
            disabled={setupMutation.isPending}
          />
        )}
        <TextField
          label="Contact"
          required
          value={form.contactString}
          onChange={change('contactString')}
          error={errors.contactString}
          hint="Sent with each MusicBrainz and Discogs lookup."
          placeholder="you@example.com or https://example.com"
          disabled={setupMutation.isPending}
        />

        {serverError && !setupCodeProblem(serverError) && (
          <Banner tone="danger">
            {serverError.status === 409
              ? 'An owner account already exists. Sign in instead.'
              : serverError.detail || 'The account could not be created. Check the fields above and try again.'}
          </Banner>
        )}

        <div className={styles.actions}>
          <Button variant="secondary" onClick={onBack} disabled={setupMutation.isPending}>
            Back
          </Button>
          <Button type="submit" loading={setupMutation.isPending}>
            {setupMutation.isPending ? 'Creating account…' : 'Create account'}
          </Button>
        </div>
      </form>
    </section>
  );
}
