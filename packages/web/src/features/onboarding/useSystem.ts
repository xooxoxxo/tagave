/**
 * First-run and system status queries.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api/api';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';
import type { SystemCheck } from './setupWizard';

const SETUP_REQUIRED_KEY = ['auth', 'setup-required'];

/** One request feeds both hooks below. */
function useSetupStatus<T>(select: (status: SetupStatus) => T) {
  return useQuery({
    queryKey: SETUP_REQUIRED_KEY,
    queryFn: () => api.get<SetupStatus>('/auth/setup-required'),
    select,
    retry: false,
    staleTime: 0,
  });
}

interface SetupStatus {
  setupRequired: boolean;
  /** Older servers do not send it: no code. */
  setupCodeRequired?: boolean;
}

/**
 * true: no owner account yet. false: set up. An error (the API answers 503
 * when it cannot read its database) means "unknown", never "set up".
 */
export function useSetupRequired() {
  return useSetupStatus((s) => s.setupRequired);
}

/** true: the owner step must send the setup code from the server log. */
export function useSetupCodeRequired() {
  return useSetupStatus((s) => s.setupCodeRequired === true);
}

/**
 * The public health checks, for the wizard before any account exists.
 * /health answers 503 with the same body when the database or its schema is
 * down; those checks are what the owner needs to see, so they are returned
 * rather than thrown.
 */
export function useHealthChecks(enabled = true) {
  return useQuery({
    queryKey: ['system', 'health'],
    queryFn: async (): Promise<SystemCheck[]> => {
      try {
        const body = await api.get<{ checks?: SystemCheck[] }>('/health');
        return body.checks ?? [];
      } catch (err) {
        const body = err as { checks?: SystemCheck[] };
        if (Array.isArray(body.checks)) return body.checks;
        throw err;
      }
    },
    enabled,
    retry: false,
  });
}

export interface SystemChecksResponse {
  ok: boolean;
  checkedAt: string;
  checks: SystemCheck[];
}

/** The owner's view: every doctor check with a fix for each failure. */
export function useSystemChecks(
  opts: { refetchInterval?: number | false | ((data: SystemChecksResponse | undefined) => number | false) } = {},
) {
  const interval = opts.refetchInterval ?? false;
  // Music folders are checked for the library on screen only.
  const { libraryId, isLoading: libraryLoading } = useCurrentLibrary();
  return useQuery({
    queryKey: ['system', 'checks', libraryId ?? null],
    queryFn: () =>
      api.get<SystemChecksResponse>(libraryId ? `/system/checks?libraryId=${encodeURIComponent(libraryId)}` : '/system/checks'),
    // wait for the library so the checks do not run twice (all, then scoped)
    enabled: !libraryLoading,
    refetchInterval: typeof interval === 'function' ? (q) => interval(q.state.data) : interval,
  });
}
