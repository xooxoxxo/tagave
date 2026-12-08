import { useEffect, useRef } from 'react';
import { Outlet, useNavigate, useLocation } from '@tanstack/react-router';
import { useMe } from '../../lib/auth/useAuth';
import { isFramed } from '../../lib/framed';
import { authRedirect } from './authRedirect';
import styles from './App.module.css';

export function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const { data: user, isLoading, isError } = useMe();

  // the first answer about the session in this page load (an OIDC sign-in comes back as a new load)
  const firstLoad = useRef(true);

  useEffect(() => {
    // Handle authentication routing
    if (isLoading) return;
    const target = authRedirect({ pathname: location.pathname, search: location.search }, { signedIn: Boolean(user), signedOut: isError, firstLoad: firstLoad.current, framed: isFramed() });
    firstLoad.current = false;
    if (target) navigate(target);
  }, [user, isLoading, isError, location.pathname, location.search, navigate]);

  // Show loading state while checking authentication
  if (isLoading) {
    return (
      <div className={styles.loadingContainer}>
        <div className={styles.spinner} />
        <p>Loading...</p>
      </div>
    );
  }

  return <Outlet />;
}
