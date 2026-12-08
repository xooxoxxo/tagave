import { describe, expect, it } from 'vitest';
import { betterAuthAllowed, genericCallbackLocation, withoutSessionTokens } from './betterAuth.js';

const ORIGIN = 'https://music.example.com';

describe('the login-service callback', () => {
  it('is the only OAuth path open over HTTP: flows start server-side', () => {
    expect(betterAuthAllowed('GET', '/api/auth/callback/oidc')).toBe(true);
    expect(betterAuthAllowed('POST', '/api/auth/callback/oidc')).toBe(false);
    expect(betterAuthAllowed('POST', '/api/auth/sign-in/social')).toBe(false);
    expect(betterAuthAllowed('POST', '/api/auth/link-social')).toBe(false);
    expect(betterAuthAllowed('POST', '/api/auth/unlink-account')).toBe(false);
    expect(betterAuthAllowed('GET', '/api/auth/callback/github')).toBe(false);
  });

  it('turns every refusal into one answer on the same page', () => {
    for (const code of ['account_not_linked', 'signup_disabled', 'oidc_refused', 'ACCOUNT_INACTIVE', 'state_mismatch']) {
      const out = genericCallbackLocation(`${ORIGIN}/login?error=${code}&error_description=This+account+is+turned+off`, ORIGIN);
      expect(out).toEqual({ location: `${ORIGIN}/login?oidc=failed`, code });
    }
    expect(genericCallbackLocation(`${ORIGIN}/you/account?error=account_already_linked_to_different_user`, ORIGIN).location)
      .toBe(`${ORIGIN}/you/account?oidc=failed`);
    // Better Auth's own error page (no error URL in a state it could not read)
    expect(genericCallbackLocation(`${ORIGIN}/api/auth/error?error=state_not_found`, ORIGIN).location).toBe(`${ORIGIN}/login?oidc=failed`);
    expect(genericCallbackLocation('https://elsewhere.example/?x', ORIGIN).location).toBe(`${ORIGIN}/login?oidc=failed`);
  });

  it('leaves a success alone', () => {
    expect(genericCallbackLocation(`${ORIGIN}/you/account?oidc=linked`, ORIGIN)).toEqual({ location: `${ORIGIN}/you/account?oidc=linked`, code: null });
    expect(genericCallbackLocation(`${ORIGIN}/`, ORIGIN).code).toBeNull();
  });
});

describe('single-session revocation', () => {
  it('is not served: it takes a session token, and no answer carries one', () => {
    expect(betterAuthAllowed('POST', '/api/auth/revoke-session')).toBe(false);
  });
});

describe('session tokens in answers', () => {
  const session = { id: 's1', token: 'secret', userId: 'u1' };
  const user = { id: 'u1', email: 'a@example.com' };

  it('sign-in answers drop the token, top level and in the session', () => {
    for (const path of ['/sign-in/email', '/two-factor/verify-totp', '/two-factor/verify-backup-code', '/change-password']) {
      const out = JSON.parse(withoutSessionTokens(path, JSON.stringify({ token: 'secret', user }))!);
      expect(out, path).toEqual({ user });
    }
    const passkey = JSON.parse(withoutSessionTokens('/passkey/verify-authentication', JSON.stringify({ session, user }))!);
    expect(passkey).toEqual({ session: { id: 's1', userId: 'u1' }, user });
    const registration = JSON.parse(withoutSessionTokens('/passkey/verify-registration', JSON.stringify({ id: 'pk', session, user }))!);
    expect(registration.session).not.toHaveProperty('token');
  });

  it('get-session and list-sessions as before; a two-factor redirect and other routes untouched', () => {
    expect(JSON.parse(withoutSessionTokens('/get-session', JSON.stringify({ session, user }))!).session).not.toHaveProperty('token');
    expect(JSON.parse(withoutSessionTokens('/list-sessions', JSON.stringify([session]))!)[0]).not.toHaveProperty('token');
    const redirect = JSON.stringify({ twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    expect(withoutSessionTokens('/sign-in/email', redirect)).toBe(redirect);
    expect(withoutSessionTokens('/sign-in/email', null)).toBeNull();
    const other = JSON.stringify({ token: 'keep' });
    expect(withoutSessionTokens('/two-factor/enable', other)).toBe(other);
  });
});
