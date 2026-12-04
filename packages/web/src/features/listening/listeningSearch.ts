/**
 * The Listening ledger's address (`/listening?window=…&view=timeline`): read
 * by the route's validateSearch, so this file stays free of the query client
 * and the API (the router loads it with the app; the page is its own chunk).
 */
import { useSearch } from '@tanstack/react-router';

export type LedgerSegment = 'month' | 'year' | 'all';

const YEAR_RE = /^(19|20)\d{2}$/;

/** A window the API takes: month, year, all, or a 4-digit year. */
export function isLedgerWindow(value: unknown): value is string {
  return typeof value === 'string' && (value === 'month' || value === 'year' || value === 'all' || YEAR_RE.test(value));
}

export interface ListeningSearch {
  /** absent: this month */
  window?: string | undefined;
  /** the timeline sheet is open */
  view?: 'timeline' | undefined;
}

/**
 * The route's search: a valid window other than the default, and
 * ?view=timeline. Both keys are always written (undefined when invalid):
 * the router merges this over the raw search, so a key left out would keep
 * ?window=week.
 */
export function parseListeningSearch(search: Record<string, unknown>): ListeningSearch {
  const w = typeof search['window'] === 'number' ? String(search['window']) : search['window'];
  return {
    window: isLedgerWindow(w) && w !== 'month' ? w : undefined,
    view: search['view'] === 'timeline' ? 'timeline' : undefined,
  };
}

/** What the page shows: the window (this month unless a valid other one) and whether the sheet is open. */
export function readListeningSearch(search: Record<string, unknown>): { window: string; timeline: boolean } {
  const parsed = parseListeningSearch(search);
  return { window: parsed.window ?? 'month', timeline: parsed.view === 'timeline' };
}

/** The page's window and sheet state from the address, never an invalid window (?window=week reads as this month). */
export function useListeningSearch(): { window: string; timeline: boolean } {
  return readListeningSearch(useSearch({ strict: false }) as Record<string, unknown>);
}

/** The history-entry state key that marks an entry this page pushed to open the sheet (its value: the window). */
export const TIMELINE_STATE_KEY = 'ledgerTimelineOpenedIn';

/** The state for the entry that opens the sheet from the page. */
export const timelineEntryState = (window: string) => ({ [TIMELINE_STATE_KEY]: window });

/**
 * Whether the current entry is one this page pushed to open the sheet in
 * this window. It lives on the history entry, so it holds after leaving and
 * coming Back (the page remounts); a ?view=timeline link has no marker.
 */
export function openedHere(state: unknown, window: string): boolean {
  return !!state && typeof state === 'object' && (state as Record<string, unknown>)[TIMELINE_STATE_KEY] === window;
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
