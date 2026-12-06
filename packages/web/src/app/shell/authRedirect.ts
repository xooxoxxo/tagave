/**
 * Where the app sends a person for their sign-in state (App.tsx), or null to
 * stay. Signed out on a page that needs a session: /login, the consent
 * request or terminal code remembered so signing in comes back. Signed in on
 * a sign-in page: onward (signInTarget). A login-service (OIDC) sign-in
 * comes back to Home in a fresh page load; on that first load a remembered
 * terminal code goes on to /device.
 */
import { rememberConsentRequest, signInTarget, type SignInTarget } from '../../features/onboarding/connectReturn';
import { displayUserCode, rememberDeviceCode, rememberedDeviceCode } from '../../features/device/deviceCode';

export type AuthTarget = SignInTarget | { to: '/login' } | { to: '/onboarding' };

export function authRedirect(
  location: { pathname: string; search: unknown },
  auth: { signedIn: boolean; signedOut: boolean; firstLoad?: boolean; framed?: boolean },
): AuthTarget | null {
  const { pathname } = location;
  const search = (location.search ?? {}) as Record<string, unknown>;
  const isAuthPage = pathname === '/login' || pathname === '/login/2fa' || pathname === '/setup';
  // An invite link works signed out, and tells a signed-in person what to do.
  const isInvitePage = pathname.startsWith('/invite/');

  if (auth.signedOut && !isAuthPage && !isInvitePage) {
    if (pathname === '/connect/consent') rememberConsentRequest(search['request']);
    // inside another site's frame a code is never carried through sign-in
    if (pathname === '/device' && !auth.framed) rememberDeviceCode(search['user_code']);
    return { to: '/login' };
  }
  if (auth.signedIn && isAuthPage) {
    // The account was just created on /setup: first-run setup continues on
    // /onboarding (music folder, first scan). From /login, the page that sent
    // them there, or the dashboard.
    return pathname === '/setup' ? { to: '/onboarding' } : signInTarget();
  }
  if (auth.signedIn && auth.firstLoad && pathname === '/') {
    const code = rememberedDeviceCode();
    if (code) return { to: '/device', search: { user_code: displayUserCode(code) } };
  }
  return null;
}
