/**
 * The Listening ledger (`/listening`): one person's own listening for a
 * window (this month, this year, all time, or one calendar year), from
 * GET /api/v1/me/listening/ledger. Each page of the answer carries the whole
 * view; only the timeline moves on with the cursor (`nextCursor`), so the
 * pages merge into one view whose timeline is every page's items in order.
 */
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import type { ListeningLedgerTimelineItem, ListeningLedgerView } from '@tagave/shared';
import { api } from '../../lib/api/api';
import { useCurrentLibrary } from '../../lib/hooks/useCurrentLibrary';

/** Timeline rows per page. */
export const LEDGER_PAGE_SIZE = 30;

export type LedgerSegment = 'month' | 'year' | 'all';

const YEAR_RE = /^(19|20)\d{2}$/;

/** A window the API takes: month, year, all, or a 4-digit year. */
export function isLedgerWindow(value: unknown): value is string {
  return typeof value === 'string' && (value === 'month' || value === 'year' || value === 'all' || YEAR_RE.test(value));
}

export interface ListeningSearch {
  /** absent: this month */
  window?: string;
  /** the timeline sheet is open */
  view?: 'timeline';
}

/** The route's search: a valid window other than the default, and ?view=timeline. */
export function parseListeningSearch(search: Record<string, unknown>): ListeningSearch {
  const out: ListeningSearch = {};
  const w = typeof search['window'] === 'number' ? String(search['window']) : search['window'];
  if (isLedgerWindow(w) && w !== 'month') out.window = w;
  if (search['view'] === 'timeline') out.view = 'timeline';
  return out;
}

/** The search for a window (the default left out), keeping the sheet's state. */
export function searchForWindow(window: string, view?: 'timeline'): ListeningSearch {
  return { ...(window !== 'month' ? { window } : {}), ...(view ? { view } : {}) };
}

/** What the picker shows for a window: the segment, or the year in the select. */
export function windowChoice(window: string): { segment: LedgerSegment | null; year: string } {
  if (window === 'month' || window === 'year' || window === 'all') return { segment: window, year: '' };
  return { segment: null, year: window };
}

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
 * timeline items (a day split across two pages becomes one day again), and
 * the last page's cursor. Null before the first page.
 */
export function mergeLedgerPages(pages: readonly ListeningLedgerView[] | undefined): ListeningLedgerView | null {
  const first = pages?.[0];
  if (!pages || !first) return null;
  const days = new Map<string, ListeningLedgerTimelineItem[]>();
  for (const page of pages) {
    for (const day of page.timeline) {
      const list = days.get(day.date);
      if (list) list.push(...day.items);
      else days.set(day.date, [...day.items]);
    }
  }
  return {
    ...first,
    timeline: [...days.entries()].map(([date, items]) => ({ date, items })),
    nextCursor: pages[pages.length - 1]!.nextCursor,
  };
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
