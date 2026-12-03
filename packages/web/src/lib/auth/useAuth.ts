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
import { answerWithPocket } from '../offline/pocketAnswer';
import { pocketSession } from '../offline/pocketSession';

export const AUTH_QUERY_KEY = ['auth', 'me'];

/**
 * The signed-in person. Offline, or when /auth/me fails for want of a
 * network or takes over 2 s, the person this device's pocket index belongs to
 * (pocketSession) stands in, so a shop with no signal is not sent to /login.
 * Never invented: without a pocket index the request's own result stands, and
 * a 401 signs out as before. A late answer goes to `onLate`.
 */
export async function fetchMe(deps: {
  get?: () => Promise<{ user: SessionUser }>;
  session?: () => SessionUser | null;
  isOnline?: () => boolean;
  onLate?: (user: SessionUser) => void;
} = {}): Promise<SessionUser> {
  const get = deps.get ?? (() => api.get<{ user: SessionUser }>('/auth/me'));
  const session = deps.session ?? pocketSession;
  const { value } = await answerWithPocket(
    async () => (await get()).user,
    async () => session(),
    (user) => deps.onLate?.(user),
    deps.isOnline ? { isOnline: deps.isOnline } : {},
  );
  return value;
}

export function useMe() {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: AUTH_QUERY_KEY,
    queryFn: async () => {
      try {
        const user = await fetchMe({
          onLate: (fresh) => {
            setCurrentRole(fresh.role);
            queryClient.setQueryData(AUTH_QUERY_KEY, fresh);
          },
        });
        setCurrentRole(user.role);
        return user;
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
