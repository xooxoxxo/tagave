/**
 * Login page (PLT-1)
 */

import { useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { refreshAfterSignIn, useLogin } from '../../lib/auth/useAuth';
import { conditionalUiAvailable, endPasskeyRequest, signInWithPasskey } from '../../lib/auth/passkeys';
import type { AuthClientError } from '../../lib/auth/authClient';
import { useSetupRequired } from './useSystem';
import { signInErrorMessage } from './loginErrors';
import { afterSignIn, expectOidcReturn, takeOidcReturn } from './connectReturn';
import { Button } from '../../ui/primitives';
import { startOidcSignIn, useOidcButton } from '../../lib/auth/oidc';
import styles from './LoginPage.module.css';

export function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const loginMutation = useLogin();
  const [passkeyPending, setPasskeyPending] = useState(false);
  const [passkeyError, setPasskeyError] = useState<AuthClientError | null>(null);
  const oidc = useOidcButton();
  const oidcName = oidc.data?.name ?? null;
  const [oidcPending, setOidcPending] = useState(false);
  // the service sent the browser back without a sign-in (every reason looks the same)
  const [oidcFailed, setOidcFailed] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('oidc') === 'failed');
  const oidcSignIn = async () => {
    setOidcPending(true);
    setOidcFailed(false);
    try {
      expectOidcReturn();
      await startOidcSignIn();
    } catch {
      takeOidcReturn();
      setOidcPending(false);
      setOidcFailed(true);
    }
  };

  const passkeyDone = async () => {
    await refreshAfterSignIn(queryClient);
    afterSignIn(navigate);
  };

  // Conditional UI: the browser offers saved passkeys in the email field's
  // autofill list; picking one signs in without the password.
  useEffect(() => {
    let live = true;
    void (async () => {
      if (!(await conditionalUiAvailable()) || !live) return;
      const res = await signInWithPasskey(true);
      if (live && res.ok) await passkeyDone();
    })();
    return () => {
      live = false;
      // Leaving the page must end the autofill request: it would otherwise
      // stay open and block the next passkey request (re-verification).
      endPasskeyRequest();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const passkeySignIn = async () => {
    setPasskeyPending(true);
    setPasskeyError(null);
    const res = await signInWithPasskey(false);
    setPasskeyPending(false);
    if (!res.ok) {
      setPasskeyError(res.error ?? null);
      return;
    }
    await passkeyDone();
  };

  const [formData, setFormData] = useState({
    email: '',
    password: '',
  });
  const [showPassword, setShowPassword] = useState(false);

  // A fresh install has no account to sign in to: start first-run setup.
  const setupRequired = useSetupRequired();
  useEffect(() => {
    if (setupRequired.data === true) navigate({ to: '/setup' });
  }, [setupRequired.data, navigate]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    loginMutation.mutate(
      { email: formData.email.trim(), password: formData.password },
      {
        onSuccess: (outcome) => {
          if (outcome.status === 'two-factor') navigate({ to: '/login/2fa' });
          else afterSignIn(navigate);
        },
      },
    );
  };

  return (
    <div className={styles.container}>
      <div className={styles.card}>
        <h1 className={styles.title}>tagave</h1>
        
        <form onSubmit={handleSubmit} className={styles.form}>
          <div className={styles.field}>
            <label htmlFor="email" className={styles.label}>
              Email
            </label>
            <input
              id="email"
              type="email"
              name="email"
              value={formData.email}
              onChange={handleChange}
              placeholder="your@example.com"
              disabled={loginMutation.isPending}
              autoComplete="username webauthn"
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="password" className={styles.label}>
              Password
              <Button
                variant="quiet"
                size="sm"
                type="button"
                className={styles.togglePassword}
                onClick={() => setShowPassword(!showPassword)}
              >
                {showPassword ? 'Hide' : 'Show'}
              </Button>
            </label>
            <input
              id="password"
              type={showPassword ? 'text' : 'password'}
              name="password"
              value={formData.password}
              onChange={handleChange}
              placeholder="Enter your password"
              disabled={loginMutation.isPending}
              autoComplete="current-password"
            />
          </div>

          {loginMutation.error && (
            <div className={styles.serverError} role="alert">
              {signInErrorMessage(loginMutation.error)}
            </div>
          )}

          <Button
            type="submit"
            className={styles.submitBtn}
            disabled={loginMutation.isPending || !formData.email || !formData.password}
          >
            {loginMutation.isPending ? 'Signing in...' : 'Sign In'}
          </Button>

          <Button
            type="button"
            variant="secondary"
            className={styles.submitBtn}
            onClick={() => void passkeySignIn()}
            loading={passkeyPending}
            disabled={loginMutation.isPending}
          >
            Sign in with a passkey
          </Button>
          {passkeyError && (
            <div className={styles.serverError} role="alert">
              {signInErrorMessage(passkeyError)}
            </div>
          )}
          {oidcName && (
            <Button
              type="button"
              variant="secondary"
              className={styles.submitBtn}
              onClick={() => void oidcSignIn()}
              loading={oidcPending}
              disabled={loginMutation.isPending}
            >
              Sign in with {oidcName}
            </Button>
          )}
          {oidcFailed && (
            <div className={styles.serverError} role="alert">
              {oidcSignInFailedText(oidcName)}
            </div>
          )}
        </form>

        <SetupLink setupRequired={setupRequired.data} />
      </div>
    </div>
  );
}

/** The one message for a login-service sign-in that did not work, whatever the reason. */
export function oidcSignInFailedText(name: string | null): string {
  return `Couldn’t sign in with ${name ?? 'your login service'}.`;
}

/** The way to first-run setup, only while the server says no owner exists. */
export function SetupLink({ setupRequired }: { setupRequired: boolean | undefined }) {
  if (setupRequired !== true) return null;
  return (
    <div className={styles.footer}>
      <p>
        <a href="/setup">Create owner account</a>
      </p>
    </div>
  );
}
