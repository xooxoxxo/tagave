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

export type TimelineNavigation =
  | { action: 'push'; search: ListeningSearch }
  | { action: 'back' }
  | { action: 'replace'; search: ListeningSearch };

/**
 * Opening or closing the timeline sheet. Opening adds a history entry, so
 * Back closes it. Closing a sheet this page opened goes back one entry (the
 * entry it added is gone: Back then leaves the page); closing one the person
 * landed on (a ?view=timeline link) replaces the address without the sheet.
 */
export function timelineNavigation(window: string, open: boolean, openedHere: boolean): TimelineNavigation {
  if (open) return { action: 'push', search: searchForWindow(window, 'timeline') };
  if (openedHere) return { action: 'back' };
  return { action: 'replace', search: searchForWindow(window) };
}

/** What the picker shows for a window: the segment, or the year in the select. */
export function windowChoice(window: string): { segment: LedgerSegment | null; year: string } {
  if (window === 'month' || window === 'year' || window === 'all') return { segment: window, year: '' };
  return { segment: null, year: window };
}
