/**
 * Settings › Remote access. The updater turns the tunnel on and off as a
 * run, so the page polls: every two seconds while one runs (the app
 * restarts during the run, so a failed poll keeps the last answer), every
 * minute otherwise. Once the owner's session ends while a run runs (at the
 * switch the cookie of the old address no longer counts), the page says
 * where to sign in next and polls every 15 s: a roll back that brings the
 * session back shows as soon as a poll works again.
 *
 * The token goes from the form straight into one request. It is never kept
 * in the query cache, a mutation's variables, browser storage or a log, so
 * `useTunnelAction` is a plain call and not a react-query mutation.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isLoopbackBind, normalizeTunnelAddress, tunnelTokenFrom, type TunnelRun, type TunnelView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import { AUTH_QUERY_KEY, signOut } from '../../lib/auth/useAuth';
import { rememberSignedOutPage } from '../onboarding/connectReturn';

export const tunnelKey = ['tunnel'] as const;

export type TunnelActionInput =
  /** playerLocalOnly: Turn on's choice; left out (Replace token, Change address) the player's port stays as it is. */
  | { action: 'enable'; publicUrl: string; token?: string; playerLocalOnly?: boolean }
  | { action: 'disable'; publicUrl: string; deleteToken: boolean };

type ErrorLike = { status?: number; title?: string; detail?: string; field?: string } | null | undefined;

const statusOf = (err: unknown) => (err as ErrorLike)?.status;

/** How often a page signed out during a run asks again. */
export const SIGNED_OUT_POLL_MS = 15_000;

/** How long after a run ended a page at the retired address still says where tagave went. */
const MOVED_MS = 10 * 60_000;

/**
 * The address the last run seen moves tagave to, from a page at another one:
 * while it runs, and for 10 minutes after it succeeded; null otherwise.
 */
export function movedAddress(data: TunnelView | undefined, origin: string, now = Date.now()): string | null {
  const run = data?.run;
  const here = originOf(origin);
  if (!run || here === null || here === originOf(run.publicUrl)) return null;
  const justDone = run.status === 'succeeded' && run.finishedAt !== null && now - Date.parse(run.finishedAt) < MOVED_MS;
  return run.status === 'running' || justDone ? run.publicUrl : null;
}

/**
 * The address to sign in at when a poll answers 401 while the last run seen
 * was running, turning on or off: the app restarted on the run's address at
 * the switch (the last good poll may be from before it), or just after it
 * succeeded (movedAddress); null otherwise.
 */
export function signedOutAddress(data: TunnelView | undefined, error: unknown, origin = '', now = Date.now()): string | null {
  if (statusOf(error) !== 401) return null;
  const run = data?.run;
  return run?.status === 'running' ? run.publicUrl : movedAddress(data, origin, now);
}

/** A poll that works while /auth/me last failed (a roll back, or the app back up): the session is asked for again, so the shell comes back. */
export function useSessionBack(polledAt: number): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (polledAt && queryClient.getQueryState(AUTH_QUERY_KEY)?.status === 'error') void queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
  }, [polledAt, queryClient]);
}

/** How often to ask again: 2 s while a run runs (or the app restarts under one), 15 s once signed out under a run, a minute otherwise. */
export function tunnelPollMs(data: TunnelView | undefined, error: unknown): number | false {
  if (signedOutAddress(data, error)) return SIGNED_OUT_POLL_MS;
  if (data?.run?.status === 'running') return 2000;
  return 60_000;
}

export function useTunnel(enabled = true) {
  return useQuery({
    queryKey: tunnelKey,
    queryFn: () => api.get<TunnelView>('/tunnel'),
    enabled,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => tunnelPollMs(query.state.data, query.state.error),
  });
}

/** "Player port on this computer only" starts checked when the player's port is bound to this computer, or not bound at all (R6). */
export function playerLocalDefault(playerBind: string | null | undefined): boolean {
  const bind = (playerBind ?? '').trim();
  return bind === '' || isLoopbackBind(bind);
}

/** The POST body: the address normalised, the token alone (the last word of a pasted command), left out when empty. */
export function tunnelBody(input: TunnelActionInput): Record<string, unknown> {
  const publicUrl = normalizeTunnelAddress(input.publicUrl);
  if (input.action === 'disable') return { publicUrl, deleteToken: input.deleteToken };
  const token = input.token?.trim() ? tunnelTokenFrom(input.token) : '';
  return { publicUrl, ...(token ? { token } : {}), ...(input.playerLocalOnly === undefined ? {} : { playerLocalOnly: input.playerLocalOnly }) };
}

type Post = (path: string, body: unknown) => Promise<{ run: TunnelRun }>;

export function postTunnelAction(input: TunnelActionInput, post: Post = (path, body) => api.post<{ run: TunnelRun }>(path, body)): Promise<{ run: TunnelRun }> {
  return post(`/tunnel/${input.action}`, tunnelBody(input));
}

/** Start a run. Not a react-query mutation: its variables (the token) would stay in the mutation cache. */
export function useTunnelAction() {
  const queryClient = useQueryClient();
  const [isPending, setPending] = useState(false);
  const mutateAsync = useCallback(async (input: TunnelActionInput) => {
    setPending(true);
    try {
      const res = await postTunnelAction(input);
      queryClient.setQueryData<TunnelView>(tunnelKey, (prev) => (prev ? { ...prev, run: res.run } : prev));
      void queryClient.invalidateQueries({ queryKey: tunnelKey });
      return res;
    } finally {
      setPending(false);
    }
  }, [queryClient]);
  return { mutateAsync, isPending };
}

/** A refusal as the page shows it: under its field (a 400 naming one), else beside Turn on. */
export function tunnelError(err: unknown): { field: 'publicUrl' | 'token' | null; text: string } {
  const e = err as ErrorLike;
  const detail = e?.detail?.trim() ?? '';
  if (e?.status === 400 && (e.field === 'publicUrl' || e.field === 'token')) return { field: e.field, text: detail || 'Not valid' };
  if (isSignInAgain(e)) return { field: null, text: detail };
  if (e?.title && e.title !== 'Conflict' && e.title !== 'Bad Request' && e.title !== 'Bad Gateway' && e.title !== 'Forbidden' && detail) return { field: null, text: `${e.title}: ${detail}` };
  return { field: null, text: detail || e?.title || 'The tunnel could not be changed.' };
}

export function originOf(raw: string): string | null {
  try {
    return new URL(raw.trim().toLowerCase()).origin;
  } catch {
    return null;
  }
}

/** The page that confirms a turn-off, and shows a run's end, at `address`. */
export const REMOTE_ACCESS_PATH = '/settings/remote-access';
export const remoteAccessAt = (address: string) => `${address.replace(/\/+$/, '')}${REMOTE_ACCESS_PATH}`;

/**
 * Where a turn-off run that waits for a sign-in (R3) stands from this page:
 * 'return' at the return address (the page confirms), 'tunnel' anywhere
 * else (the page says where to sign in); null when no run waits.
 */
export function confirmAt(view: TunnelView | undefined, origin: string): 'tunnel' | 'return' | null {
  const run = view?.run;
  if (!run || run.action !== 'disable' || run.status !== 'running' || !run.confirmBy) return null;
  if (run.steps.find((s) => s.id === 'confirm')?.status !== 'running') return null;
  return originOf(origin) === originOf(run.publicUrl) ? 'return' : 'tunnel';
}

/** The run this page confirms, and until when; null when none waits here. */
export function toConfirm(view: TunnelView | undefined, origin: string): { runId: string; confirmBy: string } | null {
  if (confirmAt(view, origin) !== 'return') return null;
  const run = view!.run!;
  return { runId: run.id, confirmBy: run.confirmBy! };
}

const CONFIRM_RETRY_MS = 3000;

/** The run is not at confirm yet or the updater restarts (409), or the app does: another try can work. */
function passing(err: unknown): boolean {
  const status = statusOf(err);
  return !status || status === 409 || status === 502 || status === 503 || status === 504;
}

/** The session is older than the switch: only a new sign-in confirms. */
export function isSignInAgain(err: unknown): boolean {
  const e = err as ErrorLike;
  return e?.status === 403 && e.title === 'Sign in again';
}

/** Waits `ms`, or until `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
});

/**
 * Confirms the run, sending again every 3 s while the refusal can pass
 * (`onRetry` hears why), until `deadline`; at least once. Throws a lasting
 * refusal, or the last one at the deadline; null once `signal` aborts.
 */
export async function confirmUntil({ runId, deadline, signal, onRetry, post = (id) => api.post<{ run: TunnelRun }>('/tunnel/confirm', { runId: id }), now = Date.now, wait = pause }: {
  runId: string;
  /** ms */
  deadline: number;
  signal: AbortSignal;
  onRetry: (err: unknown) => void;
  post?: (runId: string) => Promise<{ run: TunnelRun }>;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<{ run: TunnelRun } | null> {
  while (!signal.aborted) {
    try {
      return await post(runId);
    } catch (err) {
      if (!passing(err) || now() + CONFIRM_RETRY_MS >= deadline) throw err;
      if (!signal.aborted) onRetry(err);
      await wait(CONFIRM_RETRY_MS, signal);
    }
  }
  return null;
}

/** At the return address, signed in: confirms the turn-off by itself (R3) for as long as the run waits here; the last refusal, else null. */
export function useAutoConfirm(view: TunnelView | undefined, origin: string): { text: string; signInAgain: boolean } | null {
  const queryClient = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const due = toConfirm(view, origin);
  const runId = due?.runId;
  const confirmBy = due?.confirmBy;
  useEffect(() => {
    if (!runId || !confirmBy) return;
    const stop = new AbortController();
    setError(null);
    confirmUntil({ runId, deadline: Date.parse(confirmBy), signal: stop.signal, onRetry: setError }).then(
      (res) => {
        if (!res || stop.signal.aborted) return;
        setError(null);
        queryClient.setQueryData<TunnelView>(tunnelKey, (prev) => (prev ? { ...prev, run: res.run } : prev));
        void queryClient.invalidateQueries({ queryKey: tunnelKey });
      },
      (err: unknown) => { if (!stop.signal.aborted) setError(err); },
    );
    return () => stop.abort();
  }, [runId, confirmBy, queryClient]);
  return due && error ? { text: tunnelError(error).text, signInAgain: isSignInAgain(error) } : null;
}

/** Signs out here and goes to /login; signing in comes back to this page, which confirms by itself. */
export async function signInAgain(): Promise<void> {
  // this device is signed out either way; /login sends a sign-out the server missed
  await signOut().catch(() => undefined);
  rememberSignedOutPage({ pathname: REMOTE_ACCESS_PATH, href: REMOTE_ACCESS_PATH });
  window.location.assign('/login');
}

/** The deadline last seen for a run: a poll that failed (the session ended) leaves it as it was. */
export function rememberConfirmBy(seen: { runId: string; confirmBy: string } | null, run: TunnelRun | null): { runId: string; confirmBy: string } | null {
  if (!run) return seen;
  if (run.confirmBy) return { runId: run.id, confirmBy: run.confirmBy };
  return seen?.runId === run.id ? seen : null;
}

export function useLastConfirmBy(run: TunnelRun | null): string | null {
  const seen = useRef<{ runId: string; confirmBy: string } | null>(null);
  seen.current = rememberConfirmBy(seen.current, run);
  return seen.current?.runId === run?.id ? seen.current?.confirmBy ?? null : null;
}
