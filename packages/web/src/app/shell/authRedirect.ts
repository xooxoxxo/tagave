/**
 * Where the app sends a person for their sign-in state (App.tsx), or null to
 * stay. Signed out on a page that needs a session: /login, the page (or the
 * Music Connections consent request) remembered so signing in comes back.
 * Signed in on a sign-in page: onward (signInTarget). A login-service (OIDC)
 * sign-in comes back to Home in a new page load: the first signed-in answer
 * there goes on to the remembered page, once. Any other signed-in page
 * forgets it: it is reached, or no longer wanted.
 */
import { forgetReturnPath, rememberSignedOutPage, signInTarget, takeOidcReturn, type SignInTarget } from '../../features/onboarding/connectReturn';

export type AuthTarget = SignInTarget | { to: '/login' } | { to: '/onboarding' };

export function authRedirect(
  location: { pathname: string; href: string; search: unknown },
  auth: { signedIn: boolean; signedOut: boolean },
): AuthTarget | null {
  const { pathname } = location;
  const isAuthPage = pathname === '/login' || pathname === '/login/2fa' || pathname === '/setup';
  // An invite link works signed out, and tells a signed-in person what to do.
  const isInvitePage = pathname.startsWith('/invite/');
  if (!auth.signedIn && !auth.signedOut) return null;
  const oidcReturn = takeOidcReturn();

  if (auth.signedOut && !isAuthPage && !isInvitePage) {
    rememberSignedOutPage(pathname, location.href, Date.now(), (location.search ?? {}) as { request?: unknown });
    return { to: '/login' };
  }
  if (!auth.signedIn) return null;
  // The account was just created on /setup: first-run setup continues on
  // /onboarding (music folder, first scan).
  if (isAuthPage) return pathname === '/setup' ? { to: '/onboarding' } : signInTarget();
  const next = oidcReturn && pathname === '/' ? signInTarget() : null;
  forgetReturnPath();
  return next && (next.to !== '/' || 'href' in next) ? next : null;
}
