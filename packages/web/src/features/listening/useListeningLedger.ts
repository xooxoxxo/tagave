/**
 * The Listening ledger (`/listening`): one person's own listening for a
 * window (this month, this year, all time, or one calendar year), from
 * GET /api/v1/me/listening/ledger. Each page of the answer carries the whole
 * view; only the timeline moves on with the cursor (`nextCursor`), so the
 * pages merge into one view whose timeline is every page's items in order.
 * The address (?window=, ?view=) is listeningSearch.ts.
 */
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import type { ListeningLedgerView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';

/** Timeline rows per page. */
export const LEDGER_PAGE_SIZE = 30;

export const listeningLedgerKey = (window: string, libraryId: string | undefined) => ['listening-ledger', libraryId ?? null, window] as const;

export function ledgerPath(window: string, libraryId: string | undefined, cursor: string | null): string {
  const q = new URLSearchParams({ window, limit: String(LEDGER_PAGE_SIZE) });
  if (libraryId) q.set('libraryId', libraryId);
  if (cursor) q.set('cursor', cursor);
  return `/me/listening/ledger?${q.toString()}`;
}

/** The next page's cursor, or undefined at the end of the timeline. */
export const nextLedgerCursor = (last: ListeningLedgerView): string | undefined => last.nextCursor ?? undefined;

/**
 * The pages as one view: the first page's numbers and lists, every page's
 * timeline in order (the page groups the items by local day itself), and
 * the last page's cursor. Null before the first page.
 */
export function mergeLedgerPages(pages: readonly ListeningLedgerView[] | undefined): ListeningLedgerView | null {
  const first = pages?.[0];
  if (!pages || !first) return null;
  return { ...first, timeline: pages.flatMap((p) => p.timeline), nextCursor: pages[pages.length - 1]!.nextCursor };
}

export function useListeningLedger(window: string) {
  const { libraryId } = useCurrentLibrary();
  return useInfiniteQuery({
    queryKey: listeningLedgerKey(window, libraryId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<ListeningLedgerView>(ledgerPath(window, libraryId, pageParam)),
    getNextPageParam: nextLedgerCursor,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  });
}
