/**
 * The Listening ledger (/listening): the window picker and its address, the
 * headline numbers, the cover shelf and ranked lists with their links, the
 * release-year strip, the timeline sheet's days and Show more, and an empty
 * window that still says something.
 */
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { ListeningLedgerTimelineItem, ListeningLedgerView } from '@tagave/shared';
import { formatHours, groupTimelineByDay, LedgerTimeline, ListeningLedgerPageView, summaryItems, timelinePillLabel, type ListeningLedgerPageViewProps } from './ListeningLedgerPage';
import { ledgerPath, mergeLedgerPages, nextLedgerCursor, parseListeningSearch, searchForWindow, windowChoice } from './useListeningLedger';

const noop = () => undefined;

const item = (id: string, occurredAt: string, over: Partial<ListeningLedgerTimelineItem> = {}): ListeningLedgerTimelineItem => ({
  id, kind: 'play', occurredAt, title: `Song ${id}`, artist: 'Mira Holloway', album: 'Salt Archive', localAlbumId: 'a1', coverUrl: null,
  durationMs: 200_000, tracksHeard: null, tracksTotal: null, format: null, source: 'web', ...over,
});

const FULL: ListeningLedgerView = {
  window: 'month',
  libraryId: null,
  availableYears: [2026, 2025, 2024],
  summary: { totalPlays: 1412, totalMinutes: 1284, uniqueAlbums: 63, uniqueArtists: 41, firstTimeAlbums: 18, rediscoveredAlbums: 9 },
  topAlbums: [
    { id: 'a1', title: 'Salt Archive', artistCredit: 'Mira Holloway', year: 2021, coverUrl: null, plays: 38, minutes: 162 },
    { id: 'a2', title: 'Northern Ledger', artistCredit: null, year: null, coverUrl: null, plays: 31, minutes: 141 },
  ],
  topArtists: [{ id: 'ar1', name: 'Mira Holloway', plays: 44, minutes: 190 }, { id: 'ar2', name: 'Ines Varga', plays: 29, minutes: 120 }],
  topLabels: [{ id: 'l1', name: 'Fernhill Records', plays: 58, minutes: 240 }],
  releaseYearHistogram: [{ year: 1975, count: 4 }, { year: 1976, count: 0 }, { year: 2012, count: 2 }],
  timeline: [
    { date: '2026-12-03', items: [item('e1', '2026-12-03T12:42:00Z'), item('e2', '2026-12-03T11:06:00Z', { kind: 'album_listen', format: 'digital' })] },
    { date: '2026-12-02', items: [item('e3', '2026-12-02T12:15:00Z', { kind: 'manual_listen', format: 'Vinyl', localAlbumId: null })] },
  ],
  nextCursor: 'c1',
};

const ZERO: ListeningLedgerView = {
  window: 'month', libraryId: null, availableYears: [],
  summary: { totalPlays: 0, totalMinutes: 0, uniqueAlbums: 0, uniqueArtists: 0, firstTimeAlbums: 0, rediscoveredAlbums: 0 },
  topAlbums: [], topArtists: [], topLabels: [], releaseYearHistogram: [], timeline: [], nextCursor: null,
};

const props = (data: ListeningLedgerView | null, over: Partial<ListeningLedgerPageViewProps> = {}): ListeningLedgerPageViewProps => ({
  data, window: 'month', onWindowChange: noop, timelineOpen: false, onTimelineOpenChange: noop, hasMore: false, loadingMore: false, onShowMore: noop, ...over,
});

/** The links need a router: render as the root route of a memory router. */
async function withRouter(children: ReactNode): Promise<string> {
  const root = createRootRoute({ component: () => <>{children}</> });
  const child = (path: string) => createRoute({ getParentRoute: () => root, path });
  const router = createRouter({
    routeTree: root.addChildren([child('/albums/$albumId'), child('/artists/$artistId'), child('/labels/$labelId'), child('/listening')]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

/** The text a person reads, tags out. */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the window and its address', () => {
  it('reads ?window= and ?view=timeline, dropping what the API would refuse', () => {
    expect(parseListeningSearch({})).toEqual({});
    expect(parseListeningSearch({ window: 'year' })).toEqual({ window: 'year' });
    expect(parseListeningSearch({ window: 'all', view: 'timeline' })).toEqual({ window: 'all', view: 'timeline' });
    expect(parseListeningSearch({ window: 2024 })).toEqual({ window: '2024' });
    expect(parseListeningSearch({ window: 'month' })).toEqual({});
    expect(parseListeningSearch({ window: 'week', view: 'grid' })).toEqual({});
    expect(parseListeningSearch({ window: '1850' })).toEqual({});
  });

  it('writes the window into the search, the default left out, the sheet kept', () => {
    expect(searchForWindow('month')).toEqual({});
    expect(searchForWindow('all')).toEqual({ window: 'all' });
    expect(searchForWindow('2025', 'timeline')).toEqual({ window: '2025', view: 'timeline' });
  });

  it('a segment for month, year and all; the select for a calendar year', () => {
    expect(windowChoice('month')).toEqual({ segment: 'month', year: '' });
    expect(windowChoice('all')).toEqual({ segment: 'all', year: '' });
    expect(windowChoice('2024')).toEqual({ segment: null, year: '2024' });
  });

  it('asks the API for the window, the page size and the cursor', () => {
    expect(ledgerPath('month', undefined, null)).toBe('/me/listening/ledger?window=month&limit=30');
    expect(ledgerPath('2024', 'lib-1', 'c1')).toBe('/me/listening/ledger?window=2024&limit=30&libraryId=lib-1&cursor=c1');
  });

  it('shows This month, This year, All time and a year select from the years with listening', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(html).toMatch(/role="radiogroup" aria-label="Window"/);
    const at = ['This month', 'This year', 'All time'].map((l) => html.indexOf(`>${l}<`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toMatch(/<input[^>]*value="month"[^>]*checked=""|<input[^>]*checked=""[^>]*value="month"/);
    expect(html).toMatch(/<select[^>]*aria-label="Year"/);
    for (const y of FULL.availableYears) expect(html).toContain(`<option value="${y}">${y}</option>`);
  });

  it('a calendar year is chosen in the select, no segment checked', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL, { window: '2025' })} />);
    expect(html).toMatch(/<option value="2025" selected="">2025<\/option>/);
    expect(html).not.toMatch(/type="radio"[^>]*checked=""/);
  });

  it('no year select when there is no listening in any year', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(ZERO)} />);
    expect(html).not.toContain('aria-label="Year"');
  });
});

describe('the headline numbers', () => {
  it('minutes as hours', () => {
    expect(formatHours(0)).toBe('0');
    expect(formatHours(1284)).toBe('21.4');
    expect(formatHours(30)).toBe('0.5');
    expect(formatHours(6000)).toBe('100');
    expect(formatHours(120_000)).toBe('2,000');
  });

  it('six numbers in order: plays, hours, albums, artists, first time, rediscovered', () => {
    expect(summaryItems(FULL.summary)).toEqual([
      { value: '1,412', label: 'plays' },
      { value: '21.4', label: 'hours' },
      { value: '63', label: 'albums' },
      { value: '41', label: 'artists' },
      { value: '18', label: 'first time' },
      { value: '9', label: 'rediscovered' },
    ]);
  });

  it('render as a description list with tabular numbers', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(html).toMatch(/<dl[^>]*aria-label="Summary"/);
    for (const { value, label } of summaryItems(FULL.summary)) expect(html).toMatch(new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>${value}</dd>`));
  });
});

describe('top albums, artists and labels', () => {
  it('each album links to its page, with its plays and minutes', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(html).toContain('href="/albums/a1"');
    expect(html).toContain('href="/albums/a2"');
    expect(text(html)).toContain('38 plays · 162 min');
    expect(text(html)).toContain('Unknown artist');
  });

  it('artists link to the artist page, labels to the label page', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(html).toContain('href="/artists/ar1"');
    expect(html).toContain('href="/labels/l1"');
    expect(text(html)).toMatch(/Fernhill Records 58/);
  });
});

describe('release years', () => {
  it('one bar per year, named for a screen reader, the first and last year labelled', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    const strip = /<div[^>]*role="img"[^>]*aria-label="([^"]+)"[^>]*>([\s\S]*?)<\/div>/.exec(html);
    expect(strip?.[1]).toBe('Release years, 1975 to 2012');
    expect(strip?.[2]?.match(/<i /g)).toHaveLength(FULL.releaseYearHistogram.length);
    expect(text(html)).toMatch(/1975 .*2012/);
  });
});

describe('the timeline', () => {
  it('is a pill on the main view, never the list itself', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(FULL)} />);
    expect(text(html)).toContain('Timeline · 2 days');
    expect(html).toMatch(/aria-haspopup="dialog"/);
    expect(html).not.toContain('Song e1');
  });

  it('counts days, one or many', () => {
    expect(timelinePillLabel(0)).toBe('Timeline · 0 days');
    expect(timelinePillLabel(1)).toBe('Timeline · 1 day');
    expect(timelinePillLabel(14)).toBe('Timeline · 14 days');
  });

  it('groups the items by their day, newest first, each day keeping its order', () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    expect(days.map((d) => d.items.map((i) => i.id))).toEqual([['e1', 'e2'], ['e3']]);
    expect(days[0]!.key > days[1]!.key).toBe(true);
  });

  it('lists each day with its rows, and Show more while there is more', async () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    const html = await withRouter(<LedgerTimeline days={days} windowLabel="This month" hasMore loadingMore={false} onShowMore={noop} onClose={noop} />);
    expect(html).toMatch(/<h2[^>]*>Timeline<\/h2>/);
    expect(text(html)).toContain('This month · 2 days');
    expect(html.match(/<section/g)).toHaveLength(2);
    expect(text(html)).toContain('Song e1');
    expect(text(html)).toContain('Vinyl');
    expect(text(html)).toContain('Digital');
    expect(html).toContain('href="/albums/a1"');
    expect(html).toMatch(/>Show more</);
    expect(html).toMatch(/>Close</);
  });

  it('no Show more at the end of the timeline; None when the window is empty', async () => {
    const done = await withRouter(<LedgerTimeline days={groupTimelineByDay(FULL.timeline[1]!.items)} windowLabel="All time" hasMore={false} loadingMore={false} onShowMore={noop} onClose={noop} />);
    expect(done).not.toContain('Show more');
    const empty = await withRouter(<LedgerTimeline days={[]} windowLabel="All time" hasMore={false} loadingMore={false} onShowMore={noop} onClose={noop} />);
    expect(text(empty)).toContain('None');
  });

  it('Show more asks for the next cursor and the pages become one view', () => {
    expect(nextLedgerCursor(FULL)).toBe('c1');
    expect(nextLedgerCursor(ZERO)).toBeUndefined();
    const second: ListeningLedgerView = {
      ...FULL,
      timeline: [{ date: '2026-12-02', items: [item('e4', '2026-12-02T10:00:00Z')] }, { date: '2026-11-30', items: [item('e5', '2026-11-30T12:00:00Z')] }],
      nextCursor: null,
    };
    const merged = mergeLedgerPages([FULL, second])!;
    expect(merged.summary).toEqual(FULL.summary);
    expect(merged.timeline.map((d) => [d.date, d.items.map((i) => i.id)])).toEqual([
      ['2026-12-03', ['e1', 'e2']], ['2026-12-02', ['e3', 'e4']], ['2026-11-30', ['e5']],
    ]);
    expect(merged.nextCursor).toBeNull();
    expect(mergeLedgerPages([])).toBeNull();
  });
});

describe('an empty window', () => {
  it('shows the zeros and None, never a blank page', async () => {
    const html = await withRouter(<ListeningLedgerPageView {...props(ZERO)} />);
    const t = text(html);
    expect(html.match(/<dd[^>]*>0<\/dd>/g)).toHaveLength(6);
    for (const h of ['Top albums', 'Top artists', 'Top labels', 'Release years']) expect(t).toContain(h);
    expect(t.match(/None/g)?.length).toBeGreaterThanOrEqual(4);
    expect(t).toContain('Timeline · 0 days');
  });
});

describe('copy', () => {
  it('no em dash anywhere a person reads', async () => {
    const days = groupTimelineByDay(FULL.timeline.flatMap((d) => d.items));
    for (const html of [
      await withRouter(<ListeningLedgerPageView {...props(FULL)} />),
      await withRouter(<ListeningLedgerPageView {...props(ZERO)} />),
      await withRouter(<LedgerTimeline days={days} windowLabel="This month" hasMore loadingMore={false} onShowMore={noop} onClose={noop} />),
    ]) expect(text(html)).not.toContain('—');
  });
});
