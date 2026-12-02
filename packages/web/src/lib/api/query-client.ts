import { QueryClient } from '@tanstack/react-query';

const errorStatus = (err: unknown): number | undefined => {
  const s = (err as { status?: unknown } | null | undefined)?.status;
  return typeof s === 'number' ? s : undefined;
};

/** The API answered 404 for this query. */
export function isNotFound(err: unknown): boolean {
  return errorStatus(err) === 404;
}

/**
 * React Query retry rule: an answer the server meant (4xx: not found, not
 * allowed) is final, so the page shows it at once instead of after three
 * retries; server and network failures are retried up to three times.
 */
export function shouldRetryQuery(failureCount: number, err: unknown): boolean {
  const s = errorStatus(err);
  if (s !== undefined && s >= 400 && s < 500 && s !== 408 && s !== 429) return false;
  return failureCount < 3;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5, // 5 minutes
      gcTime: 1000 * 60 * 10, // 10 minutes
      // a 404 or 403 is the answer: show it now, not after three retries
      retry: shouldRetryQuery,
    },
  },
});
