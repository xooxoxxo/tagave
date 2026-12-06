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
import { normalizeTunnelAddress, tunnelTokenFrom, type TunnelRun, type TunnelView } from '@tagave/shared';
import { api } from '../../lib/api/api';

export const tunnelKey = ['tunnel'] as const;

export type TunnelActionInput =
  | { action: 'enable'; publicUrl: string; token?: string; playerLocalOnly: boolean }
  | { action: 'disable'; publicUrl: string; deleteToken: boolean };

type ErrorLike = { status?: number; title?: string; detail?: string; field?: string } | null | undefined;

const statusOf = (err: unknown) => (err as ErrorLike)?.status;

/** How often a page signed out during a run asks again. */
export const SIGNED_OUT_POLL_MS = 15_000;

/**
 * The address to sign in at when a poll answers 401 while the last run seen
 * was running, turning on or off: the app restarted on the run's address at
 * the switch (the last good poll may be from before it); null otherwise.
 */
export function signedOutAddress(data: TunnelView | undefined, error: unknown): string | null {
  if (statusOf(error) !== 401) return null;
  const run = data?.run;
  return run && run.status === 'running' ? run.publicUrl : null;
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

const isLoopback = (bind: string) => bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';

/**
 * Replace token and Change address keep the player's port as it is: on this
 * computer only when its bind already is a loopback address; otherwise
 * (empty or unset included) it stays open, and the updater writes no change.
 */
export function playerLocalKept(playerBind: string | null | undefined): boolean {
  return isLoopback((playerBind ?? '').trim());
}

/** "Player port on this computer only" starts checked when the player's port is bound to this computer, or not bound at all (R6). */
export function playerLocalDefault(playerBind: string | null | undefined): boolean {
  const bind = (playerBind ?? '').trim();
  return bind === '' || isLoopback(bind);
}

/** The POST body: the address normalised, the token alone (the last word of a pasted command), left out when empty. */
export function tunnelBody(input: TunnelActionInput): Record<string, unknown> {
  const publicUrl = normalizeTunnelAddress(input.publicUrl);
  if (input.action === 'disable') return { publicUrl, deleteToken: input.deleteToken };
  const token = input.token?.trim() ? tunnelTokenFrom(input.token) : '';
  return { publicUrl, ...(token ? { token } : {}), playerLocalOnly: input.playerLocalOnly };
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
  if (e?.title && e.title !== 'Conflict' && e.title !== 'Bad Request' && e.title !== 'Bad Gateway' && detail) return { field: null, text: `${e.title}: ${detail}` };
  return { field: null, text: detail || e?.title || 'The tunnel could not be changed.' };
}

function originOf(raw: string): string | null {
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
 * A roll back that did not put everything back says so in its reason: the
 * updater keeps a new token Cloudflare may already need (tunnel.ts,
 * tunnelRecover.ts), or removed a cloudflared its compose files cannot start
 * again (tunnelOff.ts).
 */
const LEFT_CHANGED = ['The new token is kept.', 'cannot start it again'];
export function rollbackLeftChanges(reason: string | null | undefined): boolean {
  return LEFT_CHANGED.some((m) => (reason ?? '').includes(m));
}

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

/** The run to confirm from this page now, once: null when none waits here or it was sent already. */
export function shouldAutoConfirm(view: TunnelView | undefined, origin: string, sent: string | null): string | null {
  if (confirmAt(view, origin) !== 'return') return null;
  const id = view!.run!.id;
  return id === sent ? null : id;
}

/** How many times a confirm answered 409 is sent before the page says why, and how long it waits between. */
export const CONFIRM_ATTEMPTS = 5;
export const CONFIRM_RETRY_MS = 3000;

type ConfirmPost = (runId: string) => Promise<{ run: TunnelRun }>;

/**
 * Confirms the run, sending again on a 409 (the run is not at confirm yet,
 * or the updater restarts) up to `attempts` times, `waitMs` apart; any
 * other refusal, or the last 409, is thrown.
 */
export async function confirmWithRetry(
  runId: string,
  post: ConfirmPost = (id) => api.post<{ run: TunnelRun }>('/tunnel/confirm', { runId: id }),
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  attempts = CONFIRM_ATTEMPTS,
  waitMs = CONFIRM_RETRY_MS,
): Promise<{ run: TunnelRun }> {
  for (let n = 1; ; n++) {
    try {
      return await post(runId);
    } catch (err) {
      if (statusOf(err) !== 409 || n >= attempts) throw err;
      await wait(waitMs);
    }
  }
}

/** At the return address, signed in: confirm the turn-off by itself (R3), once per run; why it failed, else null. */
export function useAutoConfirm(view: TunnelView | undefined, origin: string): string | null {
  const queryClient = useQueryClient();
  const sent = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const runId = shouldAutoConfirm(view, origin, sent.current);
    if (!runId) return;
    sent.current = runId;
    setError(null);
    confirmWithRetry(runId).then(
      ({ run }) => {
        queryClient.setQueryData<TunnelView>(tunnelKey, (prev) => (prev ? { ...prev, run } : prev));
        void queryClient.invalidateQueries({ queryKey: tunnelKey });
      },
      (err) => setError(tunnelError(err).text),
    );
  }, [view, origin, queryClient]);
  return error;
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
