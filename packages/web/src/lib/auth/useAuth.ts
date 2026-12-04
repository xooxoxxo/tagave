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
import { clearPendingSignOut, flushPendingSignOut, markSignOutPending, serverSignOut, signOutPending } from './pendingSignOut';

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
  /** this check is still the newest (no newer check or sign-in since): a late answer acts only then */
  isCurrent?: () => boolean;
  /** a sign-out the server has not taken yet (pendingSignOut) */
  signOutPending?: () => boolean;
  /** sends it: true once it is not pending any more */
  flushSignOut?: () => Promise<boolean>;
}

/** The session is over here: what a 401 says, so the app shows /login. */
const signedOutHere = () => Object.assign(new Error('signed out on this device'), { status: 401 });

/**
 * The signed-in person. Offline, or when /auth/me fails for want of a
 * network or takes over 2 s, the person this device's pocket index belongs to
 * (pocketSessionUser) stands in, so a shop with no signal is not sent to
 * /login. Never invented: without a pocket index the request's own result
 * stands. A 401/403, in time or late, forgets the remembered person (a late
 * one calls onSignedOut); the server naming someone else forgets them too.
 * A late answer of a check that a newer check or a sign-in superseded
 * (isCurrent false) changes nothing.
 *
 * After a sign-out the server did not get (pendingSignOut), the sign-out is
 * sent first and the answer is a 401 either way: a cookie the server still
 * takes signs no one in here.
 */
export async function fetchMe(deps: FetchMeDeps = {}): Promise<SessionUser> {
  if ((deps.signOutPending ?? signOutPending)()) {
    await (deps.flushSignOut ?? (() => flushPendingSignOut()))();
    throw signedOutHere();
  }
  const get = deps.get ?? (() => api.get<{ user: SessionUser }>('/auth/me'));
  const session = deps.session ?? (() => pocketSessionUser());
  const remembered = deps.remembered ?? pocketSession;
  const forget = deps.forget ?? forgetPocketSession;
  const isCurrent = deps.isCurrent ?? (() => true);
  const checked = (user: SessionUser) => {
    const note = remembered();
    if (note && note.id !== user.id && isCurrent()) forget();
    return user;
  };
  try {
    const { value } = await answerWithPocket(
      async () => checked((await get()).user),
      session,
      (user) => { if (isCurrent()) deps.onLate?.(user); },
      {
        ...(deps.isOnline ? { isOnline: deps.isOnline } : {}),
        onLateError: (err) => {
          if (!sessionOver(err) || !isCurrent()) return;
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

/**
 * Each /auth/me check, and each sign-in, takes the next generation: a late
 * answer (or late 401) of an older check is not acted on.
 */
let meGeneration = 0;

/** A sign-in (or a new session set directly): checks still out are superseded. */
export function supersedeMeChecks(): void {
  meGeneration += 1;
}

/** useMe's query function: a late answer or sign-out reaches the auth query. */
export function meQueryFn(queryClient: QueryClient, deps: FetchMeDeps = {}): () => Promise<SessionUser> {
  return async () => {
    const generation = ++meGeneration;
    try {
      const user = await fetchMe({
        isCurrent: () => generation === meGeneration,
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
 * A new session on this device: older /auth/me checks are superseded, and a
 * pending sign-out is not for it.
 */
export function startedSession(): void {
  supersedeMeChecks();
  clearPendingSignOut();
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
  startedSession();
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
      startedSession();
      queryClient.setQueryData(AUTH_QUERY_KEY, data.user);
    },
  });
}

/** Signed in, or one more step: the authenticator code (/login/2fa). */
export type SignInOutcome = { status: 'signed-in' } | { status: 'two-factor' };

/** Email + password through Better Auth (never the legacy /api/v1/auth/login). */
export async function signInWithPassword({ email, password }: LoginRequest): Promise<SignInOutcome> {
  // the session a sign-out could not end goes first (its cookie is about to be replaced)
  await flushPendingSignOut();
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
 * What sign-out leaves on this device: nothing of the person. The role and
 * the remembered offline person go at once; the pocket index (the database,
 * the last-library note, the status) is cleared alongside, not waited for:
 * deleteDatabase can stay blocked while another tab holds it open. Never
 * throws, needs no network.
 */
export function signOutLocally(): void {
  supersedeMeChecks();
  setCurrentRole(null);
  forgetPocketSession();
  // Loaded here, not imported: pocketSync imports this module.
  void import('../offline/pocketSync').then((m) => m.forgetPocket()).catch(() => undefined);
}

/**
 * Sign-out: this device first (signOutLocally, offline too), then the
 * server's session. The server's part is marked pending first and cleared
 * only once the server ended the session (pendingSignOut sends it again on
 * the next start or `online`). Rejects when the server did not end it.
 */
export async function signOut(send: () => Promise<void> = serverSignOut): Promise<void> {
  markSignOutPending();
  signOutLocally();
  await send();
  clearPendingSignOut();
}

/**
 * The sign-out mutation: 'always', so a tab offline runs it (its local part)
 * instead of pausing. A server that could not be reached leaves the sign-out
 * pending: this device is signed out all the same, so it goes to /login.
 */
export function logoutMutation(queryClient: QueryClient) {
  return {
    mutationFn: async () => {
      try {
        await signOut();
      } catch (err) {
        if (!signOutPending()) throw err;
      }
    },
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
