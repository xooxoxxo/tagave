/**
 * Where the app sends a person for their sign-in state (App.tsx), or null to
 * stay. Signed out on a page that needs a session: /login, the page (a
 * terminal's /device code, a Music Connections consent request, or any other
 * page's path) remembered so signing in comes back. Signed in on a sign-in
 * page: onward (signInTarget). A login-service (OIDC) sign-in comes back to
 * Home in a new page load: the first signed-in answer there goes on to the
 * remembered page, once. Any other signed-in page forgets a remembered path:
 * it is reached, or no longer wanted.
 *
 * `movedTo`: a tunnel run moves (or just moved) tagave from this address to
 * that one, so signing in here leads nowhere. Signed out then: Settings ›
 * Remote access, which says where to sign in.
 *
 * `framed`: inside another site's frame a /device code is never carried
 * through sign-in.
 */
import { forgetReturnPath, rememberSignedOutPage, signInTarget, takeOidcReturn, type SignInTarget } from '../../features/onboarding/connectReturn';
import { REMOTE_ACCESS_PATH } from '../../features/settings/useTunnel';

export type AuthTarget = SignInTarget | { to: '/login' } | { to: '/onboarding' } | { to: typeof REMOTE_ACCESS_PATH };

export function authRedirect(
  location: { pathname: string; href: string; search: unknown },
  auth: { signedIn: boolean; signedOut: boolean; movedTo?: string | null; framed?: boolean },
): AuthTarget | null {
  const { pathname } = location;
  const isAuthPage = pathname === '/login' || pathname === '/login/2fa' || pathname === '/setup';
  // An invite link works signed out, and tells a signed-in person what to do.
  const isInvitePage = pathname.startsWith('/invite/');
  if (!auth.signedIn && !auth.signedOut) return null;
  const oidcReturn = takeOidcReturn();

  if (auth.signedOut && !isAuthPage && !isInvitePage) {
    if (auth.movedTo) return pathname === REMOTE_ACCESS_PATH ? null : { to: REMOTE_ACCESS_PATH };
    rememberSignedOutPage(location, { framed: auth.framed });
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
