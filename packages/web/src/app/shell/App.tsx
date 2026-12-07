import { useEffect } from 'react';
import { Outlet, useNavigate, useLocation } from '@tanstack/react-router';
import { useMe } from '../../lib/auth/useAuth';
import { authRedirect } from './authRedirect';
import styles from './App.module.css';

export function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const { data: user, isLoading, isError } = useMe();

  useEffect(() => {
    if (isLoading) return;
    const target = authRedirect(location, { signedIn: Boolean(user) && !isError, signedOut: isError });
    if (target) navigate(target);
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

  return <Outlet />;
}
