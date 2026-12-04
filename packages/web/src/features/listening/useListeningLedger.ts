/**
 * The Listening ledger (`/listening`): one person's own listening for a
 * window (this month, this year, all time, or one calendar year), from
 * GET /api/v1/me/listening/ledger. Each page of the answer carries the whole
 * view; only the timeline moves on with the cursor (`nextCursor`), so the
 * pages merge into one view whose timeline is every page's items in order.
 * The address (?window=, ?view=) is listeningSearch.ts.
 */
import { useInfiniteQuery, type InfiniteData } from '@tanstack/react-query';
import type { ListeningLedgerView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import { useMe } from '../../lib/auth/useAuth';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';

/** Timeline rows per page. */
export const LEDGER_PAGE_SIZE = 30;

/** Every ledger query starts with this: a listen added or removed invalidates them all. */
export const LEDGER_KEY_ROOT = 'listening-ledger';

/** Per person, library, window and time zone: one person's ledger is never shown to another. */
export const listeningLedgerKey = (userId: string | undefined, libraryId: string | undefined, window: string, tz: string) =>
  [LEDGER_KEY_ROOT, userId ?? null, libraryId ?? null, window, tz] as const;

/** The browser's time zone (IANA), for the window's calendar and the timeline's days; UTC when unknown. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function ledgerPath(window: string, libraryId: string | undefined, cursor: string | null, tz = 'UTC'): string {
  const q = new URLSearchParams({ window, limit: String(LEDGER_PAGE_SIZE) });
  if (tz !== 'UTC') q.set('tz', tz);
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

type LedgerData = InfiniteData<ListeningLedgerView, string | null>;
type LedgerKey = ReturnType<typeof listeningLedgerKey>;

/**
 * While a new window loads, the previous window's view stays on screen
 * (dimmed): only when it was the same person's. Another identity's data is
 * never a placeholder.
 */
export function ledgerPlaceholder(userId: string | undefined) {
  return (previous: LedgerData | undefined, previousQuery: { queryKey: readonly unknown[] } | undefined): LedgerData | undefined =>
    previous && userId && previousQuery?.queryKey[1] === userId ? previous : undefined;
}

export function useListeningLedger(window: string) {
  const { data: me } = useMe();
  const { libraryId, isLoading: libraryLoading } = useCurrentLibrary();
  const userId = me?.id;
  const tz = browserTimeZone();
  return useInfiniteQuery<ListeningLedgerView, Error, LedgerData, LedgerKey, string | null>({
    queryKey: listeningLedgerKey(userId, libraryId, window, tz),
    initialPageParam: null,
    queryFn: ({ pageParam }) => api.get<ListeningLedgerView>(ledgerPath(window, libraryId, pageParam, tz)),
    getNextPageParam: nextLedgerCursor,
    placeholderData: ledgerPlaceholder(userId),
    // the person and the library selection first: an unresolved library is not "all libraries"
    enabled: !!userId && !libraryLoading,
    staleTime: 30_000,
    retry: false,
  });
}
