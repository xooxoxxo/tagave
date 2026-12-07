/**
 * Your settings › Account data: GET /api/v1/auth/security, and revoking a
 * trusted device. Factor changes go through Better Auth's client.
 */
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { TerminalSessionView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import type { SecurityStatus } from './securityModel';

export const SECURITY_KEY = ['auth', 'security'] as const;

export function useSecurity() {
  return useQuery({ queryKey: SECURITY_KEY, queryFn: () => api.get<SecurityStatus>('/auth/security') });
}

/** Both lists: a password change can sign the terminals out too. */
export async function refreshSecurity(queryClient: QueryClient): Promise<void> {
  await Promise.all([SECURITY_KEY, TERMINALS_KEY].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

export function useRefreshSecurity() {
  const queryClient = useQueryClient();
  return () => refreshSecurity(queryClient);
}

export function useForgetDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/auth/trusted-devices/${encodeURIComponent(id)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: SECURITY_KEY }),
  });
}

/** The terminals (the tagave CLI) signed in to this account: GET /api/v1/me/terminals. */
export const TERMINALS_KEY = ['me', 'terminals'] as const;

export async function fetchTerminals(): Promise<TerminalSessionView[]> {
  const { terminals } = await api.get<{ terminals: TerminalSessionView[] }>('/me/terminals');
  return terminals;
}

export function useTerminals() {
  return useQuery({ queryKey: TERMINALS_KEY, queryFn: fetchTerminals });
}

/** Sign a terminal out (DELETE /api/v1/me/terminals/:id); the list refreshes either way (a 404 is gone already). */
export function signOutTerminalOptions(queryClient: QueryClient) {
  return {
    mutationFn: (id: string) => api.delete<{ ok: true }>(`/me/terminals/${encodeURIComponent(id)}`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: TERMINALS_KEY }),
  };
}

export function useSignOutTerminal() {
  const queryClient = useQueryClient();
  return useMutation(signOutTerminalOptions(queryClient));
}
