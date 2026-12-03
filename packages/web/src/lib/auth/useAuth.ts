/**
 * Authentication and session management hook. Sign-in and sign-out go
 * through Better Auth (/api/auth/*); the signed-in user comes from
 * GET /api/v1/auth/me, which reads the same session cookie.
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/api';
import type { AuthClientError } from './authClient';
import { SessionUser, SetupRequest, LoginRequest } from '@tagave/shared';
import { setCurrentRole } from './usePermissions';

export const AUTH_QUERY_KEY = ['auth', 'me'];

export function useMe() {
  return useQuery({
    queryKey: AUTH_QUERY_KEY,
    queryFn: async () => {
      try {
        const response = await api.get<{ user: SessionUser }>('/auth/me');
        setCurrentRole(response.user.role);
        return response.user;
      } catch (err) {
        if ((err as { status?: number })?.status === 401) setCurrentRole(null);
        throw err;
      }
    },
    // A minute: an owner's role change reaches an open tab soon after.
    staleTime: 60 * 1000,
    retry: (failureCount, error: any) => {
      // Don't retry on 401 (not logged in)
      if (error?.status === 401) return false;
      return failureCount < 3;
    },
  });
}

export function useSetup() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: SetupRequest) => api.post<{ user: SessionUser }>('/auth/setup', data),
    onSuccess: (data) => {
      setCurrentRole(data.user.role);
      queryClient.setQueryData(AUTH_QUERY_KEY, data.user);
    },
  });
}

/** Signed in, or one more step: the authenticator code (/login/2fa). */
export type SignInOutcome = { status: 'signed-in' } | { status: 'two-factor' };

/** Email + password through Better Auth (never the legacy /api/v1/auth/login). */
export async function signInWithPassword({ email, password }: LoginRequest): Promise<SignInOutcome> {
  const { authClient } = await import('./authClient');
  const { data, error } = await authClient().signIn.email({ email, password });
  if (error) throw error;
  if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) return { status: 'two-factor' };
  return { status: 'signed-in' };
}

export function useLogin() {
  const queryClient = useQueryClient();

  return useMutation<SignInOutcome, AuthClientError, LoginRequest>({
    mutationFn: signInWithPassword,
    onSuccess: async (outcome) => {
      if (outcome.status === 'signed-in') await queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
    },
  });
}

export async function signOut(): Promise<void> {
  const { authClient } = await import('./authClient');
  await authClient().signOut();
  setCurrentRole(null);
  // the offline pocket index is this person's library: it goes with them, the
  // database, the last-library note and the status (a failure never blocks
  // signing out). Loaded here, not imported: pocketSync imports this module.
  await import('../offline/pocketSync').then((m) => m.forgetPocket()).catch(() => undefined);
}

export function useLogout() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: signOut,
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: AUTH_QUERY_KEY });
      window.location.href = '/login';
    },
  });
}
