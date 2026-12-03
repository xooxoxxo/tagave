/**
 * The Listening ledger's address (`/listening?window=…&view=timeline`): read
 * by the route's validateSearch, so this file stays free of hooks and the
 * API client (the router loads it with the app; the page is its own chunk).
 */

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

/**
 * Opening or closing the timeline sheet: opening adds a history entry (Back
 * closes it), closing replaces the current one, so Back after a close leaves
 * the page instead of opening the sheet again.
 */
export function timelineNavigation(window: string, open: boolean): { search: ListeningSearch; replace: boolean } {
  return { search: searchForWindow(window, open ? 'timeline' : undefined), replace: !open };
}

/** What the picker shows for a window: the segment, or the year in the select. */
export function windowChoice(window: string): { segment: LedgerSegment | null; year: string } {
  if (window === 'month' || window === 'year' || window === 'all') return { segment: window, year: '' };
  return { segment: null, year: window };
}
