import { Suspense, lazy, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useNavigate, useLocation } from '@tanstack/react-router';
import { useMe } from '../../lib/auth/useAuth';
import { REMOTE_ACCESS_PATH, movedAddress, tunnelKey } from '../../features/settings/useTunnel';
import { isFramed } from '../../lib/framed';
import { authRedirect } from './authRedirect';
import styles from './App.module.css';

const SettingsRemoteAccessPage = lazy(() => import('../../features/settings/SettingsRemoteAccessPage').then((m) => ({ default: m.SettingsRemoteAccessPage })));

export function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { data: user, isLoading, isError } = useMe();
  // the tunnel run this tab last saw; a fresh visit has none
  const movedTo = isError ? movedAddress(queryClient.getQueryData(tunnelKey), window.location.origin) : null;

  useEffect(() => {
    if (isLoading) return;
    const target = authRedirect(location, { signedIn: Boolean(user) && !isError, signedOut: isError, movedTo, framed: isFramed() });
    if (target) navigate(target as never);
    // movedTo is read when the sign-in state or the page changes: a roll back
    // clears it just before the session is seen again (useSessionBack)
  }, [user, isLoading, isError, location.pathname, location.href, location.search, navigate]);

  // Show loading state while checking authentication
  if (isLoading) {
    return (
      <div className={styles.loadingContainer}>
        <div className={styles.spinner} />
        <p>Loading...</p>
      </div>
    );
  }

  // Signed out, Settings itself shows nothing (no role): the page alone says where to sign in.
  if (movedTo && location.pathname === REMOTE_ACCESS_PATH) {
    return (
      <main className={styles.moved}>
        <h1 className={styles.movedTitle}>Remote access</h1>
        <Suspense fallback={null}><SettingsRemoteAccessPage /></Suspense>
      </main>
    );
  }

  return <Outlet />;
}
