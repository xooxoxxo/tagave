/**
 * Authentication and session management hook. Sign-in and sign-out go
 * through Better Auth (/api/auth/*); the signed-in user comes from
 * GET /api/v1/auth/me, which reads the same session cookie.
 */

import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../api/api';
import type { AuthClientError } from './authClient';
import { SessionUser, SetupRequest, LoginRequest } from '@tagave/shared';
import { setCurrentRole } from './usePermissions';
import { answerWithPocket } from '../offline/pocketAnswer';
import { forgetPocketSession, pocketSession, pocketSessionUser, type RememberedSession } from '../offline/pocketSession';

export const AUTH_QUERY_KEY = ['auth', 'me'];

/** The server says this session is over. */
const sessionOver = (err: unknown) => {
  const status = (err as { status?: number } | null)?.status;
  return status === 401 || status === 403;
};

export interface FetchMeDeps {
  get?: () => Promise<{ user: SessionUser }>;
  /** the remembered person, only while the pocket copy is theirs (pocketSessionUser) */
  session?: () => Promise<SessionUser | null>;
  /** the remembered note itself, to compare with who the server says is signed in */
  remembered?: () => RememberedSession | null;
  forget?: () => void;
  isOnline?: () => boolean;
  onLate?: (user: SessionUser) => void;
  /** a late 401/403 after the remembered person answered */
  onSignedOut?: () => void;
}

/**
 * The signed-in person. Offline, or when /auth/me fails for want of a
 * network or takes over 2 s, the person this device's pocket index belongs to
 * (pocketSessionUser) stands in, so a shop with no signal is not sent to
 * /login. Never invented: without a pocket index the request's own result
 * stands. A 401/403, in time or late, forgets the remembered person (a late
 * one calls onSignedOut); the server naming someone else forgets them too.
 */
export async function fetchMe(deps: FetchMeDeps = {}): Promise<SessionUser> {
  const get = deps.get ?? (() => api.get<{ user: SessionUser }>('/auth/me'));
  const session = deps.session ?? (() => pocketSessionUser());
  const remembered = deps.remembered ?? pocketSession;
  const forget = deps.forget ?? forgetPocketSession;
  const checked = (user: SessionUser) => {
    const note = remembered();
    if (note && note.id !== user.id) forget();
    return user;
  };
  try {
    const { value } = await answerWithPocket(
      async () => checked((await get()).user),
      session,
      (user) => deps.onLate?.(user),
      {
        ...(deps.isOnline ? { isOnline: deps.isOnline } : {}),
        onLateError: (err) => {
          if (!sessionOver(err)) return;
          forget();
          deps.onSignedOut?.();
        },
      },
    );
    return value;
  } catch (err) {
    if (sessionOver(err)) forget();
    throw err;
  }
}

/** useMe's query function: a late answer or sign-out reaches the auth query. */
export function meQueryFn(queryClient: QueryClient, deps: FetchMeDeps = {}): () => Promise<SessionUser> {
  return async () => {
    try {
      const user = await fetchMe({
        onLate: (fresh) => {
          setCurrentRole(fresh.role);
          queryClient.setQueryData(AUTH_QUERY_KEY, fresh);
        },
        onSignedOut: () => {
          setCurrentRole(null);
          // asked again with the remembered person gone: the 401 sends App to /login as before
          void queryClient.resetQueries({ queryKey: AUTH_QUERY_KEY });
        },
        ...deps,
      });
      setCurrentRole(user.role);
      return user;
    } catch (err) {
      if (sessionOver(err)) setCurrentRole(null);
      throw err;
    }
  };
}

/**
 * After a sign-in: the remembered offline person goes first, so the one who
 * just signed in never shows as the previous one while /auth/me is slow.
 */
export async function refreshAfterSignIn(
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
  forget: () => void = forgetPocketSession,
): Promise<void> {
  forget();
  await queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
}

/**
 * The auth query. offlineFirst: a tab that went offline in place still runs
 * the query function once (it answers from the pocket index), where the
 * default mode would pause it before it starts; its retries still wait for
 * the network.
 */
export function meQuery(queryClient: QueryClient, deps: FetchMeDeps = {}) {
  return {
    queryKey: AUTH_QUERY_KEY,
    queryFn: meQueryFn(queryClient, deps),
    // A minute: an owner's role change reaches an open tab soon after.
    staleTime: 60 * 1000,
    networkMode: 'offlineFirst' as const,
    retry: (failureCount: number, error: unknown) => {
      // Don't retry on 401 (not logged in)
      if ((error as { status?: number } | null)?.status === 401) return false;
      return failureCount < 3;
    },
  };
}

export function useMe() {
  const queryClient = useQueryClient();
  return useQuery(meQuery(queryClient));
}

export function useSetup() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: SetupRequest) => api.post<{ user: SessionUser }>('/auth/setup', data),
    onSuccess: (data) => {
      forgetPocketSession();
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
      if (outcome.status === 'signed-in') await refreshAfterSignIn(queryClient);
    },
  });
}

/**
 * What sign-out leaves on this device: nothing of the person. The role, the
 * remembered offline person, and the pocket index (the database, the
 * last-library note, the status). Never throws, needs no network.
 */
export async function signOutLocally(): Promise<void> {
  setCurrentRole(null);
  forgetPocketSession();
  // Loaded here, not imported: pocketSync imports this module.
  await import('../offline/pocketSync').then((m) => m.forgetPocket()).catch(() => undefined);
}

/**
 * Sign-out: this device first (signOutLocally, offline too), then the
 * server's session. Resolves only once the server ended it; a failure there
 * (no network) rejects, with this device already cleared.
 */
export async function signOut(): Promise<void> {
  await signOutLocally();
  const { authClient } = await import('./authClient');
  const { error } = (await authClient().signOut()) ?? {};
  if (error) throw error;
}

/** The sign-out mutation: 'always', so a tab offline runs it (its local part) instead of pausing. */
export function logoutMutation(queryClient: QueryClient) {
  return {
    mutationFn: signOut,
    networkMode: 'always' as const,
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: AUTH_QUERY_KEY });
      window.location.href = '/login';
    },
  };
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation(logoutMutation(queryClient));
}
